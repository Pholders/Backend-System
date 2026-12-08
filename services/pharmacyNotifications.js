/**
 * Pharmacy Notifications
 * What a pharmacy is told on the portal's Notifications page. Each function is
 * called fire-and-forget and never throws: a failed notification must not
 * undo an order or a cancellation.
 */

const PharmacyNotification = require('../models/PharmacyNotification');
const Order = require('../models/Order');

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

async function send(pharmacyId, type, title, body, data) {
  if (!pharmacyId) return null;
  try {
    return await PharmacyNotification.create({ pharmacy_id: pharmacyId, type, title, body, data });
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
    { orderId: order.id, prescriptionId: order.prescription_id, status: order.status }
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
    { orderId: order.id, prescriptionId: order.prescription_id, status: 'cancelled' }
  );
}

module.exports = {
  orderPlaced,
  orderCancelled,
};
