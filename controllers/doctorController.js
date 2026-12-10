const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { query, pool } = require('../config/db');
const Doctor = require('../models/Doctor');
const MedicalAid = require('../models/MedicalAid');
const OTP = require('../models/OTP');
const Session = require('../models/Session');
const AuditLog = require('../models/AuditLog');
const PasswordValidator = require('../utils/passwordValidator');
const emailService = require('../services/emailService');
const adminNotifications = require('../services/adminNotifications');
const GeolocationService = require('../services/geolocationService');
const GeocodingService = require('../services/geocodingService');
const storage = require('../services/storage');
const doctorNotifications = require('../services/doctorNotifications');
const { normalizeSupportedImage } = require('../utils/imageUpload');
const { containerMemoryLimitBytes } = require('../utils/containerMemory');
const {
  issueTrustedToday,
  isTrustedToday,
  MAX_WRONG_LOGIN_CODES,
  LOGIN_CODE_MINUTES,
} = require('../utils/doctorTwoFactor');

const DOCTOR_PROFILE_IMAGE_FOLDER = 'doctor-profile-images';

// Password reset: how long an emailed code lasts, and how many wrong codes
// are allowed before it stops working.
const DOCTOR_RESET_CODE_MINUTES = 15;
const DOCTOR_RESET_MAX_WRONG_CODES = 5;

/**
 * Issue the doctor's JWT, record the session and answer the sign-in.
 *
 * Shared by the password login and the two-factor code step, so both hand
 * back the same 24-hour token and the same response shape.
 */
async function startDoctorSession(req, res, doctor, { ipAddress, userAgent, trustedDeviceToken } = {}) {
  const token = jwt.sign(
    {
      id: doctor.id,
      email: doctor.email,
      role: 'doctor',
      firstName: doctor.first_name,
      lastName: doctor.last_name
    },
    process.env.JWT_SECRET || 'jwtSecret',
    { expiresIn: '24h' }
  );

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  await Session.create(doctor.id, 'doctor', tokenHash, ipAddress, userAgent, {
    userAgent,
    ipAddress,
    timestamp: new Date().toISOString()
  });

  await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', doctor.email, 'login', 'success');

  return res.status(200).json({
    success: true,
    message: 'Login successful. You can now sign prescriptions.',
    data: {
      token,
      doctorId: doctor.id,
      firstName: doctor.first_name,
      lastName: doctor.last_name,
      email: doctor.email,
      hpcsaNumber: doctor.hpcsa_number,
      ...(trustedDeviceToken ? { trustedDeviceToken } : {}),
      sessionInfo: {
        expiresIn: '8 hours',
        canSignPrescriptions: true,
        createdAt: new Date().toISOString()
      }
    }
  });
}

// One removal peaks at roughly 1GB of resident memory, so anything under
// this has no business attempting it. The margin is for the rest of the
// server, which still has to answer every other request while it runs.
const BACKGROUND_REMOVAL_MIN_BYTES = 2 * 1024 * 1024 * 1024;

let memoryVerdictLogged = false;

/**
 * Whether to cut the background out here, on the server.
 *
 * Off unless switched on with DOCTOR_BG_REMOVAL=server, and refused anyway
 * on a machine too small to survive it. Both halves matter: the flag was
 * switched on once in good faith, and every doctor photo uploaded after
 * that killed the API — an empty 502 for them and about a minute of
 * downtime for the patient and pharmacy apps too, because an out-of-memory
 * kill is not an exception and no try/catch can see it coming.
 *
 * A setting that can take the platform down should not be taken at its
 * word, so the machine is asked as well, and the reason goes in the boot
 * log rather than appearing later as a mystery.
 *
 * None of this costs the feature anything: the doctor web app cuts the
 * background out in the browser and uploads a transparent PNG.
 */
function backgroundRemovalEnabled() {
  if (String(process.env.DOCTOR_BG_REMOVAL || '').toLowerCase() !== 'server') {
    return false;
  }

  const limit = containerMemoryLimitBytes();
  const enough = limit === null || limit >= BACKGROUND_REMOVAL_MIN_BYTES;

  if (!memoryVerdictLogged) {
    memoryVerdictLogged = true;
    const gb = (bytes) => (bytes / (1024 * 1024 * 1024)).toFixed(1);
    if (enough) {
      console.log('🖼️  Doctor profile background removal: ON, on the server '
        + `(${limit === null ? 'memory limit unknown' : gb(limit) + 'GB available'})`);
    } else {
      console.warn('⚠️  DOCTOR_BG_REMOVAL=server is set, but this machine has '
        + `only ${gb(limit)}GB and one removal needs about 1GB. Ignoring it: `
        + 'enabling it here kills the whole API on every photo upload. The '
        + 'doctor web app does this in the browser instead, so nothing is '
        + 'lost. Remove the variable, or move to a 2GB instance.');
    }
  }

  return enough;
}

/**
 * Loaded only when the feature is switched on, because requiring it pulls
 * the ONNX runtime and its model into the process at startup — a cost every
 * boot pays for something that is normally never called.
 */
function loadStripBackground() {
  // eslint-disable-next-line global-require
  return require('../utils/backgroundRemoval').stripBackground;
}

// Doctor.update writes every key it is given straight into the SQL as a
// column name, so profile updates may only reach these columns.
const EDITABLE_PROFILE_COLUMNS = new Set([
  'first_name', 'last_name', 'phone', 'specialization', 'experience',
  'clinic_name', 'city', 'province', 'suburb', 'qualification', 'address',
  'clinic_address', 'zip_code', 'consultation_fee', 'currency', 'bio',
  'details', 'availability', 'opens_at', 'closes_at', 'latitude', 'longitude',
  'notification_preferences'
]);

// Fields a client may echo back from GET /doctor/profile but cannot change
// here. They are dropped rather than rejected.
const READ_ONLY_PROFILE_COLUMNS = new Set([
  'id', 'email', 'password_hash', 'hpcsa_number', 'profile_image', 'status',
  'email_verified', 'email_verified_at', 'rating', 'review_count', 'full_name',
  'tier', 'created_at', 'updated_at', 'two_fa_enabled'
]);

// Names from the published API docs that don't follow from camelCase alone.
const PROFILE_FIELD_ALIASES = {
  years_of_experience: 'experience',
  hospital_affiliation: 'clinic_name'
};

/**
 * Maps a profile update body onto doctors columns, accepting snake_case or
 * camelCase keys. Returns the unrecognised keys so the caller can refuse them.
 */
function toProfileColumns(body) {
  const columns = {};
  const unknown = [];

  for (const [key, value] of Object.entries(body)) {
    const snake = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    const column = PROFILE_FIELD_ALIASES[snake] || snake;

    if (EDITABLE_PROFILE_COLUMNS.has(column)) {
      columns[column] = value;
    } else if (!READ_ONLY_PROFILE_COLUMNS.has(column)) {
      unknown.push(key);
    }
  }

  return { columns, unknown };
}

function buildProfileImageUrl(req, filename) {
  return `${req.protocol}://${req.get('host')}/api/users/doctor/profile-images/${filename}`;
}

