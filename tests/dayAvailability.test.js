// The slots a patient sees for a day must be the doctor's own hours for that
// weekday. getDayAvailability listed the 09:00-17:00 default grid for every
// doctor and only marked which of those were free, so hours outside it never
// showed: a doctor open 08:00-17:00 lost 08:00 and 08:30, and one who set
// Monday to the evening showed no Monday slots at all. Found in the
// 2026-12-07 demo as "Monday's slots don't reflect on the patient app".
// The database is stubbed.
//
// Run with: node tests/dayAvailability.test.js
const assert = require('assert');
const db = require('../config/db');

// 14-17 Dec 2026 are Monday to Thursday.
const doctor = {
  id: 17,
  status: 'active',
  opens_at: '09:00',
  closes_at: '17:00',
  availability: {
    monday: ['19:00-20:00'],
    tuesday: ['08:00-12:00'],
    wednesday: [],
  },
};
let booked = [];

db.query = async (sql, params) => {
  if (/FROM doctors WHERE id/.test(sql)) return { rows: [doctor], rowCount: 1 };
  if (/SELECT time_slot FROM appointments/.test(sql)) {
    const [, date, period] = params;
    const rows = booked
      .filter((b) => b.date === date && b.period === period)
      .map((b) => ({ time_slot: b.slot }));
    return { rows, rowCount: rows.length };
  }
  return { rows: [], rowCount: 0 };
};

const Appointment = require('../models/Appointment');

const tests = [];
const it = (label, fn) => tests.push({ label, fn });

const offered = (day) =>
  Object.fromEntries(
    Object.entries(day).map(([period, v]) => [
      period,
      v.slots.filter((s) => s.available).map((s) => s.time),
    ]),
  );

it("a weekday set to the evening offers those evening slots", async () => {
  booked = [];
  const day = await Appointment.getDayAvailability(17, '2026-12-14');
  assert.deepStrictEqual(offered(day), {
    morning: [],
    afternoon: [],
    evening: [],
    night: ['19:00', '19:30'],
  });
  assert.strictEqual(day.night.totalSlots, 2);
  assert.strictEqual(day.night.bookedSlots, 0);
  assert.strictEqual(day.morning.isFullyBooked, true);
});

it('hours before 09:00 are offered', async () => {
  booked = [];
  const day = await Appointment.getDayAvailability(17, '2026-12-15');
  assert.deepStrictEqual(day.morning.slots.map((s) => s.time), [
    '08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
  ]);
  assert.deepStrictEqual(offered(day).afternoon, []);
});

it('a booked slot is listed but not offered, and counted as booked', async () => {
  booked = [{ date: '2026-12-15', period: 'morning', slot: '08:30' }];
  const day = await Appointment.getDayAvailability(17, '2026-12-15');
  assert.ok(day.morning.slots.some((s) => s.time === '08:30' && !s.available));
  assert.strictEqual(day.morning.totalSlots, 8);
  assert.strictEqual(day.morning.availableSlots, 7);
  assert.strictEqual(day.morning.bookedSlots, 1);
});

it('a day the doctor closed offers nothing', async () => {
  booked = [];
  const day = await Appointment.getDayAvailability(17, '2026-12-16');
  for (const period of Object.values(day)) {
    assert.strictEqual(period.totalSlots, 0);
    assert.strictEqual(period.bookedSlots, 0);
  }
});

it('a day with no saved hours falls back to opens_at-closes_at', async () => {
  booked = [];
  const day = await Appointment.getDayAvailability(17, '2026-12-17');
  assert.strictEqual(offered(day).morning[0], '09:00');
  assert.strictEqual(offered(day).evening.slice(-1)[0], '16:30');
});

(async () => {
  let passed = 0;
  const failures = [];
  for (const { label, fn } of tests) {
    try {
      await fn();
      passed++;
      console.log(`  ok  ${label}`);
    } catch (e) {
      failures.push(label);
      console.log(`  FAIL ${label}\n       ${e.message.split('\n').join('\n       ')}`);
    }
  }
  console.log(`\n${passed}/${tests.length} passed`);
  process.exit(failures.length ? 1 : 0);
})();
