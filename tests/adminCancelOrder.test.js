// PATCH /api/users/admin/orders/:orderId/cancel -> AdminRecordsController.cancelOrder,
// through the real order state machine. The order store, history, patient
// notifications, realtime events and audit log are fakes. No database.
//
// Run with: node tests/adminCancelOrder.test.js
const assert = require('assert');

// ---- fakes ----
let stored = null;
const Order = require('../models/Order');
Order.findById = async (id) => (stored && stored.id === id ? { ...stored } : null);
Order.updateFields = async (id, fields) => { Object.assign(stored, fields); return { ...stored }; };
Order._setStatus = async (id, status) => { stored.status = status; return { ...stored }; };

const historyRows = [];
const OrderStatusHistory = require('../models/OrderStatusHistory');
OrderStatusHistory.record = async (row) => { historyRows.push(row); return { id: historyRows.length, ...row }; };

const notified = [];
const orderNotifications = require('../services/orderNotifications');
orderNotifications.notifyStatusChange = async (args) => { notified.push(args); };

// The pharmacy's inbox would write to the database: record it instead.
const pharmacyTold = [];
const pharmacyNotifications = require('../services/pharmacyNotifications');
pharmacyNotifications.orderCancelled = async (order, opts) => { pharmacyTold.push({ order, ...opts }); };

const events = [];
const realtimeService = require('../services/realtimeService');
realtimeService.emitOrderEvent = (event, payload) => { events.push({ event, payload }); };

const audits = [];
const AuditLog = require('../models/AuditLog');
AuditLog.logSecurityEvent = async (req, userId, userType, email, eventType, status, message) => {
  audits.push({ userId, eventType, message });
};

const AdminRecords = require('../models/AdminRecords');
AdminRecords.getOrder = async (id) => ({ ...stored, id, status_history: historyRows });

const C = require('../controllers/adminRecordsController');
const { AUDIT_EVENT_TYPES } = require('../config/auditEventTypes');

// ---- harness ----
function fakeRes() {
  const res = { statusCode: null, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}
const req = (body, orderId = '20') => ({
  user: { id: 1, email: 'admin@example.test', role: 'admin' },
  params: { orderId },
  body,
  headers: {},
});
async function call(body, orderId) {
  const res = fakeRes();
  await C.cancelOrder(req(body, orderId), res);
  return res;
}

let passed = 0;
const failures = [];
async function it(label, fn) {
  stored = {
    id: 20, prescription_id: 48, patient_id: 29, pharmacy_id: 17,
    status: 'pending', payment_type: 'cash', cancellation_reason: null,
  };
  historyRows.length = 0;
  notified.length = 0;
  pharmacyTold.length = 0;
  events.length = 0;
  audits.length = 0;
  try {
    await fn();
    passed++;
  } catch (error) {
    failures.push({ label, error });
  }
}

(async () => {
  await it('cancels a pending order as an admin, with the reason', async () => {
    const res = await call({ reason: 'Prescription already dispensed at the counter' });

    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.data.status, 'cancelled');
    assert.strictEqual(stored.cancellation_reason, 'Prescription already dispensed at the counter');
    assert.deepStrictEqual(
      { from: historyRows[0].from_status, to: historyRows[0].to_status, by: historyRows[0].actor_type, id: historyRows[0].actor_id },
      { from: 'pending', to: 'cancelled', by: 'admin', id: 1 }
    );
    assert.strictEqual(historyRows[0].notes, 'Prescription already dispensed at the counter');
  });

  await it('tells the patient by default, and the pharmacy queue in real time', async () => {
    await call({ reason: 'Pharmacy closed' });

    assert.strictEqual(notified.length, 1);
    assert.strictEqual(notified[0].toStatus, 'cancelled');
    assert.strictEqual(events[0].event, 'order:cancelled');
  });

  await it("tells the pharmacy it was cancelled, by an admin, and why", async () => {
    await call({ reason: 'Pharmacy closed', notify_patient: false });

    assert.strictEqual(pharmacyTold.length, 1);
    assert.strictEqual(pharmacyTold[0].order.pharmacy_id, 17);
    assert.strictEqual(pharmacyTold[0].actorType, 'admin');
    assert.strictEqual(pharmacyTold[0].notes, 'Pharmacy closed');
  });

  await it('notify_patient: false skips the patient but not the history or the event', async () => {
    const res = await call({ reason: 'Clean-up', notify_patient: false });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(notified.length, 0, 'the patient must not be messaged');
    assert.strictEqual(historyRows.length, 1);
    assert.strictEqual(events.length, 1);
    assert.match(audits[0].message, /patient not notified/);
  });

  await it('is audit-logged under a type the audit_logs CHECK allows', async () => {
    await call({ reason: 'Stuck order' });

    assert.strictEqual(audits[0].eventType, 'order_cancelled_by_admin');
    assert.ok(AUDIT_EVENT_TYPES.includes('order_cancelled_by_admin'));
    assert.match(audits[0].message, /Order 20: pending -> cancelled/);
  });

  await it('can cancel an order the patient no longer can (ready)', async () => {
    stored.status = 'ready';
    const res = await call({ reason: 'Never collected' });

    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(stored.status, 'cancelled');
  });

  await it('requires a reason', async () => {
    for (const body of [{}, { reason: '' }, { reason: '   ' }, { reason: 42 }, undefined]) {
      const res = await call(body);
      assert.strictEqual(res.statusCode, 400, JSON.stringify(body));
    }
    assert.strictEqual(stored.status, 'pending');
  });

  await it('refuses a reason over 500 characters', async () => {
    const res = await call({ reason: 'x'.repeat(501) });
    assert.strictEqual(res.statusCode, 400);
  });

  await it('refuses a notify_patient that is not true or false', async () => {
    const res = await call({ reason: 'ok', notify_patient: 'maybe' });
    assert.strictEqual(res.statusCode, 400);
  });

  await it('404s an unknown order and a bad id', async () => {
    assert.strictEqual((await call({ reason: 'x' }, '999')).statusCode, 404);
    assert.strictEqual((await call({ reason: 'x' }, 'abc')).statusCode, 400);
  });

  await it('refuses a finished order and leaves it untouched', async () => {
    for (const status of ['picked_up', 'cancelled', 'rejected']) {
      stored.status = status;
      stored.cancellation_reason = null;
      const res = await call({ reason: 'Too late' });

      assert.strictEqual(res.statusCode, 409, status);
      assert.strictEqual(res.body.code, 'ORDER_CLOSED');
      assert.strictEqual(stored.cancellation_reason, null, `${status}: reason must not be written`);
    }
    assert.strictEqual(historyRows.length, 0);
    assert.strictEqual(notified.length, 0);
  });

  console.log(`${passed} passed, ${failures.length} failed`);
  for (const { label, error } of failures) {
    console.error(`\n✗ ${label}\n  ${error.message}`);
  }
  process.exit(failures.length ? 1 : 0);
})();
