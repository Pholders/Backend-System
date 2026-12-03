// A doctor's notifications reach the browsers they switched notifications on
// in, as well as the inbox. These pin down that every notification is pushed
// to each of the doctor's browsers and no one else's, that tokens FCM has
// forgotten are dropped, that a failed push never loses the notification,
// and that a browser can only be registered or removed by its own doctor.
// The database and FCM are stubbed: nothing here touches either.
//
// Run with: node tests/doctorWebPush.test.js
const assert = require('assert');
const db = require('../config/db');

const sent = [];
let answer = () => ({ rows: [], rowCount: 0 });
db.query = async (sql, params) => {
  sent.push({ sql, params });
  return answer(sql, params);
};

const pushService = require('../services/pushService');
const DoctorNotification = require('../models/DoctorNotification');
const DoctorPushToken = require('../models/DoctorPushToken');
const Appointment = require('../models/Appointment');
const doctorNotifications = require('../services/doctorNotifications');
const DoctorNotificationController = require('../controllers/doctorNotificationController');

let passed = 0;
const failures = [];
const tests = [];
const it = (label, fn) => tests.push({ label, fn });

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

// FCM: what was pushed, and what it answers.
let pushed = [];
let fcmAnswer = (token) => ({ ok: true, messageId: `m-${token}` });
pushService.sendToTokens = async (tokens, payload) => {
  pushed.push({ tokens, payload });
  return tokens.map((token) => ({ token, ...fcmAnswer(token) }));
};

// The doctor's browsers, and which were dropped.
let browsers = {};
let dropped = [];
DoctorPushToken.tokensForDoctor = async (doctorId) => browsers[doctorId] || [];
DoctorPushToken.removeInvalid = async (token) => { dropped.push(token); };

DoctorNotification.create = async (row) => ({ id: 41, ...row });
DoctorNotification.preferencesFor = async () => ({});

/** Lets the push that send() starts but does not await finish. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const appointment = {
  id: 69,
  doctor_id: 17,
  patient_first_name: 'Naledi',
  patient_last_name: 'Khumalo',
  appointment_date: new Date(2026, 10, 4),
  time_slot: '10:00:00',
};

function reset() {
  pushed = [];
  dropped = [];
  browsers = {};
  fcmAnswer = (token) => ({ ok: true, messageId: `m-${token}` });
  sent.length = 0;
  answer = () => ({ rows: [], rowCount: 0 });
}

// ── pushing ───────────────────────────────────────────────────────────────
it("a notification is pushed to each of the doctor's browsers", async () => {
  reset();
  browsers = { 17: ['tok-office', 'tok-laptop'], 18: ['tok-other-doctor'] };
  Appointment.findById = async () => appointment;
  const row = await doctorNotifications.bookingConfirmed(69, 'stripe');
  await settle();

  assert.ok(row, 'the inbox row is still returned');
  assert.strictEqual(pushed.length, 1);
  assert.deepStrictEqual(pushed[0].tokens, ['tok-office', 'tok-laptop']);
  const { payload } = pushed[0];
  assert.strictEqual(payload.title, row.title);
  assert.strictEqual(payload.body, row.body);
  assert.strictEqual(payload.data.notificationId, 41);
  assert.strictEqual(payload.data.type, 'appointment');
  assert.strictEqual(payload.data.link, '/doctor/notifications');
  assert.strictEqual(payload.webpush.notification.icon, '/icons/Icon-192.png');
});

it('a doctor with no browsers switched on is not pushed to', async () => {
  reset();
  Appointment.findById = async () => appointment;
  await doctorNotifications.bookingConfirmed(69, 'stripe');
  await settle();
  assert.strictEqual(pushed.length, 0);
});

it('a kind the doctor switched off is neither stored nor pushed', async () => {
  reset();
  browsers = { 17: ['tok-office'] };
  DoctorNotification.preferencesFor = async () => ({ newBookings: false });
  Appointment.findById = async () => appointment;
  const row = await doctorNotifications.bookingConfirmed(69, 'stripe');
  await settle();
  DoctorNotification.preferencesFor = async () => ({});
  assert.strictEqual(row, null);
  assert.strictEqual(pushed.length, 0);
});

it('tokens FCM no longer knows are dropped, and only those', async () => {
  reset();
  browsers = { 17: ['tok-live', 'tok-gone'] };
  fcmAnswer = (token) => (token === 'tok-gone'
    ? { ok: false, error: 'not registered', invalidToken: true }
    : { ok: true });
  await doctorNotifications.pushToBrowsers(17, { id: 1, type: 'review', title: 't', body: 'b' });
  assert.deepStrictEqual(dropped, ['tok-gone']);
});

it('a failed push never loses the notification', async () => {
  reset();
  browsers = { 17: ['tok-office'] };
  const realSend = pushService.sendToTokens;
  pushService.sendToTokens = async () => { throw new Error('FCM is down'); };
  Appointment.findById = async () => appointment;
  const realError = console.error;
  console.error = () => {};
  const row = await doctorNotifications.bookingConfirmed(69, 'stripe');
  await settle();
  console.error = realError;
  pushService.sendToTokens = realSend;
  assert.ok(row, 'the inbox row is still written and returned');
});

// ── registering browsers ──────────────────────────────────────────────────
const TOKEN = 'fcm-token-'.padEnd(160, 'x');

it('a doctor registers this browser under their own id', async () => {
  reset();
  const realRegister = DoctorPushToken.register;
  let registered = null;
  DoctorPushToken.register = async (doctorId, token) => { registered = { doctorId, token }; };
  const res = fakeRes();
  await DoctorNotificationController.registerPushToken(
    { user: { id: 17 }, body: { token: `  ${TOKEN} ` } }, res);
  DoctorPushToken.register = realRegister;
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(registered, { doctorId: 17, token: TOKEN });
});

it('registering a browser it already knows moves it to this doctor', async () => {
  reset();
  answer = () => ({ rows: [{ id: 1, doctor_id: 17, token: TOKEN }], rowCount: 1 });
  await DoctorPushToken.register(17, TOKEN);
  assert.match(sent[0].sql, /ON CONFLICT \(token\) DO UPDATE/);
  assert.match(sent[0].sql, /SET doctor_id = EXCLUDED\.doctor_id/);
  assert.deepStrictEqual(sent[0].params, [17, TOKEN]);
});

it('a missing or junk token is a 400', async () => {
  for (const body of [{}, { token: 42 }, { token: 'short' }, { token: 'x'.repeat(5000) }]) {
    const res = fakeRes();
    await DoctorNotificationController.registerPushToken({ user: { id: 17 }, body }, res);
    assert.strictEqual(res.statusCode, 400, JSON.stringify(body).slice(0, 40));
  }
});

it("a doctor can only remove their own browser", async () => {
  reset();
  answer = () => ({ rows: [], rowCount: 0 });
  const res = fakeRes();
  await DoctorNotificationController.removePushToken(
    { user: { id: 99 }, body: { token: TOKEN } }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.data.removed, false);
  assert.match(sent[0].sql, /WHERE doctor_id = \$1 AND token = \$2/);
  assert.deepStrictEqual(sent[0].params, [99, TOKEN]);
});

// ── report ────────────────────────────────────────────────────────────────
(async () => {
  for (const { label, fn } of tests) {
    try {
      await fn();
      passed++;
    } catch (error) {
      failures.push({ label, message: error.message });
    }
  }
  for (const f of failures) console.log(`FAIL  ${f.label}\n      ${f.message}`);
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();
