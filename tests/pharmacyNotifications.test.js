// The pharmacy portal's Notifications page showed made-up rows: the server
// kept no inbox for a pharmacy. These pin down what a pharmacy is now told
// (a new order, a cancelled one), that a failed notification never breaks
// the order behind it, and that a pharmacy reaches only its own inbox. The
// database is stubbed: nothing here touches it.
//
// Run with: node tests/pharmacyNotifications.test.js
const assert = require('assert');
const db = require('../config/db');

// Every query is recorded and answered from `answer`, never sent.
const sent = [];
let answer = () => ({ rows: [], rowCount: 0 });
db.query = async (sql, params) => {
  sent.push({ sql, params });
  return answer(sql, params);
};

const PharmacyNotification = require('../models/PharmacyNotification');
const Order = require('../models/Order');
const pharmacyNotifications = require('../services/pharmacyNotifications');
const PharmacyNotificationController = require('../controllers/pharmacyNotificationController');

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

// Capture inbox writes instead of making them.
let created = [];
const realCreate = PharmacyNotification.create;
const capture = async (row) => { created.push(row); return { id: created.length, ...row }; };

// What Order.findByIdWithRelations returns.
const order = {
  id: 20,
  prescription_id: 48,
  pharmacy_id: 17,
  status: 'pending',
  payment_type: 'cash',
  prescription: {
    prescription_number: 'RX-48',
    items: [{ name: 'Amoxicillin' }, { name: 'Paracetamol' }],
  },
  patient: { name: 'Naledi Khumalo' },
};

// ── the wording ───────────────────────────────────────────────────────────
it('a new order says who sent which script, how they pay, and what to do', async () => {
  created = [];
  PharmacyNotification.create = capture;
  await pharmacyNotifications.orderPlaced(order);
  assert.strictEqual(created.length, 1);
  const [n] = created;
  assert.strictEqual(n.pharmacy_id, 17);
  assert.strictEqual(n.type, 'order');
  assert.strictEqual(n.title, 'New order to review');
  assert.strictEqual(
    n.body,
    'Naledi Khumalo sent RX-48 (2 medicines) and will pay cash. Accept or decline it on Orders.'
  );
  assert.deepStrictEqual(n.data, { orderId: 20, prescriptionId: 48, status: 'pending' });
});

it('a medical aid order says so', async () => {
  created = [];
  PharmacyNotification.create = capture;
  await pharmacyNotifications.orderPlaced({ ...order, payment_type: 'medical_aid' });
  assert.match(created[0].body, /is claiming from medical aid/);
});

it('an order given by id is looked up first', async () => {
  created = [];
  PharmacyNotification.create = capture;
  Order.findByIdWithRelations = async (id) => (id === 20 ? order : null);
  await pharmacyNotifications.orderPlaced(20);
  assert.strictEqual(created[0].pharmacy_id, 17);
  // A bare order row (from the state machine) is looked up too.
  created = [];
  await pharmacyNotifications.orderCancelled({ id: 20, pharmacy_id: 17, status: 'cancelled' });
  assert.match(created[0].body, /Naledi Khumalo cancelled order #20 \(RX-48\)/);
});

it('a patient cancelling says who, which order, and why', async () => {
  created = [];
  PharmacyNotification.create = capture;
  await pharmacyNotifications.orderCancelled(order, { actorType: 'patient', notes: 'Found it cheaper' });
  const [n] = created;
  assert.strictEqual(n.title, 'Order cancelled');
  assert.strictEqual(
    n.body,
    'Naledi Khumalo cancelled order #20 (RX-48). Reason: Found it cheaper. There is nothing more to prepare for it.'
  );
  assert.deepStrictEqual(n.data, { orderId: 20, prescriptionId: 48, status: 'cancelled' });
});

it('an admin cancelling says it was an administrator', async () => {
  created = [];
  PharmacyNotification.create = capture;
  await pharmacyNotifications.orderCancelled(order, { actorType: 'admin', notes: 'Pharmacy closed' });
  assert.match(created[0].body, /^An administrator cancelled order #20 \(RX-48\) for Naledi Khumalo\./);
});

// ── never in the way ──────────────────────────────────────────────────────
it('a failed write is swallowed, so the order still goes through', async () => {
  PharmacyNotification.create = async () => { throw new Error('db down'); };
  const result = await pharmacyNotifications.orderPlaced(order);
  assert.strictEqual(result, null);
});

it('an order that cannot be found sends nothing', async () => {
  created = [];
  PharmacyNotification.create = capture;
  Order.findByIdWithRelations = async () => null;
  assert.strictEqual(await pharmacyNotifications.orderPlaced(999), null);
  assert.strictEqual(created.length, 0);
});

// ── the table ─────────────────────────────────────────────────────────────
it('only known types are stored', async () => {
  PharmacyNotification.create = realCreate;
  await assert.rejects(
    PharmacyNotification.create({ pharmacy_id: 17, type: 'gossip', title: 't', body: 'b' }),
    /Invalid pharmacy notification type/
  );
});

// ── a pharmacy reaches only its own inbox ─────────────────────────────────
it('every inbox query is scoped to the signed-in pharmacy', async () => {
  sent.length = 0;
  answer = (sql) => (/COUNT/.test(sql) ? { rows: [{ count: 0 }] } : { rows: [], rowCount: 0 });
  await PharmacyNotification.listForPharmacy(17);
  await PharmacyNotification.unreadCount(17);
  await PharmacyNotification.setRead(5, 17, true);
  await PharmacyNotification.markAllRead(17);
  await PharmacyNotification.remove(5, 17);
  for (const { sql, params } of sent) {
    assert.match(sql, /pharmacy_id = \$\d/, sql);
    assert.ok(params.includes(17), `${sql} not scoped to pharmacy 17`);
  }
  answer = () => ({ rows: [], rowCount: 0 });
});

it('the list caps the page size and returns the unread count', async () => {
  sent.length = 0;
  answer = (sql) => (/COUNT/.test(sql) ? { rows: [{ count: 3 }] } : { rows: [{ id: 1 }] });
  const res = fakeRes();
  await PharmacyNotificationController.list({ user: { id: 17 }, query: { limit: '999' } }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.data, { notifications: [{ id: 1 }], unreadCount: 3 });
  const list = sent.find((q) => /SELECT \*/.test(q.sql));
  assert.deepStrictEqual(list.params, [17, 200, 0]);
  answer = () => ({ rows: [], rowCount: 0 });
});

it("someone else's notification is a 404", async () => {
  const res = fakeRes();
  await PharmacyNotificationController.setRead({ user: { id: 99 }, params: { id: '5' }, body: {} }, res);
  assert.strictEqual(res.statusCode, 404);
  const del = fakeRes();
  await PharmacyNotificationController.remove({ user: { id: 99 }, params: { id: '5' } }, del);
  assert.strictEqual(del.statusCode, 404);
});

it('read: false marks it unread again', async () => {
  sent.length = 0;
  answer = () => ({ rows: [{ id: 5, is_read: false }], rowCount: 1 });
  const res = fakeRes();
  await PharmacyNotificationController.setRead(
    { user: { id: 17 }, params: { id: '5' }, body: { read: false } }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(sent[0].params, [5, 17, false]);
  answer = () => ({ rows: [], rowCount: 0 });
});

it('a malformed id is a 400', async () => {
  const res = fakeRes();
  await PharmacyNotificationController.setRead({ user: { id: 17 }, params: { id: 'abc' }, body: {} }, res);
  assert.strictEqual(res.statusCode, 400);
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
