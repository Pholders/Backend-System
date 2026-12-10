# Pharmacy Endpoint Documentation

**Role**: `pharmacy` | **Base URL**: `https://backend-system-u8s2.onrender.com/api` | **Auth**: `Bearer {jwt_token}`

---

## Authentication & Account

> **Signup flow**: `POST /pharmacy/signup` → `POST /pharmacy/verify-email` (account activated) → then login normally.
> **Login flow**: `POST /pharmacy/login` → `POST /pharmacy/verify-otp` (OTP challenge).

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| POST | `/users/pharmacy/signup` | Public | Register a new pharmacy account |
| POST | `/users/pharmacy/verify-email` | Public | **Step 2 after signup** — activate account via email OTP |
| POST | `/users/pharmacy/resend-verification` | Public | Resend email activation OTP |
| POST | `/users/pharmacy/login` | Public | Login (returns OTP challenge) |
| POST | `/users/pharmacy/verify-otp` | Public | Verify login OTP |
| POST | `/users/refresh-token` | Public | Refresh access token |
| POST | `/users/pharmacy/logout` | Pharmacy | Logout current session |

> **Note**: Pharmacies are automatically assigned to **Basic Tier** on signup.

### Request & Response Examples

#### POST `/users/pharmacy/signup`
**Request Body:**
```json
{
  "pharmacy_name": "City Pharmacy",
  "first_name": "Thandi",
  "last_name": "Nkosi",
  "email": "pharmacy@example.com",
  "phone": "+27821234567",
  "password": "SecurePassword123!",
  "license_number": "LIC-123456",
  "city": "Johannesburg",
  "province": "Gauteng",
  "address": "123 Main Street, Bryanston, Johannesburg"
}
```

All fields above are required. `address` is the pharmacy's exact physical address and is **stored exactly as typed**.

**Exact location (optional):** also send `latitude` and `longitude` (numbers or numeric strings, both together), from a map pin or the device's location, to set the pharmacy's exact spot on the map. Without them the address is placed **approximately** (suburb or town, within the province): the geocoder does not know street addresses. Signup is never refused because of location. The response's `data.location_info.precision` is `"exact"`, `"approximate"` or `null` (not on the map), and a `location_warning` explains anything short of exact.

**Changing it later:** `PUT /users/pharmacy/profile` accepts `address`, `city`, `province` and `latitude`/`longitude` (the same rules apply to doctors on `PUT /users/doctor/profile` with `clinic_address`).

| Sent | Result |
|---|---|
| `latitude` + `longitude` | Exact pin stored (`location_precision: "exact"`) |
| New `address` (or city/province) without a new pin | Address saved as typed; map location re-placed approximately |
| `latitude: null, longitude: null` | Pin removed; address placed approximately if possible |
| Only one of `latitude` / `longitude`, or out of range | `400` |

The response includes `location_updated`, `location_precision` when the location was worked out, and `location_warning` when it is not exact. Sending back the stored pin unchanged together with a new address counts as no pin, so the location follows the new address.

**Response (201 Created):**
```json
{
  "success": true,
  "message": "Signup successful. Please verify your email.",
  "pharmacyId": "phm_abc123def456",
  "email": "pharmacy@example.com"
}
```

---

#### POST `/users/pharmacy/verify-email`
**Request Body:**
```json
{
  "email": "pharmacy@example.com",
  "otp": "123456"
}
```

**Response (200 OK):**
```json
{
  "success": true,
  "message": "Email verified successfully. Account activated.",
  "pharmacyId": "phm_abc123def456"
}
```

---

#### POST `/users/pharmacy/login`
**Request Body:**
```json
{
  "email": "pharmacy@example.com",
  "password": "SecurePassword123!"
}
```

**Response (200 OK - OTP Challenge):**
```json
{
  "success": true,
  "message": "OTP sent to registered email",
  "sessionId": "sess_xyz789",
  "requiresOTP": true
}
```

---

#### POST `/users/pharmacy/verify-otp`
**Request Body:**
```json
{
  "sessionId": "sess_xyz789",
  "otp": "654321"
}
```

**Response (200 OK):**
```json
{
  "success": true,
  "message": "Login successful",
  "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "refreshToken": "ref_token_123456",
  "pharmacyId": "phm_abc123def456",
  "role": "pharmacy",
  "expiresIn": 3600
}
```

---

