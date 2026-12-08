// Profile > App Settings: validation, quiet hours, email copies, sharing
// the record with doctors, and the endpoint. Models, push and email are
// fakes: no database, nothing sent.
//
// Run with: node tests/appSettings.test.js
const assert = require('assert');

const PatientSettings = require('../models/PatientSettings');
const NotificationPreferences = require('../models/NotificationPreferences');
const Notification = require('../models/Notification');
const DeviceToken = require('../models/DeviceToken');
const Pharmacy = require('../models/Pharmacy');
const PHRAccess = require('../models/PHRAccess');
const Doctor = require('../models/Doctor');
const User = require('../models/User');
const pushService = require('../services/pushService');
const emailService = require('../services/emailService');
const quietHours = require('../services/quietHours');

const state = {};
function reset() {
  state.prefs = { ...NotificationPreferences.DEFAULTS, patient_id: 42 };
  state.pushed = [];
  state.emailed = [];
  state.saved = null;
  state.autoShare = false;
  state.approved = [];
  state.sent = [];
}

NotificationPreferences.get = async () => state.prefs;
Notification.create = async (row) => ({ id: 1, ...row });
DeviceToken.listForPatient = async () => [{ token: 'tok' }];
DeviceToken.remove = async () => {};
pushService.sendToTokens = async (tokens, msg) => { state.pushed.push(msg); return []; };
User.findById = async () => ({ id: 42, email: 'patient@example.test' });
emailService.sendEmail = async (mail) => { state.emailed.push(mail); return { success: true }; };
Pharmacy.findById = async (id) => (id === 5 ? { id: 5 } : null);
PatientSettings.update = async (_id, values) => { state.saved = values; return PatientSettings.present(values); };
PatientSettings.autoSharesRecords = async () => state.autoShare;

const notificationService = require('../services/notificationService');

