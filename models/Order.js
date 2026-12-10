const { query } = require('../config/db');
const { pharmacyCard } = require('../utils/pharmacyCard');

/**
 * Order Model
 *
 * Represents the lifecycle of a patient ordering a prescription from a pharmacy.
 * v1 scope: pickup-only fulfillment, cash + medical-aid payment paths.
 *
 * Schema lives alongside the existing prescriptions / pharmacies / medical_aid_claims
 * tables — we add `order_id` to medical_aid_claims via migration so each order can
 * own a claim row without duplicating that table.
 */

const VALID_STATUSES = [
  'pending',          // patient created the order, awaiting pharmacy response
  'accepted',         // pharmacy accepted (will quote / submit claim next)
  'awaiting_claim',   // medical-aid order, claim submitted, awaiting outcome
  'claim_approved',   // claim came back; gap (if any) is the patient's to pay
  'claim_rejected',   // medical aid declined; patient must pay full or cancel
  'preparing',        // pharmacy is filling the order
  'ready',            // ready for pickup
  'picked_up',        // terminal success
  'cancelled',        // patient cancelled before ready
  'rejected',         // pharmacy declined (out of stock, can't fill, etc.)
];

const VALID_PAYMENT_TYPES = ['cash', 'medical_aid'];
const VALID_FULFILLMENT_TYPES = ['pickup']; // v1 = pickup only

const TERMINAL_STATUSES = ['picked_up', 'cancelled', 'rejected'];
const ACTIVE_STATUSES = VALID_STATUSES.filter((s) => !TERMINAL_STATUSES.includes(s));

class Order {
  static get VALID_STATUSES() { return VALID_STATUSES; }
  static get VALID_PAYMENT_TYPES() { return VALID_PAYMENT_TYPES; }
  static get VALID_FULFILLMENT_TYPES() { return VALID_FULFILLMENT_TYPES; }
  static get TERMINAL_STATUSES() { return TERMINAL_STATUSES; }
  static get ACTIVE_STATUSES() { return ACTIVE_STATUSES; }

  /**
   * Create the orders table. Idempotent.
   */
  static async createTable() {
    const sql = `
      CREATE TABLE IF NOT EXISTS orders (
        id SERIAL PRIMARY KEY,
        prescription_id INTEGER NOT NULL REFERENCES prescriptions(id) ON DELETE RESTRICT,
        patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
        pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE RESTRICT,

        payment_type VARCHAR(20) NOT NULL
          CHECK (payment_type IN ('cash', 'medical_aid')),
        fulfillment_type VARCHAR(20) NOT NULL DEFAULT 'pickup'
          CHECK (fulfillment_type IN ('pickup')),

        status VARCHAR(32) NOT NULL DEFAULT 'pending'
          CHECK (status IN (
            'pending','accepted','awaiting_claim','claim_approved','claim_rejected',
            'preparing','ready','picked_up','cancelled','rejected'
          )),

        -- Pricing (null until pharmacy quotes at acceptance)
        total_amount DECIMAL(10, 2),
        patient_responsibility DECIMAL(10, 2),

        -- Free text for pharmacy notes / cancellation reason / rejection reason
        pharmacy_notes TEXT,
        cancellation_reason TEXT,
        rejection_reason TEXT,
        restocking_fee_amount DECIMAL(10, 2),

        -- Payment linkage
        stripe_payment_intent_id VARCHAR(255),
        payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL,

        -- Lifecycle timestamps
        accepted_at  TIMESTAMP,
        prepared_at  TIMESTAMP,
        ready_at     TIMESTAMP,
        completed_at TIMESTAMP,
        cancelled_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_orders_patient_created
        ON orders(patient_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_pharmacy_status_created
        ON orders(pharmacy_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_prescription
        ON orders(prescription_id);

      -- Only one ACTIVE order per prescription at a time. Historical/terminal
      -- orders (picked_up/cancelled/rejected) can coexist for the same prescription.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_one_active_per_prescription
        ON orders(prescription_id)
        WHERE status NOT IN ('picked_up', 'cancelled', 'rejected');
    `;
    await query(sql);
    console.log('✅ orders table ready');
  }