function profileImageStorageKey(profileImageUrl) {
  if (typeof profileImageUrl !== 'string') return null;

  try {
    const match = new URL(profileImageUrl).pathname
      .match(/\/api\/users\/doctor\/profile-images\/([^/]+)$/);
    if (!match) return null;

    const key = `${DOCTOR_PROFILE_IMAGE_FOLDER}/${decodeURIComponent(match[1])}`;
    return storage.isSafeKey(key) ? key : null;
  } catch (_) {
    return null;
  }
}

/**
 * Build a display-ready doctor name with the "Dr" title prefix.
 * Every row in the doctors table is a doctor, so the prefix is implicit
 * and we don't store it in the database.
 */
function buildDisplayName(doctor) {
  const first = (doctor.first_name || '').trim();
  const last = (doctor.last_name || '').trim();
  const full = `${first} ${last}`.trim();
  return full ? `Dr ${full}` : null;
}

/**
 * Doctor Controller
 * Handles doctor authentication and profile management
 */

class DoctorController {
  /**
   * Doctor Signup/Registration
   */
  static async signup(req, res) {
    try {
      const {
        first_name,
        last_name,
        email,
        phone,
        password,
        hpcsa_number,
        specialization,
        experience,
        clinic_name,
        city,
        province,
        clinic_address,
        bio
      } = req.body;

      // Validate required fields
      if (!first_name || !last_name || !email || !phone || !password || !hpcsa_number || !specialization || !experience || !clinic_name || !city || !province || !clinic_address) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'signup', 'failed', 'Missing required fields');
        return res.status(400).json({
          success: false,
          message: 'All fields are required: first_name, last_name, email, phone, password, hpcsa_number, specialization, experience, clinic_name, city, province, clinic_address'
        });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'signup', 'failed', 'Invalid email format');
        return res.status(400).json({
          success: false,
          message: 'Invalid email format'
        });
      }

      // Validate password strength
      const passwordValidation = PasswordValidator.validate(password);
      if (!passwordValidation.valid) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'signup', 'failed', `Weak password: ${passwordValidation.errors.join(', ')}`);
        return res.status(400).json({
          success: false,
          message: 'Password does not meet security requirements',
          errors: passwordValidation.errors,
          strength: PasswordValidator.getStrengthDescription(PasswordValidator.getStrength(password))
        });
      }

      // Check if email already exists
      const existingDoctor = await Doctor.findByEmail(email);
      if (existingDoctor) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'signup', 'failed', 'Email already registered');
        return res.status(409).json({
          success: false,
          message: 'Email already registered'
        });
      }

      // Check if HPCSA number already exists
      const existingHpcsa = await Doctor.findByHpcsaNumber(hpcsa_number);
      if (existingHpcsa) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'signup', 'failed', 'HPCSA number already registered');
        return res.status(409).json({
          success: false,
          message: 'HPCSA number already registered'
        });
      }

      // The exact address is kept as typed. It used to be replaced by the
      // geocoder's label ("Johannesburg, Gauteng, South Africa"), and a
      // street address the geocoder could not find refused the signup.
      const finalClinicAddress = String(clinic_address).trim();
      const pin = GeocodingService.parsePin(req.body.latitude, req.body.longitude);
      if (pin.error) {
        return res.status(400).json({ success: false, message: pin.error });
      }
      const location = await GeocodingService.resolveLocation({
        pin,
        address: finalClinicAddress,
        suburb: req.body.suburb,
        city,
        province
      });
      const finalLatitude = location.latitude;
      const finalLongitude = location.longitude;

      // Hash password
      const saltRounds = 10;
      const password_hash = await bcrypt.hash(password, saltRounds);

      // Create new doctor
      const newDoctor = await Doctor.create({
        first_name,
        last_name,
        email,
        phone,
        hpcsa_number,
        specialization,
        experience,
        clinic_name,
        city,
        province,
        latitude: finalLatitude,
        longitude: finalLongitude,
        clinic_address: finalClinicAddress,
        password_hash,
        bio
      });

      // Log successful signup
      await AuditLog.logSecurityEvent(req, newDoctor.id, 'doctor', email, 'signup', 'success');
      adminNotifications.providerJoined('doctor', newDoctor);

      delete newDoctor.password_hash;

      res.status(201).json({
        success: true,
        message: 'Doctor registered successfully. Please log in.',
        data: { 
          doctor: newDoctor,
          location_info: {
            latitude: finalLatitude,
            longitude: finalLongitude,
            clinic_address: finalClinicAddress,
            precision: location.precision
          },
          ...(GeocodingService.locationWarning(location.precision)
            ? { location_warning: GeocodingService.locationWarning(location.precision) }
            : {})
        }
      });

    } catch (error) {
      console.error('Doctor signup error:', error);
      res.status(500).json({
        success: false,
        message: 'Error registering doctor',
        error: error.message
      });
    }
  }

  /**
   * Doctor Login - initiates OTP flow
   */
  static async login(req, res) {
    try {
      const { email, password } = req.body;
      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
      const userAgent = req.headers['user-agent'] || 'unknown';
      const deviceId = req.headers['x-device-id'] || crypto.randomBytes(16).toString('hex');
      const deviceFingerprint = req.headers['x-device-fingerprint'] || crypto.randomBytes(32).toString('hex');

      if (!email || !password) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'login', 'failed', 'Missing email or password');
        return res.status(400).json({
          success: false,
          message: 'Email and password are required'
        });
      }

      // Check for suspicious activity
      const failedAttempts = await AuditLog.getFailedLoginAttempts(email, 1);
      if (failedAttempts >= 5) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'login_failed', 'failed', `Too many failed attempts: ${failedAttempts}`);
        return res.status(429).json({
          success: false,
          message: 'Too many failed login attempts. Please try again later or contact support.'
        });
      }

      const doctor = await Doctor.findByEmail(email);
      if (!doctor) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'login', 'failed', 'Doctor not found');
        return res.status(403).json({
          success: false,
          message: 'No doctor account found with this email. Please use the correct login page.'
        });
      }

      if (doctor.status !== 'active') {
        await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'login', 'failed', 'Account inactive');
        return res.status(403).json({
          success: false,
          message: 'Account is inactive. Please contact support.'
        });
      }

      const isPasswordValid = await bcrypt.compare(password, doctor.password_hash);
      if (!isPasswordValid) {
        await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'login_failed', 'failed', 'Invalid password');
        return res.status(401).json({
          success: false,
          message: 'Invalid email or password'
        });
      }

      // Two-factor: the first sign-in of the day on this browser needs the
      // emailed code. The session is only created once it is verified.
      if (doctor.two_fa_enabled && !isTrustedToday(req.body.trusted_device_token, doctor)) {
        const otp = await OTP.create(doctor.id, 'login', 'doctor', LOGIN_CODE_MINUTES);
        try {
          await emailService.sendOTP(doctor.email, otp.otp_code, doctor.first_name);
        } catch (emailError) {
          console.error('Doctor sign-in code email failed:', emailError.message);
          await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'otp_generated', 'failed', `Email error: ${emailError.message}`);
          return res.status(500).json({
            success: false,
            message: 'We could not email your sign-in code. Please try again in a few minutes.'
          });
        }
        await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'otp_generated', 'success', 'Two-factor sign-in');
        return res.status(200).json({
          success: true,
          message: 'We emailed you a 6-digit sign-in code.',
          data: { requiresOtp: true, email: doctor.email, expiresInMinutes: LOGIN_CODE_MINUTES }
        });
      }

      return startDoctorSession(req, res, doctor, { ipAddress, userAgent });

    } catch (error) {
      console.error('Doctor login error:', error);
      res.status(500).json({
        success: false,
        message: 'Error logging in',
        error: error.message
      });
    }
  }

  /**
   * Complete a two-factor sign-in with the emailed code.
   * Body: { email, otp_code }
   *
   * Signs the doctor in exactly as a normal login does, and also returns a
   * trustedDeviceToken: sent back with later logins, it skips the code on this
   * browser until midnight. Wrong codes count towards the same hourly lockout
   * as wrong passwords, and once it is reached the code stops working.
   */
  static async verifyOTP(req, res) {
    try {
      const email = String(req.body?.email || '').trim();
      const code = String(req.body?.otp_code || req.body?.otp || '').trim();
      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
      const userAgent = req.headers['user-agent'] || 'unknown';

      if (!email || !code) {
        return res.status(400).json({
          success: false,
          message: 'Enter the 6-digit code from the email'
        });
      }

      const doctor = await Doctor.findByEmail(email);
      if (!doctor) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'otp_failed', 'failed', 'Doctor not found');
        return res.status(401).json({
          success: false,
          message: 'That code is wrong or has expired. Sign in again to get a new one.'
        });
      }

      const failedAttempts = await AuditLog.getFailedLoginAttempts(email, 1);
      if (failedAttempts >= MAX_WRONG_LOGIN_CODES) {
        await query(
          `UPDATE otps SET is_used = true
           WHERE user_id = $1 AND user_type = 'doctor' AND purpose = 'login' AND is_used = false`,
          [doctor.id]
        );
        return res.status(429).json({
          success: false,
          message: 'Too many failed attempts. Please wait an hour, then sign in again.'
        });
      }

      const otpResult = await OTP.verify(doctor.id, code, 'login', 'doctor');
      if (!otpResult.valid) {
        await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'otp_failed', 'failed', 'Invalid or expired OTP');
        return res.status(401).json({
          success: false,
          message: 'That code is wrong or has expired. Check the latest email, or sign in again to get a new one.'
        });
      }

      await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'otp_verified', 'success', 'Two-factor sign-in');
      return startDoctorSession(req, res, doctor, {
        ipAddress,
        userAgent,
        trustedDeviceToken: issueTrustedToday(doctor),
      });

    } catch (error) {
      console.error('Doctor verify OTP error:', error);
      res.status(500).json({
        success: false,
        message: 'Error verifying your code',
        error: error.message
      });
    }
  }

  /**
   * Two-factor settings for the signed-in doctor.
   *
   * Turning it on emails a code that must be entered, which proves the email
   * address actually receives them before the doctor depends on it. Turning
   * it off needs the current password.
   */
  static async startTwoFactorEnable(req, res) {
    try {
      const doctor = await Doctor.findById(req.user.id);
      if (!doctor) return res.status(404).json({ success: false, message: 'Doctor not found' });
      if (doctor.two_fa_enabled) {
        return res.status(400).json({ success: false, message: 'Two-factor sign-in is already on' });
      }
      const otp = await OTP.create(doctor.id, 'twofa_enable', 'doctor', LOGIN_CODE_MINUTES);
      await emailService.sendOTP(doctor.email, otp.otp_code, doctor.first_name);
      await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', doctor.email, 'twofa_enable_started', 'success', 'method=email');
      res.json({
        success: true,
        message: `We emailed a 6-digit code to ${doctor.email}. Enter it to turn on two-factor sign-in.`,
        data: { email: doctor.email }
      });
    } catch (error) {
      console.error('Doctor 2FA start error:', error);
      res.status(500).json({ success: false, message: 'We could not send the code. Please try again.' });
    }
  }

  static async confirmTwoFactorEnable(req, res) {
    try {
      const code = String(req.body?.code || '').trim();
      if (!code) return res.status(400).json({ success: false, message: 'Enter the 6-digit code from the email' });
      const doctor = await Doctor.findById(req.user.id);
      if (!doctor) return res.status(404).json({ success: false, message: 'Doctor not found' });

      const check = await OTP.verify(doctor.id, code, 'twofa_enable', 'doctor');
      if (!check.valid) {
        await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', doctor.email, 'twofa_enable_verify', 'failed', check.message);
        return res.status(400).json({
          success: false,
          message: 'That code is wrong or has expired. Request a new one and try again.'
        });
      }
      await Doctor.update(doctor.id, { two_fa_enabled: true });
      await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', doctor.email, 'twofa_enabled', 'success');
      res.json({
        success: true,
        message: 'Two-factor sign-in is on. Each browser will ask for an emailed code on the first sign-in of the day.',
        // This browser has just proved the code, so it need not ask again today.
        data: { twoFaEnabled: true, trustedDeviceToken: issueTrustedToday(doctor) }
      });
    } catch (error) {
      console.error('Doctor 2FA enable error:', error);
      res.status(500).json({ success: false, message: 'We could not turn on two-factor sign-in' });
    }
  }

  static async disableTwoFactor(req, res) {
    try {
      const password = String(req.body?.current_password || req.body?.currentPassword || '');
      if (!password) return res.status(400).json({ success: false, message: 'Enter your current password' });
      const doctor = await Doctor.findById(req.user.id);
      if (!doctor) return res.status(404).json({ success: false, message: 'Doctor not found' });

      if (!(await bcrypt.compare(password, doctor.password_hash))) {
        await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', doctor.email, 'twofa_disable', 'failed', 'Wrong password');
        return res.status(400).json({ success: false, message: 'Your current password is not right' });
      }
      await Doctor.update(doctor.id, { two_fa_enabled: false });
      await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', doctor.email, 'twofa_disabled', 'success');
      res.json({ success: true, message: 'Two-factor sign-in is off.', data: { twoFaEnabled: false } });
    } catch (error) {
      console.error('Doctor 2FA disable error:', error);
      res.status(500).json({ success: false, message: 'We could not turn off two-factor sign-in' });
    }
  }

  /**
   * Doctor Logout
   */
  static async logout(req, res) {
    try {
      const doctorId = req.user.id;
      const sessionId = req.authSession?.id;

      if (sessionId) {
        await Session.revoke(sessionId, 'User logout');
        await AuditLog.logSecurityEvent(req, doctorId, 'doctor', req.user.email, 'logout', 'success');
      }

      res.status(200).json({
        success: true,
        message: 'Logged out successfully'
      });

    } catch (error) {
      console.error('Logout error:', error);
      res.status(500).json({
        success: false,
        message: 'Error logging out',
        error: error.message
      });
    }
  }

  /**
   * Get Active Sessions
   */
  static async getSessions(req, res) {
    try {
      const doctorId = req.user.id;

      const sessions = await Session.getUserActiveSessions(doctorId, 'doctor');

      res.status(200).json({
        success: true,
        data: {
          sessions,
          count: sessions.length
        }
      });

    } catch (error) {
      console.error('Get sessions error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching sessions',
        error: error.message
      });
    }
  }

  /**
   * Sign out one of the doctor's other devices. Only their own sessions can
   * be ended, and the one making the request is not among them: that is
   * what Log out is for.
   */
  static async revokeSession(req, res) {
    try {
      const doctorId = req.user.id;
      const sessionId = String(req.params.sessionId || '');
      if (!sessionId) {
        return res.status(400).json({ success: false, message: 'Session id required' });
      }
      if (req.authSession?.id && String(req.authSession.id) === sessionId) {
        return res.status(400).json({
          success: false,
          message: 'That is this device. Use Log out to sign out here.'
        });
      }

      const revoked = await Session.revokeOwn(sessionId, doctorId, 'doctor');
      if (!revoked) {
        return res.status(404).json({ success: false, message: 'No such active session' });
      }
      await AuditLog.logSecurityEvent(req, doctorId, 'doctor', req.user.email, 'session_revoked', 'success');
      res.json({ success: true, data: { sessionId } });
    } catch (error) {
      console.error('Revoke session error:', error);
      res.status(500).json({ success: false, message: 'Error signing out that device' });
    }
  }

  /**
   * Sign out every device except the one making the request.
   */
  static async revokeOtherSessions(req, res) {
    try {
      const doctorId = req.user.id;
      const currentSessionId = req.authSession?.id;
      if (!currentSessionId) {
        return res.status(400).json({
          success: false,
          message: 'This sign-in has no session to keep, so nothing was changed'
        });
      }
      const revoked = await Session.revokeAllExcept(doctorId, 'doctor', currentSessionId, 'Signed out by the doctor');
      await AuditLog.logSecurityEvent(req, doctorId, 'doctor', req.user.email, 'sessions_revoked', 'success', `${revoked.length} other sessions`);
      res.json({ success: true, data: { revoked: revoked.length } });
    } catch (error) {
      console.error('Revoke other sessions error:', error);
      res.status(500).json({ success: false, message: 'Error signing out your other devices' });
    }
  }

  /**
   * Change the password while signed in. Needs the current one, follows the
   * signup rules, and signs out every other device: someone who knew the
   * old password should not stay signed in with it.
   */
  static async changePassword(req, res) {
    try {
      const doctorId = req.user.id;
      const { currentPassword, newPassword } = req.body || {};
      if (!currentPassword || !newPassword) {
        return res.status(400).json({
          success: false,
          message: 'Your current password and a new one are both needed'
        });
      }

      const doctor = await Doctor.findById(doctorId);
      if (!doctor) {
        return res.status(404).json({ success: false, message: 'Doctor not found' });
      }

      const matches = await bcrypt.compare(String(currentPassword), doctor.password_hash);
      if (!matches) {
        await AuditLog.logSecurityEvent(req, doctorId, 'doctor', doctor.email, 'password_change', 'failed', 'Wrong current password');
        return res.status(400).json({ success: false, message: 'Your current password is not right' });
      }

      if (String(newPassword) === String(currentPassword)) {
        return res.status(400).json({
          success: false,
          message: 'The new password must be different from the current one'
        });
      }

      const validation = PasswordValidator.validate(String(newPassword));
      if (!validation.valid) {
        return res.status(400).json({
          success: false,
          message: validation.errors.join('. '),
          errors: validation.errors
        });
      }

      const password_hash = await bcrypt.hash(String(newPassword), 10);
      await Doctor.update(doctorId, { password_hash });

      let signedOut = 0;
      if (req.authSession?.id) {
        signedOut = (await Session.revokeAllExcept(doctorId, 'doctor', req.authSession.id, 'Password changed')).length;
      }
      await AuditLog.logSecurityEvent(req, doctorId, 'doctor', doctor.email, 'password_change', 'success');

      res.json({ success: true, message: 'Password changed', data: { otherDevicesSignedOut: signedOut } });
    } catch (error) {
      console.error('Change password error:', error);
      res.status(500).json({ success: false, message: 'Error changing your password' });
    }
  }

  /**
   * Forgot password: email the doctor a 6-digit reset code.
   *
   * The patient flow (POST /users/forgot-password) only looks in the patients
   * table, so a doctor's email was never found there. Doctors get their own
   * pair of endpoints. The answer is the same whether or not the email has an
   * account, so the form cannot be used to find out who is registered.
   */
  static async forgotPassword(req, res) {
    const genericResponse = {
      success: true,
      message: 'If a doctor account exists for this email, a 6-digit reset code has been sent. Check your inbox and spam folder.'
    };
    try {
      const email = String(req.body?.email || '').trim();
      if (!email) {
        return res.status(400).json({ success: false, message: 'Enter your email address' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, message: 'Enter a valid email address' });
      }

      const doctor = await Doctor.findByEmail(email);
      if (!doctor) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'forgot_password', 'failed', 'Doctor not found');
        return res.json(genericResponse);
      }

      // Creating a code marks any earlier unused reset code as used.
      const otp = await OTP.create(doctor.id, 'password_reset', 'doctor', DOCTOR_RESET_CODE_MINUTES);
      try {
        await emailService.sendPasswordResetOTP(doctor.email, otp.otp_code, doctor.first_name);
      } catch (emailError) {
        console.error('Doctor password reset email failed:', emailError.message);
        await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'forgot_password', 'failed', `Email error: ${emailError.message}`);
        return res.status(500).json({
          success: false,
          message: 'We could not send the reset code. Please try again in a few minutes.'
        });
      }

      await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'forgot_password', 'success');
      res.json(genericResponse);
    } catch (error) {
      console.error('Doctor forgot password error:', error);
      res.status(500).json({ success: false, message: 'Error sending the reset code' });
    }
  }

  /**
   * Reset password with the emailed code.
   *
   * One call checks the code and sets the password, so no reset token is
   * needed (the patient token table references patients only). The password
   * is checked first so a weak one does not use up the code. After
   * DOCTOR_RESET_MAX_WRONG_CODES wrong codes the code stops working and a new
   * one must be requested. Wrong codes are logged as 'password_reset' failures,
   * which the login lockout does not count.
   */
  static async resetPassword(req, res) {
    const invalidCode = {
      success: false,
      message: 'That code is wrong or has expired. Check the latest email, or request a new code.'
    };
    try {
      const body = req.body || {};
      const email = String(body.email || '').trim();
      const code = String(body.otp || body.otp_code || '').trim();
      const newPassword = String(body.new_password || body.newPassword || '');
      const confirmPassword = String(body.confirm_password || body.confirmPassword || '');

      if (!email || !code || !newPassword) {
        return res.status(400).json({
          success: false,
          message: 'Your email, the 6-digit code and a new password are all needed'
        });
      }
      if (newPassword !== confirmPassword) {
        return res.status(400).json({ success: false, message: 'The two passwords do not match' });
      }
      const validation = PasswordValidator.validate(newPassword);
      if (!validation.valid) {
        return res.status(400).json({
          success: false,
          message: validation.errors.join('. '),
          errors: validation.errors
        });
      }

      const doctor = await Doctor.findByEmail(email);
      if (!doctor) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'password_reset', 'failed', 'Doctor not found');
        return res.status(400).json(invalidCode);
      }

      const wrongCodes = await AuditLog.countRecentEvents(email, 'password_reset', DOCTOR_RESET_CODE_MINUTES);
      if (wrongCodes >= DOCTOR_RESET_MAX_WRONG_CODES) {
        // Burn the code so guessing cannot continue on it.
        await query(
          `UPDATE otps SET is_used = true
           WHERE user_id = $1 AND user_type = 'doctor' AND purpose = 'password_reset' AND is_used = false`,
          [doctor.id]
        );
        return res.status(429).json({
          success: false,
          message: 'Too many wrong codes. Request a new code and try again in 15 minutes.'
        });
      }

      const check = await OTP.verify(doctor.id, code, 'password_reset', 'doctor');
      if (!check.valid) {
        await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'password_reset', 'failed', check.message);
        return res.status(400).json(invalidCode);
      }

      const password_hash = await bcrypt.hash(newPassword, 10);
      await Doctor.update(doctor.id, { password_hash });

      // Anyone who was signed in with the old password is signed out.
      try {
        await Session.invalidateUserSessions(doctor.id, 'doctor', 'Password reset');
      } catch (sessionError) {
        console.error('Doctor session invalidation after reset failed:', sessionError.message);
      }
      await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'reset_password', 'success');

      try {
        await emailService.sendPasswordResetConfirmation(doctor.email, doctor.first_name);
      } catch (emailError) {
        console.error('Doctor reset confirmation email failed (non-blocking):', emailError.message);
      }

      res.json({ success: true, message: 'Your password has been reset. You can now sign in with it.' });
    } catch (error) {
      console.error('Doctor reset password error:', error);
      res.status(500).json({ success: false, message: 'Error resetting your password' });
    }
  }

  /**
   * Get Activity Log
   */
  static async getActivityLog(req, res) {
    try {
      const doctorId = req.user.id;
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);

      const activityLog = await AuditLog.getUserActivity(doctorId, 'doctor', limit);

      res.status(200).json({
        success: true,
        data: {
          activities: activityLog,
          count: activityLog.length
        }
      });

    } catch (error) {
      console.error('Get activity log error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching activity log',
        error: error.message
      });
    }
  }

  /**
   * Get Doctor Profile
   */
  /**
   * The medical aid schemes a doctor can say they accept.
   *
   * Any signed-in role can read it: the doctor needs it to populate the
   * picker, and the patient app needs the names to show cover.
   */
  static async getMedicalAidCatalogue(req, res) {
    try {
      const schemes = await MedicalAid.listCatalogue();
      res.status(200).json({
        success: true,
        data: { total: schemes.length, schemes }
      });
    } catch (error) {
      console.error('Get medical aid catalogue error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching medical aid schemes',
        error: error.message
      });
    }
  }

  static async getProfile(req, res) {
    try {
      const doctorId = req.user.id;

      const doctor = await Doctor.findById(doctorId);
      if (!doctor) {
        return res.status(404).json({
          success: false,
          message: 'Doctor not found'
        });
      }

      delete doctor.password_hash;

      // Which medical aids this doctor accepts. Phase 1 needs it so patients
      // can find a doctor covered by their plan.
      doctor.medicalAids = await MedicalAid.getForDoctor(doctorId);

      res.status(200).json({
        success: true,
        data: doctor
      });

    } catch (error) {
      console.error('Get doctor profile error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching profile',
        error: error.message
      });
    }
  }

  /**
   * GET /api/users/doctor/profile-images/:filename
   *
   * Doctor profile images appear in patient-facing provider listings. The
   * random filename makes this public route unguessable while Cloudinary
   * remains private behind the application proxy.
   */
  static async serveProfileImage(req, res) {
    try {
      const key = `${DOCTOR_PROFILE_IMAGE_FOLDER}/${req.params.filename}`;
      if (!storage.isSafeKey(key)) {
        return res.status(400).json({ success: false, message: 'Invalid path' });
      }

      let stored;
      try {
        stored = await storage.get(key);
      } catch (error) {
        if (error && error.code === 'STORAGE_NOT_FOUND') {
          return res.status(404).json({ success: false, message: 'Profile image not found' });
        }
        throw error;
      }

      res.setHeader('Content-Type', stored.contentType || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.send(stored.buffer);
    } catch (error) {
      console.error('Serve doctor profile image error:', error);
      return res.status(500).json({ success: false, message: 'Error loading profile image' });
    }
  }

  /**
   * PUT /api/users/doctor/profile/image
   */
  static async uploadProfileImage(req, res) {
    let uploadedKey = null;

    try {
      const doctorId = req.user.id;
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: 'No image file provided (field: image)'
        });
      }
      const image = normalizeSupportedImage(req.file);
      if (!image) {
        return res.status(400).json({
          success: false,
          message: 'Only valid JPEG, PNG, or WEBP images are allowed for profile images'
        });
      }

      const doctor = await Doctor.findById(doctorId);
      if (!doctor) {
        return res.status(404).json({ success: false, message: 'Doctor not found' });
      }

      // A photo cut out in the browser already arrives as a transparent PNG
      // and is stored as it is. Cutting out here is off by default — see
      // backgroundRemovalEnabled above for why.
      let stored = { buffer: req.file.buffer, mimetype: image.mimeType };
      let extension = image.extension;

      if (backgroundRemovalEnabled()) {
        try {
          stored = {
            buffer: await loadStripBackground()(req.file.buffer, image.mimeType),
            mimetype: 'image/png'
          };
          extension = '.png';
        } catch (backgroundError) {
          // Keep the photo rather than lose the upload over its background.
          console.error('Doctor profile background removal failed, storing the '
            + 'photo as uploaded:', backgroundError);
        }
      }

      const suffix = crypto.randomBytes(8).toString('hex');
      const filename = `doctor_${doctorId}_${Date.now()}_${suffix}${extension}`;
      uploadedKey = await storage.put(stored, DOCTOR_PROFILE_IMAGE_FOLDER, filename);

      const profileImageUrl = buildProfileImageUrl(req, filename);
      const updatedDoctor = await Doctor.update(doctorId, { profile_image: profileImageUrl });
      if (!updatedDoctor) {
        await storage.remove(uploadedKey);
        uploadedKey = null;
        return res.status(404).json({ success: false, message: 'Doctor not found' });
      }
      uploadedKey = null;

      const previousKey = profileImageStorageKey(doctor.profile_image);
      let cleanupWarning = null;
      if (previousKey) {
        try {
          await storage.remove(previousKey);
        } catch (cleanupError) {
          console.error('Unable to remove replaced doctor profile image:', cleanupError);
          cleanupWarning = 'Your profile image was updated, but the previous image could not be removed.';
        }
      }

      await AuditLog.logSecurityEvent(
        req, doctorId, 'doctor', updatedDoctor.email, 'avatar_updated', 'success'
      );

      return res.status(200).json({
        success: true,
        message: 'Profile image updated successfully',
        data: { profile_image: profileImageUrl },
        warning: cleanupWarning
      });
    } catch (error) {
      if (uploadedKey) {
        try {
          await storage.remove(uploadedKey);
        } catch (cleanupError) {
          console.error('Unable to remove orphaned doctor profile image:', cleanupError);
        }
      }
      console.error('Upload doctor profile image error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error uploading profile image',
        error: error.message
      });
    }
  }

  /**
   * Update Doctor Profile
   */
  static async updateProfile(req, res) {
    try {
      const doctorId = req.user.id;
      // Accepted schemes live in their own table, so they must not reach
      // Doctor.update — it maps every remaining key to a doctors column.
      const { medicalAids, ...body } = req.body || {};

      const { columns: updateData, unknown } = toProfileColumns(body);
      if (unknown.length > 0) {
        return res.status(400).json({
          success: false,
          message: `These profile fields cannot be updated: ${unknown.join(', ')}`
        });
      }

      if (medicalAids !== undefined && !Array.isArray(medicalAids)) {
        return res.status(400).json({
          success: false,
          message: 'medicalAids must be an array of scheme ids'
        });
      }

      const timeRegex = /^\d{2}:\d{2}$/;
      if (updateData.opens_at && !timeRegex.test(updateData.opens_at)) {
        return res.status(400).json({
          success: false,
          message: 'opens_at must use HH:MM format'
        });
      }

      if (updateData.closes_at && !timeRegex.test(updateData.closes_at)) {
        return res.status(400).json({
          success: false,
          message: 'closes_at must use HH:MM format'
        });
      }

      if (updateData.opens_at && updateData.closes_at && updateData.closes_at <= updateData.opens_at) {
        return res.status(400).json({
          success: false,
          message: 'closes_at must be later than opens_at'
        });
      }

      if (updateData.notification_preferences !== undefined) {
        const problem = doctorNotifications.preferencesProblem(updateData.notification_preferences);
        if (problem) {
          return res.status(400).json({ success: false, message: problem });
        }
      }

      if (updateData.availability !== undefined) {
        const weekdayKeys = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
        const isValidAvailability =
          updateData.availability &&
          typeof updateData.availability === 'object' &&
          !Array.isArray(updateData.availability) &&
          Object.entries(updateData.availability).every(([day, windows]) => {
            if (!weekdayKeys.includes(day) || !Array.isArray(windows)) {
              return false;
            }

            return windows.every((window) => typeof window === 'string' && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(window));
          });

        if (!isValidAvailability) {
          return res.status(400).json({
            success: false,
            message: 'availability must be an object like { monday: ["09:00-12:00", "13:00-17:00"] }'
          });
        }
      }

      // Re-geocode when the practice moves. Signup geocodes the address, but
      // this endpoint used to write clinic_address and leave the coordinates
      // alone, so a doctor who relocated stayed discoverable at their old
      // position — which works directly against "find doctor nearest to them".
      //
      // Unlike signup this never fails the save. The geocoder resolves place
      // names far more reliably than street addresses, so refusing the whole
      // profile update over it would block a doctor from correcting their own
      // details. The city is tried as a fallback, and the response says
      // whether the pin actually moved.
      //
      // An exact pin (latitude + longitude, from a map or the device) is
      // stored as given. Without one, the address is placed approximately.
      let locationUpdated = false;
      let locationPrecision;
      let locationWarning = null;

      const pinSent = 'latitude' in updateData || 'longitude' in updateData;
      const pin = GeocodingService.parsePin(updateData.latitude, updateData.longitude);
      if (pin.error) {
        return res.status(400).json({ success: false, message: pin.error });
      }
      delete updateData.latitude;
      delete updateData.longitude;

      const movedPractice = ['clinic_address', 'address', 'suburb', 'city', 'province']
        .some((key) => updateData[key] !== undefined);

      if (pinSent || movedPractice) {
        const existing = await Doctor.findById(doctorId);
        // A client that echoes the whole profile sends the stored pin back
        // with the new address. That is the old spot, not a new pin.
        const echoedPin = pin.provided && movedPractice && existing
          && GeocodingService.sameSpot(pin.latitude, pin.longitude, existing.latitude, existing.longitude);

        if (pin.provided && !echoedPin) {
          updateData.latitude = pin.latitude;
          updateData.longitude = pin.longitude;
          locationUpdated = true;
          locationPrecision = 'exact';
        } else if (movedPractice || (pinSent && !pin.provided)) {
          const pick = (key) => updateData[key] ?? (existing && existing[key]);
          const location = await GeocodingService.resolveLocation({
            pin: null,
            address: pick('clinic_address') || pick('address'),
            suburb: pick('suburb'),
            city: pick('city'),
            province: pick('province')
          });
          const clearedPin = pinSent && !pin.provided;

          if (location.precision || clearedPin) {
            updateData.latitude = location.latitude;
            updateData.longitude = location.longitude;
            locationUpdated = true;
            locationPrecision = location.precision;
            locationWarning = GeocodingService.locationWarning(location.precision);
          } else {
            locationWarning =
              'The practice address is saved exactly as you entered it, but it could not be '
              + 'placed on the map, so your map location is unchanged. Drop a pin on the map '
              + 'to set your exact location.';
          }
        }
      }

      // Saving only the scheme list is legitimate, and Doctor.update builds
      // no valid statement from an empty object.
      const updatedDoctor = Object.keys(updateData).length > 0
        ? await Doctor.update(doctorId, updateData)
        : await Doctor.findById(doctorId);

      if (!updatedDoctor) {
        return res.status(404).json({
          success: false,
          message: 'Doctor not found'
        });
      }

      delete updatedDoctor.password_hash;

      updatedDoctor.medicalAids = medicalAids === undefined
          ? await MedicalAid.getForDoctor(doctorId)
          : await MedicalAid.setForDoctor(doctorId, medicalAids);

      await AuditLog.logSecurityEvent(req, doctorId, 'doctor', updatedDoctor.email, 'profile_updated', 'success');

      res.status(200).json({
        success: true,
        message: 'Profile updated successfully',
        location_updated: locationUpdated,
        ...(locationPrecision !== undefined ? { location_precision: locationPrecision } : {}),
        ...(locationWarning ? { location_warning: locationWarning } : {}),
        data: updatedDoctor
      });

    } catch (error) {
      console.error('Update doctor profile error:', error);
      res.status(500).json({
        success: false,
        message: 'Error updating profile',
        error: error.message
      });
    }
  }

  /**
   * Get nearby doctors by user location
   * Filters doctors within specified radius
   */
  static async getNearbyDoctors(req, res) {
    try {
      // The patient app sends radius_km; earlier callers send radius. Taking
      // only one of them silently ignored whatever the patient chose.
      const { latitude, longitude, coveredByMyMedicalAid } = req.body;
      const radius = req.body.radius ?? req.body.radius_km ?? 15;
      const userId = req.user ? req.user.id : null;

      // Validate required location parameters
      if (latitude === undefined || longitude === undefined) {
        return res.status(400).json({
          success: false,
          message: 'Latitude and longitude are required'
        });
      }

      // Validate that coordinates are valid numbers
      if (typeof latitude !== 'number' || typeof longitude !== 'number') {
        return res.status(400).json({
          success: false,
          message: 'Latitude and longitude must be valid numbers'
        });
      }

      // Validate latitude range
      if (latitude < -90 || latitude > 90) {
        return res.status(400).json({
          success: false,
          message: 'Latitude must be between -90 and 90'
        });
      }

      // Validate longitude range
      if (longitude < -180 || longitude > 180) {
        return res.status(400).json({
          success: false,
          message: 'Longitude must be between -180 and 180'
        });
      }

      // Validate radius
      if (radius < 1 || radius > 100) {
        return res.status(400).json({
          success: false,
          message: 'Radius must be between 1 and 100 km'
        });
      }

      // Get all active doctors
      const allDoctors = await Doctor.findAll(1000, 0);

      // Filter and calculate distances
      const nearbyDoctors = [];

      for (const doctor of allDoctors) {
        // Skip doctors without location data
        if (!doctor.latitude || !doctor.longitude) {
          continue;
        }

        // Calculate distance using Haversine formula
        const distance = GeolocationService.calculateDistance(
          latitude,
          longitude,
          doctor.latitude,
          doctor.longitude
        );

        // Include if within radius
        if (distance <= radius) {
          nearbyDoctors.push({
            ...doctor,
            distance_km: parseFloat(distance.toFixed(2))
          });
        }
      }

      // Sort by distance (closest first)
      nearbyDoctors.sort((a, b) => a.distance_km - b.distance_km);

      // Remove password hashes
      nearbyDoctors.forEach(doc => {
        delete doc.password_hash;
      });

      // Phase 1: "find doctor nearest to them (if under medical aid, doctor
      // that's covered by medical plan)". The patient's scheme is free text,
      // so it is matched against the catalogue rather than compared directly.
      let medicalAidFilter = null;
      if (coveredByMyMedicalAid && userId) {
        const schemeName = await MedicalAid.getPatientSchemeName(userId);
        const scheme = await MedicalAid.findSchemeByName(schemeName);
        if (scheme) {
          const accepting = new Set(await MedicalAid.doctorIdsAccepting(scheme.id));
          medicalAidFilter = scheme;
          for (let i = nearbyDoctors.length - 1; i >= 0; i--) {
            if (!accepting.has(nearbyDoctors[i].id)) nearbyDoctors.splice(i, 1);
          }
        }
      }

      // Always say which schemes each doctor takes, so the patient can see
      // cover even when they have not asked to filter by it.
      const acceptedByDoctor = await MedicalAid.getForDoctors(
        nearbyDoctors.map(d => d.id)
      );
      nearbyDoctors.forEach(doc => {
        doc.medicalAids = acceptedByDoctor[doc.id] || [];
      });

      // Log search for analytics
      if (userId) {
        await AuditLog.logSecurityEvent(
          req,
          userId,
          'patient',
          req.user.email,
          'nearby_doctors_search',
          'success',
          `Found ${nearbyDoctors.length} doctors within ${radius}km`
        );
      }

      res.status(200).json({
        success: true,
        message: `Found ${nearbyDoctors.length} doctors within ${radius}km`,
        data: {
          user_location: {
            latitude,
            longitude
          },
          radius_km: radius,
          // Null when the caller did not ask to filter, or when their scheme
          // did not match the catalogue. The client must not present an
          // unfiltered list as "covered by your plan".
          medical_aid_filter: medicalAidFilter,
          medical_aid_filter_applied: medicalAidFilter !== null,
          doctors_count: nearbyDoctors.length,
          doctors: nearbyDoctors
        }
      });

    } catch (error) {
      console.error('Get nearby doctors error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching nearby doctors',
        error: error.message
      });
    }
  }

  /**
   * GET /doctors
   *
   * Public doctor listing for the patient "Find doctors near you" screen.
   * Returns active doctors for patient discovery. Coordinates are optional:
   * when present we compute distance and optionally apply a radius filter;
   * otherwise we return all active doctors subject to text/fee filters.
   *
   * Query params:
   *   lat         (optional, number)  - patient latitude
   *   lng         (optional, number)  - patient longitude
   *   radius_km   (optional, number)  - default 5, max 100, only used with lat/lng
   *   location    (optional, string)  - matches city/province/clinic name/address
   *   specialty   (optional, string)  - matches doctors.specialization
   *   max_fee     (optional, number)  - max consultation_fee (inclusive)
   *   page        (optional, int)     - default 1
   *   limit       (optional, int)     - default 20, max 100
   */
  static async listDoctors(req, res) {
    try {
      const hasLat = req.query.lat !== undefined && req.query.lat !== '';
      const hasLng = req.query.lng !== undefined && req.query.lng !== '';
      const lat = hasLat ? parseFloat(req.query.lat) : null;
      const lng = hasLng ? parseFloat(req.query.lng) : null;
      const hasCoordinates = hasLat || hasLng;
      const radiusKm = req.query.radius_km !== undefined ? parseFloat(req.query.radius_km) : 5;
      const location = req.query.location ? String(req.query.location).trim() : null;
      const specialty = req.query.specialty ? String(req.query.specialty).trim() : null;
      const maxFee = req.query.max_fee !== undefined ? parseFloat(req.query.max_fee) : null;
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

      // Validate coordinates only when the client sends them.
      if (hasCoordinates && (!hasLat || !hasLng || Number.isNaN(lat) || Number.isNaN(lng))) {
        return res.status(400).json({
          success: false,
          message: 'lat and lng must both be provided as valid numbers when using distance filters'
        });
      }
      if (hasCoordinates && (lat < -90 || lat > 90)) {
        return res.status(400).json({
          success: false,
          message: 'lat must be between -90 and 90'
        });
      }
      if (hasCoordinates && (lng < -180 || lng > 180)) {
        return res.status(400).json({
          success: false,
          message: 'lng must be between -180 and 180'
        });
      }
      if (req.query.radius_km !== undefined && (Number.isNaN(radiusKm) || radiusKm < 1 || radiusKm > 100)) {
        return res.status(400).json({
          success: false,
          message: 'radius_km must be a number between 1 and 100'
        });
      }
      if (maxFee !== null && (Number.isNaN(maxFee) || maxFee < 0)) {
        return res.status(400).json({
          success: false,
          message: 'max_fee must be a non-negative number'
        });
      }

      // Fetch active doctors and apply DB-side text/fee filters first.
      const params = ['active'];
      let whereSql = `WHERE status = $1`;

      if (location) {
        params.push(`%${location}%`);
        whereSql += `
        AND (
          city ILIKE $${params.length}
          OR province ILIKE $${params.length}
          OR clinic_name ILIKE $${params.length}
          OR clinic_address ILIKE $${params.length}
          OR address ILIKE $${params.length}
        )`;
      }

      if (specialty) {
        params.push(specialty);
        whereSql += ` AND specialization ILIKE $${params.length}`;
      }
      if (maxFee !== null) {
        params.push(maxFee);
        whereSql += ` AND consultation_fee IS NOT NULL AND consultation_fee <= $${params.length}`;
      }

      const result = await query(
        `SELECT * FROM doctors ${whereSql} ORDER BY created_at DESC`,
        params
      );

      // When coordinates are present, compute distance and optionally apply
      // the radius filter; otherwise return the filtered set as-is.
      const visibleDoctors = [];
      for (const doctor of result.rows) {
        delete doctor.password_hash;

        const doctorData = {
          ...doctor,
          display_name: buildDisplayName(doctor)
        };

        if (hasCoordinates) {
          const hasDoctorCoordinates = doctor.latitude !== null && doctor.longitude !== null;
          if (!hasDoctorCoordinates) {
            continue;
          }

          const distance = GeolocationService.calculateDistance(
            lat,
            lng,
            parseFloat(doctor.latitude),
            parseFloat(doctor.longitude)
          );

          if (distance > radiusKm) {
            continue;
          }

          doctorData.distance_km = parseFloat(distance.toFixed(2));
        }

        visibleDoctors.push(doctorData);
      }

      if (hasCoordinates) {
        visibleDoctors.sort((a, b) => a.distance_km - b.distance_km);
      }

      // Paginate
      const total = visibleDoctors.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const offset = (page - 1) * limit;
      const pageItems = visibleDoctors.slice(offset, offset + limit);

      res.status(200).json({
        success: true,
        data: {
          doctors: pageItems,
          pagination: {
            page,
            limit,
            total,
            total_pages: totalPages,
            has_next: page < totalPages,
            has_prev: page > 1
          },
          filters: {
            lat,
            lng,
            location,
            radius_km: hasCoordinates ? radiusKm : null,
            specialty: specialty || null,
            max_fee: maxFee
          }
        }
      });
    } catch (error) {
      console.error('List doctors error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching doctors',
        error: error.message
      });
    }
  }

  /**
   * GET /doctors/:id
   *
   * Returns the full public profile for a single doctor, used by the
   * Doctor Details screen. No location math; the patient already picked
   * this doctor from the list.
   */
  static async getDoctorById(req, res) {
    try {
      const { id } = req.params;
      const doctorId = parseInt(id, 10);

      if (!doctorId || Number.isNaN(doctorId)) {
        return res.status(400).json({
          success: false,
          message: 'Valid doctor id is required'
        });
      }

      const doctor = await Doctor.findById(doctorId);
      if (!doctor || doctor.status !== 'active') {
        return res.status(404).json({
          success: false,
          message: 'Doctor not found'
        });
      }

      delete doctor.password_hash;
      doctor.display_name = buildDisplayName(doctor);

      res.status(200).json({
        success: true,
        data: doctor
      });
    } catch (error) {
      console.error('Get doctor by id error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching doctor',
        error: error.message
      });
    }
  }

  /**
   * Verify OTP for Email Verification (Account Activation)
   * Doctor-specific OTP verification endpoint
   */
  static async verifyEmail(req, res) {
    try {
      const { email, otp_code } = req.body;

      if (!email || !otp_code) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'email_verification', 'failed', 'Missing email or code');
        return res.status(400).json({
          success: false,
          message: 'Email and verification code are required'
        });
      }

      const doctor = await Doctor.findByEmail(email);
      if (!doctor) {
        await AuditLog.logSecurityEvent(req, null, 'doctor', email, 'email_verification', 'failed', 'Doctor not found');
        // Generic response to prevent account enumeration
        return res.status(400).json({
          success: false,
          message: 'Invalid or expired verification code'
        });
      }

      // Idempotent: already verified
      if (doctor.email_verified === true) {
        return res.status(200).json({
          success: true,
          message: 'Email is already verified. You can log in.',
          data: { email: doctor.email, alreadyVerified: true }
        });
      }

      const otpResult = await OTP.verify(doctor.id, otp_code, 'email_verification', 'doctor');
      if (!otpResult || !otpResult.valid) {
        await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'email_verification', 'failed', 'Invalid or expired code');
        return res.status(400).json({
          success: false,
          message: 'Invalid or expired verification code'
        });
      }

      await Doctor.markEmailVerified(doctor.id);
      await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'email_verification', 'success');

      return res.status(200).json({
        success: true,
        message: 'Email verified successfully. You can now log in.',
        data: {
          email: doctor.email,
          email_verified: true
        }
      });
    } catch (error) {
      console.error('Doctor verify email error:', error);
      res.status(500).json({
        success: false,
        message: 'Error verifying email',
        error: error.message
      });
    }
  }

  /**
   * Resend Email Verification Code (OTP)
   * Doctor-specific resend verification endpoint
   */
  static async resendVerificationEmail(req, res) {
    try {
      const { email } = req.body;
      const isDevelopment = process.env.NODE_ENV === 'development';

      if (!email) {
        return res.status(400).json({
          success: false,
          message: 'Email is required'
        });
      }

      const genericResponse = {
        success: true,
        message: 'If an unverified account exists for this email, a new verification code has been sent.'
      };

      const doctor = await Doctor.findByEmail(email);

      // Don't reveal whether the account exists or its verification state
      if (!doctor || doctor.email_verified === true) {
        return res.status(200).json(genericResponse);
      }

      // Rate-limit: reject if a code was issued in the last 60 seconds
      const latest = await OTP.getLatest(doctor.id, 'email_verification', 'doctor');
      if (latest) {
        const ageSeconds = (Date.now() - new Date(latest.created_at).getTime()) / 1000;
        if (ageSeconds < 60) {
          await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'email_verification_resend', 'failed', 'Rate limited');
          return res.status(429).json({
            success: false,
            message: `Please wait ${Math.ceil(60 - ageSeconds)} seconds before requesting another code.`
          });
        }
      }

      const otpRecord = await OTP.create(doctor.id, 'email_verification', 'doctor', 15);
      await AuditLog.logSecurityEvent(req, doctor.id, 'doctor', email, 'email_verification_resend', 'success');

      try {
        await emailService.sendVerificationOTP(doctor.email, otpRecord.otp_code, doctor.first_name);
      } catch (emailError) {
        console.error('❌ Failed to resend verification email:', emailError.message);
        if (!isDevelopment) {
          return res.status(500).json({
            success: false,
            message: 'Failed to send verification email. Please try again.'
          });
        }
        console.log(`\n🔐 Development Email Verification Code: ${otpRecord.otp_code}\n`);
      }

      const response = { ...genericResponse };
      if (isDevelopment) {
        response.data = {
          verification_code: otpRecord.otp_code,
          dev_note: 'Verification code included in response (development mode only)'
        };
      }
      return res.status(200).json(response);
    } catch (error) {
      console.error('Doctor resend verification error:', error);
      res.status(500).json({
        success: false,
        message: 'Error resending verification code',
        error: error.message
      });
    }
  }

  /**
   * Get doctor availability time slots for a specific date
   * GET /doctors/:doctorId/availability?date=YYYY-MM-DD
   */
  static async getAvailability(req, res) {
    try {
      const { doctorId } = req.params;
      const { date } = req.query;

      // Validate required parameters
      if (!doctorId || !date) {
        return res.status(400).json({
          success: false,
          message: 'Missing required parameters: doctorId (path), date (query)',
          required: { doctorId: 'integer', date: 'YYYY-MM-DD' }
        });
      }

      // Validate date format (YYYY-MM-DD)
      const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
      if (!dateRegex.test(date)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid date format. Use YYYY-MM-DD'
        });
      }

      // Validate date is today or in the future
      const selectedDate = new Date(date);
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      if (selectedDate < today) {
        return res.status(400).json({
          success: false,
          message: 'Cannot check appointments for past dates'
        });
      }

      // Verify doctor exists and is active
      const doctor = await Doctor.findById(parseInt(doctorId));
      if (!doctor) {
        return res.status(404).json({
          success: false,
          message: 'Doctor not found'
        });
      }

      if (doctor.status !== 'active') {
        return res.status(400).json({
          success: false,
          message: 'Doctor is not available'
        });
      }

      // Get availability for all time periods
      const Appointment = require('../models/Appointment');
      const availability = await Appointment.getDayAvailability(doctorId, date);

      res.json({
        success: true,
        message: 'Doctor availability retrieved successfully',
        data: {
          doctorId: parseInt(doctorId),
          doctorName: `Dr ${doctor.first_name} ${doctor.last_name}`,
          date,
          availability,
          summary: {
            periodStatus: Object.entries(availability).map(([period, data]) => ({
              period: period.charAt(0).toUpperCase() + period.slice(1),
              available: !data.isFullyBooked,
              availableSlots: data.availableSlots,
              totalSlots: data.totalSlots
            }))
          }
        }
      });
    } catch (error) {
      console.error('Error getting doctor availability:', error);
      res.status(500).json({
        success: false,
        message: 'Error retrieving doctor availability',
        error: error.message
      });
    }
  }
}

module.exports = DoctorController;