## Profile

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/users/pharmacy/profile` | Pharmacy | Get pharmacy profile |
| PUT | `/users/pharmacy/profile` | Pharmacy | Update pharmacy profile |
| GET | `/users/pharmacy/sessions` | Pharmacy | List active sessions |
| GET | `/users/pharmacy/activity-log` | Pharmacy | View account activity log |

### Request & Response Examples

#### GET `/users/pharmacy/profile`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "pharmacyId": "phm_abc123def456",
    "email": "pharmacy@example.com",
    "pharmacyName": "City Pharmacy",
    "registrationNumber": "PHM-2024-001",
    "licenseNumber": "LIC-123456",
    "address": "123 Main St, City",
    "phone": "+1234567890",
    "city": "New York",
    "country": "USA",
    "currentTier": "Basic",
    "createdAt": "2026-01-15T10:30:00Z",
    "isVerified": true
  }
}
```

---

#### PUT `/users/pharmacy/profile`
**Request Body:**
```json
{
  "pharmacyName": "City Pharmacy - Updated",
  "phone": "+1234567891",
  "address": "456 Oak Avenue, City"
}
```

**Response (200 OK):**
```json
{
  "success": true,
  "message": "Profile updated successfully",
  "data": {
    "pharmacyId": "phm_abc123def456",
    "pharmacyName": "City Pharmacy - Updated",
    "phone": "+1234567891",
    "address": "456 Oak Avenue, City"
  }
}
```

---

#### GET `/users/pharmacy/sessions`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "activeSessions": [
      {
        "sessionId": "sess_xyz789",
        "loginTime": "2026-08-05T14:22:00Z",
        "lastActivity": "2026-08-05T15:30:45Z",
        "ipAddress": "192.168.1.100",
        "deviceType": "web",
        "location": "New York, USA"
      }
    ],
    "totalActive": 1
  }
}
```

---

## Tier Management

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| POST | `/users/pharmacy/upgrade-tier` | Pharmacy | **Disabled for now**: returns 403 `TIER_UPGRADES_DISABLED`. Admins change tiers |
| GET | `/users/pharmacy/current-tier` | Pharmacy | Get current tier and tier features |

### Tier Summary

| Tier | Features |
|------|----------|
| Basic | Standard dispensing, basic claim routing |
| Premium | Priority routing, enhanced analytics |
| Enterprise | Full routing control, compliance dashboard, custom agreements |

> **Note**: The tiers are `basic`, `premium` and `enterprise`. Every pharmacy is on Basic for now; only an admin can change a pharmacy's tier.

### Request & Response Examples

#### POST `/users/pharmacy/upgrade-tier`

Switched off for now. Every pharmacy is on Basic, and an admin changes a pharmacy's tier by moving it between pharmacy groups. Whatever the body, the response is:

**Response (403 Forbidden):**
```json
{
  "success": false,
  "code": "TIER_UPGRADES_DISABLED",
  "message": "Tier upgrades aren't available yet. Contact Pholders support to change your tier."
}
```

---

#### GET `/users/pharmacy/current-tier`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "currentTier": "Premium",
    "activeSince": "2026-08-05T15:45:00Z",
    "features": {
      "Standard dispensing": true,
      "Basic claim routing": true,
      "Priority routing": true,
      "Enhanced analytics": true,
      "Full routing control": false,
      "Compliance dashboard": false,
      "Custom agreements": false
    },
    "nextTierAvailable": "Enterprise",
    "upgradeCost": 299.99
  }
}
```

---

