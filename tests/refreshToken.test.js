// POST /api/users/refresh-token: a refresh must give a login that works,
// the same as password/Google login (issuePatientLogin), rotate the refresh
// token, end the old session, and apply the account gates.
// Models and issuePatientLogin are fakes. No database.
//
// Run with: node tests/refreshToken.test.js
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const assert = require('assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const RefreshToken = require('../models/RefreshToken');
const Session = require('../models/Session');
const User = require('../models/User');
const UserController = require('../controllers/userController');
const RefreshController = require('../controllers/refreshController');

let calls;
let tokenRow;
let userRow;
let sessionRow;
function reset() {
  calls = { revokedRefresh: [], revokedSessions: [], issued: [] };
  tokenRow = { id: 11, user_id: 7 };
  userRow = { id: 7, email: 'p@example.com', status: 'active', account_frozen: false, password_hash: 'x' };
  sessionRow = { id: 99 };
}
RefreshToken.findValidToken = async (t) => (t === 'good' ? tokenRow : null);
RefreshToken.revoke = async (id) => { calls.revokedRefresh.push(id); };
User.findById = async (id) => (userRow && id === userRow.id ? userRow : null);
Session.findByTokenHash = async () => sessionRow;
Session.revoke = async (id, reason) => { calls.revokedSessions.push({ id, reason }); };
UserController.issuePatientLogin = async (req, user) => {
  calls.issued.push(user);
  return {
    user,
    tokens: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 86400 },
    session: { id: 100, expiresAt: 'later' },
  };
};

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
const call = async (body, headers = {}) => {
  const res = fakeRes();
  await RefreshController.refreshToken({ body, headers }, res);
  return res;
};

let passed = 0;
const failures = [];
async function it(label, fn) {
  reset();
  try { await fn(); passed++; } catch (error) { failures.push({ label, error }); }
}

(async () => {
  await it('a valid refresh token gets a full login from issuePatientLogin', async () => {
    const res = await call({ refreshToken: 'good' });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.data, {
      accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 86400,
      session: { id: 100, expiresAt: 'later' },
    });
    assert.strictEqual(calls.issued[0].id, 7);
    assert.deepStrictEqual(calls.revokedRefresh, [11]); // rotated: works once
  });

  await it('ends the old session named by an expired access token', async () => {
    const old = jwt.sign({ id: 7, role: 'patient' }, process.env.JWT_SECRET, { expiresIn: -10 });
    let lookedUp = null;
    Session.findByTokenHash = async (hash) => { lookedUp = hash; return sessionRow; };
    await call({ refreshToken: 'good' }, { authorization: `Bearer ${old}` });
    assert.strictEqual(lookedUp, crypto.createHash('sha256').update(old).digest('hex'));
    assert.deepStrictEqual(calls.revokedSessions, [{ id: 99, reason: 'Token refreshed' }]);
  });

  await it("another patient's old token doesn't end anyone's session", async () => {
    const other = jwt.sign({ id: 8 }, process.env.JWT_SECRET);
    await call({ refreshToken: 'good' }, { authorization: `Bearer ${other}` });
    assert.deepStrictEqual(calls.revokedSessions, []);
  });

  await it('missing or unknown refresh token: 401, nothing issued', async () => {
    assert.strictEqual((await call({})).statusCode, 401);
    const res = await call({ refreshToken: 'bad' });
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(res.body.code, 'REFRESH_TOKEN_INVALID');
    assert.strictEqual(calls.issued.length, 0);
  });

  await it('inactive account: 403, frozen: 423, nothing issued', async () => {
    userRow.status = 'inactive';
    assert.strictEqual((await call({ refreshToken: 'good' })).statusCode, 403);
    userRow.status = 'active';
    userRow.account_frozen = true;
    assert.strictEqual((await call({ refreshToken: 'good' })).statusCode, 423);
    assert.strictEqual(calls.issued.length, 0);
  });

  if (failures.length) {
    for (const { label, error } of failures) console.error(`✗ ${label}\n  ${error.message}`);
    console.error(`${passed} passed, ${failures.length} failed`);
    process.exit(1);
  }
  console.log(`✓ ${passed} passed`);
  process.exit(0);
})();
