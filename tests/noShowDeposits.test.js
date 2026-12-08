// No-show consequences (services/noShowPolicy.js): one missed appointment
// in 90 days means a card deposit to book pay-at-clinic, two mean card only.
// Covers the rules, the payment gate, the doctor's no-show mark and what
// happens to the deposit on cancel. Models, Stripe and the sender are fakes:
// no database, no card charged, no patient notified.
//
// Run with: node tests/noShowDeposits.test.js
const assert = require('assert');
const Module = require('module');

// ── Fake Stripe, installed before anything requires it ───────────────────
const stripeCalls = [];
let refundShouldFail = false;
const fakeStripe = {
  paymentIntents: {
    create: async (params, options) => {
      stripeCalls.push({ op: 'intent.create', params, options });
      return { id: 'pi_test', client_secret: 'pi_test_secret', status: 'requires_payment_method' };
    },
    retrieve: async (id) => ({ id, status: 'requires_payment_method', client_secret: `${id}_secret` }),
    cancel: async (id) => { stripeCalls.push({ op: 'intent.cancel', id }); return { id, status: 'canceled' }; }
  },
  refunds: {
    create: async (params, options) => {
      stripeCalls.push({ op: 'refund', params, options });
      if (refundShouldFail) throw new Error('card network down');
      return { id: 're_test', status: 'succeeded' };
    }
  }
};
const stripePath = require.resolve('stripe');
require.cache[stripePath] = {
  id: stripePath, filename: stripePath, loaded: true, exports: () => fakeStripe
};
void Module;

// ── Fake models and senders ──────────────────────────────────────────────
const Appointment = require('../models/Appointment');
const Payment = require('../models/Payment');
const Doctor = require('../models/Doctor');
const AuditLog = require('../models/AuditLog');
const notificationService = require('../services/notificationService');
const doctorNotifications = require('../services/doctorNotifications');

const state = {};
function reset() {
  stripeCalls.length = 0;
  refundShouldFail = false;
  state.noShows = { count: 0, oldest: null };
  state.appointment = {
    id: 7, patient_id: 42, doctor_id: 3, status: 'pending_payment',
    appointment_date: '2026-12-20', time_slot: '10:00',
    doctor_first_name: 'Ada', doctor_last_name: 'Nkosi'
  };
  state.pending = null;
  state.created = null;
  state.payments = {};
  state.depositPayment = null;
  state.markable = true;
  state.ahead = true;
  state.depositMoves = [];
  state.sent = [];
}

Appointment.recentNoShows = async () => state.noShows;
Appointment.findById = async () => ({ ...state.appointment });
Appointment.markNoShow = async () => (state.markable ? { ...state.appointment, status: 'no-show' } : null);
Appointment.startsMoreThanHoursAhead = async () => state.ahead;
Appointment.cancel = async () => ({ ...state.appointment, status: 'cancelled', updated_at: new Date() });
Appointment.confirmPaymentAndSchedule = async () => ({ ...state.appointment, status: 'scheduled' });
Appointment.getByPatientIdAndStatus = async () => [];

Doctor.findById = async () => ({ id: 3, consultation_fee: 400 });
Doctor.consultationFeeFor = (doctor) => Number(doctor.consultation_fee);

Payment.findPendingByAppointment = async () => state.pending;
Payment.create = async (data) => {
  state.created = { id: 11, payment_status: 'pending', ...data,
    deposit_status: data.deposit_amount === null || data.deposit_amount === undefined ? null : 'pending' };
  state.payments[11] = state.created;
  return state.created;
};
Payment.setStripePaymentIntent = async (id, intentId) => ({ ...state.payments[id], stripe_payment_intent_id: intentId });
Payment.getById = async (id) => state.payments[id];
Payment.getByAppointmentId = async () => null;
Payment.findDepositByAppointment = async () => state.depositPayment;
Payment.setDepositStatus = async (id, status, from) => {
  const row = state.depositPayment && state.depositPayment.id === id ? state.depositPayment : state.payments[id];
  if (!row || !from.includes(row.deposit_status)) return null;
  row.deposit_status = status;
  state.depositMoves.push(status);
  return { ...row };
};
Payment.markStripeCompleted = async (id) => {
  const row = state.payments[id];
  if (row.payment_status === 'completed') return null;
  row.payment_status = 'completed';
  return { ...row };
};

AuditLog.logSecurityEvent = async () => {};
notificationService.sendToPatient = async (args) => { state.sent.push(args); return {}; };
for (const name of Object.keys(doctorNotifications)) {
  if (typeof doctorNotifications[name] === 'function') doctorNotifications[name] = async () => null;
}

const noShowPolicy = require('../services/noShowPolicy');
const StripeService = require('../services/stripeService');
const PaymentController = require('../controllers/paymentController');
const AppointmentController = require('../controllers/appointmentController');

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}
const patientReq = (body = {}, params = {}, query = {}) =>
  ({ user: { id: 42, email: 'p@example.test' }, body, params, query, headers: {} });
const doctorReq = (id = 3) => ({ user: { id }, params: { appointmentId: '7' }, body: {}, headers: {} });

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

