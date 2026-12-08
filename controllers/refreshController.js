const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const RefreshToken = require('../models/RefreshToken');
const Session = require('../models/Session');
const User = require('../models/User');

class RefreshController {
  /**
   * POST /api/users/refresh-token  { refreshToken }
   *
   * Swaps a patient's refresh token for a new login: a new access token with
   * its own session, and a new refresh token (the old one is revoked, so
   * each refresh token works once). It is issued by the same code as
   * password and Google login (UserController.issuePatientLogin), so the
   * new access token passes authMiddleware: before, refresh signed a token
   * with no session row and no `role`, which every patient route rejected.
   *
   * Send the old access token as `Authorization: Bearer ...` (expired is
   * fine) and its session is ended too, so sessions don't pile up.
   *
   * The same account gates as login apply: an inactive or frozen account
   * can't refresh.
   */
  static async refreshToken(req, res) {
    try {
      const { refreshToken } = req.body;

      if (!refreshToken) {
        return res.status(401).json({
          success: false,
          code: 'REFRESH_TOKEN_REQUIRED',
          message: 'Refresh token is required'
        });
      }

      // Find and validate refresh token
      const tokenData = await RefreshToken.findValidToken(refreshToken);

      if (!tokenData) {
        return res.status(401).json({
          success: false,
          code: 'REFRESH_TOKEN_INVALID',
          message: 'Invalid or expired refresh token'
        });
      }

      const user = await User.findById(tokenData.user_id);
      if (!user) {
        await RefreshToken.revoke(tokenData.id);
        return res.status(401).json({
          success: false,
          code: 'REFRESH_TOKEN_INVALID',
          message: 'Invalid or expired refresh token'
        });
      }
      if (user.status !== 'active') {
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_DISABLED',
          message: 'Account is inactive. Please contact support.'
        });
      }
      if (user.account_frozen === true) {
        return res.status(423).json({
          success: false,
          code: 'ACCOUNT_FROZEN',
          message: 'Your account is frozen. Please use the unfreeze link sent to your email to restore access.'
        });
      }

      // Each refresh token works once.
      await RefreshToken.revoke(tokenData.id);

      // End the session of the access token being replaced, if sent.
      await RefreshController.endPreviousSession(req, tokenData.user_id);

      // Required here, not at the top: userController is large and this
      // keeps the two modules from loading each other in a cycle.
      // eslint-disable-next-line global-require
      const UserController = require('./userController');
      const data = await UserController.issuePatientLogin(req, { ...user });

      res.json({
        success: true,
        data: {
          ...data.tokens,
          session: data.session
        }
      });
    } catch (error) {
      console.error('Refresh token error:', error);
      res.status(500).json({
        success: false,
        message: 'Error refreshing token'
      });
    }
  }

  /**
   * Best-effort: revokes the session behind the old access token in the
   * Authorization header, when it is this patient's. Expiry is ignored (an
   * expired token is the usual reason to refresh); the signature isn't.
   */
  static async endPreviousSession(req, userId) {
    try {
      const header = req.headers.authorization || '';
      if (!header.startsWith('Bearer ')) return;
      const oldToken = header.slice('Bearer '.length).trim();
      const decoded = jwt.verify(oldToken, process.env.JWT_SECRET, { ignoreExpiration: true });
      if (!decoded || decoded.id !== userId) return;
      const tokenHash = crypto.createHash('sha256').update(oldToken).digest('hex');
      const session = await Session.findByTokenHash(tokenHash);
      if (session) await Session.revoke(session.id, 'Token refreshed');
    } catch (_) {
      // A bad or missing old token just leaves that session to expire.
    }
  }

  static async logout(req, res) {
    try {
      const { refreshToken } = req.body;

      if (refreshToken) {
        const tokenData = await RefreshToken.findValidToken(refreshToken);
        if (tokenData) {
          await RefreshToken.revoke(tokenData.id);
        }
      }

      res.json({
        success: true,
        message: 'Logged out successfully'
      });
    } catch (error) {
      console.error('Logout error:', error);
      res.status(500).json({
        success: false,
        message: 'Error during logout'
      });
    }
  }
}

module.exports = RefreshController;
