const { query } = require('../config/db');

// What the admin app sees of a pharmacy: every column except password_hash.
const ADMIN_COLUMNS = `
  id, pharmacy_name, first_name, last_name, email, phone, license_number,
  address, city, province, zip_code, latitude, longitude,
  operating_hours, services, is_24_hours, delivery_available, delivery_radius,
  website, description, profile_image, status, email_verified,
  (SELECT g.tier FROM pharmacy_group_members m
     JOIN pharmacy_groups g ON g.id = m.group_id
    WHERE m.pharmacy_id = pharmacies.id AND m.left_at IS NULL
    ORDER BY m.is_primary DESC, m.joined_at DESC
    LIMIT 1) AS tier,
  email_verified_at AT TIME ZONE 'UTC' AS email_verified_at,
  created_at AT TIME ZONE 'UTC' AS created_at,
  updated_at AT TIME ZONE 'UTC' AS updated_at`;

/**
 * Pharmacy Model
 * Handles all database operations for pharmacies
 */

class Pharmacy {
  /**
   * Create the pharmacies table
   */
  static async createTable() {
    // Check if table already exists
    const checkTableQuery = `SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'pharmacies');`;
    const result = await query(checkTableQuery);
    if (result.rows[0].exists) {
      return; // Table exists, skip creation and logging
    }

    const createTableQuery = `
      CREATE TABLE IF NOT EXISTS pharmacies (
        id SERIAL PRIMARY KEY,
        pharmacy_name VARCHAR(255) NOT NULL,
        first_name VARCHAR(100) NOT NULL,
        last_name VARCHAR(100) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        phone VARCHAR(20),
        license_number VARCHAR(100) UNIQUE NOT NULL,
        city VARCHAR(100) NOT NULL,
        province VARCHAR(100) NOT NULL,
        address TEXT,
        zip_code VARCHAR(20),
        latitude DECIMAL(10, 8),
        longitude DECIMAL(11, 8),
        operating_hours JSONB,
        services TEXT[],
        delivery_available BOOLEAN DEFAULT false,
        delivery_radius DECIMAL(10, 2),
        website VARCHAR(500),
        description TEXT,
        profile_image VARCHAR(500),
        is_24_hours BOOLEAN DEFAULT false,
        status VARCHAR(20) DEFAULT 'active',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_pharmacies_email ON pharmacies(email);
      CREATE INDEX IF NOT EXISTS idx_pharmacies_license ON pharmacies(license_number);
      CREATE INDEX IF NOT EXISTS idx_pharmacies_city ON pharmacies(city);
      CREATE INDEX IF NOT EXISTS idx_pharmacies_status ON pharmacies(status);
      CREATE INDEX IF NOT EXISTS idx_pharmacies_location ON pharmacies(latitude, longitude);
    `;
    
    try {
      await query(createTableQuery);
      console.log('✅ Pharmacies table created successfully');
    } catch (error) {
      console.error('❌ Error creating pharmacies table:', error);
      throw error;
    }
  }

  /**
   * Create a new pharmacy
   */
  static async create(pharmacyData) {
    const {
      pharmacy_name,
      first_name,
      last_name,
      email,
      password_hash,
      phone,
      license_number,
      city,
      province
    } = pharmacyData;

    const insertQuery = `
      INSERT INTO pharmacies (
        pharmacy_name, first_name, last_name, email, password_hash,
        phone, license_number, city, province
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `;

    const values = [
      pharmacy_name, first_name, last_name, email, password_hash,
      phone, license_number, city, province
    ];

    const result = await query(insertQuery, values);
    return result.rows[0];
  }

  /**
   * Find pharmacy by email
   */
  static async findByEmail(email) {
    const result = await query('SELECT * FROM pharmacies WHERE email = $1', [email]);
    return result.rows[0];
  }

  /**
   * Find pharmacy by license number
   */
  static async findByLicense(license_number) {
    const result = await query('SELECT * FROM pharmacies WHERE license_number = $1', [license_number]);
    return result.rows[0];
  }

  /**
   * Find pharmacy by ID
   */
  static async findById(id) {
    const result = await query('SELECT * FROM pharmacies WHERE id = $1', [id]);
    return result.rows[0];
  }