let passed = 0;
const failures = [];
async function it(label, fn) {
  reset();
  try {
    await fn();
    passed++;
  } catch (error) {
    failures.push({ label, error });
  }
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
// 23:30 and 12:00 in Johannesburg (UTC+2)
const NIGHT = new Date('2026-12-08T21:30:00Z');
const NOON = new Date('2026-12-08T10:00:00Z');

(async () => {
  // ── Validation ──────────────────────────────────────────────────────────
  await it('accepts known values, ignores unknown keys', async () => {
    const { values, errors } = PatientSettings.validate({
      temperature_unit: 'f', glucose_unit: 'mg_dl', weight_unit: 'lb',
      time_format: '12h', text_size: 'large', auto_share_records: true,
      default_payment_method: 'stripe', preferred_pharmacy_id: '5', colour: 'blue',
    });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(values, {
      temperature_unit: 'f', glucose_unit: 'mg_dl', weight_unit: 'lb',
      time_format: '12h', text_size: 'large', auto_share_records: true,
      default_payment_method: 'stripe', preferred_pharmacy_id: 5,
    });
  });

  await it('rejects bad values', async () => {
    const { errors } = PatientSettings.validate({
      temperature_unit: 'kelvin', marketing_emails: 'yes', default_payment_method: 'bitcoin',
      preferred_pharmacy_id: -1,
    });
    assert.strictEqual(errors.length, 4);
  });

  await it('clearing the preferred pharmacy and payment method is allowed', async () => {
    const { values, errors } = PatientSettings.validate(
      { preferred_pharmacy_id: null, default_payment_method: null });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(values, { preferred_pharmacy_id: null, default_payment_method: null });
  });

  await it('a patient with no row gets the defaults', async () => {
    assert.deepStrictEqual(PatientSettings.present(undefined), PatientSettings.DEFAULTS);
    assert.strictEqual(PatientSettings.DEFAULTS.auto_share_records, false);
    assert.strictEqual(PatientSettings.DEFAULTS.marketing_emails, false);
  });

  // ── Quiet hours ─────────────────────────────────────────────────────────
  const quiet = { quiet_hours_enabled: true, quiet_hours_start: '22:00:00', quiet_hours_end: '07:00:00' };

  await it('quiet hours across midnight', async () => {
    assert.strictEqual(quietHours.shouldSilence(quiet, { type: 'appointment' }, NIGHT), true);
    assert.strictEqual(quietHours.shouldSilence(quiet, { type: 'appointment' }, NOON), false);
    assert.strictEqual(quietHours.inWindow(6 * 60 + 59, 22 * 60, 7 * 60), true);
    assert.strictEqual(quietHours.inWindow(7 * 60, 22 * 60, 7 * 60), false);
  });

  await it('dose reminders and urgent messages still push; off means off', async () => {
    assert.strictEqual(quietHours.shouldSilence(quiet, { type: 'medication' }, NIGHT), false);
    assert.strictEqual(quietHours.shouldSilence(quiet, { type: 'medication', subType: 'refill' }, NIGHT), true);
    assert.strictEqual(quietHours.shouldSilence(quiet, { type: 'order', urgent: true }, NIGHT), false);
    assert.strictEqual(quietHours.shouldSilence({ ...quiet, quiet_hours_enabled: false }, { type: 'order' }, NIGHT), false);
  });

  await it('preferences validate quiet hours and email types', async () => {
    // The real validation; it fails before any write.
    const ensure = NotificationPreferences.ensureForPatient;
    NotificationPreferences.ensureForPatient = async () => ({});
    try {
      await assert.rejects(NotificationPreferences.update(42, { quiet_hours_start: '25:00' }), /time like 22:00/);
      await assert.rejects(NotificationPreferences.update(42, { quiet_hours_end: '7am' }), /time like 22:00/);
      await assert.rejects(NotificationPreferences.update(42, { email_types: ['spam'] }), /email_types/);
      await assert.rejects(NotificationPreferences.update(42, { email_types: 'appointment' }), /email_types/);
    } finally {
      NotificationPreferences.ensureForPatient = ensure;
    }
  });

  // ── The sender ──────────────────────────────────────────────────────────
  await it('during quiet hours: in the inbox, no push', async () => {
    state.prefs = { ...state.prefs, ...quiet };
    const realNow = Date;
    global.Date = class extends realNow {
      constructor(...args) { super(...(args.length ? args : [NIGHT.getTime()])); }
      static now() { return NIGHT.getTime(); }
    };
    try {
      const result = await notificationService.sendToPatient(
        { patientId: 42, type: 'appointment', title: 'T', body: 'B' });
      assert.strictEqual(result.delivered, true);
      assert.strictEqual(result.silenced, true);
      assert.strictEqual(state.pushed.length, 0);
    } finally {
      global.Date = realNow;
    }
  });

  await it('a type the patient chose also goes by email', async () => {
    state.prefs = { ...state.prefs, email_types: ['appointment'] };
    await notificationService.sendToPatient(
      { patientId: 42, type: 'appointment', title: 'Appointment Confirmed', body: 'See you <soon>' });
    await settle(); await settle();
    assert.strictEqual(state.emailed.length, 1);
    assert.strictEqual(state.emailed[0].to, 'patient@example.test');
    assert.strictEqual(state.emailed[0].subject, 'Appointment Confirmed');
    assert.ok(state.emailed[0].html.includes('See you &lt;soon&gt;'));
    assert.strictEqual(state.pushed.length, 1);
  });

  await it('other types: push only; a disabled type: nothing', async () => {
    state.prefs = { ...state.prefs, email_types: ['appointment'], order_updates: false };
    await notificationService.sendToPatient({ patientId: 42, type: 'prescription', title: 'T', body: 'B' });
    const off = await notificationService.sendToPatient({ patientId: 42, type: 'order', title: 'T', body: 'B' });
    await settle();
    assert.strictEqual(state.emailed.length, 0);
    assert.strictEqual(state.pushed.length, 1);
    assert.strictEqual(off.reason, 'preference_disabled');
  });

  // ── Sharing the record ──────────────────────────────────────────────────
  PHRAccess.hasAppointmentWith = async () => true;
  PHRAccess.getActiveGrant = async () => (state.approved.length ? { granted_at: 'now' } : null);
  PHRAccess.getLatestRequest = async () => state.latest || null;
  PHRAccess.requestAccess = async () => ({ id: 77, status: 'pending' });
  PHRAccess.approveAccessRequest = async (id) => { state.approved.push(id); return {}; };
  Doctor.findById = async () => ({ first_name: 'Ada', last_name: 'Nkosi' });
  const phrController = require('../controllers/phrController');
  const sends = [];
  notificationService.sendToPatient = async (args) => { sends.push(args); return {}; };
  const doctorReq = { user: { id: 3 }, params: { patientId: '42' }, body: {} };

  await it('sharing on: a doctor the patient booked with gets access at once', async () => {
    state.autoShare = true;
    state.latest = null;
    sends.length = 0;
    const res = fakeRes();
    await phrController.requestAccess(doctorReq, res);
    assert.strictEqual(res.statusCode, 201);
    assert.deepStrictEqual(state.approved, [77]);
    assert.strictEqual(res.body.data.status, 'granted');
    assert.strictEqual(sends[0].title, 'A doctor can now see your health record');
  });

  await it('sharing on, but the patient declined this doctor before: still asked', async () => {
    state.autoShare = true;
    state.latest = { id: 70, status: 'denied' };
    sends.length = 0;
    const res = fakeRes();
    await phrController.requestAccess(doctorReq, res);
    assert.deepStrictEqual(state.approved, []);
    assert.strictEqual(res.body.data.status, 'pending');
    assert.strictEqual(sends[0].title, 'A doctor asked to see your health record');
  });

  await it('sharing off (the default): asked as before', async () => {
    state.latest = null;
    const res = fakeRes();
    await phrController.requestAccess(doctorReq, res);
    assert.deepStrictEqual(state.approved, []);
    assert.strictEqual(res.body.data.status, 'pending');
  });

  // ── The endpoint ────────────────────────────────────────────────────────
  const AppSettingsController = require('../controllers/appSettingsController');
  const patientReq = (body) => ({ user: { id: 42 }, body });

  await it('PUT saves settings and returns them with notifications', async () => {
    const res = fakeRes();
    await AppSettingsController.update(patientReq({ temperature_unit: 'f', preferred_pharmacy_id: 5 }), res);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(state.saved, { temperature_unit: 'f', preferred_pharmacy_id: 5 });
    assert.strictEqual(res.body.data.settings.temperature_unit, 'f');
    assert.ok(res.body.data.notifications);
  });

  await it('PUT with an unknown pharmacy or bad value saves nothing', async () => {
    const res = fakeRes();
    await AppSettingsController.update(patientReq({ preferred_pharmacy_id: 9, weight_unit: 'kg' }), res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.message, 'That pharmacy was not found');
    assert.strictEqual(state.saved, null);
  });

  console.log(`${passed} passed, ${failures.length} failed`);
  for (const { label, error } of failures) {
    console.error(`✗ ${label}\n  ${error.stack}`);
  }
  process.exit(failures.length ? 1 : 0);
})();