## Prescriptions — Dispensing (`/api/prescriptions`)

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/prescriptions/pharmacy/claimed` | Pharmacy | List all claimed prescriptions available for dispensing |
| GET | `/prescriptions/pharmacy/dispense-history` | Pharmacy | View dispensing history |
| GET | `/prescriptions/pharmacy/dispense-stats` | Pharmacy | View dispensing statistics |
| GET | `/prescriptions/pharmacy/medicines/:prescriptionId` | Pharmacy | View medicine details for a claimed prescription |
| POST | `/prescriptions/:prescriptionId/dispense` | Pharmacy | Dispense a prescription |

> **Claim Window**: Prescriptions have a **30-day** claim window, calculated automatically. Each prescription is one-time use per pharmacy.

> ⚠️ **Do not use `POST /prescriptions/:prescriptionId/dispense` for a prescription that has an order.**
> When a patient claims a prescription, an order is created automatically and shows up in
> `GET /orders/pharmacy/queue`. Work that order through the [order flow](#orders-apiorders)
> instead (accept → preparing → ready → picked_up). Marking the order `picked_up` dispenses the
> prescription for you: same audit record, QR code switched off, medications activated.
> The patient gets a notification at every step.
>
> Dispensing directly bypasses the order. The patient gets only one "medication dispensed"
> notification, never "accepted" or "ready for pickup", and the order stays `pending` in both apps.
> Keep this endpoint for prescriptions with no order.

### Request & Response Examples

#### GET `/prescriptions/pharmacy/claimed`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "claimedPrescriptions": [
      {
        "prescriptionId": "rx_123456",
        "patientName": "John Doe",
        "patientId": "pat_999",
        "doctorName": "Dr. Smith",
        "issuedDate": "2026-08-01T10:00:00Z",
        "claimDeadline": "2026-09-01T10:00:00Z",
        "status": "claimed",
        "medicines": [
          {
            "name": "Amoxicillin",
            "strength": "500mg",
            "quantity": 20,
            "daysSupply": 10
          }
        ]
      }
    ],
    "total": 1
  }
}
```

---

#### POST `/prescriptions/:prescriptionId/dispense`
**Request Body:**
```json
{
  "prescriptionId": "rx_123456",
  "dispensedMedicines": [
    {
      "medicineId": "med_789",
      "quantityDispensed": 20,
      "lotNumber": "LOT-2026-001",
      "expiryDate": "2027-08-05"
    }
  ],
  "dispensedDate": "2026-08-05T14:30:00Z",
  "notes": "Patient counseled on usage"
}
```

**Response (200 OK):**
```json
{
  "success": true,
  "message": "Prescription dispensed successfully",
  "data": {
    "prescriptionId": "rx_123456",
    "dispensingId": "disp_456789",
    "status": "dispensed",
    "dispensedDate": "2026-08-05T14:30:00Z",
    "patientName": "John Doe",
    "totalAmount": 45.99
  }
}
```

---

#### GET `/prescriptions/pharmacy/dispense-stats`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "stats": {
      "totalDispensed": 156,
      "thisMonth": 42,
      "thisWeek": 12,
      "averagePerDay": 5.2,
      "topMedicines": [
        {
          "name": "Paracetamol 500mg",
          "dispensedCount": 48
        },
        {
          "name": "Amoxicillin 500mg",
          "dispensedCount": 35
        }
      ]
    }
  }
}
```

---

## Prescription Claim Routing (`/api/users`)

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/users/pharmacy/claims/pending` | Pharmacy | Get pending incoming prescription claims |
| POST | `/users/pharmacy/claims/:routingId/accept` | Pharmacy | Accept a routed prescription claim |
| POST | `/users/pharmacy/claims/:routingId/reject` | Pharmacy | Reject a routed prescription claim |
| GET | `/users/pharmacy/performance/routing` | Pharmacy | Get pharmacy routing performance metrics |

### Request & Response Examples

#### GET `/users/pharmacy/claims/pending`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "pendingClaims": [
      {
        "routingId": "route_123456",
        "prescriptionId": "rx_789012",
        "patientName": "Jane Smith",
        "doctorName": "Dr. Johnson",
        "issuedDate": "2026-08-04T09:15:00Z",
        "claimDeadline": "2026-09-04T09:15:00Z",
        "medicines": [
          {
            "name": "Lisinopril 10mg",
            "quantity": 30,
            "daysSupply": 30
          }
        ],
        "status": "pending",
        "routedAt": "2026-08-04T12:00:00Z"
      }
    ],
    "totalPending": 1
  }
}
```

---

#### POST `/users/pharmacy/claims/:routingId/accept`
**Request Body:**
```json
{
  "routingId": "route_123456"
}
```

**Response (200 OK):**
```json
{
  "success": true,
  "message": "Claim accepted successfully",
  "data": {
    "routingId": "route_123456",
    "prescriptionId": "rx_789012",
    "status": "accepted",
    "acceptedAt": "2026-08-05T16:22:00Z",
    "claimDeadline": "2026-09-04T09:15:00Z"
  }
}
```

---

#### POST `/users/pharmacy/claims/:routingId/reject`
**Request Body:**
```json
{
  "routingId": "route_123456",
  "reason": "Out of stock"
}
```

**Response (200 OK):**
```json
{
  "success": true,
  "message": "Claim rejected successfully",
  "data": {
    "routingId": "route_123456",
    "status": "rejected",
    "rejectedAt": "2026-08-05T16:25:00Z",
    "reason": "Out of stock"
  }
}
```

---

#### GET `/users/pharmacy/performance/routing`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "metrics": {
      "acceptanceRate": 87.5,
      "rejectionRate": 12.5,
      "averageAcceptanceTime": "2.3 hours",
      "totalRouted": 120,
      "totalAccepted": 105,
      "totalRejected": 15,
      "thisMonth": {
        "routed": 42,
        "accepted": 38,
        "rejected": 4
      }
    }
  }
}
```

