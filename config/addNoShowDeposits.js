const { pool } = require('./db');

// No-show deposits (services/noShowPolicy.js). A patient who missed an
// appointment pays a deposit by card to book pay-on-arrival; it rides on the
// cash payment row:
//   deposit_amount  what was charged by card (null: no deposit)
//   deposit_status  pending   - card payment not finished yet
//                   paid      - paid; the booking is confirmed
//                   applied   - the visit happened; deducted from the bill
//                   refunded  - cancelled 24 hours or more ahead; paid back
//                   forfeited - missed, or cancelled within 24 hours; kept
//                               for the doctor
// The PaymentIntent goes in the row's stripe_payment_intent_id, as for card
// payments.
async function runMigration(db = pool) {
  await db.query(`
    ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS deposit_amount DECIMAL(10, 2),
      ADD COLUMN IF NOT EXISTS deposit_status VARCHAR(20);
  `);
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'payments_deposit_status_check'
      ) THEN
        ALTER TABLE payments ADD CONSTRAINT payments_deposit_status_check
          CHECK (deposit_status IS NULL OR deposit_status IN
            ('pending', 'paid', 'applied', 'refunded', 'forfeited'));
      END IF;
    END $$;
  `);
  // The 90-day no-show count (Appointment.recentNoShows).
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_appointments_patient_no_show
      ON appointments (patient_id, appointment_date)
      WHERE status = 'no-show';
  `);
}

if (require.main === module) {
  runMigration()
    .then(() => {
      console.log('No-show deposit columns are ready');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Failed to add no-show deposit columns:', error);
      process.exit(1);
    });
}

module.exports = { runMigration };
