const { query } = require('../config/db');
const cache = require('../services/cacheService');

/**
 * User (Patient) Model
 * Handles all database operations for patients/users
 */

class User {
  /**
   * Create the users table
   */
  static async createTable() {
    // Check if table already exists
    const checkTableQuery = `SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'patients');`;
    const result = await query(checkTableQuery);
    if (result.rows[0].exists) {
      return; // Table exists, skip creation and logging
    }

    const createTableQuery = `
      CREATE TABLE IF NOT EXISTS patients (
        id SERIAL PRIMARY KEY,
        first_name VARCHAR(100) NOT NULL,
        last_name VARCHAR(100) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        phone VARCHAR(20) NOT NULL,
        id_passport_number VARCHAR(50) UNIQUE NOT NULL,
        nationality VARCHAR(20) NOT NULL CHECK (nationality IN ('South African', 'Other')),
        date_of_birth DATE,
        gender VARCHAR(20),
        address TEXT,
        city VARCHAR(100),
        state VARCHAR(100),
        zip_code VARCHAR(20),
        blood_type VARCHAR(5),
        allergies TEXT,
        medical_history TEXT,
        emergency_contact_name VARCHAR(200),
        emergency_contact_phone VARCHAR(20),
        status VARCHAR(20) DEFAULT 'active',
        role VARCHAR(20) DEFAULT 'patient' CHECK (role IN ('patient')),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_patients_email ON patients(email);
      CREATE INDEX IF NOT EXISTS idx_patients_id_passport ON patients(id_passport_number);
      CREATE INDEX IF NOT EXISTS idx_patients_status ON patients(status);
    `;
    
    try {
      await query(createTableQuery);
      console.log('✅ Users table created successfully');
    } catch (error) {
      console.error('❌ Error creating users table:', error);
      throw error;
    }
  }

  /**
   * Create a new user
   */
  static async create(userData) {
    const {
      first_name,
      last_name,
      email,
      password_hash,
      phone,
      id_passport_number,
      nationality,
      date_of_birth,
      gender,
      address,
      city,
      state,
      zip_code,
      blood_type,
      allergies,
      medical_history,
      emergency_contact_name,
      emergency_contact_phone
    } = userData;

    const insertQuery = `
      INSERT INTO patients (
        first_name, last_name, email, password_hash, phone, id_passport_number, nationality,
        date_of_birth, gender, address, city, state, zip_code,
        blood_type, allergies, medical_history, 
        emergency_contact_name, emergency_contact_phone
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
      RETURNING *
    `;

    const values = [
      first_name, last_name, email, password_hash, phone, id_passport_number, nationality,
      date_of_birth, gender, address, city, state, zip_code,
      blood_type, allergies, medical_history,
      emergency_contact_name, emergency_contact_phone
    ];

    const result = await query(insertQuery, values);
    return result.rows[0];
  }

  /**
   * Find user by email
   */
  static async findByEmail(email, options = {}) {
    const { skipCache = false } = options;
    const cacheKey = `user:email:${email}`;
    
    // Check cache first
    if (!skipCache) {
      const cachedUser = await cache.get(cacheKey);
      if (cachedUser) {
        return cachedUser;
      }
    }

    // Query database
    const result = await query('SELECT * FROM patients WHERE email = $1', [email]);
    const user = result.rows[0];

    // Cache the result (30 minutes)
    if (user && !skipCache) {
      await cache.set(cacheKey, user, 1800);
    }

    return user;
  }

  /**
   * Find user by ID
   */
  static async findById(id) {
    const cacheKey = `user:id:${id}`;
    
    // Check cache first
    let user = await cache.get(cacheKey);
    if (user) {
      return user;
    }

    // Query database
    const result = await query('SELECT * FROM patients WHERE id = $1', [id]);
    user = result.rows[0];

    // Cache the result (30 minutes)
    if (user) {
      await cache.set(cacheKey, user, 1800);
    }

    return user;
  }

  /**
   * Find user by ID/Passport number
   */
  static async findByIdPassport(id_passport_number) {
    const result = await query('SELECT * FROM patients WHERE id_passport_number = $1', [id_passport_number]);
    return result.rows[0];
  }

  /**
   * Find user by email ignoring case (signup stores emails as typed, while
   * Google gives them in lower case). Uncached. Oldest account first if
   * case variants exist.
   */
  static async findByEmailIgnoringCase(email) {
    const result = await query(
      'SELECT * FROM patients WHERE LOWER(email) = LOWER($1) ORDER BY id LIMIT 1',
      [email]
    );
    return result.rows[0];
  }

  /**
   * Find user by Firebase Authentication UID (set by Google sign-in from
   * the mobile app). Uncached.
   */
  static async findByFirebaseUid(firebaseUid) {
    if (!firebaseUid) return undefined;
    const result = await query('SELECT * FROM patients WHERE firebase_uid = $1', [firebaseUid]);
    return result.rows[0];
  }

  /**
   * Find user by OAuth provider
   */
  static async findByOAuthProvider(provider, providerId) {
    const result = await query(
      'SELECT * FROM patients WHERE oauth_provider = $1 AND oauth_provider_id = $2',
      [provider, providerId]
    );
    return result.rows[0];
  }

