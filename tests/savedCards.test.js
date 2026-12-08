// Billing & Payments > Payment Methods: saved cards on the patient's Stripe
// customer. Stripe and the database are fakes.
//
// Run with: node tests/savedCards.test.js
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_fake';
const assert = require('assert');
const db = require('../config/db');
const AuditLog = require('../models/AuditLog');
const SavedCards = require('../services/savedCards');

const state = {};
function reset() {
  state.customerId = null; // patients.stripe_customer_id
  state.customersCreated = 0;
  state.cards = []; // { id, customer, card }
  state.defaultCard = null;
  state.detached = [];
}

AuditLog.logSecurityEvent = async () => {};

db.pool.query = async (sql, params = []) => {
  if (sql.includes('FROM patients WHERE id')) {
    return {
      rows: [{
        id: 42, email: 'jane@example.test', first_name: 'Jane', last_name: 'Doe',
        stripe_customer_id: state.customerId,
      }],
    };
  }
  if (sql.includes('UPDATE patients SET stripe_customer_id')) {
    state.customerId = state.customerId || params[0];
    return { rows: [{ stripe_customer_id: state.customerId }] };
  }
  throw new Error(`Unexpected SQL: ${sql.slice(0, 60)}`);
};

const card = (id, customer, last4) =>
  ({ id, customer, card: { brand: 'visa', last4, exp_month: 4, exp_year: 2029 } });

SavedCards.useStripe({
  customers: {
    create: async () => { state.customersCreated++; return { id: 'cus_1' }; },
    retrieve: async () => ({ invoice_settings: { default_payment_method: state.defaultCard } }),
    update: async (_id, body) => { state.defaultCard = body.invoice_settings.default_payment_method; },
  },
  ephemeralKeys: { create: async ({ customer }) => ({ secret: `ek_${customer}` }) },
  setupIntents: { create: async ({ customer }) => ({ client_secret: `seti_${customer}_secret` }) },
  paymentMethods: {
    list: async ({ customer }) => ({ data: state.cards.filter((c) => c.customer === customer) }),
    retrieve: async (id) => {
      const found = state.cards.find((c) => c.id === id);
      if (!found) throw new Error('No such payment method');
      return found;
    },
    detach: async (id) => {
      state.detached.push(id);
      state.cards = state.cards.filter((c) => c.id !== id);
    },
  },
});

const Cards = require('../controllers/paymentMethodsController');
const PaymentController = require('../controllers/paymentController');

function fakeRes() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
const req = (extra = {}) => ({
  user: { id: 42, email: 'jane@example.test' }, body: {}, params: {},
  headers: {}, ip: '1.2.3.4', ...extra,
});

let passed = 0;
const failures = [];
async function it(label, fn) {
  reset();
  try {
    await fn();
    passed++;
  } catch (error) {
    failures.push({ label, error });
  }
}

(async () => {
  await it('no customer yet: no cards, and none is made just to look', async () => {
    const res = fakeRes();
    await Cards.listCards(req(), res);
    assert.deepStrictEqual(res.body.cards, []);
    assert.strictEqual(state.customersCreated, 0);
  });

  await it('adding a card makes the customer once', async () => {
    const res = fakeRes();
    await Cards.startAddCard(req(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.data, {
      customer_id: 'cus_1',
      ephemeral_key: 'ek_cus_1',
      setup_intent_client_secret: 'seti_cus_1_secret',
    });
    await Cards.startAddCard(req(), fakeRes());
    assert.strictEqual(state.customersCreated, 1);
  });

  await it('cards list the default first', async () => {
    state.customerId = 'cus_1';
    state.cards = [card('pm_a', 'cus_1', '4242'), card('pm_b', 'cus_1', '1881')];
    state.defaultCard = 'pm_b';
    const res = fakeRes();
    await Cards.listCards(req(), res);
    assert.deepStrictEqual(res.body.cards.map((c) => [c.id, c.is_default]),
      [['pm_b', true], ['pm_a', false]]);
    assert.strictEqual(res.body.cards[0].last4, '1881');
  });

  await it('with no default chosen, the newest card is the default', async () => {
    state.customerId = 'cus_1';
    state.cards = [card('pm_new', 'cus_1', '4242'), card('pm_old', 'cus_1', '1881')];
    const cards = await SavedCards.list(42);
    assert.strictEqual(cards[0].id, 'pm_new');
    assert.strictEqual(cards[0].is_default, true);
  });

  await it('set default and remove: own cards only', async () => {
    state.customerId = 'cus_1';
    state.cards = [card('pm_a', 'cus_1', '4242'), card('pm_x', 'cus_other', '0000')];

    const ok = fakeRes();
    await Cards.setDefaultCard(req({ params: { id: 'pm_a' } }), ok);
    assert.strictEqual(ok.statusCode, 200);
    assert.strictEqual(state.defaultCard, 'pm_a');

    const theirs = fakeRes();
    await Cards.removeCard(req({ params: { id: 'pm_x' } }), theirs);
    assert.strictEqual(theirs.statusCode, 404);
    assert.deepStrictEqual(state.detached, []);

    const missing = fakeRes();
    await Cards.removeCard(req({ params: { id: 'pm_nope' } }), missing);
    assert.strictEqual(missing.statusCode, 404);

    const mine = fakeRes();
    await Cards.removeCard(req({ params: { id: 'pm_a' } }), mine);
    assert.strictEqual(mine.statusCode, 200);
    assert.deepStrictEqual(state.detached, ['pm_a']);
  });

  await it('checkout: the customer and a key for the payment sheet', async () => {
    const checkout = await SavedCards.checkoutCustomer(42);
    assert.deepStrictEqual(checkout, { customerId: 'cus_1', ephemeralKey: 'ek_cus_1' });
    const data = PaymentController._initPaymentData(
      { id: 1, appointment_id: 2, amount: '500', payment_method: 'stripe' },
      { status: 'pending', clientSecret: 'pi_secret', resumed: false, checkout }
    );
    assert.strictEqual(data.stripeCustomerId, 'cus_1');
    assert.strictEqual(data.stripeEphemeralKey, 'ek_cus_1');
  });

  await it('checkout without Stripe still pays, just without saved cards', async () => {
    const saved = db.pool.query;
    db.pool.query = async () => { throw new Error('db down'); };
    assert.strictEqual(await SavedCards.checkoutCustomer(42), null);
    db.pool.query = saved;
    const data = PaymentController._initPaymentData(
      { id: 1, appointment_id: 2, amount: '500', payment_method: 'stripe' },
      { status: 'pending', resumed: true }
    );
    assert.strictEqual(data.stripeCustomerId, null);
  });

  await it('the old saved-cards endpoint works again', async () => {
    state.customerId = 'cus_1';
    state.cards = [card('pm_a', 'cus_1', '4242')];
    const res = fakeRes();
    await PaymentController.getStripePaymentMethods(req(), res);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.data.count, 1);
  });

  console.log(`${passed} passed, ${failures.length} failed`);
  for (const { label, error } of failures) {
    console.error(`✗ ${label}\n  ${error.stack}`);
  }
  process.exit(failures.length ? 1 : 0);
})();
