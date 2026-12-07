const { query } = require('../config/db');

/**
 * DoctorPushToken Model
 * The browsers a doctor has switched notifications on in: one FCM token per
 * browser. Each doctor notification is pushed to all of them, so a doctor
 * sees it outside the portal while the browser is open and online.
 *
 * Kept apart from device_tokens, whose rows belong to patients' phones.
 */

/** FCM tokens are long but bounded; this keeps junk out. */
const MAX_TOKEN_LENGTH = 4096;

class DoctorPushToken {
  static get MAX_TOKEN_LENGTH() {
    return MAX_TOKEN_LENGTH;
  }

  static async createTable() {
    await query(`
      CREATE TABLE IF NOT EXISTS doctor_push_tokens (
        id SERIAL PRIMARY KEY,
        doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_doctor_push_tokens_doctor
        ON doctor_push_tokens(doctor_id);
    `);
    console.log('✅ doctor_push_tokens table ready');
  }

  /**
   * Adds this browser for the doctor, or refreshes it. A browser that was
   * someone else's (a shared computer) moves to whoever registered it last.
   */
  static async register(doctor_id, token) {
    const result = await query(
      `INSERT INTO doctor_push_tokens (doctor_id, token)
       VALUES ($1, $2)
       ON CONFLICT (token) DO UPDATE
         SET doctor_id = EXCLUDED.doctor_id,
             last_seen_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [doctor_id, token]
    );
    return result.rows[0];
  }

  /** Removes this browser, only if it is this doctor's. */
  static async remove(doctor_id, token) {
    const result = await query(
      'DELETE FROM doctor_push_tokens WHERE doctor_id = $1 AND token = $2',
      [doctor_id, token]
    );
    return result.rowCount > 0;
  }

  /** Drops a token FCM says is no longer valid, whoever it belonged to. */
  static async removeInvalid(token) {
    await query('DELETE FROM doctor_push_tokens WHERE token = $1', [token]);
  }

  static async tokensForDoctor(doctor_id) {
    const result = await query(
      'SELECT token FROM doctor_push_tokens WHERE doctor_id = $1 ORDER BY last_seen_at DESC',
      [doctor_id]
    );
    return result.rows.map((r) => r.token);
  }
}

module.exports = DoctorPushToken;
