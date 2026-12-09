/**
 * Pharmacy Notifications
 * What a pharmacy is told on the portal's Notifications page. Each function is
 * called fire-and-forget and never throws: a failed notification must not
 * undo an order, a cancellation, a claim routing or a compliance check.
 */

const PharmacyNotification = require('../models/PharmacyNotification');
const PharmacyPushToken = require('../models/PharmacyPushToken');
const Order = require('../models/Order');
const pushService = require('./pushService');

/**
 * The kinds a pharmacy can switch off in Notification Settings. Each event
 * names the one it belongs to; anything not switched off is sent.
 */
const PREFERENCE_KEYS = ['newOrders', 'orderCancellations', 'claimRequests', 'complianceAlerts'];

/** Null when [value] is a valid set of choices, else what is wrong with it. */
function preferencesProblem(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return 'notificationPreferences must be an object of on/off choices';
  }
  for (const [key, on] of Object.entries(value)) {
    if (!PREFERENCE_KEYS.includes(key)) {
      return `Unknown notification choice: ${key}. Allowed: ${PREFERENCE_KEYS.join(', ')}`;
    }
    if (typeof on !== 'boolean') return `${key} must be true or false`;
  }
  return null;
}

/** Every choice, filling in "on" for any the pharmacy never touched. */
function withDefaults(choices) {
  const all = {};
  for (const key of PREFERENCE_KEYS) all[key] = choices?.[key] !== false;
  return all;
}

const PAYMENT = {
  cash: 'will pay cash',
  medical_aid: 'is claiming from medical aid',
};

function patientName(order) {
  const name = String(order?.patient?.name || '').trim();
  return name || 'A patient';
}

function scriptLabel(order) {
  return order?.prescription?.prescription_number || `prescription ${order?.prescription_id}`;
}

function medicineCount(order) {
  const n = (order?.prescription?.items || []).length;
  if (n === 0) return '';
  return n === 1 ? ' (1 medicine)' : ` (${n} medicines)`;
}

async function loadOrder(orderOrId) {
  try {
    const id = typeof orderOrId === 'object' ? orderOrId?.id : orderOrId;
    if (!id) return null;
    // An enriched order already carries the patient and script.
    if (typeof orderOrId === 'object' && orderOrId.patient) return orderOrId;
    return await Order.findByIdWithRelations(id);
  } catch (error) {
    console.error('Pharmacy notification lookup failed (non-blocking):', error.message);
    return null;
  }
}

/**
 * Shows the notification in each browser or device the pharmacy switched
 * notifications on in. Best-effort and never throws: the inbox row is what
 * counts. Tokens FCM no longer knows are dropped.
 */
async function pushToDevices(pharmacyId, notification) {
  if (!pharmacyId || !notification) return [];
  try {
    const tokens = await PharmacyPushToken.tokensForPharmacy(pharmacyId);
    if (tokens.length === 0) return [];
    const results = await pushService.sendToTokens(tokens, {
      title: notification.title,
      body: notification.body,
      data: {
        notificationId: notification.id,
        type: notification.type,
        link: '/pharmacy/notifications',
      },
      webpush: {
        notification: { icon: '/icons/Icon-192.png' },
      },
    });
    await Promise.all(
      results
        .filter((r) => r.invalidToken)
        .map((r) => PharmacyPushToken.removeInvalid(r.token).catch(() => {}))
    );
    return results;
  } catch (error) {
    console.error('Pharmacy push error (non-blocking):', error.message);
    return [];
  }
}

/** Tells an open portal tab at once, so its badge updates without a refresh. */
function emitLive(pharmacyId, notification) {
  try {
    // Required here so this module loads without the socket server.
    // eslint-disable-next-line global-require
    require('./realtimeService').emitToPharmacy(pharmacyId, 'notification:new', { notification });
  } catch (error) {
    console.error('Pharmacy realtime error (non-blocking):', error.message);
  }
}

async function send(pharmacyId, type, title, body, data, preference) {
  if (!pharmacyId) return null;
  try {
    if (preference) {
      const choices = await PharmacyNotification.preferencesFor(pharmacyId);
      if (choices[preference] === false) return null;
    }
    const notification = await PharmacyNotification.create({ pharmacy_id: pharmacyId, type, title, body, data });
    emitLive(pharmacyId, notification);
    // Not awaited: whatever called this is not kept waiting on FCM.
    pushToDevices(pharmacyId, notification);
    return notification;
  } catch (error) {
    console.error('Pharmacy notification error (non-blocking):', error.message);
    return null;
  }
}

/** A patient sent this pharmacy a script, directly or by claiming it there. */
async function orderPlaced(orderOrId) {
  const order = await loadOrder(orderOrId);
  if (!order) return null;
  const how = PAYMENT[order.payment_type] || 'has sent it';
  return send(
    order.pharmacy_id,
    'order',
    'New order to review',
    `${patientName(order)} sent ${scriptLabel(order)}${medicineCount(order)} and ${how}. ` +
      'Accept or decline it on Orders.',
    { orderId: order.id, prescriptionId: order.prescription_id, status: order.status },
    'newOrders'
  );
}

/**
 * The patient, or an admin, cancelled an order this pharmacy had. A pharmacy
 * declining its own order is not news to it, so that is not sent.
 */
async function orderCancelled(orderOrId, { actorType = 'patient', notes = null } = {}) {
  const order = await loadOrder(orderOrId);
  if (!order) return null;
  const who = actorType === 'admin'
    ? `An administrator cancelled order #${order.id} (${scriptLabel(order)}) for ${patientName(order)}.`
    : `${patientName(order)} cancelled order #${order.id} (${scriptLabel(order)}).`;
  const said = notes ? String(notes).trim() : '';
  // Ends in a full stop, whatever was typed, so the next sentence reads on.
  const reason = said ? ` Reason: ${/[.!?]$/.test(said) ? said : `${said}.`}` : '';
  return send(
    order.pharmacy_id,
    'order',
    'Order cancelled',
    `${who}${reason} There is nothing more to prepare for it.`,
    { orderId: order.id, prescriptionId: order.prescription_id, status: 'cancelled' },
    'orderCancellations'
  );
}

/** The routing service picked this pharmacy for a patient's script. */
async function claimRouted({ pharmacyId, routingId, prescriptionId, routingOrder = null }) {
  return send(
    pharmacyId,
    'prescription_claim',
    'Prescription claim to review',
    `A patient's prescription #${prescriptionId} was routed to you. ` +
      'Accept or reject it in Pending Claims.',
    { routingId, prescriptionId, routingOrder },
    'claimRequests'
  );
}

/**
 * A compliance check found this pharmacy's agreement below standard.
 * [suspended] is true when it fell low enough to suspend the agreement.
 */
async function complianceAlert({ pharmacyId, agreementId, score, suspended = false }) {
  const pct = `${Math.round(Number(score) * 100) / 100}%`;
  const title = suspended ? 'Partnership agreement suspended' : 'Compliance below target';
  const body = suspended
    ? `Your compliance score fell to ${pct}, under the 60% minimum, so agreement #${agreementId} ` +
      'is suspended. Contact support to have it reinstated.'
    : `Your compliance score is ${pct}, under the 80% target for agreement #${agreementId}. ` +
      'Below 60% the agreement is suspended.';
  return send(
    pharmacyId,
    'compliance',
    title,
    body,
    { agreementId, score: Number(score), suspended },
    'complianceAlerts'
  );
}

module.exports = {
  PREFERENCE_KEYS,
  preferencesProblem,
  withDefaults,
  orderPlaced,
  orderCancelled,
  claimRouted,
  complianceAlert,
};
