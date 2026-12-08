const { query } = require('../config/db');

/**
 * A patient's App Settings (Profile > App Settings), one row per patient
 * (config/addPatientAppSettings.js). A patient without a row has DEFAULTS.
 *
 *   temperature_unit        'c' | 'f'            how vitals are shown
 *   glucose_unit            'mmol_l' | 'mg_dl'
 *   weight_unit             'kg' | 'lb'
 *   time_format             '24h' | '12h'
 *   text_size               'small' | 'default' | 'large' | 'larger'
 *   preferred_pharmacy_id   pharmacy picked first for new prescriptions
 *   default_payment_method  method picked first when booking
 *   auto_share_records      a doctor the patient has booked with sees their
 *                           record without asking each time
 *   marketing_emails        consent to news and offers by email
 *
 * Values are stored as given and always in metric; the app converts for
 * display.
 */
const CHOICES = {
  temperature_unit: ['c', 'f'],
  glucose_unit: ['mmol_l', 'mg_dl'],
  weight_unit: ['kg', 'lb'],
  time_format: ['24h', '12h'],
  text_size: ['small', 'default', 'large', 'larger'],
};
const PAYMENT_METHODS = ['stripe', 'cash_on_arrival', 'medical_aid'];
const BOOLEANS = ['auto_share_records', 'marketing_emails'];

const DEFAULTS = Object.freeze({
  temperature_unit: 'c',
  glucose_unit: 'mmol_l',
  weight_unit: 'kg',
  time_format: '24h',
  text_size: 'default',
  preferred_pharmacy_id: null,
  default_payment_method: null,
  auto_share_records: false,
  marketing_emails: false,
});

/**
 * Checks a partial update. Unknown keys are ignored; a known key with a bad
 * value is an error, so a typo can't silently do nothing.
 * @returns {{ values: object, errors: string[] }}
 */
function validate(input = {}) {
  const values = {};
  const errors = [];

  for (const [key, allowed] of Object.entries(CHOICES)) {
    if (input[key] === undefined) continue;
    if (allowed.includes(input[key])) values[key] = input[key];
    else errors.push(`${key} must be one of: ${allowed.join(', ')}`);
  }

  for (const key of BOOLEANS) {
    if (input[key] === undefined) continue;
    if (typeof input[key] === 'boolean') values[key] = input[key];
    else errors.push(`${key} must be true or false`);
  }

  if (input.default_payment_method !== undefined) {
    const method = input.default_payment_method;
    if (method === null || PAYMENT_METHODS.includes(method)) values.default_payment_method = method;
    else errors.push(`default_payment_method must be null or one of: ${PAYMENT_METHODS.join(', ')}`);
  }

  if (input.preferred_pharmacy_id !== undefined) {
    const id = input.preferred_pharmacy_id;
    if (id === null) values.preferred_pharmacy_id = null;
    else if (Number.isInteger(Number(id)) && Number(id) > 0) values.preferred_pharmacy_id = Number(id);
    else errors.push('preferred_pharmacy_id must be a pharmacy id or null');
  }

  return { values, errors };
}

/** The API shape: every setting, defaults filled in. */
function present(row) {
  const out = { ...DEFAULTS };
  if (row) {
    for (const key of Object.keys(DEFAULTS)) {
      if (row[key] !== undefined) out[key] = row[key];
    }
  }
  return out;
}

class PatientSettings {
  static get DEFAULTS() {
    return { ...DEFAULTS };
  }

  static validate(input) {
    return validate(input);
  }

  static present(row) {
    return present(row);
  }

  /** The patient's settings, defaults when they never changed any. */
  static async get(patientId) {
    const result = await query(
      'SELECT * FROM patient_settings WHERE patient_id = $1',
      [patientId]
    );
    return present(result.rows[0]);
  }

  /** Saves already-validated values (see validate) and returns them all. */
  static async update(patientId, values) {
    const keys = Object.keys(values);
    if (keys.length === 0) return this.get(patientId);

    const params = [patientId, ...keys.map((k) => values[k])];
    const columns = keys.join(', ');
    const placeholders = keys.map((_, i) => `$${i + 2}`).join(', ');
    const updates = keys.map((k) => `${k} = EXCLUDED.${k}`).join(', ');

    const result = await query(
      `INSERT INTO patient_settings (patient_id, ${columns})
       VALUES ($1, ${placeholders})
       ON CONFLICT (patient_id) DO UPDATE SET ${updates}, updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      params
    );
    return present(result.rows[0]);
  }

  /** Whether doctors the patient booked with may see their record unasked. */
  static async autoSharesRecords(patientId) {
    const result = await query(
      'SELECT auto_share_records FROM patient_settings WHERE patient_id = $1',
      [patientId]
    );
    return result.rows[0]?.auto_share_records === true;
  }
}

module.exports = PatientSettings;
