/**
 * Firebase Auth Service - checks Firebase ID tokens from the mobile app's
 * "Continue with Google" button.
 *
 * Checking an ID token needs only the Firebase project ID: firebase-admin
 * fetches Google's public signing keys itself, so no service-account key is
 * needed for this.
 *
 * Required environment variable (set in .env):
 *   FIREBASE_PROJECT_ID   e.g. pholders-55212
 *
 * Uses its own named firebase-admin app, so it doesn't clash with the push
 * service's default app (which may use a different project or credentials).
 */

const APP_NAME = 'patient-auth';

let auth = null;

class FirebaseNotConfiguredError extends Error {
  constructor() {
    super('Firebase sign-in is not configured. Set FIREBASE_PROJECT_ID in .env.');
    this.name = 'FirebaseNotConfiguredError';
  }
}

function getAuth() {
  if (auth) return auth;

  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new FirebaseNotConfiguredError();

  // eslint-disable-next-line global-require
  const admin = require('firebase-admin');
  const existing = admin.apps.find((app) => app && app.name === APP_NAME);
  const app = existing || admin.initializeApp({ projectId }, APP_NAME);
  auth = app.auth();
  return auth;
}

/**
 * Verifies a Firebase ID token and returns its decoded claims.
 * Rejects tokens that are expired, malformed, wrongly signed or from
 * another Firebase project. (Checking for revoked tokens would need a
 * service-account key; ID tokens only live an hour and are swapped
 * straight away for the app's own tokens, so that check isn't needed.)
 *
 * @param {string} idToken
 * @returns {Promise<import('firebase-admin').auth.DecodedIdToken>}
 */
async function verifyIdToken(idToken) {
  return getAuth().verifyIdToken(idToken);
}

module.exports = { verifyIdToken, FirebaseNotConfiguredError };
