const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const Pharmacy = require('../models/Pharmacy');
const PharmacyGroup = require('../models/PharmacyGroup');
const OTP = require('../models/OTP');
const Session = require('../models/Session');
const AuditLog = require('../models/AuditLog');
const RefreshToken = require('../models/RefreshToken');
const PasswordValidator = require('../utils/passwordValidator');
const emailService = require('../services/emailService');
const doctorNotifications = require('../services/doctorNotifications');
const notificationService = require('../services/notificationService');
const adminNotifications = require('../services/adminNotifications');
const storage = require('../services/storage');
const GeocodingService = require('../services/geocodingService');
const { pharmacyCard } = require('../utils/pharmacyCard');
const { normalizeSupportedImage } = require('../utils/imageUpload');

// Where pharmacy logos live within the store, whichever driver backs it.
const PHARMACY_LOGO_FOLDER = 'pharmacy-logos';

function buildLogoUrl(req, filename) {
  return `${req.protocol}://${req.get('host')}/api/users/pharmacy/logos/${filename}`;
}

/** The store key behind a logo URL this server issued, else null. */
function logoStorageKey(logoUrl) {
  if (typeof logoUrl !== 'string') return null;
  try {
    const match = new URL(logoUrl).pathname.match(/\/api\/users\/pharmacy\/logos\/([^/]+)$/);
    if (!match) return null;
    const key = `${PHARMACY_LOGO_FOLDER}/${decodeURIComponent(match[1])}`;
    return storage.isSafeKey(key) ? key : null;
  } catch (_) {
    return null;
  }
}

/** Removes a replaced or deleted logo. Returns a warning when it could not. */
async function removeOldLogo(logoUrl) {
  const key = logoStorageKey(logoUrl);
  if (!key) return null;
  try {
    await storage.remove(key);
    return null;
  } catch (error) {
    console.error('Unable to remove old pharmacy logo:', error);
    return 'The previous logo could not be removed from storage.';
  }
}

/**
 * Pharmacy Controller
 * Handles pharmacy authentication and profile management
 */

// The profile fields a pharmacy edits from its own settings. Email, licence
// number, status and coordinates are set elsewhere and never from here.
const SELF_EDITABLE_FIELDS = [
  'pharmacy_name', 'first_name', 'last_name', 'phone', 'address', 'city',
  'province', 'zip_code', 'website', 'description', 'operating_hours',
  'services', 'is_24_hours', 'delivery_available', 'delivery_radius'
];

// NOT NULL columns: an empty value would fail in the database.
const REQUIRED_TEXT_FIELDS = ['pharmacy_name', 'first_name', 'last_name', 'city', 'province'];

const WEEK_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
// One opening slot, "HH:MM-HH:MM" on a 24-hour clock.
const HOURS_SLOT = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
const BOOLEAN_FIELDS = ['is_24_hours', 'delivery_available'];

/**
 * Null when the profile edit is well formed, else a message the settings
 * screen can show as is. Catches what would otherwise fail in the database
 * as a 500. Changes [updateData] in place: a numeric-string radius becomes
 * a number.
 */
function profileProblem(updateData) {
  for (const key of BOOLEAN_FIELDS) {
    if (key in updateData && typeof updateData[key] !== 'boolean') {
      return `${key.replace(/_/g, ' ')} must be true or false`;
    }
  }

  if ('delivery_radius' in updateData && updateData.delivery_radius !== null) {
    const raw = updateData.delivery_radius;
    const radius = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof radius !== 'number' || !Number.isFinite(radius) || radius < 0) {
      return 'Delivery radius must be a number of kilometres, 0 or more';
    }
    updateData.delivery_radius = radius;
  }

  if ('operating_hours' in updateData && updateData.operating_hours !== null) {
    const hours = updateData.operating_hours;
    if (!hours || typeof hours !== 'object' || Array.isArray(hours)) {
      return "Operating hours must list each day's opening times";
    }
    for (const [day, slots] of Object.entries(hours)) {
      if (!WEEK_DAYS.includes(day)) {
        return `Unknown day in operating hours: ${day}`;
      }
      const label = day.charAt(0).toUpperCase() + day.slice(1);
      if (!Array.isArray(slots)) {
        return `${label}'s hours must be a list of times, or empty when closed`;
      }
      for (const slot of slots) {
        if (typeof slot !== 'string' || !HOURS_SLOT.test(slot)) {
          return `${label}: "${slot}" is not a valid time range. Use HH:MM-HH:MM, e.g. 08:00-17:00`;
        }
      }
    }
  }

  return null;
}

