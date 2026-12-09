const PharmacyNotification = require('../models/PharmacyNotification');
const PharmacyPushToken = require('../models/PharmacyPushToken');
const pharmacyNotifications = require('../services/pharmacyNotifications');

/** The FCM token in the body, trimmed, or null when it is missing or junk. */
function tokenFrom(req) {
  const token = req.body?.token;
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (trimmed.length < 20 || trimmed.length > PharmacyPushToken.MAX_TOKEN_LENGTH) return null;
  return trimmed;
}

/**
 * The signed-in pharmacy's inbox: /api/users/pharmacy/notifications.
 * Same shape as the doctor's, so the portal treats both alike.
 */
class PharmacyNotificationController {
  static async list(req, res) {
    try {
      const pharmacyId = req.user.id;
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      const unreadOnly = req.query.unread === 'true';

      const [notifications, unreadCount] = await Promise.all([
        PharmacyNotification.listForPharmacy(pharmacyId, { limit, offset, unreadOnly }),
        PharmacyNotification.unreadCount(pharmacyId),
      ]);

      res.json({ success: true, data: { notifications, unreadCount } });
    } catch (error) {
      console.error('Error listing pharmacy notifications:', error);
      res.status(500).json({ success: false, message: 'Error loading notifications' });
    }
  }

  /** Body { read: false } marks it unread again; anything else marks it read. */
  static async setRead(req, res) {
    try {
      const id = Number.parseInt(req.params.id, 10);
      if (!Number.isInteger(id)) {
        return res.status(400).json({ success: false, message: 'Invalid notification id' });
      }
      const read = req.body?.read !== false;
      const notification = await PharmacyNotification.setRead(id, req.user.id, read);
      if (!notification) {
        return res.status(404).json({ success: false, message: 'Notification not found' });
      }
      res.json({ success: true, data: notification });
    } catch (error) {
      console.error('Error updating pharmacy notification:', error);
      res.status(500).json({ success: false, message: 'Error updating notification' });
    }
  }

  static async markAllRead(req, res) {
    try {
      const updated = await PharmacyNotification.markAllRead(req.user.id);
      res.json({ success: true, data: { updated } });
    } catch (error) {
      console.error('Error marking pharmacy notifications read:', error);
      res.status(500).json({ success: false, message: 'Error updating notifications' });
    }
  }

  static async remove(req, res) {
    try {
      const id = Number.parseInt(req.params.id, 10);
      if (!Number.isInteger(id)) {
        return res.status(400).json({ success: false, message: 'Invalid notification id' });
      }
      const removed = await PharmacyNotification.remove(id, req.user.id);
      if (!removed) {
        return res.status(404).json({ success: false, message: 'Notification not found' });
      }
      res.json({ success: true, data: { id } });
    } catch (error) {
      console.error('Error deleting pharmacy notification:', error);
      res.status(500).json({ success: false, message: 'Error deleting notification' });
    }
  }

  /**
   * GET /api/users/pharmacy/notifications/settings
   * Every choice, with "on" for any the pharmacy never changed.
   */
  static async getSettings(req, res) {
    try {
      const choices = await PharmacyNotification.preferencesFor(req.user.id);
      res.json({
        success: true,
        data: { notificationPreferences: pharmacyNotifications.withDefaults(choices) },
      });
    } catch (error) {
      console.error('Error loading pharmacy notification settings:', error);
      res.status(500).json({ success: false, message: 'Error loading notification settings' });
    }
  }

  /**
   * PUT /api/users/pharmacy/notifications/settings
   * Body: any of { newOrders, orderCancellations, claimRequests, complianceAlerts }
   * as true/false. Choices left out keep their current value.
   */
  static async updateSettings(req, res) {
    try {
      const changes = req.body?.notificationPreferences ?? req.body;
      const problem = pharmacyNotifications.preferencesProblem(changes);
      if (problem) {
        return res.status(400).json({ success: false, message: problem });
      }
      const saved = await PharmacyNotification.updatePreferences(req.user.id, changes);
      if (!saved) {
        return res.status(404).json({ success: false, message: 'Pharmacy not found' });
      }
      res.json({
        success: true,
        message: 'Notification settings saved',
        data: { notificationPreferences: pharmacyNotifications.withDefaults(saved) },
      });
    } catch (error) {
      console.error('Error saving pharmacy notification settings:', error);
      res.status(500).json({ success: false, message: 'Error saving notification settings' });
    }
  }

  /**
   * POST /api/users/pharmacy/push-token { token }
   * This browser or device now gets the pharmacy's notifications as they happen.
   */
  static async registerPushToken(req, res) {
    try {
      const token = tokenFrom(req);
      if (!token) {
        return res.status(400).json({ success: false, message: 'A push token is required' });
      }
      await PharmacyPushToken.register(req.user.id, token);
      res.json({ success: true, data: { registered: true } });
    } catch (error) {
      console.error('Error registering pharmacy push token:', error);
      res.status(500).json({ success: false, message: 'Error switching on push notifications' });
    }
  }

  /**
   * DELETE /api/users/pharmacy/push-token { token }
   * This browser or device stops getting them: switched off, or signing out.
   */
  static async removePushToken(req, res) {
    try {
      const token = tokenFrom(req);
      if (!token) {
        return res.status(400).json({ success: false, message: 'A push token is required' });
      }
      const removed = await PharmacyPushToken.remove(req.user.id, token);
      res.json({ success: true, data: { removed } });
    } catch (error) {
      console.error('Error removing pharmacy push token:', error);
      res.status(500).json({ success: false, message: 'Error switching off push notifications' });
    }
  }
}

module.exports = PharmacyNotificationController;