---

## Orders (`/api/orders`)

Claiming a prescription creates an order automatically (status `pending`, payment `cash` unless the
patient chose `medical_aid`). **This is the flow a pharmacy uses to fill a claimed prescription.**
Each status change notifies the patient (inbox + push) and emits a realtime `order:updated` event.

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/orders/pharmacy/queue` | Pharmacy | Incoming order queue (`?status=&search=&limit=&offset=`) |
| GET | `/orders/meta/statuses` | Any | Statuses and the allowed-transitions map (to build tabs and buttons) |
| GET | `/orders/:id` | Pharmacy/Patient | Order details with status history |
| PATCH | `/orders/:id/accept` | Pharmacy | Quote and accept (`pending` → `accepted`) |
| PATCH | `/orders/:id/reject` | Pharmacy | Decline (`pending`/`accepted` → `rejected`) |
| PATCH | `/orders/:id/status` | Pharmacy | Move to the next status (see below) |
| POST | `/orders/:id/claim` | Pharmacy | Record the medical-aid claim outcome (medical-aid orders only) |
| GET | `/orders/:id/dispense-suggestions` | Pharmacy | Inventory matches for each prescribed item |
| POST | `/orders/:id/dispense-items` | Pharmacy | Deduct stock for the items handed out (does not change status) |
| GET | `/orders/:id/dispensed` | Pharmacy | What has been deducted from stock for this order |

### The order flow and what the patient is told

**Cash:**

| Step | Call | Order status | Patient notification |
|------|------|--------------|----------------------|
| Patient claims prescription | (patient app) | `pending` | Order placed |
| 1. Accept | `PATCH /orders/:id/accept` | `accepted` | Pharmacy accepted your order |
| 2. Start preparing | `PATCH /orders/:id/status` `{"status":"preparing"}` | `preparing` | Pharmacy is preparing your order |
| 3. (optional) Deduct stock | `POST /orders/:id/dispense-items` | unchanged | none |
| 4. Ready | `PATCH /orders/:id/status` `{"status":"ready"}` | `ready` | Your order is ready for pickup |
| 5. Handed over | `PATCH /orders/:id/status` `{"status":"picked_up"}` | `picked_up` | Order completed |

Step 5 also marks the prescription **dispensed**: audit record, QR code switched off, the patient's
medication schedule activated, and the prescribing doctor notified. Do **not** also call
`POST /prescriptions/:id/dispense`.

**Medical aid:** after step 1, record the claim with `POST /orders/:id/claim`. This moves the order to
`awaiting_claim` and then to `claim_approved` or `claim_rejected`. The patient is notified at each
step. Then carry on from step 2. A medical-aid order cannot go to `preparing` without a claim decision.

**Declining:** `PATCH /orders/:id/reject` with a `reason`. The patient is told the pharmacy could not
fulfil the order, with the reason.

Allowed transitions (anything else returns `409` with `code: "INVALID_TRANSITION"`):

```
pending         -> accepted | rejected | cancelled
accepted        -> awaiting_claim | preparing | rejected | cancelled
awaiting_claim  -> claim_approved | claim_rejected | cancelled
claim_approved  -> preparing | cancelled
claim_rejected  -> preparing | cancelled
preparing       -> ready | cancelled
ready           -> picked_up | cancelled
```

`cancelled` is set by the patient or an admin, never by the pharmacy. `dispensed` is **not** an
order status.

### Request & Response Examples

All order mutations return the same shape: the updated order and the history row just written.

```json
{
  "success": true,
  "data": {
    "order": { "id": 20, "prescription_id": 48, "patient_id": 29, "pharmacy_id": 17,
               "status": "accepted", "payment_type": "cash", "total_amount": "120.00", "...": "..." },
    "history": { "order_id": 20, "from_status": "pending", "to_status": "accepted",
                 "actor_type": "pharmacy", "actor_id": 17, "notes": null }
  }
}
```

#### GET `/orders/pharmacy/queue`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "orders": [ { "id": 20, "prescription_id": 48, "status": "pending", "...": "..." } ],
    "pagination": { "limit": 50, "offset": 0, "returned": 1, "total": 1 }
  }
}
```