(async () => {
  // ── The rules ───────────────────────────────────────────────────────────
  await it('no no-shows: no limits', async () => {
    const p = noShowPolicy.policyFor({ count: 0 });
    assert.strictEqual(p.level, 'none');
    assert.strictEqual(p.reason, null);
  });

  await it('one no-show: R50 deposit, explained', async () => {
    const p = noShowPolicy.policyFor({ count: 1 }, 400);
    assert.strictEqual(p.level, 'deposit');
    assert.strictEqual(p.depositAmount, 50);
    assert.ok(p.reason.startsWith('Because you missed an appointment, please pay a R50 deposit'));
  });

  await it('the deposit never exceeds the fee, and is configurable', async () => {
    assert.strictEqual(noShowPolicy.policyFor({ count: 1 }, 30).depositAmount, 30);
    process.env.NO_SHOW_DEPOSIT = '80';
    try {
      assert.strictEqual(noShowPolicy.policyFor({ count: 1 }, 400).depositAmount, 80);
    } finally {
      delete process.env.NO_SHOW_DEPOSIT;
    }
  });

  await it('two no-shows: card only until the oldest is 90 days old', async () => {
    const p = noShowPolicy.policyFor({ count: 2, oldest: '2026-11-01' });
    assert.strictEqual(p.level, 'card_only');
    assert.strictEqual(p.until, '2027-01-30');
    assert.ok(p.reason.includes('from 2027-01-30'));
    assert.deepStrictEqual(noShowPolicy.checkMethod(p, 'stripe'), { allowed: true });
    assert.strictEqual(noShowPolicy.checkMethod(p, 'cash_on_arrival').code, 'NO_SHOW_CARD_ONLY');
    assert.strictEqual(noShowPolicy.checkMethod(p, 'medical_aid').allowed, false);
  });

  // ── Paying ──────────────────────────────────────────────────────────────
  await it('cash after one no-show: a card intent for the deposit only', async () => {
    state.noShows = { count: 1, oldest: '2026-11-20' };
    const res = fakeRes();
    await PaymentController.initializePayment(
      patientReq({ appointmentId: 7, paymentMethod: 'cash_on_arrival' }), res);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(state.created.deposit_amount, 50);
    assert.strictEqual(state.created.amount, 400);
    const intent = stripeCalls.find((c) => c.op === 'intent.create');
    assert.strictEqual(intent.params.amount, 5000);
    assert.strictEqual(intent.params.metadata.kind, 'no_show_deposit');
    assert.strictEqual(res.body.data.depositRequired, true);
    assert.strictEqual(res.body.data.amountDueNow, 50);
    assert.strictEqual(res.body.data.stripeClientSecret, 'pi_test_secret');
  });

  await it('cash with no no-shows: no deposit, no card', async () => {
    const res = fakeRes();
    await PaymentController.initializePayment(
      patientReq({ appointmentId: 7, paymentMethod: 'cash_on_arrival' }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(state.created.deposit_amount, null);
    assert.strictEqual(stripeCalls.length, 0);
    assert.strictEqual(res.body.data.depositRequired, false);
  });

  await it('cash after two no-shows: refused with the reason', async () => {
    state.noShows = { count: 2, oldest: '2026-11-01' };
    const res = fakeRes();
    await PaymentController.initializePayment(
      patientReq({ appointmentId: 7, paymentMethod: 'cash_on_arrival' }), res);
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.body.code, 'NO_SHOW_CARD_ONLY');
    assert.ok(res.body.message.startsWith('Because you missed more than one appointment'));
    assert.strictEqual(state.created, null);
  });

  await it('card after two no-shows: allowed', async () => {
    state.noShows = { count: 2, oldest: '2026-11-01' };
    const res = fakeRes();
    await PaymentController.initializePayment(
      patientReq({ appointmentId: 7, paymentMethod: 'stripe' }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(stripeCalls[0].params.amount, 40000);
  });

  await it('a cash booking with an unpaid deposit is not confirmed by cash-on-arrival', async () => {
    state.payments[11] = { id: 11, patient_id: 42, appointment_id: 7, amount: 400,
      payment_method: 'cash_on_arrival', payment_status: 'pending', deposit_amount: 50, deposit_status: 'pending' };
    const res = fakeRes();
    await PaymentController.completeCashPayment(patientReq({ paymentId: 11 }), res);
    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(res.body.code, 'NO_SHOW_DEPOSIT_REQUIRED');
    assert.strictEqual(res.body.message, 'Please pay the R50 deposit to confirm this booking.');
  });

  await it('a cash payment started before a no-show was recorded needs the deposit now', async () => {
    state.noShows = { count: 1, oldest: '2026-11-20' };
    state.payments[12] = { id: 12, patient_id: 42, appointment_id: 7, amount: 400,
      payment_method: 'cash_on_arrival', payment_status: 'pending', deposit_amount: null };
    const res = fakeRes();
    await PaymentController.completeCashPayment(patientReq({ paymentId: 12 }), res);
    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(res.body.code, 'NO_SHOW_DEPOSIT_REQUIRED');
  });

  await it('paying the deposit confirms the booking and says what is left', async () => {
    state.payments[11] = { id: 11, patient_id: 42, appointment_id: 7, amount: '400.00',
      payment_method: 'cash_on_arrival', payment_status: 'pending', deposit_amount: '50.00', deposit_status: 'pending' };
    const { payment, newlyCompleted } = await StripeService.completeFromIntent(
      state.payments[11], { id: 'pi_test', latest_charge: { id: 'ch_1', receipt_url: null } });
    await settle();
    assert.strictEqual(newlyCompleted, true);
    assert.strictEqual(payment.deposit_status, 'paid');
    assert.strictEqual(state.sent[0].title, 'Deposit Paid — Appointment Scheduled');
    assert.ok(state.sent[0].body.includes('remaining R350'));
  });

  await it('/payments/methods explains the rule', async () => {
    state.noShows = { count: 2, oldest: '2026-11-01' };
    const res = fakeRes();
    await PaymentController.getAvailablePaymentMethods(patientReq({}, {}, { doctorId: '3' }), res);
    const cash = res.body.data.availableMethods.find((m) => m.method === 'cash_on_arrival');
    assert.strictEqual(cash.available, false);
    assert.ok(cash.restricted.startsWith('Because you missed'));
    assert.strictEqual(res.body.data.noShowPolicy.level, 'card_only');
  });

  // ── The doctor's mark ───────────────────────────────────────────────────
  await it('only the appointment\'s doctor can mark a no-show', async () => {
    const res = fakeRes();
    await AppointmentController.markNoShow(doctorReq(99), res);
    assert.strictEqual(res.statusCode, 403);
  });

  await it('not before the appointment time', async () => {
    state.appointment.status = 'scheduled';
    state.markable = false;
    const res = fakeRes();
    await AppointmentController.markNoShow(doctorReq(), res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.message.includes('once the appointment time has passed'));
  });

  await it('a no-show keeps the deposit for the doctor and tells the patient what changes', async () => {
    state.appointment.status = 'scheduled';
    state.depositPayment = { id: 11, deposit_amount: '50.00', deposit_status: 'paid' };
    state.noShows = { count: 2, oldest: '2026-11-01' };
    const res = fakeRes();
    await AppointmentController.markNoShow(doctorReq(), res);
    await settle();
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.data.depositKept, 50);
    assert.deepStrictEqual(state.depositMoves, ['forfeited']);
    assert.strictEqual(state.sent[0].title, 'You missed your appointment');
    assert.ok(state.sent[0].body.includes('deposit goes to the doctor'));
    assert.ok(state.sent[0].body.includes('paid by card'));
  });

  // ── Cancelling ──────────────────────────────────────────────────────────
  await it('cancel 24 hours or more ahead: the deposit is refunded in full', async () => {
    state.appointment = { ...state.appointment, status: 'scheduled', appointment_date: '2099-01-01' };
    state.depositPayment = { id: 11, deposit_amount: '50.00', deposit_status: 'paid', stripe_payment_intent_id: 'pi_dep' };
    const res = fakeRes();
    await AppointmentController.cancelAppointment(patientReq({}, { appointmentId: '7' }), res);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    const refund = stripeCalls.find((c) => c.op === 'refund');
    assert.strictEqual(refund.params.payment_intent, 'pi_dep');
    assert.strictEqual(refund.params.amount, 5000);
    assert.strictEqual(refund.options.idempotencyKey, 'no-show-deposit-refund-11');
    assert.deepStrictEqual(state.depositMoves, ['refunded']);
    assert.deepStrictEqual(res.body.data.deposit, { outcome: 'refunded', amount: 50 });
  });

  await it('cancel within 24 hours: the deposit is kept', async () => {
    state.appointment = { ...state.appointment, status: 'scheduled', appointment_date: '2099-01-01' };
    state.depositPayment = { id: 11, deposit_amount: '50.00', deposit_status: 'paid', stripe_payment_intent_id: 'pi_dep' };
    state.ahead = false;
    const res = fakeRes();
    await AppointmentController.cancelAppointment(patientReq({}, { appointmentId: '7' }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(stripeCalls.filter((c) => c.op === 'refund').length, 0);
    assert.deepStrictEqual(state.depositMoves, ['forfeited']);
    assert.ok(res.body.message.includes('not refunded'));
  });

  await it('a failed refund leaves the deposit paid to try again; the cancel stands', async () => {
    state.appointment = { ...state.appointment, status: 'scheduled', appointment_date: '2099-01-01' };
    state.depositPayment = { id: 11, deposit_amount: '50.00', deposit_status: 'paid', stripe_payment_intent_id: 'pi_dep' };
    refundShouldFail = true;
    const res = fakeRes();
    await AppointmentController.cancelAppointment(patientReq({}, { appointmentId: '7' }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(state.depositPayment.deposit_status, 'paid');
    assert.strictEqual(res.body.data.deposit.outcome, 'refund_failed');
  });

  console.log(`${passed} passed, ${failures.length} failed`);
  for (const { label, error } of failures) {
    console.error(`✗ ${label}\n  ${error.stack}`);
  }
  process.exit(failures.length ? 1 : 0);
})();
