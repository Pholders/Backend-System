const { pool } = require('./db');

// The patient's App Settings (Profile > App Settings):
//   patient_settings          units, time format, text size, preferred
//                             pharmacy, default payment method, privacy
//   notification_preferences  + quiet hours and the types also sent by email
// One row per patient; a missing row means the defaults
// (models/PatientSettings.js).
async function runMigration(db = pool) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS patient_settings (
      patient_id INTEGER PRIMARY KEY REFERENCES patients(id) ON DELETE CASCADE,
      temperature_unit VARCHAR(10) NOT NULL DEFAULT 'c'
        CHECK (temperature_unit IN ('c', 'f')),
      glucose_unit VARCHAR(10) NOT NULL DEFAULT 'mmol_l'
        CHECK (glucose_unit IN ('mmol_l', 'mg_dl')),
      weight_unit VARCHAR(10) NOT NULL DEFAULT 'kg'
        CHECK (weight_unit IN ('kg', 'lb')),
      time_format VARCHAR(5) NOT NULL DEFAULT '24h'
        CHECK (time_format IN ('24h', '12h')),
      text_size VARCHAR(10) NOT NULL DEFAULT 'default'
        CHECK (text_size IN ('small', 'default', 'large', 'larger')),
      preferred_pharmacy_id INTEGER REFERENCES pharmacies(id) ON DELETE SET NULL,
      default_payment_method VARCHAR(20)
        CHECK (default_payment_method IS NULL
          OR default_payment_method IN ('stripe', 'cash_on_arrival', 'medical_aid')),
      auto_share_records BOOLEAN NOT NULL DEFAULT FALSE,
      marketing_emails BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    ALTER TABLE notification_preferences
      ADD COLUMN IF NOT EXISTS quiet_hours_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS quiet_hours_start TIME NOT NULL DEFAULT '22:00',
      ADD COLUMN IF NOT EXISTS quiet_hours_end TIME NOT NULL DEFAULT '07:00',
      ADD COLUMN IF NOT EXISTS email_types TEXT[] NOT NULL DEFAULT '{}';
  `);
}

if (require.main === module) {
  runMigration()
    .then(() => {
      console.log('Patient app settings are ready');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Failed to add patient app settings:', error);
      process.exit(1);
    });
}

module.exports = { runMigration };
