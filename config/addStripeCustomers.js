const { pool } = require('./db');

// Saved cards (Profile > Billing & Payments > Payment Methods): each patient
// gets a Stripe customer the first time they add a card or pay by card.
// The cards themselves stay with Stripe; only the customer id is kept here.
async function runMigration(db = pool) {
  await db.query(`
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(255);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_patients_stripe_customer
      ON patients(stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
  `);
  console.log('✅ patients.stripe_customer_id ready');
}

module.exports = { runMigration };
