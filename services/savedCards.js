const { query } = require('../config/db');

/**
 * A patient's saved cards. They live with Stripe, on the patient's Stripe
 * customer (patients.stripe_customer_id, made when first needed): Pholders
 * never sees or stores a card number.
 *
 *   setupSession  what the app's card sheet needs to add a card
 *   list          the cards, the default first
 *   setDefault    the card picked first at checkout
 *   remove        detaches a card from the customer
 *
 * Booking checkout passes the same customer, so saved cards are offered
 * there too (paymentController.initializePayment).
 */

// Stripe is loaded on use, so tests can put a fake in its place.
let stripeClient = null;
function stripe() {
  if (!stripeClient) stripeClient = require('stripe')(process.env.STRIPE_SECRET_KEY || '');
  return stripeClient;
}

/** For tests: a fake Stripe client. */
function useStripe(fake) {
  stripeClient = fake;
}

// The API version the mobile SDK's ephemeral keys are made for.
const EPHEMERAL_KEY_API_VERSION = process.env.STRIPE_EPHEMERAL_KEY_API_VERSION || '2024-06-20';

class SavedCardsError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The patient's Stripe customer id, made and kept the first time. */
async function ensureCustomer(patientId) {
  const found = await query(
    `SELECT id, email, first_name, last_name, phone, stripe_customer_id
       FROM patients WHERE id = $1`,
    [patientId]
  );
  const patient = found.rows[0];
  if (!patient) throw new SavedCardsError(404, 'Patient not found');
  if (patient.stripe_customer_id) return patient.stripe_customer_id;

  const customer = await stripe().customers.create(
    {
      email: patient.email,
      name: `${patient.first_name || ''} ${patient.last_name || ''}`.trim() || undefined,
      phone: patient.phone || undefined,
      metadata: { patientId: String(patient.id) },
    },
    // Two requests at once make one customer, not two.
    { idempotencyKey: `patient-customer-${patient.id}` }
  );

  // Keep whichever id was saved first if a parallel request won.
  const saved = await query(
    `UPDATE patients SET stripe_customer_id = COALESCE(stripe_customer_id, $1)
      WHERE id = $2 RETURNING stripe_customer_id`,
    [customer.id, patientId]
  );
  return saved.rows[0].stripe_customer_id;
}

/** The customer id if the patient has one, else null. Never creates one. */
async function existingCustomer(patientId) {
  const result = await query('SELECT stripe_customer_id FROM patients WHERE id = $1', [patientId]);
  return result.rows[0]?.stripe_customer_id || null;
}

/** A short-lived key that lets the app's payment sheet see this customer's cards. */
async function ephemeralKey(customerId) {
  const key = await stripe().ephemeralKeys.create(
    { customer: customerId },
    { apiVersion: EPHEMERAL_KEY_API_VERSION }
  );
  return key.secret;
}

/** What the app needs to open Stripe's sheet and save a new card. */
async function setupSession(patientId) {
  const customerId = await ensureCustomer(patientId);
  const intent = await stripe().setupIntents.create({
    customer: customerId,
    payment_method_types: ['card'],
    usage: 'on_session',
    metadata: { patientId: String(patientId) },
  });
  return {
    customer_id: customerId,
    ephemeral_key: await ephemeralKey(customerId),
    setup_intent_client_secret: intent.client_secret,
  };
}

function shapeCard(method, defaultId) {
  const card = method.card || {};
  return {
    id: method.id,
    brand: card.brand || 'card',
    last4: card.last4 || '',
    exp_month: card.exp_month || null,
    exp_year: card.exp_year || null,
    funding: card.funding || null,
    is_default: method.id === defaultId,
  };
}

/** The patient's cards, the default first. No customer: no cards. */
async function list(patientId) {
  const customerId = await existingCustomer(patientId);
  if (!customerId) return [];

  const [customer, methods] = await Promise.all([
    stripe().customers.retrieve(customerId),
    stripe().paymentMethods.list({ customer: customerId, type: 'card' }),
  ]);
  let defaultId = customer?.invoice_settings?.default_payment_method || null;
  if (defaultId && typeof defaultId === 'object') defaultId = defaultId.id;
  // With no default chosen, the newest card is used first.
  if (!defaultId && methods.data.length) defaultId = methods.data[0].id;

  return methods.data
    .map((m) => shapeCard(m, defaultId))
    .sort((a, b) => Number(b.is_default) - Number(a.is_default));
}

/** Refuses a card that isn't on this patient's customer. */
async function ownCard(patientId, paymentMethodId) {
  const customerId = await existingCustomer(patientId);
  if (!customerId || !paymentMethodId) throw new SavedCardsError(404, 'Card not found');
  let method;
  try {
    method = await stripe().paymentMethods.retrieve(paymentMethodId);
  } catch (_) {
    throw new SavedCardsError(404, 'Card not found');
  }
  const owner = typeof method.customer === 'object' ? method.customer?.id : method.customer;
  if (owner !== customerId) throw new SavedCardsError(404, 'Card not found');
  return { customerId, method };
}

async function setDefault(patientId, paymentMethodId) {
  const { customerId } = await ownCard(patientId, paymentMethodId);
  await stripe().customers.update(customerId, {
    invoice_settings: { default_payment_method: paymentMethodId },
  });
}

async function remove(patientId, paymentMethodId) {
  await ownCard(patientId, paymentMethodId);
  await stripe().paymentMethods.detach(paymentMethodId);
}

/**
 * For checkout: the customer and a key so the payment sheet offers saved
 * cards. Null when Stripe can't be reached: paying still works, just
 * without saved cards.
 */
async function checkoutCustomer(patientId) {
  try {
    const customerId = await ensureCustomer(patientId);
    return { customerId, ephemeralKey: await ephemeralKey(customerId) };
  } catch (error) {
    console.warn('Saved cards unavailable at checkout:', error.message);
    return null;
  }
}

module.exports = {
  ensureCustomer,
  existingCustomer,
  ephemeralKey,
  setupSession,
  list,
  setDefault,
  remove,
  checkoutCustomer,
  SavedCardsError,
  useStripe,
};