  /**
   * Create a new OAuth user
   * OAuth users may not have all required fields initially
   */
  static async createOAuthUser(userData) {
    const {
      first_name,
      last_name,
      email,
      oauth_provider,
      oauth_provider_id,
      oauth_profile_picture,
      phone,
      id_passport_number,
      nationality,
      date_of_birth,
      gender,
      address,
      city,
      state,
      zip_code,
      blood_type,
      allergies,
      medical_history,
      emergency_contact_name,
      emergency_contact_phone
    } = userData;

    const insertQuery = `
      INSERT INTO patients (
        first_name, last_name, email, phone, id_passport_number, nationality,
        date_of_birth, gender, address, city, state, zip_code,
        blood_type, allergies, medical_history, 
        emergency_contact_name, emergency_contact_phone,
        oauth_provider, oauth_provider_id, oauth_profile_picture,
        status, role, email_verified, email_verified_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, 'active', 'patient', true, CURRENT_TIMESTAMP)
      RETURNING *
    `;

    const values = [
      first_name, last_name, email, phone, id_passport_number, nationality,
      date_of_birth, gender, address, city, state, zip_code,
      blood_type, allergies, medical_history,
      emergency_contact_name, emergency_contact_phone,
      oauth_provider, oauth_provider_id, oauth_profile_picture
    ];

    const result = await query(insertQuery, values);
    return result.rows[0];
  }

  /**
   * Update user
   */
  static async update(id, userData) {
    const fields = [];
    const values = [];
    let paramCount = 1;

    Object.keys(userData).forEach((key) => {
      if (userData[key] !== undefined) {
        fields.push(`${key} = $${paramCount}`);
        values.push(userData[key]);
        paramCount++;
      }
    });

    fields.push(`updated_at = CURRENT_TIMESTAMP`);
    values.push(id);

    const updateQuery = `
        UPDATE patients
        SET ${fields.join(', ')}
        WHERE id = $${paramCount}
      RETURNING *
    `;

    const result = await query(updateQuery, values);
    const updatedUser = result.rows[0];

    // Invalidate cache
    if (updatedUser) {
      await cache.del(`user:id:${id}`);
      await cache.del(`user:email:${updatedUser.email}`);
    }

    return updatedUser;
  }

  /**
   * Get all users
   */
  static async findAll(limit = 100, offset = 0) {
    const result = await query(
      'SELECT * FROM patients ORDER BY created_at DESC LIMIT $1 OFFSET $2',
      [limit, offset]
    );
    return result.rows;
  }

  /**
   * One page of the patient directory for an admin.
   *
   * The columns are named rather than SELECT * so the directory can never
   * carry clinical or identity data: no medical_history, allergies, blood
   * type, ID/passport number (plain or encrypted), date of birth, address,
   * emergency contacts, 2FA secret or device token. Viewing any of those is
   * a separate, deliberate decision and does not belong in a list.
   *
   * Filtering and counting happen in SQL so `total` is the size of the
   * whole filtered set, not just this page.
   */
  static async listForAdmin({ limit = 50, offset = 0, status } = {}) {
    const params = [];
    let where = '';
    if (status) {
      params.push(status);
      where = `WHERE status = $${params.length}`;
    }

    const countResult = await query(`SELECT COUNT(*)::int AS total FROM patients ${where}`, params);

    params.push(limit, offset);
    const result = await query(
      `SELECT id, first_name, last_name, email, phone, city, suburb,
              status, email_verified, account_frozen, avatar_url,
              created_at AT TIME ZONE 'UTC' AS created_at,
              updated_at AT TIME ZONE 'UTC' AS updated_at
         FROM patients
         ${where}
         ORDER BY patients.created_at DESC, id DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return { total: countResult.rows[0].total, patients: result.rows };
  }

  /**
   * One patient for the admin "View" panel: the directory columns plus
   * demographic and account-security flags. Still no medical_history,
   * allergies, blood type, ID/passport number, emergency contacts, 2FA
   * secret or device token — the admin console is not a clinical record.
   */
  static async findByIdForAdmin(id) {
    const result = await query(
      `SELECT id, first_name, last_name, email, phone, gender, nationality,
              date_of_birth::text AS date_of_birth,
              address, suburb, city, state, zip_code, medical_aid_type,
              status, role, email_verified,
              email_verified_at AT TIME ZONE 'UTC' AS email_verified_at,
              account_frozen, two_fa_enabled, face_id_enabled, fingerprint_enabled,
              password_changed_at AT TIME ZONE 'UTC' AS password_changed_at,
              avatar_url,
              created_at AT TIME ZONE 'UTC' AS created_at,
              updated_at AT TIME ZONE 'UTC' AS updated_at
         FROM patients
        WHERE id = $1`,
      [id]
    );
    return result.rows[0];
  }

  /**
   * Mark a patient's email as verified.
   * Sets email_verified = true and stamps email_verified_at = NOW().
   * Invalidates the user cache so subsequent reads see the updated flag.
   */
  static async markEmailVerified(id) {
    const result = await query(
      `UPDATE patients
       SET email_verified = true,
           email_verified_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING *`,
      [id]
    );

    const updatedUser = result.rows[0];

    if (updatedUser) {
      await cache.del(`user:id:${id}`);
      await cache.del(`user:email:${updatedUser.email}`);
    }

    return updatedUser;
  }

  /**
   * Delete user (soft delete by updating status)
   */
  static async delete(id) {
    const result = await query(
      'UPDATE patients SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
      ['inactive', id]
    );
    const deletedUser = result.rows[0];

    if (deletedUser) {
      await cache.del(`user:id:${id}`);
      await cache.del(`user:email:${deletedUser.email}`);
    }

    return deletedUser;
  }
}

module.exports = User;
