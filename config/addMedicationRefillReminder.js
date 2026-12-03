const { pool } = require('./db');

// The refill date a refill reminder was last sent for (see
// jobs/refillReminders.js). Storing the date rather than a flag means a
// medication whose next_refill_date moves on is reminded again for the new one.
async function runMigration(db = pool) {
  await db.query(`
    ALTER TABLE medications
      ADD COLUMN IF NOT EXISTS refill_reminded_for DATE;
  `);
}

if (require.main === module) {
  runMigration()
    .then(() => {
      console.log('medications.refill_reminded_for is ready');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Failed to add medications.refill_reminded_for:', error);
      process.exit(1);
    });
}

module.exports = { runMigration };
