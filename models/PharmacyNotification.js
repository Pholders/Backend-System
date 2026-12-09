const { query } = require('../config/db');

/**
 * PharmacyNotification Model
 * The pharmacy's inbox, shown on the portal's Notifications page. Kept apart
 * from `notifications` (each row a patient's) and `doctor_notifications`, so
 * no inbox can leak into another.
 */

const VALID_TYPES = ['order', 'prescription_claim', 'compliance'];

class PharmacyNotification {
  static get VALID_TYPES() {
    return VALID_TYPES;
  }

  static async createTable() {
    await query(`
      CREATE TABLE IF NOT EXISTS pharmacy_notifications (
        id SERIAL PRIMARY KEY,
        pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
        type VARCHAR(32) NOT NULL,
        title VARCHAR(255) NOT NULL,
        body TEXT NOT NULL,
        data JSONB,
        is_read BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        read_at TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_pharmacy_notifications_pharmacy_created
        ON pharmacy_notifications(pharmacy_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pharmacy_notifications_pharmacy_unread
        ON pharmacy_notifications(pharmacy_id) WHERE is_read = FALSE;

      -- Which kinds the pharmacy wants. Null, or a missing key, means yes.
      ALTER TABLE pharmacies ADD COLUMN IF NOT EXISTS notification_preferences JSONB;
    `);
    console.log('✅ pharmacy_notifications table ready');
  }

  static async create({ pharmacy_id, type, title, body, data = null }) {
    if (!VALID_TYPES.includes(type)) {
      throw new Error(`Invalid pharmacy notification type: ${type}`);
    }
    const result = await query(
      `INSERT INTO pharmacy_notifications (pharmacy_id, type, title, body, data)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [pharmacy_id, type, title, body, data]
    );
    return result.rows[0];
  }

  /** The pharmacy's choices, or {} when it never made any. */
  static async preferencesFor(pharmacy_id) {
    const result = await query(
      'SELECT notification_preferences FROM pharmacies WHERE id = $1',
      [pharmacy_id]
    );
    return result.rows[0]?.notification_preferences || {};
  }

  /**
   * Merges [changes] into the pharmacy's choices and returns all of them.
   * Validate [changes] first (pharmacyNotifications.preferencesProblem).
   */
  static async updatePreferences(pharmacy_id, changes) {
    const result = await query(
      `UPDATE pharmacies
       SET notification_preferences = COALESCE(notification_preferences, '{}'::jsonb) || $2::jsonb
       WHERE id = $1
       RETURNING notification_preferences`,
      [pharmacy_id, JSON.stringify(changes)]
    );
    return result.rows[0]?.notification_preferences || null;
  }

  /** Newest first. */
  static async listForPharmacy(pharmacy_id, { limit = 50, offset = 0, unreadOnly = false } = {}) {
    const result = await query(
      `SELECT * FROM pharmacy_notifications
       WHERE pharmacy_id = $1 ${unreadOnly ? 'AND is_read = FALSE' : ''}
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [pharmacy_id, limit, offset]
    );
    return result.rows;
  }

  static async unreadCount(pharmacy_id) {
    const result = await query(
      'SELECT COUNT(*)::int AS count FROM pharmacy_notifications WHERE pharmacy_id = $1 AND is_read = FALSE',
      [pharmacy_id]
    );
    return result.rows[0].count;
  }

  /** Read or unread, and only if it is this pharmacy's. */
  static async setRead(id, pharmacy_id, isRead = true) {
    const result = await query(
      `UPDATE pharmacy_notifications
       SET is_read = $3, read_at = CASE WHEN $3 THEN CURRENT_TIMESTAMP ELSE NULL END
       WHERE id = $1 AND pharmacy_id = $2
       RETURNING *`,
      [id, pharmacy_id, isRead]
    );
    return result.rows[0] || null;
  }

  static async markAllRead(pharmacy_id) {
    const result = await query(
      `UPDATE pharmacy_notifications
       SET is_read = TRUE, read_at = CURRENT_TIMESTAMP
       WHERE pharmacy_id = $1 AND is_read = FALSE`,
      [pharmacy_id]
    );
    return result.rowCount;
  }

  /** Only if it is this pharmacy's. */
  static async remove(id, pharmacy_id) {
    const result = await query(
      'DELETE FROM pharmacy_notifications WHERE id = $1 AND pharmacy_id = $2',
      [id, pharmacy_id]
    );
    return result.rowCount > 0;
  }
}

module.exports = PharmacyNotification;
