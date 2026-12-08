const PharmacyNotification = require('../models/PharmacyNotification');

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
}

module.exports = PharmacyNotificationController;
