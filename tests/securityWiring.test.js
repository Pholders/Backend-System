// Profile > Security: two-step sign-in at login, Google-only accounts, and
// the unfreeze link. Models, email and sessions are fakes: no database,
// nothing sent.
//
// Run with: node tests/securityWiring.test.js
const assert = require('assert');
const bcrypt = require('bcrypt');
const { authenticator } = require('otplib');

const User = require('../models/User');
const OTP = require('../models/OTP');
const ActionToken = require('../models/ActionToken');
const AuditLog = require('../models/AuditLog');
const emailService = require('../services/emailService');
const db = require('../config/db');

const SECRET = authenticator.generateSecret();
const state = {};
async function reset() {
  state.user = {
    id: 42, email: 'jane@example.test', first_name: 'Jane', status: 'active',
    account_frozen: false, password_hash: await bcrypt.hash('Right#Pass1', 4),
    two_fa_enabled: false, two_fa_method: null, two_fa_secret: null,
  };
  state.tokens = [];
  state.emailed = [];
  state.otp = null;
  state.issued = 0;
  state.queries = [];
}

User.findByEmail = async () => ({ ...state.user });
User.findById = async () => ({ ...state.user });
AuditLog.logSecurityEvent = async () => {};
AuditLog.getFailedLoginAttempts = async () => 0;
emailService.sendOTP = async (to, code) => { state.emailed.push({ to, code }); };
emailService.sendAccountFreezeConfirmation = async (to, name, link) => { state.emailed.push({ to, link }); };
OTP.create = async () => { state.otp = '123456'; return { otp_code: '123456' }; };
OTP.verify = async (_id, code) => ({ valid: code === state.otp });
ActionToken.invalidateExisting = async () => 0;
ActionToken.create = async ({ userId, purpose, payload }) => {
  const row = { id: state.tokens.length + 1, user_id: userId, purpose, payload: { ...payload },
    token: `tok${state.tokens.length + 1}`, consumed: false };
  state.tokens.push(row);
  return row;
};
ActionToken.findValid = async (token, purpose) =>
  state.tokens.find((t) => t.token === token && t.purpose === purpose && !t.consumed) || null;
ActionToken.consume = async (id) => { state.tokens.find((t) => t.id === id).consumed = true; };
ActionToken.recordAttempt = async (id) => {
  const t = state.tokens.find((x) => x.id === id);
  t.payload.attempts = (t.payload.attempts || 0) + 1;
  return t.payload.attempts;
};

const UserController = require('../controllers/userController');
UserController.issuePatientLogin = async () => {
  state.issued += 1;
  return { tokens: { accessToken: 'access', refreshToken: 'refresh' } };
};
const LoginTwoFactor = require('../services/loginTwoFactor');

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {}, sent: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    type(t) { this.headers.type = t; return this; },
    send(body) { this.sent = body; return this; },
  };
}
const req = (body = {}, extra = {}) => ({
  body, headers: { 'user-agent': 'test' }, socket: {}, ip: '1.2.3.4', ...extra,
});

let passed = 0;
const failures = [];
async function it(label, fn) {
  await reset();
  try {
    await fn();
    passed++;
  } catch (error) {
    failures.push({ label, error });
  }
}

