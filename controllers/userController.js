const bcrypt = require('bcrypt');
const LoginTwoFactor = require('../services/loginTwoFactor');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const User = require('../models/User');
const Doctor = require('../models/Doctor');
const OTP = require('../models/OTP');
const Session = require('../models/Session');
const AuditLog = require('../models/AuditLog');
const LoginLocation = require('../models/LoginLocation');
const RefreshToken = require('../models/RefreshToken');
const PasswordValidator = require('../utils/passwordValidator');
const emailService = require('../services/emailService');
const SecurityAlertService = require('../services/securityAlertService');
const SecurityAlert = require('../models/SecurityAlert');
const GeolocationService = require('../services/geolocationService');
const PasswordResetToken = require('../models/PasswordResetToken');
const NotificationPreferences = require('../models/NotificationPreferences');
const FirebaseAuthService = require('../services/firebaseAuthService');

/**
 * User Controller
 * Handles user authentication and registration
 */

class UserController {
  /**
   * User Signup/Registration
   */
  static async signup(req, res) {
    try {
      const { 
        first_name, 
        last_name, 
        email, 
        phone, 
        id_passport_number,
        nationality, 
        password 
      } = req.body;

      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;

      // Validate required fields
      if (!first_name || !last_name || !email || !phone || !id_passport_number || !nationality || !password) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'signup', 'failed', 'Missing required fields');
        return res.status(400).json({
          success: false,
          message: 'All fields are required: first_name, last_name, email, phone, id_passport_number, nationality, password'
        });
      }

