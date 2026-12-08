const PatientSettings = require('../models/PatientSettings');
const NotificationPreferences = require('../models/NotificationPreferences');
const Pharmacy = require('../models/Pharmacy');

/**
 * Profile > App Settings.
 *
 * GET /api/profile/app-settings
 *   { settings, notifications }: the patient's settings with defaults, and
 *   their notification preferences (also at /api/notifications/settings)
 *
 * PUT /api/profile/app-settings
 *   Any subset of the settings (models/PatientSettings.js) and/or
 *   `notifications` with any subset of the notification preferences.
 *   Returns the same shape as GET. A bad value is a 400 and nothing is saved.
 */
class AppSettingsController {
  static async get(req, res) {
    try {
      const patientId = req.user.id;
      const [settings, notifications] = await Promise.all([
        PatientSettings.get(patientId),
        NotificationPreferences.get(patientId),
      ]);
      res.json({ success: true, data: { settings, notifications } });
    } catch (error) {
      console.error('Error fetching app settings:', error);
      res.status(500).json({ success: false, message: 'Error fetching your settings' });
    }
  }

  static async update(req, res) {
    try {
      const patientId = req.user.id;
      const { notifications: notificationChanges, ...settingChanges } = req.body || {};

      const { values, errors } = PatientSettings.validate(settingChanges);
      if (values.preferred_pharmacy_id) {
        const pharmacy = await Pharmacy.findById(values.preferred_pharmacy_id);
        if (!pharmacy) errors.push('That pharmacy was not found');
      }
      if (errors.length > 0) {
        return res.status(400).json({ success: false, message: errors.join('. '), errors });
      }

      let notifications;
      if (notificationChanges && typeof notificationChanges === 'object') {
        try {
          notifications = await NotificationPreferences.update(patientId, notificationChanges);
        } catch (prefError) {
          return res.status(400).json({ success: false, message: prefError.message });
        }
      } else {
        notifications = await NotificationPreferences.get(patientId);
      }
      const settings = await PatientSettings.update(patientId, values);

      res.json({
        success: true,
        message: 'Settings saved',
        data: { settings, notifications },
      });
    } catch (error) {
      console.error('Error saving app settings:', error);
      res.status(500).json({ success: false, message: 'Error saving your settings' });
    }
  }
}

module.exports = AppSettingsController;