(async () => {
  // ── Login ───────────────────────────────────────────────────────────────
  await it('two-step off: the password signs in, as before', async () => {
    const res = fakeRes();
    await UserController.login(req({ email: 'jane@example.test', password: 'Right#Pass1' }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(state.issued, 1);
    assert.ok(res.body.data.tokens);
  });

  await it('two-step by email: no tokens, a code is emailed', async () => {
    state.user.two_fa_enabled = true;
    state.user.two_fa_method = 'email';
    const res = fakeRes();
    await UserController.login(req({ email: 'jane@example.test', password: 'Right#Pass1' }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(state.issued, 0);
    assert.strictEqual(res.body.data.requires_2fa, true);
    assert.strictEqual(res.body.data.method, 'email');
    assert.strictEqual(res.body.data.sent_to, 'j•••@example.test');
    assert.ok(res.body.data.challenge_token);
    assert.strictEqual(res.body.data.tokens, undefined);
    assert.deepStrictEqual(state.emailed, [{ to: 'jane@example.test', code: '123456' }]);
  });

  await it('a wrong password never reaches the second step', async () => {
    state.user.two_fa_enabled = true;
    const res = fakeRes();
    await UserController.login(req({ email: 'jane@example.test', password: 'nope' }), res);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(state.tokens.length, 0);
  });

  await it('the right email code signs in, once', async () => {
    state.user.two_fa_enabled = true;
    state.user.two_fa_method = 'email';
    const login = fakeRes();
    await UserController.login(req({ email: 'jane@example.test', password: 'Right#Pass1' }), login);
    const token = login.body.data.challenge_token;

    const res = fakeRes();
    await UserController.loginTwoFactor(req({ challenge_token: token, code: '123 456' }), res);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(state.issued, 1);

    const again = fakeRes();
    await UserController.loginTwoFactor(req({ challenge_token: token, code: '123456' }), again);
    assert.strictEqual(again.statusCode, 400);
    assert.strictEqual(again.body.code, 'TWO_FA_EXPIRED');
  });

  await it('authenticator codes', async () => {
    state.user.two_fa_enabled = true;
    state.user.two_fa_method = 'authenticator';
    state.user.two_fa_secret = SECRET;
    const challenge = await LoginTwoFactor.start(req(), state.user);
    assert.strictEqual(challenge.method, 'authenticator');
    assert.strictEqual(state.emailed.length, 0);

    const wrong = await LoginTwoFactor.verify(challenge.challenge_token, '000000');
    assert.strictEqual(wrong.reason, 'invalid');
    const right = await LoginTwoFactor.verify(challenge.challenge_token, authenticator.generate(SECRET));
    assert.strictEqual(right.ok, true);
  });

  await it('five wrong codes end the sign-in', async () => {
    state.user.two_fa_method = 'email';
    const challenge = await LoginTwoFactor.start(req(), state.user);
    for (let i = 1; i < LoginTwoFactor.MAX_ATTEMPTS; i++) {
      assert.strictEqual((await LoginTwoFactor.verify(challenge.challenge_token, '999999')).reason, 'invalid');
    }
    assert.strictEqual((await LoginTwoFactor.verify(challenge.challenge_token, '999999')).reason, 'too_many');
    // Even the right code is refused now
    assert.strictEqual((await LoginTwoFactor.verify(challenge.challenge_token, '123456')).reason, 'expired');
  });

  await it('a frozen account cannot finish signing in', async () => {
    state.user.two_fa_method = 'email';
    const challenge = await LoginTwoFactor.start(req(), state.user);
    state.user.account_frozen = true;
    assert.strictEqual((await LoginTwoFactor.verify(challenge.challenge_token, '123456')).reason, 'blocked');
  });

  await it('resend: email only', async () => {
    state.user.two_fa_method = 'email';
    const email = await LoginTwoFactor.start(req(), state.user);
    state.emailed.length = 0;
    const res = fakeRes();
    await UserController.resendLoginTwoFactor(req({ challenge_token: email.challenge_token }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(state.emailed.length, 1);

    state.user.two_fa_method = 'authenticator';
    const app = await LoginTwoFactor.start(req(), state.user);
    const appRes = fakeRes();
    await UserController.resendLoginTwoFactor(req({ challenge_token: app.challenge_token }), appRes);
    assert.strictEqual(appRes.statusCode, 400);
  });

  // ── Google-only accounts ────────────────────────────────────────────────
  const Security = require('../controllers/profileSecurityController');
  const authed = (body) => ({ ...req(body), user: { id: 42, email: 'jane@example.test' } });
  const saveQuery = db.query;

  await it('getSecurity says whether there is a password', async () => {
    // The controller destructures query at load; answer through the pool.
    db.pool.query = async () => ({ rows: [{ two_fa_enabled: false, has_password: false }] });
    const res = fakeRes();
    await Security.getSecurity(authed(), res);
    assert.strictEqual(res.body.security.has_password, false);
  });

  await it('a Google-only account: no password to change, no two-step', async () => {
    state.user.password_hash = null;
    const pw = fakeRes();
    await Security.updatePassword(authed({
      current_password: 'x', new_password: 'New#Pass12', confirm_password: 'New#Pass12' }), pw);
    assert.strictEqual(pw.statusCode, 400);
    assert.strictEqual(pw.body.code, 'GOOGLE_ACCOUNT');

    const twoFa = fakeRes();
    await Security.updateTwoFA(authed({ enabled: true, method: 'email' }), twoFa);
    assert.strictEqual(twoFa.statusCode, 400);
    assert.strictEqual(twoFa.body.code, 'GOOGLE_ACCOUNT');

    const off = fakeRes();
    await Security.updateTwoFA(authed({ enabled: false, current_password: 'x' }), off);
    assert.strictEqual(off.statusCode, 401); // not a crash
  });
  db.query = saveQuery;

  // ── Unfreeze ────────────────────────────────────────────────────────────
  const Protection = require('../controllers/accountProtectionController');

  await it('the unfreeze email links to the API, and the link shows a page', async () => {
    db.pool.query = async () => ({ rows: [] });
    process.env.BACKEND_URL = 'https://api.example.test/';
    const freeze = fakeRes();
    await Protection.freezeAccount(authed(), freeze);
    delete process.env.BACKEND_URL;
    const link = state.emailed[0].link;
    assert.ok(link.startsWith('https://api.example.test/api/profile/security/unfreeze?token='), link);

    const token = new URL(link).searchParams.get('token');
    const page = fakeRes();
    await Protection.unfreezeAccount({ ...req(), query: { token }, headers: { accept: 'text/html' } }, page);
    assert.strictEqual(page.statusCode, 200);
    assert.strictEqual(page.headers.type, 'html');
    assert.ok(page.sent.includes('Your account is unfrozen'));

    const used = fakeRes();
    await Protection.unfreezeAccount({ ...req(), query: { token }, headers: { accept: 'text/html' } }, used);
    assert.strictEqual(used.statusCode, 400);
    assert.ok(used.sent.includes('expired'));
  });

  console.log(`${passed} passed, ${failures.length} failed`);
  for (const { label, error } of failures) {
    console.error(`✗ ${label}\n  ${error.stack}`);
  }
  process.exit(failures.length ? 1 : 0);
})();
