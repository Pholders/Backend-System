/**
 * NotificationService
 *
 * The single entry point for creating any patient notification.
 * Anything in the backend that wants to notify a patient MUST go through
 * `sendToPatient(...)`. Nothing outside this service should touch the
 * notifications table directly.
 *
 * Flow (in order):
 *   1. Check the patient's preferences for this notification type.
 *      If disabled, stop — do not insert, do not push.
 *   2. Insert the notification row (inbox record).
 *   3. Fan-out push to every registered device token for the patient.
 *      Invalid tokens reported by FCM are pruned.
 */

const Notification = require('../models/Notification');
const NotificationPreferences = require('../models/NotificationPreferences');
const DeviceToken = require('../models/DeviceToken');
const pushService = require('./pushService');
const quietHours = require('./quietHours');

/**
 * @param {object} args
 * @param {number} args.patientId
 * @param {'medication'|'prescription'|'appointment'|'message'} args.type
 * @param {string} args.title
 * @param {string} args.body
 * @param {string} [args.subType]  e.g. 'refill' to gate against refill_reminders
 * @param {object} [args.data]     optional structured data attached to the push
 * @param {boolean} [args.urgent]  push even during the patient's quiet hours
 * @returns {Promise<{ delivered: boolean, reason?: string, notification?: object, push?: object[] }>}
 */
async function sendToPatient({ patientId, type, title, body, subType = null, data = null, urgent = false }) {
  if (!patientId) throw new Error('patientId required');
  if (!Notification.VALID_TYPES.includes(type)) {
    throw new Error(`Invalid notification type: ${type}`);
  }
  if (!title || !body) throw new Error('title and body are required');

  // 1. Preferences gate.
  const column = NotificationPreferences.resolvePrefColumn(type, subType);
  const prefs = column ? await NotificationPreferences.get(patientId) : null;
  if (!prefs || !prefs[column]) {
    return { delivered: false, reason: 'preference_disabled' };
  }

  // 2. Persist inbox record.
  const notification = await Notification.create({
    patient_id: patientId,
    type,
    title,
    body,
    data,
  });

  // 3. An email copy for the types the patient chose (best-effort).
  if (Array.isArray(prefs.email_types) && prefs.email_types.includes(type)) {
    emailCopy(patientId, title, body)
      .catch((err) => console.error('Notification email failed (non-blocking):', err.message));
  }

  // 4. Push to devices (best-effort), unless it's the patient's quiet hours.
  const silenced = quietHours.shouldSilence(prefs, { type, subType, urgent });
  const tokens = silenced ? [] : await DeviceToken.listForPatient(patientId);
  let pushResults = [];
  if (tokens.length > 0) {
    pushResults = await pushService.sendToTokens(
      tokens.map((t) => t.token),
      {
        title,
        body,
        data: { notificationId: notification.id, type, ...(data || {}) },
      }
    );

    // Prune invalid tokens.
    await Promise.all(
      pushResults
        .filter((r) => r.invalidToken)
        .map((r) => DeviceToken.remove(r.token).catch(() => {}))
    );
  }

  return { delivered: true, notification, push: pushResults, silenced };
}

/** The notification as a plain email to the patient. */
async function emailCopy(patientId, title, body) {
  // Required here: these load the database and mail transport, which the
  // sender doesn't need otherwise.
  // eslint-disable-next-line global-require
  const User = require('../models/User');
  // eslint-disable-next-line global-require
  const emailService = require('./emailService');
  const patient = await User.findById(patientId);
  if (!patient || !patient.email) return;
  const escape = (value) => String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  await emailService.sendEmail({
    to: patient.email,
    subject: title,
    text: `${body}\n\nOpen the Pholders app for details.\n\nYou get these emails because you turned them on in App Settings.`,
    html: `<p>${escape(body)}</p><p>Open the Pholders app for details.</p>`
      + '<p style="color:#888;font-size:12px">You get these emails because you turned them on in App Settings.</p>',
  });
}

module.exports = {
  sendToPatient,
};