      // Validate nationality
      const validNationalities = ['South African', 'Other'];
      if (!validNationalities.includes(nationality)) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'signup', 'failed', 'Invalid nationality');
        return res.status(400).json({
          success: false,
          message: 'Nationality must be either "South African" or "Other"'
        });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'signup', 'failed', 'Invalid email format');
        return res.status(400).json({
          success: false,
          message: 'Invalid email format'
        });
      }

      // Validate password strength
      const passwordValidation = PasswordValidator.validate(password);
      if (!passwordValidation.valid) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'signup', 'failed', `Weak password: ${passwordValidation.errors.join(', ')}`);
        return res.status(400).json({
          success: false,
          message: 'Password does not meet security requirements',
          errors: passwordValidation.errors,
          strength: PasswordValidator.getStrengthDescription(PasswordValidator.getStrength(password))
        });
      }

      // Check if email already exists
      const existingUserByEmail = await User.findByEmail(email, { skipCache: true });
      if (existingUserByEmail) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'signup', 'failed', 'Email already registered');
        return res.status(409).json({
          success: false,
          message: 'Email already registered'
        });
      }

      // Check if ID/Passport number already exists
      const existingUserByIdPassport = await User.findByIdPassport(id_passport_number);
      if (existingUserByIdPassport) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'signup', 'failed', 'ID/Passport already registered');
        return res.status(409).json({
          success: false,
          message: 'ID/Passport number already registered'
        });
      }

      // Hash password
      const saltRounds = 10;
      const password_hash = await bcrypt.hash(password, saltRounds);

      // Create new user (email_verified defaults to false via DB default)
      const newUser = await User.create({
        first_name,
        last_name,
        email,
        phone,
        id_passport_number,
        nationality,
        password_hash
      });

      // Log successful signup
      await AuditLog.logSecurityEvent(req, newUser.id, 'patient', email, 'signup', 'success');

      // Create default notification preferences so the preference check
      // never fails on the first notification a patient should receive.
      try {
        await NotificationPreferences.ensureForPatient(newUser.id);
      } catch (prefsError) {
        console.error('⚠️ Failed to create notification preferences:', prefsError.message);
      }

      // Generate email verification OTP (15-min expiry) and send it
      let verificationEmailSent = false;
      let devVerificationCode = null;
      const isDevelopment = process.env.NODE_ENV === 'development';

      try {
        const otpRecord = await OTP.create(newUser.id, 'email_verification', 'patient', 15);
        await AuditLog.logSecurityEvent(req, newUser.id, 'patient', email, 'email_verification_sent', 'success');

        try {
          await emailService.sendVerificationOTP(email, otpRecord.otp_code, first_name);
          verificationEmailSent = true;
          console.log('✅ Email verification code sent');
        } catch (emailError) {
          console.error('❌ Failed to send verification email:', emailError.message);
          await AuditLog.logSecurityEvent(req, newUser.id, 'patient', email, 'email_verification_sent', 'failed', `Email error: ${emailError.message}`);

          if (isDevelopment) {
            devVerificationCode = otpRecord.otp_code;
            console.log(`\n🔐 Development Email Verification Code: ${otpRecord.otp_code}\n`);
          }
        }
      } catch (otpError) {
        console.error('❌ Failed to create verification OTP:', otpError.message);
      }

      // Remove password_hash from response
      delete newUser.password_hash;

      const response = {
        success: true,
        message: verificationEmailSent
          ? 'Account created. Please check your email for a verification code to activate your account.'
          : 'Account created, but we could not send the verification email. Please request a new code.',
        data: {
          user: newUser,
          requiresEmailVerification: true,
          email: newUser.email,
          expiresIn: '15 minutes'
        }
      };

      if (isDevelopment && devVerificationCode) {
        response.data.verification_code = devVerificationCode;
        response.data.dev_note = 'Verification code included in response (development mode only)';
      }

      res.status(201).json(response);

    } catch (error) {
      console.error('Signup error:', error);
      res.status(500).json({
        success: false,
        message: 'Error registering user',
        error: error.message
      });
    }
  }

  /**
   * Whether a patient has everything signup asks for. Google sign-ups start
   * without phone, ID/passport and nationality (and sometimes a last name).
   */
  static isProfileComplete(user) {
    return UserController.missingProfileFields(user).length === 0;
  }

  /** The signup fields this patient hasn't given yet. */
  static missingProfileFields(user) {
    return ['first_name', 'last_name', 'phone', 'id_passport_number', 'nationality']
      .filter((field) => !String(user[field] ?? '').trim());
  }

  /**
   * Signs a patient in: a 24h access token, a session holding its hash, and
   * a refresh token. Returns the `data` body shared by password and Google
   * login. Strips password_hash from `user`.
   *
   * With `profileIncomplete`, the token is marked so authMiddleware only
   * lets it complete the profile or log out, and no refresh token is given:
   * the patient gets full access only after /auth/complete-profile.
   */
  static async issuePatientLogin(req, user, { profileIncomplete = false } = {}) {
    const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
    const userAgent = req.headers['user-agent'];

    delete user.password_hash;

    // Generate access token (24 hours)
    const accessToken = jwt.sign(
      {
        id: user.id,
        email: user.email,
        role: 'patient',
        ...(profileIncomplete ? { profile_incomplete: true } : {})
      },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    // Create session with accessToken hash
    const tokenHash = crypto.createHash('sha256').update(accessToken).digest('hex');
    const deviceInfo = {
      userAgent: userAgent,
      ipAddress: ipAddress,
      timestamp: new Date().toISOString()
    };
    const session = await Session.create(
      user.id,
      'patient',
      tokenHash,
      ipAddress,
      userAgent,
      deviceInfo
    );

    // Generate refresh token (not for a limited, profile-incomplete login)
    const refreshTokenData = profileIncomplete
      ? null
      : await RefreshToken.create(user.id, 'patient', userAgent);

    return {
      user,
      tokens: {
        accessToken,
        refreshToken: refreshTokenData ? refreshTokenData.token : null,
        expiresIn: 86400 // 24 hours
      },
      session: {
        id: session.id,
        expiresAt: session.expires_at
      }
    };
  }

  /**
   * User Login
   */
  static async login(req, res) {
    try {
      const { email, password, skipOTP } = req.body;

      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
      const userAgent = req.headers['user-agent'];

      // Validate required fields
      if (!email || !password) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'login', 'failed', 'Missing email or password');
        return res.status(400).json({
          success: false,
          message: 'Email and password are required'
        });
      }

      // Check for suspicious activity (multiple failed attempts)
      const failedAttempts = await AuditLog.getFailedLoginAttempts(email, 1);
      if (failedAttempts >= 5) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'login_failed', 'failed', `Too many failed attempts: ${failedAttempts}`);
        return res.status(429).json({
          success: false,
          message: 'Too many failed login attempts. Please try again later or contact support.'
        });
      }

      // Find user by email
      const user = await User.findByEmail(email);
      if (!user) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'login', 'failed', 'User not found');
        return res.status(403).json({
          success: false,
          message: 'No patient account found with this email. Please use the correct login page.'
        });
      }

      // Check if user is active
      if (user.status !== 'active') {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'login', 'failed', 'Account inactive');
        return res.status(403).json({
          success: false,
          message: 'Account is inactive. Please contact support.'
        });
      }

      // 🧊 Account-frozen gate 
      if (user.account_frozen === true) {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'login', 'failed', 'Account frozen');
        return res.status(423).json({
          success: false,
          code: 'ACCOUNT_FROZEN',
          message: 'Your account is frozen. Please use the unfreeze link sent to your email to restore access.'
        });
      }

      // Signed up with Google, so there's no password to check.
      if (!user.password_hash) {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'login_failed', 'failed', 'Password login on a Google-only account');
        return res.status(401).json({
          success: false,
          code: 'USE_GOOGLE_SIGN_IN',
          message: 'This account uses Google sign-in. Tap "Continue with Google" to log in.'
        });
      }

      // Verify password
      const isPasswordValid = await bcrypt.compare(password, user.password_hash);
      if (!isPasswordValid) {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'login_failed', 'failed', 'Invalid password');
        return res.status(401).json({
          success: false,
          message: 'Invalid email or password'
        });
      }

      // Two-step sign-in on: no tokens until the code is right
      // (services/loginTwoFactor.js, POST /users/login/2fa).
      if (user.two_fa_enabled === true) {
        const challenge = await LoginTwoFactor.start(req, user);
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'login_2fa_challenge', 'success', `method=${challenge.method}`);
        return res.status(200).json({
          success: true,
          message: challenge.method === 'email'
            ? `Enter the code we emailed to ${challenge.sent_to}.`
            : 'Enter the code from your authenticator app.',
          data: challenge
        });
      }

      // ✅ Password verified - Return tokens directly
      const loginData = await UserController.issuePatientLogin(req, user);

      // Log successful login
      await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'login', 'success', null);

      res.status(200).json({
        success: true,
        message: 'Login successful',
        data: loginData
      });

    } catch (error) {
      console.error('Login error:', error);
      res.status(500).json({
        success: false,
        message: 'Error logging in',
        error: error.message
      });
    }
  }

  /**
   * POST /users/login/2fa  { challenge_token, code }
   * The second step of a password sign-in with two-step sign-in on.
   * Signs in like /login once the code is right.
   */
  static async loginTwoFactor(req, res) {
    try {
      const { challenge_token: challengeToken, code } = req.body || {};
      const result = await LoginTwoFactor.verify(challengeToken, code);
      if (!result.ok) {
        await AuditLog.logSecurityEvent(req, null, 'patient', null, 'login_2fa', 'failed', result.reason);
        return res.status(result.reason === 'invalid' ? 401 : 400).json({
          success: false,
          code: `TWO_FA_${result.reason.toUpperCase()}`,
          message: result.message
        });
      }

      const { user } = result;
      const loginData = await UserController.issuePatientLogin(req, user);
      await AuditLog.logSecurityEvent(req, user.id, 'patient', user.email, 'login', 'success', 'two-step');
      res.status(200).json({ success: true, message: 'Login successful', data: loginData });
    } catch (error) {
      console.error('Two-step sign-in error:', error);
      res.status(500).json({ success: false, message: 'Error signing in' });
    }
  }

  /**
   * POST /users/login/2fa/resend  { challenge_token }
   * Emails another sign-in code for an email challenge.
   */
  static async resendLoginTwoFactor(req, res) {
    try {
      const result = await LoginTwoFactor.resend((req.body || {}).challenge_token);
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.message });
      }
      res.json({ success: true, message: `We sent a new code to ${result.sent_to}.`, data: { sent_to: result.sent_to } });
    } catch (error) {
      console.error('Resend sign-in code error:', error);
      res.status(500).json({ success: false, message: "We couldn't send a new code. Please try again." });
    }
  }

  /**
   * Verify OTP and Complete Login
   */
  static async verifyOTP(req, res) {
    try {
      const { email, otp_code } = req.body;

      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
      const userAgent = req.headers['user-agent'];

      // Validate required fields
      if (!email || !otp_code) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'otp_verified', 'failed', 'Missing email or OTP');
        return res.status(400).json({
          success: false,
          message: 'Email and OTP code are required'
        });
      }

      // Find user by email
      const user = await User.findByEmail(email);
      if (!user) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'otp_verified', 'failed', 'User not found');
        return res.status(403).json({
          success: false,
          message: 'No patient account found with this email. Please use the correct login page.'
        });
      }

      // 🛡️  Email verification gate (defense in depth)
      if (user.email_verified === false) {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'otp_verified', 'failed', 'Email not verified');
        return res.status(403).json({
          success: false,
          code: 'EMAIL_NOT_VERIFIED',
          message: 'Please verify your email before logging in.'
        });
      }

      // Verify OTP
      const isOTPValid = await OTP.verify(user.id, otp_code, 'login', 'patient');
      if (!isOTPValid || !isOTPValid.valid) {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'otp_failed', 'failed', 'Invalid or expired OTP');
        return res.status(401).json({
          success: false,
          message: 'Invalid or expired OTP code'
        });
      }

      // Remove password_hash from response
      delete user.password_hash;

      // Generate JWT token (24 hours)
      const token = jwt.sign(
        { 
          id: user.id, 
          email: user.email,
          role: user.role,
          type: 'patient'
        },
        process.env.JWT_SECRET,
        { expiresIn: '24h' }
      );

      // Create session
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const deviceInfo = {
        userAgent: userAgent,
        ipAddress: ipAddress,
        timestamp: new Date().toISOString()
      };
      
      const session = await Session.create(
        user.id,
        'patient',
        tokenHash,
        ipAddress,
        userAgent,
        deviceInfo
      );

      // Log successful login
      await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'login', 'success', null);

      // 🔒 ENTERPRISE SECURITY: Analyze for suspicious activity
      let activityAnalysis = { alerts: [], riskScore: 0 };
      let geolocation = null;
      let nearbyDoctors = [];
      
      try {
        // Get geolocation from IP
        geolocation = await GeolocationService.getLocationFromIP(ipAddress);
        
        // Fetch nearby doctors if geolocation is available and has valid coordinates
        if (geolocation && geolocation.latitude && geolocation.longitude && !geolocation.is_private) {
          try {
            const radiusKm = 15; // Default 15km radius
            nearbyDoctors = await Doctor.findNearby(geolocation.latitude, geolocation.longitude, radiusKm);
            
            // Remove password hashes and limit results
            nearbyDoctors = nearbyDoctors.slice(0, 10).map(doc => ({
              id: doc.id,
              first_name: doc.first_name,
              last_name: doc.last_name,
              specialization: doc.specialization,
              clinic_name: doc.clinic_name,
              phone: doc.phone,
              distance_km: doc.distance_km,
              experience: doc.experience,
              consultation_fee: doc.consultation_fee
            }));
            
            console.log(`✅ Found ${nearbyDoctors.length} nearby doctors for patient ${user.id}`);
          } catch (doctorError) {
            console.error('❌ Error fetching nearby doctors (non-blocking):', doctorError.message);
            nearbyDoctors = [];
          }
        }
        
        // Generate device fingerprint
        const deviceFingerprint = crypto.createHash('sha256').update(userAgent || '').digest('hex');
        
        // Parse device info
        const userAgentParser = require('ua-parser-js');
        const parser = new userAgentParser();
        const deviceInfo = parser.setUA(userAgent).getResult();
        
        // Analyze login activity for anomalies
        activityAnalysis = await SecurityAlertService.analyzeLoginActivity({
          userId: user.id,
          userType: 'patient',
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          ipAddress,
          geolocation,
          deviceFingerprint,
          deviceName: `${deviceInfo.device.name || 'Unknown'} ${deviceInfo.device.type || ''}`.trim(),
          browser: `${deviceInfo.browser.name || 'Unknown'} ${deviceInfo.browser.version || ''}`.trim(),
          os: `${deviceInfo.os.name || 'Unknown'} ${deviceInfo.os.version || ''}`.trim(),
          userAgent
        });
        
        // Keep the serious findings as security alerts, so they reach the
        // admin security screen and the admins' notifications. Nothing stored
        // them before: the patient got an email and the admins saw nothing.
        // MEDIUM/LOW (new device, new location) are too routine to keep.
        for (const finding of activityAnalysis.alerts || []) {
          if (!['CRITICAL', 'HIGH'].includes(finding.severity)) continue;
          try {
            await SecurityAlert.create({
              userId: user.id,
              userType: 'patient',
              email: user.email,
              alertType: finding.type,
              severity: finding.severity,
              riskScore: finding.riskScore ?? activityAnalysis.riskScore,
              alertMessage: finding.message,
              locationData: geolocation,
              deviceData: {
                fingerprint: deviceFingerprint,
                browser: deviceInfo.browser,
                os: deviceInfo.os,
                device: deviceInfo.device
              },
              ipAddress
            });
          } catch (storeError) {
            console.error('❌ Storing security alert failed (non-blocking):', storeError.message);
          }
        }

        // Send alerts if high risk
        if (activityAnalysis.riskScore > 40) {
          const riskLevel = SecurityAlertService.getRiskLevel(activityAnalysis.riskScore);
          await SecurityAlertService.sendSecurityAlert({
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            eventType: 'NEW_LOGIN',
            details: activityAnalysis,
            location: geolocation,
            deviceInfo,
            timestamp: new Date(),
            riskLevel,
            actionRequired: activityAnalysis.riskScore > 70
          });
        }
      } catch (alertError) {
        console.error('❌ Security alert error (non-blocking):', alertError.message);
      }

      // Generate access token (8 hours - matches doctor session duration)
      const accessToken = jwt.sign(
        { 
          id: user.id, 
          email: user.email,
          type: 'user' // or 'patient'
        },
        process.env.JWT_SECRET,
        { expiresIn: '8h' } // 8 hours for consistent session duration
      );

      // Generate refresh token
      const refreshTokenData = await RefreshToken.create(
        user.id, 
        'patient', // or appropriate user type
        req.headers['user-agent'] // Optional device info
      );

      res.status(200).json({
        success: true,
        message: 'Login successful',
        data: {
          user,
          tokens: {
            token,
            accessToken,
            refreshToken: refreshTokenData.token,
            expiresIn: 28800 // 8 hours (28800 seconds)
          },
          session: {
            id: session.id,
            expiresAt: session.expires_at
          },
          location: geolocation ? {
            city: geolocation.city,
            country: geolocation.country,
            latitude: geolocation.latitude,
            longitude: geolocation.longitude,
            timezone: geolocation.timezone
          } : null,
          nearby_doctors: {
            count: nearbyDoctors.length,
            radius_km: 15,
            doctors: nearbyDoctors
          },
          security: {
            riskScore: activityAnalysis.riskScore,
            alertsSent: activityAnalysis.alerts?.length > 0
          }
        }
      });

    } catch (error) {
      console.error('Verify OTP error:', error);
      res.status(500).json({
        success: false,
        message: 'Error verifying OTP',
        error: error.message
      });
    }
  }

  /**
   * User Logout
   */
  static async logout(req, res) {
    try {
      const userId = req.user.id;
      const sessionId = req.authSession?.id;

      if (sessionId) {
        await Session.revoke(sessionId, 'User logout');
        await AuditLog.logSecurityEvent(req, userId, 'patient', req.user.email, 'logout', 'success');
      }

      // Revoking the session alone left the refresh token usable, so a client
      // that had logged out could still mint new access tokens with it. A
      // second /logout route did revoke it, but it was registered after this
      // one and Express never reached it.
      const { refreshToken } = req.body || {};
      if (refreshToken) {
        const stored = await RefreshToken.findValidToken(refreshToken);
        if (stored) await RefreshToken.revoke(stored.id);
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
      const userId = req.user.id;

      const sessions = await Session.getUserActiveSessions(userId, 'patient');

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
      const userId = req.user.id;
      const limit = parseInt(req.query.limit) || 50;

      const activityLog = await AuditLog.getUserActivity(userId, 'patient', limit);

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
   * Get User Profile
   */
  static async getProfile(req, res) {
    try {
      const userId = req.user.id;

      const user = await User.findById(userId);
      if (!user) {
        return res.status(404).json({
          success: false,
          message: 'User not found'
        });
      }

      delete user.password_hash;

      res.status(200).json({
        success: true,
        data: user
      });

    } catch (error) {
      console.error('Get profile error:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching profile',
        error: error.message
      });
    }
  }

  /**
   * Update User Profile
   */
  static async updateProfile(req, res) {
    try {
      const userId = req.user.id;
      const updateData = req.body;

      delete updateData.id;
      delete updateData.password_hash;
      delete updateData.email;
      delete updateData.id_passport_number;
      delete updateData.created_at;

      const updatedUser = await User.update(userId, updateData);
      if (!updatedUser) {
        return res.status(404).json({
          success: false,
          message: 'User not found'
        });
      }

      delete updatedUser.password_hash;

      await AuditLog.logSecurityEvent(req, userId, 'patient', updatedUser.email, 'profile_updated', 'success');

      res.status(200).json({
        success: true,
        message: 'Profile updated successfully',
        data: updatedUser
      });

    } catch (error) {
      console.error('Update profile error:', error);
      res.status(500).json({
        success: false,
        message: 'Error updating profile',
        error: error.message
      });
    }
  }

  /**
   * Forgot Password - Send Password Reset Email
   * No authentication required
   */
  static async forgotPassword(req, res) {
    try {
      const { email } = req.body;

      const genericSuccessResponse = {
        success: true,
        message: 'If an account with this email exists, a password reset code has been sent to your email. Please check your inbox and spam folder.'
      };

      // Validate required fields
      if (!email) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'forgot_password', 'failed', 'Missing email');
        return res.status(400).json({
          success: false,
          message: 'Email is required'
        });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'forgot_password', 'failed', 'Invalid email format');
        return res.status(400).json({
          success: false,
          message: 'Invalid email format'
        });
      }

      // Find user by email
      const user = await User.findByEmail(email);
      if (!user) {
        // For security reasons, don't reveal if email exists or not
        // But log the failed attempt
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'forgot_password', 'failed', 'User not found');
        return res.status(200).json(genericSuccessResponse);
      }

      // Create password reset OTP (stored hashed with expiry in the OTP table)
      let resetOtp;
      try {
        resetOtp = await OTP.create(user.id, 'password_reset', 'patient', 15);
        await PasswordResetToken.invalidateAllUserTokens(user.id);
      } catch (tokenError) {
        console.error('Error creating reset OTP:', tokenError);
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'forgot_password', 'failed', `Token creation error: ${tokenError.message}`);
        return res.status(500).json({
          success: false,
          message: 'Error generating password reset code. Please try again later.'
        });
      }

      try {
        await emailService.sendPasswordResetOTP(email, resetOtp.otp_code, user.first_name);
        console.log('✅ Password reset OTP email sent successfully');
      } catch (emailError) {
        console.error('❌ Failed to send password reset OTP email:', emailError.message);
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'forgot_password', 'failed', `Email error: ${emailError.message}`);
        return res.status(500).json({
          success: false,
          message: 'Failed to send password reset code. Please try again later.'
        });
      }

      // Log successful request
      await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'forgot_password', 'success');

      res.status(200).json(genericSuccessResponse);

    } catch (error) {
      console.error('Forgot password error:', error);
      res.status(500).json({
        success: false,
        message: 'Error processing password reset request',
        error: error.message
      });
    }
  }

  /**
   * Verify Password Reset OTP
   * No authentication required
   */
  static async verifyPasswordResetOTP(req, res) {
    try {
      const { email, otp, otp_code } = req.body;
      const submittedOtp = otp || otp_code;
      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
      const userAgent = req.headers['user-agent'];

      if (!email || !submittedOtp) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email || null, 'otp_failed', 'failed', 'Missing email or OTP');
        return res.status(400).json({
          success: false,
          message: 'Email and OTP code are required'
        });
      }

      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'otp_failed', 'failed', 'Invalid email format');
        return res.status(400).json({
          success: false,
          message: 'Invalid email format'
        });
      }

      const user = await User.findByEmail(email);
      if (!user) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'otp_failed', 'failed', 'User not found');
        return res.status(401).json({
          success: false,
          message: 'Invalid or expired password reset code. Please request a new one.'
        });
      }

      const otpVerification = await OTP.verify(user.id, submittedOtp, 'password_reset', 'patient');
      if (!otpVerification.valid) {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'otp_failed', 'failed', otpVerification.message);
        return res.status(401).json({
          success: false,
          message: 'Invalid or expired password reset code. Please request a new one.'
        });
      }

      await PasswordResetToken.invalidateAllUserTokens(user.id);
      const resetTokenData = await PasswordResetToken.create(user.id, user.email, ipAddress, userAgent, 15);

      await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'otp_verified', 'success');

      return res.status(200).json({
        success: true,
        message: 'Password reset code verified successfully.',
        data: {
          reset_token: resetTokenData.token,
          expires_in: '15 minutes'
        }
      });
    } catch (error) {
      console.error('Verify password reset OTP error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error verifying password reset code',
        error: error.message
      });
    }
  }

  /**
   * Reset Password - Verify Token and Update Password
   * No authentication required
   */
  static async resetPassword(req, res) {
    try {
      const {
        token,
        new_password,
        confirm_password,
        newPassword,
        confirmPassword
      } = req.body;

      const normalizedNewPassword = new_password || newPassword;
      const normalizedConfirmPassword = confirm_password || confirmPassword;

      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;

      // Validate required fields
      if (!token || !normalizedNewPassword || !normalizedConfirmPassword) {
        return res.status(400).json({
          success: false,
          message: 'Verified reset token, new password, and password confirmation are required'
        });
      }

      // Verify passwords match
      if (normalizedNewPassword !== normalizedConfirmPassword) {
        await AuditLog.logSecurityEvent(req, null, 'patient', null, 'reset_password', 'failed', 'Passwords do not match');
        return res.status(400).json({
          success: false,
          message: 'Passwords do not match'
        });
      }

      // Validate password strength
      const passwordValidation = PasswordValidator.validate(normalizedNewPassword);
      if (!passwordValidation.valid) {
        await AuditLog.logSecurityEvent(req, null, 'patient', null, 'reset_password', 'failed', `Weak password: ${passwordValidation.errors.join(', ')}`);
        return res.status(400).json({
          success: false,
          message: 'Password does not meet security requirements',
          errors: passwordValidation.errors,
          strength: PasswordValidator.getStrengthDescription(PasswordValidator.getStrength(normalizedNewPassword))
        });
      }

      const resetToken = await PasswordResetToken.findByToken(token);
      if (!resetToken) {
        await AuditLog.logSecurityEvent(req, null, 'patient', null, 'reset_password', 'failed', 'Invalid or expired reset token');
        return res.status(401).json({
          success: false,
          message: 'Invalid or expired password reset token. Please verify your OTP and try again.'
        });
      }

      const user = await User.findById(resetToken.user_id);
      if (!user) {
        await AuditLog.logSecurityEvent(req, resetToken.user_id, 'patient', resetToken.email, 'reset_password', 'failed', 'User not found');
        return res.status(404).json({
          success: false,
          message: 'User not found'
        });
      }

      // Hash new password
      const saltRounds = 10;
      const password_hash = await bcrypt.hash(normalizedNewPassword, saltRounds);

      // Update user password
      await User.update(user.id, { password_hash });

      await PasswordResetToken.markAsUsed(resetToken.id);

      // Invalidate all other unused reset tokens for this user.
      await PasswordResetToken.invalidateAllUserTokens(user.id);

      // Invalidate all sessions for this user (force re-login)
      try {
        await Session.invalidateUserSessions(user.id, 'patient');
      } catch (sessionError) {
        console.error('Error invalidating sessions:', sessionError);
        // Don't fail the password reset if session invalidation fails
      }

      // Log successful password reset
      await AuditLog.logSecurityEvent(req, user.id, 'patient', user.email, 'reset_password', 'success', `IP: ${ipAddress}`);

      // 🔒 ENTERPRISE SECURITY: Send password change security alert
      let geolocation = null;
      try {
        geolocation = await GeolocationService.getLocationFromIP(ipAddress);
        const userAgent = req.headers['user-agent'];
        const userAgentParser = require('ua-parser-js');
        const parser = new userAgentParser();
        const deviceInfo = parser.setUA(userAgent).getResult();
        
        await SecurityAlertService.sendPasswordChangeAlert({
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          timestamp: new Date(),
          ipAddress,
          location: geolocation,
          deviceInfo
        });
      } catch (alertError) {
        console.error('❌ Password change alert error (non-blocking):', alertError.message);
      }

      // Send confirmation email
      try {
        await emailService.sendPasswordResetConfirmation(user.email, user.first_name);
      } catch (emailError) {
        console.error('Failed to send confirmation email:', emailError.message);
        // Don't fail the password reset if confirmation email fails
      }

      res.status(200).json({
        success: true,
        message: 'Password has been reset successfully. You can now log in with your new password.'
      });

    } catch (error) {
      console.error('Reset password error:', error);
      res.status(500).json({
        success: false,
        message: 'Error resetting password',
        error: error.message
      });
    }
  }

  /**
   * Request Account Deletion
   * User must:
   * 1. Be logged in
   * 2. Type "Delete my account" to confirm
   * 3. Receive confirmation email
   * 4. Click link in email to actually delete account
   */
  static async requestAccountDeletion(req, res) {
    try {
      const userId = req.user.id;
      const { confirmation_text } = req.body;
      const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
      const userAgent = req.headers['user-agent'];

      // Get user data
      const user = await User.findById(userId);
      if (!user) {
        await AuditLog.logSecurityEvent(req, userId, 'patient', user?.email, 'delete_account_request', 'failed', 'User not found');
        return res.status(404).json({
          success: false,
          message: 'User not found'
        });
      }

      // Validate confirmation text
      const requiredConfirmation = 'Delete my account';
      if (!confirmation_text || confirmation_text.trim() !== requiredConfirmation) {
        await AuditLog.logSecurityEvent(req, userId, 'patient', user.email, 'delete_account_request', 'failed', `Invalid confirmation text. Expected: "${requiredConfirmation}"`);
        return res.status(400).json({
          success: false,
          message: `To delete your account, you must type exactly: "${requiredConfirmation}"`,
          required_text: requiredConfirmation
        });
      }

      // Check if there's already an active deletion request
      const AccountDeletionToken = require('../models/AccountDeletionToken');
      const activeDeletion = await AccountDeletionToken.getActiveDeletionRequest(userId);
      
      if (activeDeletion) {
        await AuditLog.logSecurityEvent(req, userId, 'patient', user.email, 'delete_account_request', 'failed', 'Active deletion request already exists');
        return res.status(409).json({
          success: false,
          message: 'You already have an active account deletion request. Check your email for the confirmation link.',
          expiresAt: activeDeletion.deletion_token_expires_at
        });
      }

      // Create deletion token
      const tokenResult = await AccountDeletionToken.create(userId, user.email, ipAddress, userAgent);
      if (!tokenResult.success) {
        throw new Error('Failed to create deletion token');
      }

      // Build deletion confirmation link
      const deletionLink = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/confirm-account-deletion?token=${tokenResult.token}`;

      // Send confirmation email
      try {
        await emailService.sendAccountDeletionConfirmation(user.email, user.first_name, deletionLink);
      } catch (emailError) {
        console.error('Failed to send deletion confirmation email:', emailError.message);
        // Invalidate the token if email fails
        await AccountDeletionToken.cancel(tokenResult.data.id, 'Email sending failed');
        
        await AuditLog.logSecurityEvent(req, userId, 'patient', user.email, 'delete_account_request', 'failed', 'Email sending failed');
        return res.status(500).json({
          success: false,
          message: 'Failed to send confirmation email. Please try again.',
          error: emailError.message
        });
      }

      // Log the deletion request
      await AuditLog.logSecurityEvent(req, userId, 'patient', user.email, 'delete_account_request', 'success', 'Deletion confirmation email sent');

      res.status(200).json({
        success: true,
        message: 'Confirmation email sent! Please check your email to confirm account deletion.',
        details: {
          email: user.email,
          expiresAt: tokenResult.data.deletion_token_expires_at,
          note: 'Check your spam folder if you don\'t see the email'
        }
      });

    } catch (error) {
      console.error('Request account deletion error:', error);
      res.status(500).json({
        success: false,
        message: 'Error requesting account deletion',
        error: error.message
      });
    }
  }

  /**
   * Confirm Account Deletion
   * Called when user clicks link in confirmation email
   * Actually deletes the account
   */
  static async confirmAccountDeletion(req, res) {
    try {
      const { token } = req.query || req.body;

      if (!token) {
        return res.status(400).json({
          success: false,
          message: 'Deletion token is required'
        });
      }

      // Verify deletion token
      const AccountDeletionToken = require('../models/AccountDeletionToken');
      const deletionTokenData = await AccountDeletionToken.findByToken(token);

      if (!deletionTokenData) {
        return res.status(401).json({
          success: false,
          message: 'Invalid or expired deletion token. Please request deletion again.',
          code: 'INVALID_TOKEN'
        });
      }

      const userId = deletionTokenData.user_id;
      const userEmail = deletionTokenData.email;

      // Get user data before deletion for audit log
      const user = await User.findById(userId);
      if (!user) {
        return res.status(404).json({
          success: false,
          message: 'User not found'
        });
      }

      try {
        // Start deletion process
        console.log(`🗑️  Deleting account for user: ${userEmail}`);

        // 1. Invalidate all sessions
        await Session.invalidateUserSessions(userId, 'patient', 'Account deletion');

        // 2. Delete related data (in order of foreign key dependencies)
        // Note: Adjust based on your actual database schema
        const { query } = require('../config/db');

        // Delete OTPs
        await query('DELETE FROM otps WHERE user_id = $1', [userId]);

        // Delete password reset tokens
        await query('DELETE FROM password_reset_tokens WHERE user_id = $1', [userId]);

        // Delete account deletion tokens
        await AccountDeletionToken.invalidateAllUserTokens(userId, 'Account deleted');

        // Delete audit logs (if you want to keep history, you can skip this)
        // await query('DELETE FROM audit_logs WHERE user_id = $1', [userId]);

        // Delete patient profiles (if exists)
        await query('DELETE FROM patient_profiles WHERE user_id = $1', [userId]);

        // Delete the user account
        const deleteUserQuery = 'DELETE FROM patients WHERE id = $1 RETURNING *';
        const deleteResult = await query(deleteUserQuery, [userId]);

        if (deleteResult.rows.length === 0) {
          throw new Error('Failed to delete user');
        }

        // Mark deletion token as confirmed
        await AccountDeletionToken.markAsConfirmed(deletionTokenData.id);

        // Log the account deletion
        await AuditLog.logSecurityEvent(
          req,
          userId,
          'patient',
          userEmail,
          'account_deleted',
          'success',
          'Account permanently deleted via email confirmation'
        );

        // Clear user's cache if using cache service
        const cache = require('../services/cacheService');
        try {
          await cache.del(`user:id:${userId}`);
          await cache.del(`user:email:${userEmail}`);
        } catch (cacheError) {
          console.warn('Warning: Cache cleanup failed:', cacheError.message);
        }

        console.log(`✅ Account deleted successfully for: ${userEmail}`);

        res.status(200).json({
          success: true,
          message: 'Your account has been permanently deleted.',
          details: {
            email: userEmail,
            deletedAt: new Date().toISOString(),
            note: 'All your personal data and medical records have been removed from our system.'
          }
        });

      } catch (deletionError) {
        console.error('Error deleting account:', deletionError);
        
        await AuditLog.logSecurityEvent(
          req,
          userId,
          'patient',
          userEmail,
          'account_deleted',
          'failed',
          `Deletion failed: ${deletionError.message}`
        );

        throw deletionError;
      }

    } catch (error) {
      console.error('Confirm account deletion error:', error);
      res.status(500).json({
        success: false,
        message: 'Error confirming account deletion',
        error: error.message
      });
    }
  }

  /**
   * Cancel Account Deletion
   * User can cancel deletion request before confirmation
   */
  static async cancelAccountDeletion(req, res) {
    try {
      const userId = req.user?.id;
      const { token } = req.query || req.body;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required'
        });
      }

      const AccountDeletionToken = require('../models/AccountDeletionToken');
      
      // If token is provided, anyone can cancel (for unauthenticated users)
      // If no token, only logged-in user can cancel their own deletion
      let deletionTokenData;
      
      if (token) {
        deletionTokenData = await AccountDeletionToken.findByToken(token);
      } else {
        deletionTokenData = await AccountDeletionToken.getActiveDeletionRequest(userId);
      }

      if (!deletionTokenData) {
        return res.status(404).json({
          success: false,
          message: 'No active deletion request found'
        });
      }

      // Verify ownership (if token not provided)
      if (!token && deletionTokenData.user_id !== userId) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized'
        });
      }

      // Cancel the deletion request
      await AccountDeletionToken.cancel(deletionTokenData.id, 'User cancelled deletion request');

      // Log cancellation
      const user = await User.findById(deletionTokenData.user_id);
      await AuditLog.logSecurityEvent(
        req,
        deletionTokenData.user_id,
        'patient',
        user.email,
        'delete_account_cancelled',
        'success',
        'User cancelled account deletion request'
      );

      res.status(200).json({
        success: true,
        message: 'Account deletion request has been cancelled. Your account is safe.',
        details: {
          email: deletionTokenData.email,
          status: 'Active',
          note: 'If you wish to delete your account in the future, you can request it anytime.'
        }
      });

    } catch (error) {
      console.error('Cancel account deletion error:', error);
      res.status(500).json({
        success: false,
        message: 'Error cancelling account deletion',
        error: error.message
      });
    }
  }

  /**
   * Verify Email (Account Activation)
   * Confirms the user owns the email address provided at signup.
   * On success, flips email_verified = true so login is permitted.
   */
  static async verifyEmail(req, res) {
    try {
      const { email, otp_code } = req.body;

      if (!email || !otp_code) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'email_verification', 'failed', 'Missing email or code');
        return res.status(400).json({
          success: false,
          message: 'Email and verification code are required'
        });
      }

      const user = await User.findByEmail(email);
      if (!user) {
        await AuditLog.logSecurityEvent(req, null, 'patient', email, 'email_verification', 'failed', 'User not found');
        // Generic response to prevent account enumeration
        return res.status(400).json({
          success: false,
          message: 'Invalid or expired verification code'
        });
      }

      // Idempotent: already verified
      if (user.email_verified === true) {
        return res.status(200).json({
          success: true,
          message: 'Email is already verified. You can log in.',
          data: { email: user.email, alreadyVerified: true }
        });
      }

      const otpResult = await OTP.verify(user.id, otp_code, 'email_verification', 'patient');
      if (!otpResult || !otpResult.valid) {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'email_verification', 'failed', 'Invalid or expired code');
        return res.status(400).json({
          success: false,
          message: 'Invalid or expired verification code'
        });
      }

      await User.markEmailVerified(user.id);
      await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'email_verification', 'success');

      return res.status(200).json({
        success: true,
        message: 'Email verified successfully. You can now log in.',
        data: {
          email: user.email,
          email_verified: true
        }
      });
    } catch (error) {
      console.error('Verify email error:', error);
      res.status(500).json({
        success: false,
        message: 'Error verifying email',
        error: error.message
      });
    }
  }

  /**
   * Resend Email Verification Code
   * Generates a fresh OTP and emails it. Rate-limited to one request per 60 seconds
   * per account to prevent abuse. Returns generic responses to avoid account enumeration.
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

      const user = await User.findByEmail(email);

      // Don't reveal whether the account exists or its verification state
      if (!user || user.email_verified === true) {
        return res.status(200).json(genericResponse);
      }

      // Rate-limit: reject if a code was issued in the last 60 seconds
      const latest = await OTP.getLatest(user.id, 'email_verification', 'patient');
      if (latest) {
        const ageSeconds = (Date.now() - new Date(latest.created_at).getTime()) / 1000;
        if (ageSeconds < 60) {
          await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'email_verification_resend', 'failed', 'Rate limited');
          return res.status(429).json({
            success: false,
            message: `Please wait ${Math.ceil(60 - ageSeconds)} seconds before requesting another code.`
          });
        }
      }

      const otpRecord = await OTP.create(user.id, 'email_verification', 'patient', 15);
      await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'email_verification_resend', 'success');

      try {
        await emailService.sendVerificationOTP(user.email, otpRecord.otp_code, user.first_name);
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
      console.error('Resend verification error:', error);
      res.status(500).json({
        success: false,
        message: 'Error resending verification code',
        error: error.message
      });
    }
  }

  /**
   * Google sign-in / sign-up from the mobile app, through Firebase.
   * POST /api/users/auth/firebase  { id_token }
   *
   * The app signs in to Firebase with Google and sends Firebase's ID token.
   * The patient is found by Google account (the same ID the web Google flow
   * stores), else linked by email, else created. Replies like /login, plus
   * `profile_complete`: false until phone, ID/passport and nationality are
   * added with /auth/complete-profile.
   */
  static async firebaseLogin(req, res) {
    const { id_token: idToken } = req.body || {};

    if (!idToken || typeof idToken !== 'string') {
      return res.status(400).json({
        success: false,
        code: 'VALIDATION_ERROR',
        message: 'id_token is required',
        error: { code: 'VALIDATION_ERROR', message: 'id_token is required' }
      });
    }

    const reject = (status, code, message) =>
      res.status(status).json({ success: false, code, message, error: { code, message } });

    let claims;
    try {
      claims = await FirebaseAuthService.verifyIdToken(idToken);
    } catch (error) {
      if (error instanceof FirebaseAuthService.FirebaseNotConfiguredError) {
        console.error('Firebase login:', error.message);
        return reject(503, 'FIREBASE_NOT_CONFIGURED', "Google sign-in isn't available right now. Please use your email and password.");
      }
      await AuditLog.logSecurityEvent(req, null, 'patient', null, 'google_login', 'failed', `Invalid Firebase token: ${error.code || error.message}`);
      return reject(401, 'INVALID_FIREBASE_TOKEN', "Couldn't confirm your Google sign-in. Please try again.");
    }

    const email = (claims.email || '').trim().toLowerCase();
    const googleIds = claims.firebase?.identities?.['google.com'];
    const googleId = Array.isArray(googleIds) ? googleIds[0] : null;

    if (claims.firebase?.sign_in_provider !== 'google.com' || !googleId) {
      await AuditLog.logSecurityEvent(req, null, 'patient', email || null, 'google_login', 'failed', `Unsupported provider: ${claims.firebase?.sign_in_provider}`);
      return reject(401, 'INVALID_FIREBASE_TOKEN', 'Please sign in with a Google account.');
    }
    if (!email || claims.email_verified !== true) {
      await AuditLog.logSecurityEvent(req, null, 'patient', email || null, 'google_login', 'failed', 'Google email missing or unverified');
      return reject(401, 'INVALID_FIREBASE_TOKEN', 'Your Google account needs a verified email address.');
    }

    try {
      const picture = claims.picture || null;
      // Firebase Authentication's ID for this user, stored on the patient so
      // they can be matched to Firebase's user list.
      const firebaseUid = claims.uid;

      // 1. Signed in before: by Firebase UID (app), else by Google account
      //    (app or the web Google flow).
      let user =
        (await User.findByFirebaseUid(firebaseUid)) ||
        (await User.findByOAuthProvider('google', googleId));

      if (user) {
        const changes = {};
        if (user.firebase_uid !== firebaseUid) changes.firebase_uid = firebaseUid;
        if (user.oauth_provider_id !== googleId) {
          changes.oauth_provider = 'google';
          changes.oauth_provider_id = googleId;
        }
        if (picture && picture !== user.oauth_profile_picture) {
          changes.oauth_profile_picture = picture;
        }
        if (Object.keys(changes).length > 0) {
          const updated = await User.update(user.id, changes);
          if (updated) user = updated;
        }
      } else {
        // 2. An account with this email (e.g. signed up with a password):
        //    link it. Google has verified the email, so it's theirs.
        user = await User.findByEmailIgnoringCase(email);

        if (user) {
          if (user.oauth_provider && user.oauth_provider !== 'google') {
            return reject(409, 'ACCOUNT_LINKED_ELSEWHERE', 'This email is linked to another sign-in method.');
          }
          const linked = await User.update(user.id, {
            oauth_provider: 'google',
            oauth_provider_id: googleId,
            oauth_profile_picture: picture || user.oauth_profile_picture || null,
            firebase_uid: firebaseUid
          });
          if (linked) user = linked;
          if (user.email_verified === false) {
            const verified = await User.markEmailVerified(user.id);
            if (verified) user = verified;
          }
          await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'google_account_linked', 'success');
        } else {
          // 3. New patient. Phone, ID/passport and nationality come later
          //    through /auth/complete-profile.
          const { firstName, lastName } = UserController.splitName(claims.name, email);
          user = await User.createOAuthUser({
            first_name: firstName,
            last_name: lastName,
            email,
            oauth_provider: 'google',
            oauth_provider_id: googleId,
            oauth_profile_picture: picture,
            phone: null,
            id_passport_number: null,
            nationality: null
          });
          // Set separately: createOAuthUser is shared with the web Google
          // flow, which has no Firebase UID.
          const withUid = await User.update(user.id, { firebase_uid: firebaseUid });
          if (withUid) user = withUid;

          try {
            await NotificationPreferences.ensureForPatient(user.id);
          } catch (prefsError) {
            console.error('⚠️ Failed to create notification preferences:', prefsError.message);
          }
          await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'google_signup', 'success');
        }
      }

      // Same gates as password login.
      if (user.status !== 'active') {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'google_login', 'failed', 'Account inactive');
        return reject(403, 'ACCOUNT_DISABLED', 'Account is inactive. Please contact support.');
      }
      if (user.account_frozen === true) {
        await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'google_login', 'failed', 'Account frozen');
        return reject(423, 'ACCOUNT_FROZEN', 'Your account is frozen. Please use the unfreeze link sent to your email to restore access.');
      }

      const missingFields = UserController.missingProfileFields(user);
      const profileComplete = missingFields.length === 0;
      const loginData = await UserController.issuePatientLogin(req, user, {
        profileIncomplete: !profileComplete
      });

      await AuditLog.logSecurityEvent(req, user.id, 'patient', email, 'google_login', 'success', null);

      return res.status(200).json({
        success: true,
        message: 'Login successful',
        data: { ...loginData, profile_complete: profileComplete, missing_fields: missingFields }
      });
    } catch (error) {
      console.error('Firebase login error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error signing in with Google',
        error: error.message
      });
    }
  }

  /**
   * "Jane van der Merwe" → first "Jane", last "van der Merwe". Falls back to
   * the email's name part when Google gives no name.
   */
  static splitName(fullName, email) {
    const name = (fullName || '').trim().replace(/\s+/g, ' ');
    if (!name) return { firstName: email.split('@')[0], lastName: '' };
    const space = name.indexOf(' ');
    if (space === -1) return { firstName: name, lastName: '' };
    return { firstName: name.slice(0, space), lastName: name.slice(space + 1) };
  }

  /**
   * Google OAuth - Initiate Login/Signup
   * Redirects to Google OAuth consent screen
   */
  static googleAuth(req, res, next) {
    // Check if Google credentials are configured
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return res.status(503).json({
        success: false,
        message: 'Google OAuth is not configured',
        details: 'Please set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET environment variables'
      });
    }

    const passport = require('passport');
    passport.authenticate('google', { scope: ['profile', 'email'] })(req, res, next);
  }

  /**
   * Google OAuth - Callback Handler
   * Called after user approves OAuth permissions on Google
   */
  static async googleAuthCallback(req, res) {
    try {
      const passport = require('passport');
      
      // Use passport to authenticate
      passport.authenticate('google', async (err, user, info) => {
        if (err) {
          console.error('Google OAuth error:', err);
          return res.redirect(`${process.env.FRONTEND_URL || 'http://localhost:3000'}/login?error=auth_failed`);
        }

        if (!user) {
          return res.redirect(`${process.env.FRONTEND_URL || 'http://localhost:3000'}/login?error=auth_failed`);
        }

        // Check if user needs to complete profile
        const isProfileComplete = user.phone && user.id_passport_number && user.nationality;

        if (!isProfileComplete) {
          // Generate temporary token for profile completion
          const tempToken = jwt.sign(
            { 
              id: user.id, 
              email: user.email,
              temporary: true,
              type: 'oauth_profile_completion'
            },
            process.env.JWT_SECRET,
            { expiresIn: '24h' }
          );

          // Redirect to profile completion page
          return res.redirect(
            `${process.env.FRONTEND_URL || 'http://localhost:3000'}/complete-profile?token=${tempToken}&email=${encodeURIComponent(user.email)}`
          );
        }

        // User profile is complete, log them in
        const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;
        const userAgent = req.headers['user-agent'];

        // Generate JWT token
        const token = jwt.sign(
          { 
            id: user.id, 
            email: user.email,
            role: user.role,
            type: 'patient'
          },
          process.env.JWT_SECRET,
          { expiresIn: '7d' }
        );

        // Create session
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const session = await Session.create(
          user.id,
          'patient',
          tokenHash,
          ipAddress,
          userAgent,
          { userAgent, ipAddress, timestamp: new Date().toISOString() }
        );

        // Generate access token (8 hours - matches doctor session duration)
        const accessToken = jwt.sign(
          { 
            id: user.id, 
            email: user.email,
            type: 'user'
          },
          process.env.JWT_SECRET,
          { expiresIn: '8h' }
        );

        // Generate refresh token
        const refreshTokenData = await RefreshToken.create(user.id, 'patient', userAgent);

        // Log successful login
        await AuditLog.logSecurityEvent(req, user.id, 'patient', user.email, 'google_login', 'success');

        // Build redirect URL with tokens
        const redirectUrl = new URL(`${process.env.FRONTEND_URL || 'http://localhost:3000'}/auth-callback`);
        redirectUrl.searchParams.append('token', token);
        redirectUrl.searchParams.append('accessToken', accessToken);
        redirectUrl.searchParams.append('refreshToken', refreshTokenData.token);
        redirectUrl.searchParams.append('userId', user.id);
        redirectUrl.searchParams.append('email', user.email);
        redirectUrl.searchParams.append('success', 'true');

        res.redirect(redirectUrl.toString());

      })(req, res);

    } catch (error) {
      console.error('Google OAuth callback error:', error);
      res.redirect(`${process.env.FRONTEND_URL || 'http://localhost:3000'}/login?error=callback_failed`);
    }
  }

  /**
   * Complete OAuth Profile
   * New OAuth users must complete their profile with required fields
   * Phone, ID/Passport, and Nationality are required
   */
  static async completeOAuthProfile(req, res) {
    try {
      const userId = req.user.id;
      const trim = (value) => (typeof value === 'string' ? value.trim() : '');
      const phone = trim(req.body.phone);
      const idPassportNumber = trim(req.body.id_passport_number);
      const nationality = trim(req.body.nationality);
      const fail = (status, code, message, extra = {}) =>
        res.status(status).json({ success: false, code, message, error: { code, message }, ...extra });

      const current = await User.findById(userId);
      if (!current) {
        return fail(404, 'NOT_FOUND', 'User not found');
      }

      // Names: Google may not have given both, so they can be sent here.
      // Each is required unless the account already has it.
      const firstName = trim(req.body.first_name) || trim(current.first_name);
      const lastName = trim(req.body.last_name) || trim(current.last_name);

      // The same required fields as signup.
      const missing = [];
      if (!firstName) missing.push('first_name');
      if (!lastName) missing.push('last_name');
      if (!phone) missing.push('phone');
      if (!idPassportNumber) missing.push('id_passport_number');
      if (!nationality) missing.push('nationality');
      if (missing.length > 0) {
        return fail(400, 'VALIDATION_ERROR', `Missing required fields: ${missing.join(', ')}`, { requiredFields: missing });
      }

      // Validate nationality
      const validNationalities = ['South African', 'Other'];
      if (!validNationalities.includes(nationality)) {
        return fail(400, 'VALIDATION_ERROR', 'Nationality must be either "South African" or "Other"');
      }
      if (nationality === 'South African' && !/^\d{13}$/.test(idPassportNumber)) {
        return fail(400, 'VALIDATION_ERROR', 'South African ID numbers must be exactly 13 digits.');
      }
      if (!/^\+?[\d\s-]{7,20}$/.test(phone) || phone.replace(/\D/g, '').length < 7) {
        return fail(400, 'VALIDATION_ERROR', 'Enter a valid phone number.');
      }
      if (firstName.length > 100 || lastName.length > 100) {
        return fail(400, 'VALIDATION_ERROR', 'Names must be 100 characters or fewer.');
      }

      // Check if ID/Passport already exists
      const existingUserByIdPassport = await User.findByIdPassport(idPassportNumber);
      if (existingUserByIdPassport && existingUserByIdPassport.id !== userId) {
        return fail(409, 'ID_PASSPORT_TAKEN', 'ID/Passport number already registered');
      }

      // Update user profile
      const updatedUser = await User.update(userId, {
        first_name: firstName,
        last_name: lastName,
        phone,
        id_passport_number: idPassportNumber,
        nationality
      });

      if (!updatedUser) {
        return fail(404, 'NOT_FOUND', 'User not found');
      }

      // Log profile completion
      await AuditLog.logSecurityEvent(req, userId, 'patient', updatedUser.email, 'oauth_profile_completed', 'success');

      // A limited (profile-incomplete) Google login: end that session and
      // sign the patient in properly, with a full token and refresh token.
      let loginData = null;
      if (req.user.profile_incomplete) {
        if (req.authSession?.id) {
          await Session.revoke(req.authSession.id, 'Profile completed');
        }
        loginData = await UserController.issuePatientLogin(req, updatedUser);
      }

      delete updatedUser.password_hash;

      res.status(200).json({
        success: true,
        message: 'Profile completed successfully',
        data: {
          ...(loginData || { user: updatedUser }),
          profile_complete: true,
          message: 'Your profile is now complete. You can now access all features.'
        }
      });

    } catch (error) {
      console.error('Complete OAuth profile error:', error);
      res.status(500).json({
        success: false,
        message: 'Error completing profile',
        error: error.message
      });
    }
  }
}

module.exports = UserController;
