const { authenticator } = require('otplib');
const User = require('../models/User');
const OTP = require('../models/OTP');
const ActionToken = require('../models/ActionToken');
const emailService = require('./emailService');

/**
 * The second step of a password sign-in for a patient with two-step
 * sign-in on (patients.two_fa_enabled, set up in Profile > Security).
 *
 *   1. POST /users/login checks the password, then calls start(): no tokens
 *      yet, a challenge instead ({ requires_2fa, method, challenge_token }).
 *      For 'email' a 6-digit code is emailed; for 'authenticator' the
 *      patient reads it from their authenticator app.
 *   2. POST /users/login/2fa { challenge_token, code } calls verify(); only a
 *      right code signs them in.
 *
 * A challenge lasts 10 minutes and allows 5 wrong codes, then the patient
 * starts again from their password. Google sign-in has no password and is
 * protected by Google, so it has no second step here.
 */
const PURPOSE = 'login_2fa';
const CHALLENGE_MINUTES = 10;
const MAX_ATTEMPTS = 5;

authenticator.options = { window: 1 };

/** "j•••@gmail.com", to say where the code went. */
function maskEmail(email) {
  const [name, domain] = String(email || '').split('@');
  if (!name || !domain) return '';
  return `${name[0]}${'•'.repeat(Math.max(2, Math.min(name.length - 1, 5)))}@${domain}`;
}

async function sendEmailCode(user) {
  const otp = await OTP.create(user.id, 'login', 'patient', CHALLENGE_MINUTES);
  await emailService.sendOTP(user.email, otp.otp_code, user.first_name);
}

/** After a right password: the challenge to answer instead of tokens. */
async function start(req, user) {
  const method = user.two_fa_method === 'authenticator' ? 'authenticator' : 'email';
  await ActionToken.invalidateExisting(user.id, PURPOSE);
  const { token } = await ActionToken.create({
    userId: user.id,
    purpose: PURPOSE,
    payload: { method, attempts: 0 },
    expiresInMinutes: CHALLENGE_MINUTES,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });
  if (method === 'email') {
    try {
      await sendEmailCode(user);
    } catch (error) {
      // The patient can ask for another; the challenge stands.
      console.error('Sign-in code email failed:', error.message);
    }
  }
  return {
    requires_2fa: true,
    method,
    challenge_token: token,
    sent_to: method === 'email' ? maskEmail(user.email) : null,
    expires_in_minutes: CHALLENGE_MINUTES,
  };
}

/**
 * Checks a code against a challenge.
 * @returns {Promise<{ ok: true, user } | { ok: false, reason: 'expired'|'invalid'|'too_many'|'blocked', message }>}
 */
async function verify(challengeToken, code) {
  const challenge = challengeToken
    ? await ActionToken.findValid(String(challengeToken), PURPOSE)
    : null;
  if (!challenge) {
    return {
      ok: false,
      reason: 'expired',
      message: 'This sign-in has expired. Please sign in with your password again.',
    };
  }

  const user = await User.findById(challenge.user_id);
  if (!user || user.status !== 'active' || user.account_frozen === true) {
    await ActionToken.consume(challenge.id);
    return { ok: false, reason: 'blocked', message: 'This account cannot sign in right now.' };
  }

  const clean = String(code || '').replace(/\s+/g, '');
  const method = challenge.payload?.method;
  let valid = false;
  if (/^\d{6}$/.test(clean)) {
    if (method === 'authenticator') {
      valid = !!user.two_fa_secret
        && authenticator.verify({ token: clean, secret: user.two_fa_secret });
    } else {
      valid = !!(await OTP.verify(user.id, clean, 'login', 'patient'))?.valid;
    }
  }

  if (!valid) {
    const attempts = await ActionToken.recordAttempt(challenge.id);
    if (attempts >= MAX_ATTEMPTS) {
      await ActionToken.consume(challenge.id);
      return {
        ok: false,
        reason: 'too_many',
        message: 'Too many wrong codes. Please sign in with your password again.',
      };
    }
    return { ok: false, reason: 'invalid', message: 'That code is not right. Please check it and try again.' };
  }

  await ActionToken.consume(challenge.id);
  return { ok: true, user };
}

/** Emails a new code for an email challenge. */
async function resend(challengeToken) {
  const challenge = challengeToken
    ? await ActionToken.findValid(String(challengeToken), PURPOSE)
    : null;
  if (!challenge) {
    return { ok: false, message: 'This sign-in has expired. Please sign in with your password again.' };
  }
  if (challenge.payload?.method !== 'email') {
    return { ok: false, message: 'Use the code from your authenticator app.' };
  }
  const user = await User.findById(challenge.user_id);
  if (!user) return { ok: false, message: 'This account cannot sign in right now.' };
  await sendEmailCode(user);
  return { ok: true, sent_to: maskEmail(user.email) };
}

module.exports = { start, verify, resend, maskEmail, MAX_ATTEMPTS };