  /**
   * Insert a new order. Always created in 'pending' status — workflow transitions
   * must go through orderStateMachine.transition().
   */
  static async create({
    prescription_id,
    patient_id,
    pharmacy_id,
    payment_type,
    fulfillment_type = 'pickup',
  }) {
    if (!VALID_PAYMENT_TYPES.includes(payment_type)) {
      throw new Error(`Invalid payment_type. Allowed: ${VALID_PAYMENT_TYPES.join(', ')}`);
    }
    if (!VALID_FULFILLMENT_TYPES.includes(fulfillment_type)) {
      throw new Error(`Invalid fulfillment_type. Allowed: ${VALID_FULFILLMENT_TYPES.join(', ')}`);
    }

    const sql = `
      INSERT INTO orders (
        prescription_id, patient_id, pharmacy_id,
        payment_type, fulfillment_type, status
      )
      VALUES ($1, $2, $3, $4, $5, 'pending')
      RETURNING *
    `;
    const result = await query(sql, [
      prescription_id, patient_id, pharmacy_id, payment_type, fulfillment_type,
    ]);
    return result.rows[0];
  }

  static async findById(id) {
    const result = await query('SELECT * FROM orders WHERE id = $1', [id]);
    return result.rows[0] || null;
  }

  /**
   * Find an active order for a prescription (the one blocking new orders).
   * Returns null if none.
   */
  static async findActiveForPrescription(prescription_id) {
    const sql = `
      SELECT * FROM orders
      WHERE prescription_id = $1
        AND status NOT IN ('picked_up', 'cancelled', 'rejected')
      LIMIT 1
    `;
    const result = await query(sql, [prescription_id]);
    return result.rows[0] || null;
  }

