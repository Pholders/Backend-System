// Profile > Linked Services: the doctors who can see the record, and
// removing a medical aid. The database is a fake answering by SQL text.
//
// Run with: node tests/linkedServices.test.js
const assert = require('assert');
const db = require('../config/db');
const AuditLog = require('../models/AuditLog');
const storage = require('../services/storage');

const state = {};
function reset() {
  state.sql = [];
  state.booked = new Set(); // doctor ids with a booking that stands
  state.grants = new Map(); // doctor id -> { revoked }
  state.careRows = [];
  state.requests = [];
  state.scheme = null;
  state.removedFiles = [];
}

AuditLog.logSecurityEvent = async () => {};
storage.remove = async (key) => { state.removedFiles.push(key); };

db.pool.query = async (sql, params = []) => {
  state.sql.push(sql);
  if (sql.includes('WITH booked AS')) return { rows: state.careRows };
  if (sql.includes('FROM phr_access_requests')) return { rows: state.requests };
  if (sql.includes('UPDATE phr_access')) {
    const grant = state.grants.get(params[1]);
    if (!grant) return { rows: [] };
    grant.revoked = true;
    return { rows: [{ doctor_id: params[1] }] };
  }
  if (sql.includes('FROM appointments')) {
    return { rows: state.booked.has(params[1]) ? [{ '?column?': 1 }] : [] };
  }
  if (sql.includes('SELECT * FROM doctors WHERE id')) {
    return { rows: params[0] === 7 ? [{ id: 7, first_name: 'Ama', last_name: 'Dlamini', status: 'active' }] : [] };
  }
  if (sql.includes('INSERT INTO phr_access')) {
    state.grants.set(params[1], { revoked: false });
    return { rows: [{ granted_at: '2026-12-08T10:00:00Z' }] };
  }
  if (sql.includes('DELETE FROM medical_aid_schemes')) {
    const row = state.scheme;
    state.scheme = null;
    return { rows: row ? [row] : [] };
  }
  throw new Error(`Unexpected SQL: ${sql.slice(0, 80)}`);
};

const Linked = require('../controllers/linkedServicesController');
const MedicalAid = require('../controllers/medicalAidController');

function fakeRes() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
const req = (extra = {}) => ({
  user: { id: 42, email: 'jane@example.test' }, body: {}, params: {},
  headers: { 'user-agent': 'test' }, ip: '1.2.3.4', ...extra,
});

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

(async () => {
  await it('doctors: booked and granted, and pending requests', async () => {
    state.careRows = [
      { id: 7, first_name: 'Ama', last_name: 'Dlamini', booked: true, granted: false,
        last_visit: '2026-11-02', next_visit: '2026-12-20', last_viewed_at: '2026-11-02T09:00:00Z' },
      { id: 9, first_name: 'Ben', last_name: 'Khumalo', booked: false, granted: true,
        granted_at: '2026-10-01T08:00:00Z' },
    ];
    state.requests = [{ id: 3, doctor_id: 11, first_name: 'Cara', last_name: 'Naidoo',
      reason: 'Referral', requested_at: '2026-12-07T08:00:00Z' }];
    const res = fakeRes();
    await Linked.listConnectedDoctors(req(), res);
    assert.strictEqual(res.statusCode, 200);
    const [booked, granted] = res.body.doctors;
    assert.strictEqual(booked.full_name, 'Ama Dlamini');
    assert.strictEqual(booked.booked, true);
    assert.strictEqual(booked.can_remove, false);
    assert.strictEqual(booked.next_visit, '2026-12-20');
    assert.strictEqual(granted.can_remove, true);
    assert.strictEqual(res.body.requests[0].full_name, 'Cara Naidoo');
    // Never reads the old list that gave no access
    assert.ok(!state.sql.some((q) => q.includes('connected_doctors')));
  });

  await it('removing a doctor you gave access', async () => {
    state.grants.set(9, { revoked: false });
    const res = fakeRes();
    await Linked.unlinkDoctor(req({ params: { doctorId: '9' } }), res);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(state.grants.get(9).revoked, true);
  });

  await it('a booked doctor keeps access, and says why', async () => {
    state.booked.add(7);
    state.grants.set(7, { revoked: false });
    const res = fakeRes();
    await Linked.unlinkDoctor(req({ params: { doctorId: '7' } }), res);
    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(res.body.code, 'BOOKED');
    // The extra grant is gone all the same
    assert.strictEqual(state.grants.get(7).revoked, true);
  });

  await it('removing a doctor who cannot see the record: 404', async () => {
    const res = fakeRes();
    await Linked.unlinkDoctor(req({ params: { doctorId: '5' } }), res);
    assert.strictEqual(res.statusCode, 404);
    const bad = fakeRes();
    await Linked.unlinkDoctor(req({ params: { doctorId: 'abc' } }), bad);
    assert.strictEqual(bad.statusCode, 400);
  });

  await it('adding a doctor gives them access to the record', async () => {
    const res = fakeRes();
    await Linked.linkDoctor(req({ body: { doctor_id: 7 } }), res);
    assert.strictEqual(res.statusCode, 201, JSON.stringify(res.body));
    assert.strictEqual(state.grants.get(7).revoked, false);
    assert.ok(!state.sql.some((q) => q.includes('connected_doctors')));
  });

  await it('removing the medical aid deletes its card images', async () => {
    state.scheme = { card_front_path: 'medical-aid/f.jpg', card_back_path: null };
    const res = fakeRes();
    await MedicalAid.removeScheme(req(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(state.removedFiles, ['medical-aid/f.jpg']);

    const again = fakeRes();
    await MedicalAid.removeScheme(req(), again);
    assert.strictEqual(again.statusCode, 404);
  });

  console.log(`${passed} passed, ${failures.length} failed`);
  for (const { label, error } of failures) {
    console.error(`✗ ${label}\n  ${error.stack}`);
  }
  process.exit(failures.length ? 1 : 0);
})();
