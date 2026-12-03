// The patient push when a pharmacy accepts or rejects a routed prescription
// claim (PharmacyRoutingService.recordClaimResponse). The database and the
// sender are fakes. No database, no patient notified.
//
// Run with: node tests/claimResponseNotification.test.js
const assert = require('assert');
const path = require('path');

// Fake db.query: answer by statement, record every call.
const calls = [];
let routingRow = null;
const db = require('../config/db');
db.query = async (text, params) => {
  calls.push({ text, params });
  if (/UPDATE claim_routing_history/.test(text)) return { rows: routingRow ? [routingRow] : [] };
  if (/FROM prescriptions p/.test(text)) {
    return { rows: [{ patient_id: 42, prescription_number: 'RX-001', pharmacy_name: 'Main Pharmacy' }] };
  }
  return { rows: [] }; // compliance: no active agreement
};

const sent = [];
const notificationService = require('../services/notificationService');
notificationService.sendToPatient = async (args) => {
  sent.push(args);
  return { delivered: true };
};

const Routing = require(path.join('..', 'services', 'pharmacyRoutingService'));

let passed = 0;
const failures = [];
async function it(label, fn) {
  calls.length = 0;
  sent.length = 0;
  try {
    await fn();
    passed++;
  } catch (error) {
    failures.push({ label, error });
  }
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

(async () => {
  await it('accepted: tells the patient the pharmacy took it', async () => {
    routingRow = { id: 5, prescription_id: 9, routed_to_pharmacy_id: 3, accepted: true,
      acceptance_reason: 'Claim accepted by pharmacy', response_time_seconds: 60 };
    await Routing.recordClaimResponse(5, true, 'Claim accepted by pharmacy');
    await settle();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].patientId, 42);
    assert.strictEqual(sent[0].type, 'prescription');
    assert.strictEqual(sent[0].title, 'Pharmacy accepted your prescription');
    assert.strictEqual(sent[0].body, 'Main Pharmacy accepted prescription RX-001 and will prepare your medication.');
    assert.deepStrictEqual(sent[0].data,
      { action: 'view_prescription', prescriptionId: 9, routingId: 5, accepted: true });
  });

  await it('rejected: gives the reason and the next step', async () => {
    routingRow = { id: 6, prescription_id: 9, routed_to_pharmacy_id: 3, accepted: false,
      acceptance_reason: 'Out of stock' };
    await Routing.recordClaimResponse(6, false, 'Out of stock');
    await settle();
    assert.strictEqual(sent[0].title, 'Pharmacy declined your prescription');
    assert.strictEqual(sent[0].body,
      "Main Pharmacy couldn't take prescription RX-001: Out of stock. You can send it to another pharmacy.");
  });

  await it('unknown routing ID: returns null, sends nothing, no crash', async () => {
    routingRow = null;
    const result = await Routing.recordClaimResponse(999, true, null);
    await settle();
    assert.strictEqual(result, null);
    assert.strictEqual(sent.length, 0);
  });

  await it('a failed push does not fail the response', async () => {
    routingRow = { id: 7, prescription_id: 9, routed_to_pharmacy_id: 3, accepted: false, acceptance_reason: null };
    const original = notificationService.sendToPatient;
    notificationService.sendToPatient = async () => { throw new Error('push down'); };
    const result = await Routing.recordClaimResponse(7, false, null);
    await settle();
    notificationService.sendToPatient = original;
    assert.strictEqual(result.id, 7);
  });

  await it('with pharmacyId: only that pharmacy, only an unanswered claim', async () => {
    routingRow = { id: 8, prescription_id: 9, routed_to_pharmacy_id: 3, accepted: true };
    await Routing.recordClaimResponse(8, true, 'ok', { pharmacyId: 3 });
    const update = calls.find((c) => /UPDATE claim_routing_history/.test(c.text));
    assert.match(update.text, /AND routed_to_pharmacy_id = \$4 AND accepted IS NULL/);
    assert.deepStrictEqual(update.params, [true, 'ok', 8, 3]);
  });

  await it('without pharmacyId: the update is not scoped', async () => {
    routingRow = { id: 8, prescription_id: 9, routed_to_pharmacy_id: 3, accepted: true };
    await Routing.recordClaimResponse(8, true, 'ok');
    const update = calls.find((c) => /UPDATE claim_routing_history/.test(c.text));
    assert.doesNotMatch(update.text, /routed_to_pharmacy_id =/);
    assert.deepStrictEqual(update.params, [true, 'ok', 8]);
  });

  await it('controller: another pharmacy gets 404 and nothing is sent', async () => {
    routingRow = null; // the scoped UPDATE matches no row
    const Controller = require('../controllers/pharmacyClaimRoutingController');
    let status = null;
    let body = null;
    const res = { status(code) { status = code; return this; }, json(b) { body = b; return this; } };
    await Controller.rejectClaim({ params: { routingId: '8' }, body: { reason: 'nope' }, user: { id: 99 } }, res);
    await settle();
    assert.strictEqual(status, 404);
    assert.strictEqual(body.message, 'Claim not found or already answered');
    assert.strictEqual(sent.length, 0);
    const update = calls.find((c) => /UPDATE claim_routing_history/.test(c.text));
    assert.deepStrictEqual(update.params, [false, 'nope', '8', 99]);
  });

  if (failures.length) {
    for (const { label, error } of failures) console.error(`✗ ${label}\n  ${error.message}`);
    console.error(`${passed} passed, ${failures.length} failed`);
    process.exit(1);
  }
  console.log(`✓ ${passed} passed`);
  process.exit(0);
})();