class PharmacyController {
  /**
   * Pharmacy Signup/Registration
   */
  static async signup(req, res) {
    try {
      const {
        pharmacy_name,
        first_name,
        last_name,
        email,
        phone,
        password,
        license_number,
        city,
        province,
        address
      } = req.body;

      // Validate required fields
      if (!pharmacy_name || !first_name || !last_name || !email || !phone || !password || !license_number || !city || !province || !address || !String(address).trim()) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'signup', 'failed', 'Missing required fields');
        return res.status(400).json({
          success: false,
          message: 'All fields are required: pharmacy_name, first_name, last_name, email, phone, password, license_number, city, province, address'
        });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'signup', 'failed', 'Invalid email format');
        return res.status(400).json({
          success: false,
          message: 'Invalid email format'
        });
      }

      // Validate password strength
      const passwordValidation = PasswordValidator.validate(password);
      if (!passwordValidation.valid) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'signup', 'failed', `Weak password: ${passwordValidation.errors.join(', ')}`);
        return res.status(400).json({
          success: false,
          message: 'Password does not meet security requirements',
          errors: passwordValidation.errors,
          strength: PasswordValidator.getStrengthDescription(PasswordValidator.getStrength(password))
        });
      }

      // Check if email already exists
      const existingPharmacy = await Pharmacy.findByEmail(email);
      if (existingPharmacy) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'signup', 'failed', 'Email already registered');
        return res.status(409).json({
          success: false,
          message: 'Email already registered'
        });
      }

      // Check if license number already exists
      const existingLicense = await Pharmacy.findByLicense(license_number);
      if (existingLicense) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'signup', 'failed', 'License number already registered');
        return res.status(409).json({
          success: false,
          message: 'License number already registered'
        });
      }

      // The exact physical address is kept as typed. An exact pin (from a
      // map or the device) sets the map location; without one the address
      // is placed approximately. Geocoding never refuses the signup: the
      // geocoder knows towns and suburbs, not streets.
      const finalAddress = String(address).trim();
      const pin = GeocodingService.parsePin(req.body.latitude, req.body.longitude);
      if (pin.error) {
        return res.status(400).json({ success: false, message: pin.error });
      }
      const location = await GeocodingService.resolveLocation({
        pin, address: finalAddress, city, province
      });
      const finalLatitude = location.latitude;
      const finalLongitude = location.longitude;

      // Hash password for temporary storage
      const saltRounds = 10;
      const password_hash = await bcrypt.hash(password, saltRounds);

      // Create temporary pharmacy record with 'pending' status for OTP verification
      const tempPharmacy = await Pharmacy.createTemp({
        pharmacy_name,
        first_name,
        last_name,
        email,
        phone,
        license_number,
        city,
        province,
        address: finalAddress,
        latitude: finalLatitude,
        longitude: finalLongitude,
        password_hash,
        status: 'pending_verification'
      });

      // Generate and send OTP
      const otpRecord = await OTP.create(tempPharmacy.id, 'signup', 'pharmacy');
      const otpCode = otpRecord.otp_code;

      // Send OTP email
      await emailService.sendOTP(email, otpCode, first_name);

      // Log signup initiation
      await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'signup', 'success', 'OTP sent for verification');

      res.status(200).json({
        success: true,
        message: 'Pharmacy registration initiated. Please verify your email with the OTP code sent to your email address.',
        data: {
          email: email,
          pharmacy_name: pharmacy_name,
          location_info: {
            latitude: finalLatitude,
            longitude: finalLongitude,
            address: finalAddress,
            precision: location.precision
          },
          ...(GeocodingService.locationWarning(location.precision)
            ? { location_warning: GeocodingService.locationWarning(location.precision) }
            : {}),
          message: 'Check your email for the OTP code (valid for 10 minutes)',
          nextStep: 'Call /api/users/pharmacy/verify-otp with email and otp_code'
        }
      });

    } catch (error) {
      console.error('Pharmacy signup error:', error);
      res.status(500).json({
        success: false,
        message: 'Error registering pharmacy',
        error: error.message
      });
    }
  }

  /**
   * Pharmacy Login - initiates OTP flow
   */
  static async login(req, res) {
    try {
      const { email, password } = req.body;

      if (!email || !password) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'login', 'failed', 'Missing email or password');
        return res.status(400).json({
          success: false,
          message: 'Email and password are required'
        });
      }

      // Check for suspicious activity
      const failedAttempts = await AuditLog.getFailedLoginAttempts(email, 1);
      if (failedAttempts >= 5) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'login_failed', 'failed', `Too many failed attempts: ${failedAttempts}`);
        return res.status(429).json({
          success: false,
          message: 'Too many failed login attempts. Please try again later or contact support.'
        });
      }

      const pharmacy = await Pharmacy.findByEmail(email);
      if (!pharmacy) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'login', 'failed', 'Pharmacy not found');
        return res.status(403).json({
          success: false,
          message: 'No pharmacy account found with this email. Please use the correct login page.'
        });
      }

      if (pharmacy.status !== 'active') {
        await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'login', 'failed', 'Account inactive');
        return res.status(403).json({
          success: false,
          message: 'Account is inactive. Please contact support.'
        });
      }

      const isPasswordValid = await bcrypt.compare(password, pharmacy.password_hash);
      if (!isPasswordValid) {
        await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'login_failed', 'failed', 'Invalid password');
        return res.status(401).json({
          success: false,
          message: 'Invalid email or password'
        });
      }

      // ✅ Direct login: Generate tokens immediately (no OTP)
      // OTP is used ONLY for email verification during signup
      delete pharmacy.password_hash;

      const accessToken = jwt.sign(
        {
          id: pharmacy.id,
          email: pharmacy.email,
          role: 'pharmacy',
          pharmacy_name: pharmacy.pharmacy_name,
          first_name: pharmacy.first_name,
          last_name: pharmacy.last_name
        },
        process.env.JWT_SECRET,
        { expiresIn: '24h' }
      );

      // Create session with accessToken hash
      const tokenHash = crypto.createHash('sha256').update(accessToken).digest('hex');
      const userAgent = req.headers['user-agent'];
      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
      const deviceInfo = {
        userAgent: userAgent,
        ipAddress: ipAddress,
        timestamp: new Date().toISOString()
      };

      const session = await Session.create(
        pharmacy.id,
        'pharmacy',
        tokenHash,
        ipAddress,
        userAgent,
        deviceInfo
      );

      const refreshTokenData = await RefreshToken.create(pharmacy.id, 'pharmacy', userAgent);

      // Log successful login
      await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'login', 'success', null);

      console.log(`✅ Pharmacy ${pharmacy.id} logged in directly (password auth, no OTP)`);

      res.status(200).json({
        success: true,
        message: 'Login successful',
        data: {
          pharmacy,
          tokens: {
            accessToken,
            refreshToken: refreshTokenData.token,
            expiresIn: 28800 // 8 hours
          },
          session: {
            id: session.id,
            expiresAt: session.expires_at
          }
        }
      });

    } catch (error) {
      console.error('Pharmacy login error:', error);
      res.status(500).json({
        success: false,
        message: 'Error logging in',
        error: error.message
      });
    }
  }

  /**
   * Verify OTP and complete login
   */
  static async verifyOTP(req, res) {
    try {
      const { email, otp_code } = req.body;

      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
      const userAgent = req.headers['user-agent'];

      if (!email || !otp_code) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'otp_verified', 'failed', 'Missing email or OTP');
        return res.status(400).json({
          success: false,
          message: 'Email and OTP code are required'
        });
      }

      const pharmacy = await Pharmacy.findByEmail(email);
      if (!pharmacy) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'otp_verified', 'failed', 'Pharmacy not found');
        return res.status(403).json({
          success: false,
          message: 'No pharmacy account found with this email. Please use the correct page.'
        });
      }

      const otpResult = await OTP.verify(pharmacy.id, otp_code, 'signup', 'pharmacy');
      
      // If signup OTP verification
      if (otpResult.valid && pharmacy.status === 'pending_verification') {
        // Activate the pharmacy account
        await Pharmacy.update(pharmacy.id, { status: 'active' });

        // Auto-assign to Basic group tier
        try {
          const basicGroup = await PharmacyGroup.getDefaultGroup();
          if (basicGroup) {
            await PharmacyGroup.addPharmacy(basicGroup.id, pharmacy.id, true);
            console.log(`✅ Pharmacy ${pharmacy.id} assigned to Basic tier group ${basicGroup.id}`);
          } else {
            console.warn(`⚠️ Basic tier group not found for pharmacy ${pharmacy.id}`);
          }
        } catch (groupError) {
          console.error('❌ Error assigning pharmacy to group:', groupError);
          // Continue with signup even if group assignment fails
        }

        await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'signup_verified', 'success');
        adminNotifications.providerJoined('pharmacy', pharmacy);

        delete pharmacy.password_hash;

        return res.status(200).json({
          success: true,
          message: 'Email verified successfully! Your pharmacy account is now active. You can now log in.',
          data: {
            pharmacy: pharmacy,
            tier: 'Basic',
            nextStep: 'Use /api/users/pharmacy/login with your email and password'
          }
        });
      }

      // If login OTP verification
      const otpResultLogin = await OTP.verify(pharmacy.id, otp_code, 'login', 'pharmacy');
      if (!otpResultLogin.valid) {
        await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'otp_failed', 'failed', 'Invalid or expired OTP');
        return res.status(401).json({
          success: false,
          message: 'Invalid or expired OTP code'
        });
      }

      delete pharmacy.password_hash;

      const token = jwt.sign(
        {
          id: pharmacy.id,
          email: pharmacy.email,
          role: 'pharmacy',
          type: 'pharmacy',
          pharmacy_name: pharmacy.pharmacy_name,
          first_name: pharmacy.first_name,
          last_name: pharmacy.last_name
        },
        process.env.JWT_SECRET,
        { expiresIn: '8h' }
      );

      // Create session
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const deviceInfo = {
        userAgent: userAgent,
        ipAddress: ipAddress,
        timestamp: new Date().toISOString()
      };
      
      const session = await Session.create(
        pharmacy.id,
        'pharmacy',
        tokenHash,
        ipAddress,
        userAgent,
        deviceInfo
      );

      // Log successful login
      await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'login', 'success');

      res.status(200).json({
        success: true,
        message: 'Login successful',
        data: {
          token,
          pharmacyId: pharmacy.id,
          pharmacy_name: pharmacy.pharmacy_name,
          email: pharmacy.email,
          sessionInfo: {
            expiresIn: '8 hours',
            createdAt: new Date().toISOString()
          }
        }
      });

    } catch (error) {
      console.error('Pharmacy verify OTP error:', error);
      res.status(500).json({
        success: false,
        message: 'Error verifying OTP',
        error: error.message
      });
    }
  }

  /**
   * Pharmacy Logout
   */
  static async logout(req, res) {
    try {
      const pharmacyId = req.user.id;
      const sessionId = req.authSession?.id;

      if (sessionId) {
        await Session.revoke(sessionId, 'User logout');
        await AuditLog.logSecurityEvent(req, pharmacyId, 'pharmacy', req.user.email, 'logout', 'success');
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
      const pharmacyId = req.user.id;

      const sessions = await Session.getUserActiveSessions(pharmacyId, 'pharmacy');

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
   * Get Activity Log
   */
  static async getActivityLog(req, res) {
    try {
      const pharmacyId = req.user.id;
      const limit = parseInt(req.query.limit) || 50;

      const activityLog = await AuditLog.getUserActivity(pharmacyId, 'pharmacy', limit);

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
   * Get Pharmacy Profile
   */
  /**
   * Active pharmacies a patient can claim a prescription at.
   *
   * Claiming requires a pharmacyId, and nothing patient-callable listed
   * pharmacies, so a patient had no way to choose one and no script ever
   * reached a pharmacy. Only active pharmacies are returned, and only the
   * fields needed to pick one — never credentials or licence details.
   */
  static async listForPatients(req, res) {
    try {
      const { latitude, longitude, radiusKm = 25, city, limit = 100 } = req.query;

      let pharmacies;
      if (latitude !== undefined && longitude !== undefined) {
        pharmacies = await Pharmacy.findNearby(
          parseFloat(latitude),
          parseFloat(longitude),
          parseFloat(radiusKm)
        );
      } else if (city) {
        pharmacies = await Pharmacy.findByCity(city);
      } else {
        pharmacies = await Pharmacy.findAll(parseInt(limit), 0);
      }

      const active = pharmacies.filter((p) => p.status === 'active');

      res.status(200).json({
        success: true,
        message: 'Pharmacies retrieved',
        data: {
          total: active.length,
          pharmacies: active.map((p) => ({
            ...pharmacyCard(p),
            deliveryAvailable: p.delivery_available === true,
            ...(p.distance !== undefined
              ? { distanceKm: parseFloat(Number(p.distance).toFixed(2)) }
              : {})
          }))
        }
      });
    } catch (error) {
      console.error('List pharmacies for patients error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching pharmacies',
        error: error.message
      });
    }
  }

  static async getProfile(req, res) {
    try {
      const pharmacyId = req.user.id;

      const pharmacy = await Pharmacy.findById(pharmacyId);
      if (!pharmacy) {
        return res.status(404).json({
          success: false,
          message: 'Pharmacy not found'
        });
      }

      delete pharmacy.password_hash;

      res.status(200).json({
        success: true,
        data: pharmacy
      });

    } catch (error) {
      console.error('Get pharmacy profile error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching profile',
        error: error.message
      });
    }
  }

  /**
   * Update Pharmacy Profile
   */
  static async updateProfile(req, res) {
    try {
      const pharmacyId = req.user.id;

      // Only what a pharmacy may say about itself. Status is not among them:
      // the model also serves admin suspensions, and a suspended pharmacy
      // could otherwise set itself back to active from its own profile.
      const updateData = {};
      for (const key of SELF_EDITABLE_FIELDS) {
        if (req.body && req.body[key] !== undefined) updateData[key] = req.body[key];
      }
      // The exact map pin is read on its own: it is validated here, never
      // written straight through.
      const body = req.body || {};
      const pinSent = body.latitude !== undefined || body.longitude !== undefined;
      const pin = GeocodingService.parsePin(body.latitude, body.longitude);
      if (pin.error) {
        return res.status(400).json({ success: false, message: pin.error });
      }
      if (Object.keys(updateData).length === 0 && !pinSent) {
        return res.status(400).json({ success: false, message: 'Nothing to update' });
      }
      if ('address' in updateData && updateData.address !== null && typeof updateData.address !== 'string') {
        return res.status(400).json({ success: false, message: 'address must be text' });
      }
      for (const key of REQUIRED_TEXT_FIELDS) {
        if (key in updateData && !String(updateData[key] ?? '').trim()) {
          return res.status(400).json({
            success: false,
            message: `${key.replace(/_/g, ' ')} cannot be empty`
          });
        }
      }
      const problem = profileProblem(updateData);
      if (problem) {
        return res.status(400).json({ success: false, message: problem });
      }

      // Where the pharmacy is on the map, as the doctor profile does it. An
      // exact pin is stored as given; when the address moves without one it
      // is placed approximately. This never fails the save.
      let locationUpdated = false;
      let locationPrecision;
      let locationWarning = null;

      const moved = ['address', 'city', 'province'].some((key) => key in updateData);

      if (pinSent || moved) {
        const existing = await Pharmacy.findById(pharmacyId);
        // A client that echoes the whole profile sends the stored pin back
        // with the new address. That is the old spot, not a new pin.
        const echoedPin = pin.provided && moved && existing
          && GeocodingService.sameSpot(pin.latitude, pin.longitude, existing.latitude, existing.longitude);

        if (pin.provided && !echoedPin) {
          updateData.latitude = pin.latitude;
          updateData.longitude = pin.longitude;
          locationUpdated = true;
          locationPrecision = 'exact';
        } else if (moved || (pinSent && !pin.provided)) {
          const pick = (key) => updateData[key] ?? (existing && existing[key]);
          const location = await GeocodingService.resolveLocation({
            pin: null, address: pick('address'), city: pick('city'), province: pick('province')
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
              'The pharmacy address is saved exactly as you entered it, but it could not be '
              + 'placed on the map, so your map location is unchanged. Drop a pin on the map '
              + 'to set your exact location.';
          }
        }
      }

      const updatedPharmacy = Object.keys(updateData).length > 0
        ? await Pharmacy.update(pharmacyId, updateData)
        : await Pharmacy.findById(pharmacyId);
      if (!updatedPharmacy) {
        return res.status(404).json({
          success: false,
          message: 'Pharmacy not found'
        });
      }

      delete updatedPharmacy.password_hash;

      await AuditLog.logSecurityEvent(req, pharmacyId, 'pharmacy', updatedPharmacy.email, 'profile_updated', 'success');

      res.status(200).json({
        success: true,
        message: 'Profile updated successfully',
        location_updated: locationUpdated,
        ...(locationPrecision !== undefined ? { location_precision: locationPrecision } : {}),
        ...(locationWarning ? { location_warning: locationWarning } : {}),
        data: updatedPharmacy
      });

    } catch (error) {
      console.error('Update pharmacy profile error:', error);
      res.status(500).json({
        success: false,
        message: 'Error updating profile',
        error: error.message
      });
    }
  }

  /**
   * GET /api/users/pharmacy/logos/:filename
   * Public: logos appear on patient-facing pharmacy lists, so no login. File
   * names carry a random suffix, so they cannot be guessed.
   */
  static async serveLogo(req, res) {
    try {
      const key = `${PHARMACY_LOGO_FOLDER}/${req.params.filename}`;
      if (!storage.isSafeKey(key)) {
        return res.status(400).json({ success: false, message: 'Invalid path' });
      }

      let stored;
      try {
        stored = await storage.get(key);
      } catch (error) {
        if (error && error.code === 'STORAGE_NOT_FOUND') {
          return res.status(404).json({ success: false, message: 'Logo not found' });
        }
        throw error;
      }

      res.setHeader('Content-Type', stored.contentType || 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.send(stored.buffer);
    } catch (error) {
      console.error('Serve pharmacy logo error:', error);
      return res.status(500).json({ success: false, message: 'Error loading logo' });
    }
  }

  /**
   * PUT /api/users/pharmacy/profile/logo
   * multipart/form-data, field "logo": a JPEG, PNG or WEBP of at most 5 MB.
   * Replaces any earlier logo and returns the new URL.
   */
  static async uploadLogo(req, res) {
    let uploadedKey = null;

    try {
      const pharmacyId = req.user.id;
      if (!req.file) {
        return res.status(400).json({ success: false, message: 'Choose an image to upload (field: logo)' });
      }
      // Checked from the file's own bytes, not the name or declared type.
      const image = normalizeSupportedImage(req.file);
      if (!image) {
        return res.status(400).json({
          success: false,
          message: 'The logo must be a JPEG, PNG or WEBP image'
        });
      }

      const pharmacy = await Pharmacy.findById(pharmacyId);
      if (!pharmacy) {
        return res.status(404).json({ success: false, message: 'Pharmacy not found' });
      }

      const suffix = crypto.randomBytes(8).toString('hex');
      const filename = `pharmacy_${pharmacyId}_${Date.now()}_${suffix}${image.extension}`;
      uploadedKey = await storage.put(
        { buffer: req.file.buffer, mimetype: image.mimeType },
        PHARMACY_LOGO_FOLDER,
        filename
      );

      const logoUrl = buildLogoUrl(req, filename);
      const updated = await Pharmacy.update(pharmacyId, { profile_image: logoUrl });
      if (!updated) {
        await storage.remove(uploadedKey);
        uploadedKey = null;
        return res.status(404).json({ success: false, message: 'Pharmacy not found' });
      }
      uploadedKey = null;

      const warning = await removeOldLogo(pharmacy.profile_image);

      await AuditLog.logSecurityEvent(req, pharmacyId, 'pharmacy', updated.email, 'avatar_updated', 'success');

      return res.status(200).json({
        success: true,
        message: 'Logo updated',
        data: { profile_image: logoUrl },
        warning
      });
    } catch (error) {
      if (uploadedKey) {
        try {
          await storage.remove(uploadedKey);
        } catch (cleanupError) {
          console.error('Unable to remove orphaned pharmacy logo:', cleanupError);
        }
      }
      console.error('Upload pharmacy logo error:', error);
      return res.status(500).json({ success: false, message: 'Error uploading logo' });
    }
  }

  /**
   * DELETE /api/users/pharmacy/profile/logo
   * Removes the logo. Succeeds, changing nothing, when there is none.
   */
  static async removeLogo(req, res) {
    try {
      const pharmacyId = req.user.id;
      const pharmacy = await Pharmacy.findById(pharmacyId);
      if (!pharmacy) {
        return res.status(404).json({ success: false, message: 'Pharmacy not found' });
      }
      if (!pharmacy.profile_image) {
        return res.status(200).json({ success: true, message: 'No logo to remove', data: { profile_image: null } });
      }

      const updated = await Pharmacy.update(pharmacyId, { profile_image: null });
      const warning = await removeOldLogo(pharmacy.profile_image);

      await AuditLog.logSecurityEvent(req, pharmacyId, 'pharmacy', updated.email, 'avatar_updated', 'success');

      return res.status(200).json({
        success: true,
        message: 'Logo removed',
        data: { profile_image: null },
        warning
      });
    } catch (error) {
      console.error('Remove pharmacy logo error:', error);
      return res.status(500).json({ success: false, message: 'Error removing logo' });
    }
  }

  /**
   * Get all claimed prescriptions for this pharmacy (available to dispense)
   */
  static async getClaimedPrescriptions(req, res) {
    try {
      const pharmacyId = req.user.id;
      const { limit = 50, offset = 0 } = req.query;

      const Prescription = require('../models/Prescription');

      // Get claimed prescriptions
      const prescriptions = await Prescription.getClaimedPrescriptionsByPharmacy(
        pharmacyId,
        req.user.pharmacy_name,
        parseInt(limit),
        parseInt(offset)
      );

      // Get total count
      const totalCount = await Prescription.getClaimedPrescriptionsCount(pharmacyId);

      res.status(200).json({
        success: true,
        message: 'Claimed prescriptions retrieved',
        data: {
          total: totalCount,
          limit: parseInt(limit),
          offset: parseInt(offset),
          prescriptions: prescriptions.map(p => ({
            prescriptionId: p.prescription_id,
            prescriptionNumber: p.prescription_number,
            patientName: `${p.patient_first_name} ${p.patient_last_name}`,
            patientEmail: p.patient_email,
            patientPhone: p.patient_phone,
            diagnosis: p.diagnosis,
            claimedAt: p.claimed_at,
            medicines: p.medicines,
            medicineCount: (p.medicines || []).length
          }))
        }
      });
    } catch (error) {
      console.error('❌ Error getting claimed prescriptions:', error);
      res.status(500).json({
        success: false,
        message: 'Error retrieving claimed prescriptions',
        error: error.message
      });
    }
  }

  /**
   * Dispense a prescription (mark as dispensed at pharmacy)
   */
  static async dispensePrescription(req, res) {
    try {
      const pharmacyId = req.user.id;
      const pharmacyName = req.user.pharmacy_name;
      const staffName = `${req.user.first_name} ${req.user.last_name}`;
      const { prescriptionId } = req.params;
      const { notes } = req.body;

      if (!prescriptionId) {
        return res.status(400).json({
          success: false,
          message: 'Prescription ID is required'
        });
      }

      const Prescription = require('../models/Prescription');

      // Verify prescription exists and is claimed
      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      if (!prescription.claimed || prescription.claimed_by_pharmacy_id !== String(pharmacyId)) {
        return res.status(400).json({
          success: false,
          message: 'Prescription is not claimed at your pharmacy'
        });
      }

      if (prescription.is_dispensed) {
        return res.status(400).json({
          success: false,
          message: 'Prescription has already been dispensed'
        });
      }

      // Dispense the prescription
      const result = await Prescription.dispensePrescription(
        prescriptionId,
        pharmacyId,
        pharmacyName,
        staffName,
        notes || 'Dispensed at pharmacy'
      );

      if (!result.success) {
        return res.status(400).json({
          success: false,
          message: result.message
        });
      }

      doctorNotifications.prescriptionDispensed(result.data.id, pharmacyName);

      // Tell the patient too. Fire-and-forget: a failed push must not fail
      // the dispense.
      notificationService.sendToPatient({
        patientId: result.data.patient_id,
        type: 'prescription',
        title: 'Your medication has been dispensed',
        body: `${pharmacyName || 'Your pharmacy'} has dispensed prescription `
          + `${result.data.prescription_number}. Your medication schedule is now active.`,
        data: { action: 'view_prescription', prescriptionId: result.data.id, pharmacyId },
      }).catch((err) => console.error('Notification error (non-blocking):', err.message));

      res.status(200).json({
        success: true,
        message: 'Prescription dispensed successfully',
        data: {
          prescriptionId: result.data.id,
          prescriptionNumber: result.data.prescription_number,
          patientId: result.data.patient_id,
          dispensedAt: result.data.dispensed_at,
          dispensedBy: staffName,
          pharmacy: pharmacyName,
          medicationsActivated: result.data.medications.map(m => ({
            id: m.id,
            name: m.name,
            schedule: m.schedule,
            startDate: m.start_date,
            endDate: m.end_date
          }))
        }
      });
    } catch (error) {
      console.error('❌ Error dispensing prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error dispensing prescription',
        error: error.message
      });
    }
  }

  /**
   * Get dispensing history for this pharmacy
   */
  static async getDispenseHistory(req, res) {
    try {
      const pharmacyId = req.user.id;
      const { limit = 50, offset = 0 } = req.query;

      const Prescription = require('../models/Prescription');

      const history = await Prescription.getPharmacyDispenseHistory(
        pharmacyId,
        parseInt(limit),
        parseInt(offset)
      );

      res.status(200).json({
        success: true,
        message: 'Dispensing history retrieved',
        data: {
          limit: parseInt(limit),
          offset: parseInt(offset),
          dispensedCount: history.length,
          history: history.map(h => ({
            prescriptionId: h.prescription_id,
            prescriptionNumber: h.prescription_number,
            patientName: `${h.patient_first_name} ${h.patient_last_name}`,
            patientEmail: h.patient_email,
            diagnosis: h.diagnosis,
            dispensedAt: h.dispensed_at,
            notes: h.dispensing_notes,
            medicines: h.medicines,
            medicineCount: h.medicine_count
          }))
        }
      });
    } catch (error) {
      console.error('❌ Error getting dispense history:', error);
      res.status(500).json({
        success: false,
        message: 'Error retrieving dispensing history',
        error: error.message
      });
    }
  }

  /**
   * View detailed medicines for a claimed prescription
   */
  static async viewClaimedPrescriptionMedicines(req, res) {
    try {
      const pharmacyId = req.user.id;
      const { prescriptionId } = req.params;

      if (!prescriptionId) {
        return res.status(400).json({
          success: false,
          message: 'Prescription ID is required'
        });
      }

      const Prescription = require('../models/Prescription');

      // Get prescription
      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      // Verify prescription is claimed at this pharmacy
      if (!prescription.claimed || (prescription.claimed_by_pharmacy_id && String(prescription.claimed_by_pharmacy_id) !== String(pharmacyId))) {
        return res.status(403).json({
          success: false,
          message: 'Prescription is not claimed at your pharmacy'
        });
      }

      res.status(200).json({
        success: true,
        message: 'Prescription medicines retrieved successfully',
        data: {
          prescriptionId: prescription.id,
          prescriptionNumber: prescription.prescription_number,
          patientName: prescription.patient_name,
          patientEmail: prescription.patient_email,
          patientPhone: prescription.patient_phone,
          diagnosis: prescription.diagnosis,
          clinicalNotes: prescription.clinical_notes,
          claimedAt: prescription.claimed_at_pharmacy,
          medicines: (prescription.items && Array.isArray(prescription.items)) 
            ? prescription.items.map(item => ({
                id: item.id,
                name: item.medicine_name,
                genericName: item.generic_name,
                dosage: item.dosage,
                form: item.dosage_form,
                quantity: item.quantity,
                quantityUnit: item.quantity_unit,
                frequency: item.frequency,
                route: item.route_of_administration,
                duration: item.duration,
                instructions: item.special_instructions,
                schedule: item.schedule_classification,
                interactions: item.possible_interactions,
                contraindications: item.contraindications,
                warnings: item.warnings
              }))
            : [],
          totalMedicines: (prescription.items || []).length
        }
      });
    } catch (error) {
      console.error('❌ Error viewing claimed prescription medicines:', error);
      res.status(500).json({
        success: false,
        message: 'Error retrieving prescription medicines',
        error: error.message
      });
    }
  }

  /**
   * Get dispensing statistics for this pharmacy
   */
  static async getDispenseStats(req, res) {
    try {
      const pharmacyId = req.user.id;

      const Prescription = require('../models/Prescription');

      const stats = await Prescription.getPharmacyDispenseStats(pharmacyId);

      res.status(200).json({
        success: true,
        message: 'Dispensing statistics retrieved',
        data: {
          pendingDispense: parseInt(stats.pending_dispense),
          dispensedCount: parseInt(stats.dispensed_count),
          uniquePatients: parseInt(stats.unique_patients),
          dispensedThisWeek: parseInt(stats.dispensed_this_week),
          dispensedThisMonth: parseInt(stats.dispensed_this_month)
        }
      });
    } catch (error) {
      console.error('❌ Error getting dispense stats:', error);
      res.status(500).json({
        success: false,
        message: 'Error retrieving dispensing statistics',
        error: error.message
      });
    }
  }

  /**
   * Verify OTP for Email Verification (Account Activation)
   * Pharmacy-specific OTP verification endpoint
   */
  static async verifyEmail(req, res) {
    try {
      const { email, otp_code } = req.body;

      if (!email || !otp_code) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'email_verification', 'failed', 'Missing email or code');
        return res.status(400).json({
          success: false,
          message: 'Email and verification code are required'
        });
      }

      const pharmacy = await Pharmacy.findByEmail(email);
      if (!pharmacy) {
        await AuditLog.logSecurityEvent(req, null, 'pharmacy', email, 'email_verification', 'failed', 'Pharmacy not found');
        // Generic response to prevent account enumeration
        return res.status(400).json({
          success: false,
          message: 'Invalid or expired verification code'
        });
      }

      // Idempotent: already verified
      if (pharmacy.email_verified === true) {
        return res.status(200).json({
          success: true,
          message: 'Email is already verified. You can log in.',
          data: { email: pharmacy.email, alreadyVerified: true }
        });
      }

      const otpResult = await OTP.verify(pharmacy.id, otp_code, 'email_verification', 'pharmacy');
      if (!otpResult || !otpResult.valid) {
        await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'email_verification', 'failed', 'Invalid or expired code');
        return res.status(400).json({
          success: false,
          message: 'Invalid or expired verification code'
        });
      }

      await Pharmacy.markEmailVerified(pharmacy.id);

      // This endpoint told the pharmacy "you can now log in" while leaving
      // status inactive, so the next login was refused. Both OTP paths prove
      // the same thing — that they own the address — so verifying the email
      // activates the account, as verify-otp already did.
      if (pharmacy.status !== 'active') {
        await Pharmacy.update(pharmacy.id, { status: 'active' });
      }

      await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'email_verification', 'success');
      adminNotifications.providerJoined('pharmacy', pharmacy);

      return res.status(200).json({
        success: true,
        message: 'Email verified successfully. You can now log in.',
        data: {
          email: pharmacy.email,
          email_verified: true,
          status: 'active'
        }
      });
    } catch (error) {
      console.error('Pharmacy verify email error:', error);
      res.status(500).json({
        success: false,
        message: 'Error verifying email',
        error: error.message
      });
    }
  }

  /**
   * Resend Email Verification Code (OTP)
   * Pharmacy-specific resend verification endpoint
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

      const pharmacy = await Pharmacy.findByEmail(email);

      // A pharmacy that is not active still needs activating, and only a
      // `signup` OTP does that — `verify-otp` rejects every other purpose and
      // is the sole path that sets status = 'active'. Issuing
      // `email_verification` here left an account that could never be
      // activated once its signup email went astray.
      const needsActivation = pharmacy && pharmacy.status !== 'active';
      const purpose = needsActivation ? 'signup' : 'email_verification';

      // Don't reveal whether the account exists or its verification state.
      // An inactive pharmacy still gets a code even once its email is
      // verified, otherwise it is stuck with nothing left to try.
      if (!pharmacy || (pharmacy.email_verified === true && !needsActivation)) {
        return res.status(200).json(genericResponse);
      }

      // Rate-limit: reject if a code was issued in the last 60 seconds
      const latest = await OTP.getLatest(pharmacy.id, purpose, 'pharmacy');
      if (latest) {
        const ageSeconds = (Date.now() - new Date(latest.created_at).getTime()) / 1000;
        if (ageSeconds < 60) {
          await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'email_verification_resend', 'failed', 'Rate limited');
          return res.status(429).json({
            success: false,
            message: `Please wait ${Math.ceil(60 - ageSeconds)} seconds before requesting another code.`
          });
        }
      }

      const otpRecord = await OTP.create(pharmacy.id, purpose, 'pharmacy', 15);
      await AuditLog.logSecurityEvent(req, pharmacy.id, 'pharmacy', email, 'email_verification_resend', 'success');

      try {
        await emailService.sendVerificationOTP(pharmacy.email, otpRecord.otp_code, pharmacy.first_name);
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
      console.error('Pharmacy resend verification error:', error);
      res.status(500).json({
        success: false,
        message: 'Error resending verification code',
        error: error.message
      });
    }
  }
}

module.exports = PharmacyController;
