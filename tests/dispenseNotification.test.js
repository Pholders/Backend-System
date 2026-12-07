// The patient push when a pharmacy dispenses a claimed prescription
// (POST /api/prescriptions/:id/dispense -> PharmacyController.dispensePrescription).
// The prescription model and the senders are fakes. No database, no patient notified.
//
// Run with: node tests/dispenseNotification.test.js
const assert = require('assert');

const Prescription = require('../models/Prescription');
let dispenseResult = null;
Prescription.getById = async () => ({
  id: 48, claimed: true, claimed_by_pharmacy_id: '3', is_dispensed: false,
});
Prescription.dispensePrescription = async () => dispenseResult;

const doctorNotifications = require('../services/doctorNotifications');
doctorNotifications.prescriptionDispensed = () => {};

const sent = [];
let sendFails = false;
const notificationService = require('../services/notificationService');
notificationService.sendToPatient = async (args) => {
  sent.push(args);
  if (sendFails) throw new Error('push down');
  return { delivered: true };
};

const PharmacyController = require('../controllers/pharmacyController');

function fakeRes() {
  const res = { statusCode: null, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}
const req = () => ({
  user: { id: 3, pharmacy_name: 'Main Pharmacy', first_name: 'Sam', last_name: 'Lee' },
  params: { prescriptionId: '48' },
  body: {},
});

let passed = 0;
const failures = [];
async function it(label, fn) {
  sent.length = 0;
  sendFails = false;
  dispenseResult = {
    success: true,
    data: { id: 48, prescription_number: 'RX-048', patient_id: 29, dispensed_at: new Date(), medications: [] },
  };
  try {
    await fn();
    passed++;
  } catch (error) {
    failures.push({ label, error });
  }
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

(async () => {
  await it('dispensed: tells the patient', async () => {
    const res = fakeRes();
    await PharmacyController.dispensePrescription(req(), res);
    await settle();
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].patientId, 29);
    assert.strictEqual(sent[0].type, 'prescription');
    assert.strictEqual(sent[0].title, 'Your medication has been dispensed');
    assert.strictEqual(sent[0].body,
      'Main Pharmacy has dispensed prescription RX-048. Your medication schedule is now active.');
    assert.deepStrictEqual(sent[0].data,
      { action: 'view_prescription', prescriptionId: 48, pharmacyId: 3 });
  });

  await it('a failed push does not fail the dispense', async () => {
    sendFails = true;
    const res = fakeRes();
    await PharmacyController.dispensePrescription(req(), res);
    await settle();
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(sent.length, 1);
  });

  await it('a refused dispense notifies no one', async () => {
    dispenseResult = { success: false, message: 'nope' };
    const res = fakeRes();
    await PharmacyController.dispensePrescription(req(), res);
    await settle();
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(sent.length, 0);
  });

  for (const { label, error } of failures) console.error(`FAIL ${label}\n  ${error.message}`);
  console.log(`${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();