  /**
   * Build shared WHERE clause + params for list/count queries.
   * Search matches numeric order id OR prescription_number ILIKE.
   */
  static _buildScopeWhere(scopeColumn, scopeId, { status = null, search = null } = {}) {
    const params = [scopeId];
    const clauses = [`o.${scopeColumn} = $1`];
    if (status) {
      params.push(status);
      clauses.push(`o.status = $${params.length}`);
    }
    if (search && String(search).trim() !== '') {
      const term = String(search).trim();
      const asInt = parseInt(term, 10);
      if (!Number.isNaN(asInt) && String(asInt) === term.replace(/^#/, '')) {
        params.push(asInt);
        clauses.push(`(o.id = $${params.length} OR p.prescription_number ILIKE $${params.length + 1})`);
        params.push(`%${term}%`);
      } else {
        params.push(`%${term}%`);
        clauses.push(`(p.prescription_number ILIKE $${params.length} OR p.patient_name ILIKE $${params.length})`);
      }
    }
    return { where: clauses.join(' AND '), params };
  }

  /**
   * Patient inbox: list orders for a patient, optionally filtered by status/search.
   */
  static async listForPatient(patient_id, { status = null, search = null, limit = 50, offset = 0 } = {}) {
    const { where, params } = this._buildScopeWhere('patient_id', patient_id, { status, search });
    params.push(limit, offset);
    const sql = `
      SELECT o.*
      FROM orders o
      LEFT JOIN prescriptions p ON p.id = o.prescription_id
      WHERE ${where}
      ORDER BY o.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
    `;
    const result = await query(sql, params);
    return result.rows;
  }

  /**
   * Pharmacy queue: list orders for a pharmacy.
   */
  static async listForPharmacy(pharmacy_id, { status = null, search = null, limit = 50, offset = 0 } = {}) {
    const { where, params } = this._buildScopeWhere('pharmacy_id', pharmacy_id, { status, search });
    params.push(limit, offset);
    // The pharmacy queue is read by people, so it carries the patient's
    // name and the script reference rather than only their ids.
    const sql = `
      SELECT o.*,
             u.first_name AS patient_first_name,
             u.last_name  AS patient_last_name,
             u.phone      AS patient_phone,
             p.prescription_number
      FROM orders o
      LEFT JOIN patients u ON u.id = o.patient_id
      LEFT JOIN prescriptions p ON p.id = o.prescription_id
      WHERE ${where}
      ORDER BY o.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
    `;
    const result = await query(sql, params);
    return result.rows;
  }

  /**
   * Total count matching the same filters as listForPatient. Used for pagination.
   */
  static async countForPatient(patient_id, { status = null, search = null } = {}) {
    const { where, params } = this._buildScopeWhere('patient_id', patient_id, { status, search });
    const sql = `
      SELECT COUNT(*)::int AS total
      FROM orders o
      LEFT JOIN prescriptions p ON p.id = o.prescription_id
      WHERE ${where}
    `;
    const result = await query(sql, params);
    return result.rows[0].total;
  }

  /**
   * Total count matching the same filters as listForPharmacy.
   */
  static async countForPharmacy(pharmacy_id, { status = null, search = null } = {}) {
    const { where, params } = this._buildScopeWhere('pharmacy_id', pharmacy_id, { status, search });
    const sql = `
      SELECT COUNT(*)::int AS total
      FROM orders o
      LEFT JOIN prescriptions p ON p.id = o.prescription_id
      WHERE ${where}
    `;
    const result = await query(sql, params);
    return result.rows[0].total;
  }

  /**
   * Enrich orders in-place with the linked prescription snapshot (patient + items).
   * Batch-loads all referenced prescriptions in a single query.
   *
   * Returned shape adds:
   *   order.prescription = { id, prescription_number, diagnosis, clinical_notes,
   *                          created_at, prescriber: {...}, items: [...] }
   *   order.patient      = { id, name, phone, email, id_number, dob }
   *
   * Safe to call with [] or with rows missing a prescription — those keys default to null.
   */
  static async enrichOrders(orders) {
    if (!Array.isArray(orders) || orders.length === 0) return orders || [];

    // The pharmacy filling each order, so the patient app can show where to
    // collect it: name, physical address and logo.
    const pharmacyIds = [...new Set(orders.map((o) => o.pharmacy_id).filter(Boolean))];
    const pharmacyById = new Map();
    if (pharmacyIds.length) {
      const ph = await query(
        `SELECT id, pharmacy_name, address, city, province, phone, profile_image, latitude, longitude
           FROM pharmacies WHERE id = ANY($1::int[])`,
        [pharmacyIds]
      );
      for (const row of ph.rows) pharmacyById.set(Number(row.id), pharmacyCard(row));
    }
    const withPharmacy = (o) => ({ ...o, pharmacy: pharmacyById.get(Number(o.pharmacy_id)) || null });

    const ids = [...new Set(orders.map((o) => o.prescription_id).filter(Boolean))];
    if (ids.length === 0) {
      return orders.map((o) => ({ ...withPharmacy(o), prescription: null, patient: null }));
    }

    const sql = `
      SELECT p.id, p.prescription_number, p.diagnosis, p.clinical_notes, p.created_at,
             p.patient_id, p.patient_name, p.patient_phone, p.patient_email,
             p.patient_id_number, p.patient_dob,
             p.prescriber_name, p.prescriber_hpcsa, p.prescriber_phone, p.prescriber_email,
             COALESCE(
               json_agg(json_build_object(
                 'id', pi.id,
                 'medicine_name', pi.medicine_name,
                 'generic_name', pi.generic_name,
                 'dosage', pi.dosage,
                 'dosage_form', pi.dosage_form,
                 'quantity', pi.quantity,
                 'quantity_unit', pi.quantity_unit,
                 'frequency', pi.frequency,
                 'route_of_administration', pi.route_of_administration,
                 'duration', pi.duration,
                 'special_instructions', pi.special_instructions,
                 'schedule_classification', pi.schedule_classification
               ) ORDER BY pi.id) FILTER (WHERE pi.id IS NOT NULL),
               '[]'::json
             ) AS items
      FROM prescriptions p
      LEFT JOIN prescription_items pi ON pi.prescription_id = p.id
      WHERE p.id = ANY($1::int[])
      GROUP BY p.id
    `;
    const { rows } = await query(sql, [ids]);
    const byId = new Map(rows.map((r) => [Number(r.id), r]));

    return orders.map((o) => {
      const p = byId.get(Number(o.prescription_id));
      if (!p) return { ...withPharmacy(o), prescription: null, patient: null };
      return {
        ...withPharmacy(o),
        prescription: {
          id: p.id,
          prescription_number: p.prescription_number,
          diagnosis: p.diagnosis,
          clinical_notes: p.clinical_notes,
          created_at: p.created_at,
          prescriber: {
            name: p.prescriber_name,
            hpcsa: p.prescriber_hpcsa,
            phone: p.prescriber_phone,
            email: p.prescriber_email,
          },
          items: p.items || [],
        },
        patient: {
          id: p.patient_id,
          name: p.patient_name,
          phone: p.patient_phone,
          email: p.patient_email,
          id_number: p.patient_id_number,
          dob: p.patient_dob,
        },
      };
    });
  }

  /**
   * Convenience: fetch one order fully enriched. Returns null if not found.
   */
  static async findByIdWithRelations(id) {
    const order = await this.findById(id);
    if (!order) return null;
    const [enriched] = await this.enrichOrders([order]);
    return enriched;
  }

  /**
   * Patch a small set of fields on an order. Status changes MUST go through
   * the state machine — this is for ancillary updates (notes, pricing, payment refs).
   *
   * Allowed fields: total_amount, patient_responsibility, pharmacy_notes,
   *   cancellation_reason, rejection_reason, restocking_fee_amount,
   *   stripe_payment_intent_id, payment_id.
   */
  static async updateFields(id, fields = {}) {
    const ALLOWED = [
      'total_amount',
      'patient_responsibility',
      'pharmacy_notes',
      'cancellation_reason',
      'rejection_reason',
      'restocking_fee_amount',
      'stripe_payment_intent_id',
      'payment_id',
    ];
    const sets = [];
    const values = [id];
    for (const col of ALLOWED) {
      if (fields[col] !== undefined) {
        values.push(fields[col]);
        sets.push(`${col} = $${values.length}`);
      }
    }
    if (sets.length === 0) return this.findById(id);
    sets.push('updated_at = CURRENT_TIMESTAMP');
    const sql = `UPDATE orders SET ${sets.join(', ')} WHERE id = $1 RETURNING *`;
    const result = await query(sql, values);
    return result.rows[0] || null;
  }

  /**
   * Internal — used only by the state machine. Updates status + the matching
   * lifecycle timestamp. Does NOT validate the transition (that's the state
   * machine's job).
   */
  static async _setStatus(id, newStatus) {
    const timestampColumn = ({
      accepted:        'accepted_at',
      preparing:       'prepared_at',
      ready:           'ready_at',
      picked_up:       'completed_at',
      cancelled:       'cancelled_at',
      rejected:        'cancelled_at', // share the cancelled_at column
    })[newStatus];

    const sets = ['status = $2', 'updated_at = CURRENT_TIMESTAMP'];
    if (timestampColumn) sets.push(`${timestampColumn} = CURRENT_TIMESTAMP`);

    const sql = `UPDATE orders SET ${sets.join(', ')} WHERE id = $1 RETURNING *`;
    const result = await query(sql, [id, newStatus]);
    return result.rows[0] || null;
  }
}

module.exports = Order;
