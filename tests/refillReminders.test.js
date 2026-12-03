// Refill reminders: the message text, what is sent for each claimed
// medication, and that a failed send is released for the next run.
// The database and the sender are fakes. No database.
//
// Run with: node tests/refillReminders.test.js
const assert = require('assert');
const { refillReminderMessage, runRefillReminders } = require('../jobs/refillReminders');

let passed = 0;
const failures = [];

async function it(label, fn) {
  try {
    await fn();
    passed++;
  } catch (error) {
    failures.push({ label, error });
  }
}

function fakeDb(rows) {
  const queries = [];
  return {
    queries,
    async query(text, params) {
      queries.push({ text, params });
      return { rows: queries.length === 1 ? rows : [] };
    },
  };
}

(async () => {
  await it('refills left, due tomorrow', () => {
    const m = refillReminderMessage({ name: 'Metformin', refills_remaining: 2, due_today: false });
    assert.strictEqual(m.title, 'Refill due');
    assert.strictEqual(m.body, 'Your refill of Metformin is due tomorrow. You have 2 refills left.');
  });

  await it('one refill left, due today', () => {
    const m = refillReminderMessage({ name: 'Metformin', refills_remaining: 1, due_today: true });
    assert.strictEqual(m.body, 'Your refill of Metformin is due today. You have 1 refill left.');
  });

  await it('no refills left asks for a new prescription', () => {
    const m = refillReminderMessage({ name: 'Metformin', refills_remaining: 0, due_today: false });
    assert.strictEqual(m.title, 'Medication running out');
    assert.match(m.body, /no refills left/);
  });

  await it('sends a refill-gated medication notification per claimed row', async () => {
    const db = fakeDb([
      { id: 'med_1', patient_id: 7, name: 'Metformin', refills_remaining: 2, due_today: false },
    ]);
    const sent = [];
    const result = await runRefillReminders(db, async (args) => {
      sent.push(args);
      return { delivered: true };
    }, { fromHour: 9 });
    assert.deepStrictEqual(result, { claimed: 1, sent: 1, failed: 0 });
    assert.strictEqual(sent[0].patientId, 7);
    assert.strictEqual(sent[0].type, 'medication');
    assert.strictEqual(sent[0].subType, 'refill');
    assert.deepStrictEqual(sent[0].data, { action: 'view_medication', medicationId: 'med_1' });
    assert.deepStrictEqual(db.queries[0].params, ['Africa/Johannesburg', ['active', 'critical'], 9]);
  });

  await it('a preference-disabled patient is not counted as sent', async () => {
    const db = fakeDb([{ id: 'med_1', patient_id: 7, name: 'X', refills_remaining: 1, due_today: true }]);
    const result = await runRefillReminders(db, async () => ({ delivered: false }), {});
    assert.deepStrictEqual(result, { claimed: 1, sent: 0, failed: 0 });
    assert.strictEqual(db.queries.length, 1);
  });

  await it('a failed send releases the claim for a retry', async () => {
    const db = fakeDb([{ id: 'med_9', patient_id: 7, name: 'X', refills_remaining: 1, due_today: true }]);
    const result = await runRefillReminders(db, async () => { throw new Error('boom'); }, {});
    assert.deepStrictEqual(result, { claimed: 1, sent: 0, failed: 1 });
    assert.match(db.queries[1].text, /SET refill_reminded_for = NULL/);
    assert.deepStrictEqual(db.queries[1].params, ['med_9']);
  });

  if (failures.length) {
    for (const { label, error } of failures) console.error(`✗ ${label}\n  ${error.message}`);
    console.error(`${passed} passed, ${failures.length} failed`);
    process.exit(1);
  }
  console.log(`✓ ${passed} passed`);
  process.exit(0);
})();
