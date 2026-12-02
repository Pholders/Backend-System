const { query } = require('../config/db');

/**
 * Migration: Google sign-in from the mobile app (POST /api/users/auth/firebase)
 *
 * A patient who signs up with Google has no password, and no phone,
 * ID/passport number or nationality until they complete their profile.
 * This makes sure the patients table allows that, and has the OAuth
 * columns and index.
 *
 * Safe to run more than once, and safe after addOAuthSupport.js. Run it
 * again if removeOAuthSupport.js was ever run, since that restores the
 * NOT NULL constraints.
 *
 *   npm run migrate:firebase-auth
 */
const runMigration = async () => {
  console.log('Starting Firebase (Google) sign-in migration...');

  await query(`
    ALTER TABLE patients
    ADD COLUMN IF NOT EXISTS oauth_provider VARCHAR(50),
    ADD COLUMN IF NOT EXISTS oauth_provider_id VARCHAR(255),
    ADD COLUMN IF NOT EXISTS oauth_profile_picture TEXT,
    ADD COLUMN IF NOT EXISTS firebase_uid VARCHAR(128);
  `);
  console.log('OAuth and firebase_uid columns present');

  // One patient per Firebase user. Partial, so the many patients without
  // one don't clash.
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_patients_firebase_uid
    ON patients(firebase_uid)
    WHERE firebase_uid IS NOT NULL;
  `);
  console.log('Unique firebase_uid index present');

  await query(`
    ALTER TABLE patients
    ALTER COLUMN password_hash DROP NOT NULL,
    ALTER COLUMN phone DROP NOT NULL,
    ALTER COLUMN id_passport_number DROP NOT NULL,
    ALTER COLUMN nationality DROP NOT NULL;
  `);
  console.log('password_hash, phone, id_passport_number and nationality may be empty until profile completion');

  await query(`
    CREATE INDEX IF NOT EXISTS idx_patients_oauth_provider
    ON patients(oauth_provider, oauth_provider_id);
  `);
  console.log('OAuth lookup index present');

  await query(`
    CREATE INDEX IF NOT EXISTS idx_patients_email_lower
    ON patients(LOWER(email));
  `);
  console.log('Case-insensitive email index present');

  console.log('Firebase (Google) sign-in migration completed');
  return true;
};

if (require.main === module) {
  runMigration()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Migration failed:', error);
      process.exit(1);
    });
}

module.exports = runMigration;