---

#### PATCH `/orders/:id/accept`
**Request Body:**
```json
{
  "total_amount": 120.00,
  "patient_responsibility": 0,
  "notes": "In stock"
}
```
`total_amount` is required. `patient_responsibility` and `notes` are optional.

---

#### PATCH `/orders/:id/reject`
**Request Body:**
```json
{ "reason": "Out of stock" }
```

---

#### PATCH `/orders/:id/status`
**Request Body:**
```json
{ "status": "ready", "notes": "Packed at counter 2" }
```
`status` is one of `awaiting_claim`, `preparing`, `ready`, `picked_up`.

---

#### POST `/orders/:id/claim`
**Request Body:**
```json
{
  "claim_number": "DH-123456",
  "amount_claimed": 120.00,
  "amount_paid": 100.00,
  "status": "partial",
  "rejection_reason": null,
  "notes": "Submitted via Discovery portal"
}
```
`status` is one of `approved`, `rejected`, `partial`, `paid`. `rejected` moves the order to
`claim_rejected`, and anything else moves it to `claim_approved`. The unpaid gap
(`amount_claimed - amount_paid`) becomes the patient's responsibility. The response also includes
the `claim` row.

**Errors:** `400` bad body · `404` not your order · `409` transition not allowed
(`code`: `INVALID_TRANSITION`, `CLAIM_REQUIRED`, `INVALID_PATH`, `REJECT_NOT_ALLOWED`).

---

## Public Endpoints

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/prescriptions/qr/:qrToken` | Public | Access prescription via QR code |
| GET | `/prescriptions/qr/:qrToken/status` | Public | Check QR code status |
| GET | `/legal/terms` | Public | Terms of service |
| GET | `/legal/privacy` | Public | Privacy policy |

### Request & Response Examples

#### GET `/prescriptions/qr/:qrToken`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "prescriptionId": "rx_qr_abc123",
    "patientName": "John Doe",
    "doctorName": "Dr. Smith",
    "issuedDate": "2026-08-01T10:00:00Z",
    "medicines": [
      {
        "name": "Amoxicillin",
        "strength": "500mg",
        "quantity": 20,
        "daysSupply": 10,
        "instructions": "Take one tablet three times daily"
      }
    ],
    "status": "active",
    "expiryDate": "2026-09-01T10:00:00Z"
  }
}
```

---

#### GET `/prescriptions/qr/:qrToken/status`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "qrToken": "qr_xyz789abc",
    "prescriptionId": "rx_qr_abc123",
    "status": "active",
    "issuedDate": "2026-08-01T10:00:00Z",
    "expiryDate": "2026-09-01T10:00:00Z",
    "dispensingStatus": "not_dispensed",
    "scans": 2
  }
}
```

---

#### GET `/legal/terms`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "title": "Terms of Service",
    "lastUpdated": "2026-01-01T00:00:00Z",
    "content": "Terms and conditions content here..."
  }
}
```

---

#### GET `/legal/privacy`
**Response (200 OK):**
```json
{
  "success": true,
  "data": {
    "title": "Privacy Policy",
    "lastUpdated": "2026-01-01T00:00:00Z",
    "content": "Privacy policy content here..."
  }
}
```

---

## Error Responses

All endpoints may return error responses in the following format:

### Common Error Response
```json
{
  "success": false,
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable error message"
  }
}
```

### HTTP Status Codes
- `200 OK` — Request succeeded
- `201 Created` — Resource created successfully
- `400 Bad Request` — Invalid request parameters
- `401 Unauthorized` — Missing or invalid authentication token
- `403 Forbidden` — Insufficient permissions
- `404 Not Found` — Resource not found
- `409 Conflict` — Request conflicts with current state
- `500 Internal Server Error` — Server-side error

### Example Error Response (401 Unauthorized)
```json
{
  "success": false,
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Invalid or expired authentication token"
  }
}
```