  /**
   * One page of the admin pharmacy directory.
   *
   * Columns are named rather than SELECT * so the password hash — and any
   * column added to the table later — only reaches the admin app if someone
   * lists it here on purpose. Timestamps are converted from the UTC
   * wall-clock values the table stores into real instants, so they
   * serialise correctly whatever time zone Node runs in.
   */
  static async listForAdmin({ limit = 100, offset = 0, status } = {}) {
    // Filter and count in SQL, so `total` is the whole filtered set and a
    // status filter finds matches beyond the first page.
    const params = [];
    let where = '';
    if (status) {
      params.push(status);
      where = `WHERE status = $${params.length}`;
    }

    const countResult = await query(`SELECT COUNT(*)::int AS total FROM pharmacies ${where}`, params);

    params.push(limit, offset);
    const result = await query(
      `SELECT ${ADMIN_COLUMNS} FROM pharmacies
        ${where}
        ORDER BY pharmacies.created_at DESC, id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return { total: countResult.rows[0].total, pharmacies: result.rows };
  }

  /**
   * One pharmacy for the admin "View" panel — the same columns as the list.
   */
  static async findByIdForAdmin(id) {
    const result = await query(`SELECT ${ADMIN_COLUMNS} FROM pharmacies WHERE id = $1`, [id]);
    return result.rows[0];
  }

  /**
   * Get all pharmacies
   */
  static async findAll(limit = 100, offset = 0) {
    const result = await query(
      'SELECT * FROM pharmacies ORDER BY created_at DESC LIMIT $1 OFFSET $2',
      [limit, offset]
    );
    return result.rows;
  }

  /**
   * Find pharmacies by city
   */
  static async findByCity(city) {
    const result = await query(
      // The old `name` column was dropped (restructurePharmaciesTable), so
      // ordering by it failed every city search.
      'SELECT * FROM pharmacies WHERE LOWER(TRIM(city)) = LOWER(TRIM($1)) AND status = $2 ORDER BY pharmacy_name',
      [city, 'active']
    );
    return result.rows;
  }

  /**
   * Find nearby pharmacies using coordinates
   */
  static async findNearby(latitude, longitude, radiusKm = 10) {
    // Postgres cannot filter on a SELECT alias (the old HAVING distance < $3
    // was an error), so the distance is worked out in a subquery first.
    // LEAST/GREATEST keep acos inside [-1, 1] against rounding at distance 0.
    const searchQuery = `
      SELECT * FROM (
        SELECT *,
          (
            6371 * acos(LEAST(1, GREATEST(-1,
              cos(radians($1)) * cos(radians(latitude)) *
              cos(radians(longitude) - radians($2)) +
              sin(radians($1)) * sin(radians(latitude))
            )))
          ) AS distance
        FROM pharmacies
        WHERE status = 'active'
          AND latitude IS NOT NULL
          AND longitude IS NOT NULL
      ) nearby
      WHERE distance < $3
      ORDER BY distance
    `;

    const result = await query(searchQuery, [latitude, longitude, radiusKm]);
    return result.rows;
  }

  /**
   * Find pharmacies with delivery service
   */
  static async findWithDelivery() {
    const result = await query(
      'SELECT * FROM pharmacies WHERE delivery_available = true AND status = $1 ORDER BY pharmacy_name',
      ['active']
    );
    return result.rows;
  }

  /**
   * Delete pharmacy (soft delete by updating status)
   */
  static async delete(id) {
    const result = await query(
      'UPDATE pharmacies SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
      ['inactive', id]
    );
    return result.rows[0];
  }

  /**
   * Create temporary pharmacy pending email verification
   * Used during signup before OTP verification
   */
  static async createTemp(pharmacyData) {
    const {
      pharmacy_name,
      first_name,
      last_name,
      email,
      password_hash,
      phone,
      license_number,
      city,
      province,
      address = null,
      latitude = null,
      longitude = null,
      status = 'pending_verification'
    } = pharmacyData;

    const insertQuery = `
      INSERT INTO pharmacies (
        pharmacy_name, first_name, last_name, email, password_hash,
        phone, license_number, city, province, address, latitude, longitude, status
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *
    `;

    const values = [
      pharmacy_name, first_name, last_name, email, password_hash,
      phone, license_number, city, province, address, latitude, longitude, status
    ];

    const result = await query(insertQuery, values);
    return result.rows[0];
  }

  /**
   * Update pharmacy fields
   */
  static async update(id, updates) {
    // Every column any caller may set. Which of these a pharmacy may set
    // about itself is narrower, and decided in the controller.
    const allowedFields = [
      'pharmacy_name', 'first_name', 'last_name', 'phone', 'city', 'province',
      'address', 'zip_code', 'latitude', 'longitude', 'website', 'description',
      'status', 'is_24_hours', 'delivery_available', 'delivery_radius',
      'profile_image', 'operating_hours', 'services'
    ];

    // Build SET clause dynamically
    const setClause = Object.keys(updates)
      .filter(key => allowedFields.includes(key))
      .map((key, idx) => `${key} = $${idx + 1}`)
      .join(', ');

    if (!setClause) {
      throw new Error('No valid fields provided for update');
    }

    // operating_hours is JSONB: sent as JSON text, or pg would try to read
    // the object as something else.
    const values = Object.keys(updates)
      .filter(key => allowedFields.includes(key))
      .map(key => (key === 'operating_hours' && updates[key] !== null
        ? JSON.stringify(updates[key])
        : updates[key]));
    values.push(id);

    const updateQuery = `
      UPDATE pharmacies
      SET ${setClause}, updated_at = CURRENT_TIMESTAMP
      WHERE id = $${values.length}
      RETURNING *
    `;

    const result = await query(updateQuery, values);
    return result.rows[0];
  }

  /**
   * Mark a pharmacy's email as verified.
   * Sets email_verified = true and stamps email_verified_at = NOW().
   */
  static async markEmailVerified(id) {
    const result = await query(
      `UPDATE pharmacies
       SET email_verified = true,
           email_verified_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING *`,
      [id]
    );
    return result.rows[0];
  }
}

module.exports = Pharmacy;
