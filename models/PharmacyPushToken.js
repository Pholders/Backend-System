const { query } = require('../config/db');

/**
 * PharmacyPushToken Model
 * The browsers and devices a pharmacy has switched notifications on in: one
 * FCM token each. Each pharmacy notification is pushed to all of them, so the
 * counter sees a new order or claim without keeping the portal open.
 *
 * Kept apart from device_tokens (patients' phones) and doctor_push_tokens.
 */

/** FCM tokens are long but bounded; this keeps junk out. */
const MAX_TOKEN_LENGTH = 4096;

class PharmacyPushToken {
  static get MAX_TOKEN_LENGTH() {
    return MAX_TOKEN_LENGTH;
  }

  static async createTable() {
    await query(`
      CREATE TABLE IF NOT EXISTS pharmacy_push_tokens (
        id SERIAL PRIMARY KEY,
        pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_pharmacy_push_tokens_pharmacy
        ON pharmacy_push_tokens(pharmacy_id);
    `);
    console.log('✅ pharmacy_push_tokens table ready');
  }

  /**
   * Adds this browser for the pharmacy, or refreshes it. A browser that was
   * another account's (a shared counter PC) moves to whoever registered it last.
   */
  static async register(pharmacy_id, token) {
    const result = await query(
      `INSERT INTO pharmacy_push_tokens (pharmacy_id, token)
       VALUES ($1, $2)
       ON CONFLICT (token) DO UPDATE
         SET pharmacy_id = EXCLUDED.pharmacy_id,
             last_seen_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [pharmacy_id, token]
    );
    return result.rows[0];
  }

  /** Removes this browser, only if it is this pharmacy's. */
  static async remove(pharmacy_id, token) {
    const result = await query(
      'DELETE FROM pharmacy_push_tokens WHERE pharmacy_id = $1 AND token = $2',
      [pharmacy_id, token]
    );
    return result.rowCount > 0;
  }

  /** Drops a token FCM says is no longer valid, whoever it belonged to. */
  static async removeInvalid(token) {
    await query('DELETE FROM pharmacy_push_tokens WHERE token = $1', [token]);
  }

  static async tokensForPharmacy(pharmacy_id) {
    const result = await query(
      'SELECT token FROM pharmacy_push_tokens WHERE pharmacy_id = $1 ORDER BY last_seen_at DESC',
      [pharmacy_id]
    );
    return result.rows.map((r) => r.token);
  }
}

module.exports = PharmacyPushToken;
