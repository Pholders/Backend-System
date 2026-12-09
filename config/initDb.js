const User = require('../models/User');
const OTP = require('../models/OTP');
const Doctor = require('../models/Doctor');
const Pharmacy = require('../models/Pharmacy');
const AccountDeletionToken = require('../models/AccountDeletionToken');
const ActionToken = require('../models/ActionToken');
const Notification = require('../models/Notification');
const DoctorNotification = require('../models/DoctorNotification');
const PharmacyNotification = require('../models/PharmacyNotification');
const PharmacyPushToken = require('../models/PharmacyPushToken');
const DoctorPushToken = require('../models/DoctorPushToken');
const Admin = require('../models/Admin');
const AdminNotification = require('../models/AdminNotification');
const NotificationPreferences = require('../models/NotificationPreferences');
const DeviceToken = require('../models/DeviceToken');
const { runMigration: addProfileSecurityColumns } = require('./addProfileSecurityColumns');
const { runMigration: createLinkedServicesTables } = require('./createLinkedServicesTables');
const { runMigration: createMedicalAidTables } = require('./createMedicalAidTables');
const { runMigration: addDoctorMedicalAids } = require('./addDoctorMedicalAids');
const { runMigration: addDoctorTwoFactor } = require('./addDoctorTwoFactor');
const { runMigration: createInAppNotifications } = require('./createInAppNotifications');
// Exports the function directly, unlike the { runMigration } modules above.
const addQRCodeOneTimeUse = require('./addQRCodeOneTimeUse');
const { runMigration: createSupportTicketsTable } = require('./createSupportTicketsTable');
const { runMigration: addAdminModeration } = require('./addAdminModeration');
const { runMigration: assignBasicTier } = require('./assignBasicTier');
const { runMigration: syncAppointmentPaymentStatus } = require('./syncAppointmentPaymentStatus');
const { runMigration: createChecklistTables } = require('./createChecklistTables');
const { runMigration: createStoredFilesTable } = require('./createStoredFilesTable');
const { runMigration: createPatientMedicationTables } = require('./createPatientMedicationTables');
const { runMigration: createMedicationDosesTable } = require('./createMedicationDosesTable');
const { runMigration: addAppointmentDayBeforeReminder } = require('./addAppointmentDayBeforeReminder');
const { runMigration: addMedicationRefillReminder } = require('./addMedicationRefillReminder');
const { runMigration: addNoShowDeposits } = require('./addNoShowDeposits');
const { runMigration: addPatientAppSettings } = require('./addPatientAppSettings');
const { runMigration: addStripeCustomers } = require('./addStripeCustomers');
const addFirebaseAuthSupport = require('./addFirebaseAuthSupport');
const { runMigration: fixAppointmentReminderHistory } = require('./fixAppointmentReminderHistory');
const { runMigration: createMedicalHistoryTables } = require('./createMedicalHistoryTables');
const { runMigration: fixStoredImageUrls } = require('./fixStoredImageUrls');
const { runMigration: createOrdersTables } = require('./createOrdersTables');
const { runMigration: createInventoryTable } = require('./createInventoryTable');
const Appointment = require('../models/Appointment');
const AppointmentReminder = require('../models/AppointmentReminder');
const AppointmentNote = require('../models/AppointmentNote');
const PharmacyGroup = require('../models/PharmacyGroup');
const PharmacyAgreement = require('../models/PharmacyAgreement');
const AgreementCompliance = require('../models/AgreementCompliance');
const DoctorReview = require('../models/DoctorReview');
const Payment = require('../models/Payment');
const Prescription = require('../models/Prescription');
const Session = require('../models/Session');
const AuditLog = require('../models/AuditLog');
const { addPendingPaymentStatus } = require('./addPendingPaymentStatus');
const { addPaymentColumnsToAppointments } = require('./addPaymentColumnsToAppointments');
const { addPendingPaymentUniqueIndex } = require('./addPendingPaymentUniqueIndex');
const createPHRTables = require('./createPHRTables');
const { addSessionBasedSignatures } = require('./addSessionBasedSignatures');
const { addPrescriptionPdfSnapshots } = require('./addPrescriptionPdfSnapshots');
const addPharmacyDispensingSupport = require('./addPharmacyDispensingSupport');
const { linkMedicationsToPrescriptions } = require('./linkMedicationsToPrescriptions');
const { migrate: addUserTypeToOTP } = require('./addUserTypeToOTP');
const addAppointmentReminders = require('./addAppointmentReminders');
const addPharmacyPartnerships = require('./addPharmacyPartnerships');
const addPharmacyTierFeatures = require('./addPharmacyTierFeatures');
const updatePharmacyTierConstraint = require('./updatePharmacyTierConstraint');
const initializePharmacyGroups = require('./initPharmacyGroups');

/**
 * Initialize Database Tables
 * Creates all necessary tables for the application
 */

const initializeDatabase = async () => {
  console.log('🔄 Starting database initialization...');
  
  try {
    // Create Users table
    await User.createTable();
    
    // Create Doctors table
    await Doctor.createTable();
    
    // Create Pharmacies table
    await Pharmacy.createTable();

    // Create OTP table
    await OTP.createTable();
    await addUserTypeToOTP();

    // Create Account Deletion Tokens table
    await AccountDeletionToken.createTable();

    // Action tokens (generic single-use tokens: email change, account unfreeze, 2FA enable)
    await ActionToken.createTable();

    // Create Sessions and Audit Logs early — many migrations alter audit_logs constraints
    await Session.createTable();
    await AuditLog.createTable();

    // Linked services (connected_doctors, connected_pharmacies, family_dependents)
    await createLinkedServicesTables();

    // Medical aid (medical_aid_schemes, medical_aid_claims, invoices)
    await createMedicalAidTables();

    // Which medical aids a doctor accepts, so patients can filter on cover.
    // Runs after the doctors table exists.
    await addDoctorMedicalAids();
    await addDoctorTwoFactor();

    // Support tickets
    await createSupportTicketsTable();
    await createChecklistTables();
    await createStoredFilesTable();
    await createPatientMedicationTables();
    await createMedicalHistoryTables();
    await fixStoredImageUrls();

    // Notifications stack
    await Notification.createTable();
    await DoctorNotification.createTable();
    await PharmacyNotification.createTable();
    await PharmacyPushToken.createTable();
    await DoctorPushToken.createTable();
    await NotificationPreferences.createTable();
    await DeviceToken.createTable();
    await DeviceToken.addDeviceTokenColumns();
    // Create Appointments table
    await Appointment.createTable();
    await addAppointmentDayBeforeReminder();

    // Create Doctor Reviews table
    await DoctorReview.createTable();

    // Create Payments table
    await Payment.createTable();

    // Add profile/security columns to patients
    await addProfileSecurityColumns();

    // Google sign-in from the mobile app: patients without a password, phone
    // or ID until they complete their profile. Safe to run every start.
    await addFirebaseAuthSupport();

    // Add pending_payment status to appointments
    await addPendingPaymentStatus();

    // Add payment_status and payment_method columns to appointments
    await addPaymentColumnsToAppointments();

    // Allow only one pending payment per appointment
    await addPendingPaymentUniqueIndex();

    // Create Prescription tables (required by PHR + session-based signatures + pharmacy dispensing)
    await Prescription.createTable();
    

    // Create PHR tables (health vitals, documents, access control)
    await createPHRTables();

    // Add session-based signature support
    await addSessionBasedSignatures();
    await addPrescriptionPdfSnapshots();

    // Add pharmacy dispensing support
    await addPharmacyDispensingSupport();

    // Dispensing a prescription creates active medications linked to its items
    await linkMedicationsToPrescriptions();

    // Scheduled doses behind medication reminders and adherence
    await createMedicationDosesTable();

    // The refill date each medication was last reminded for (jobs/refillReminders.js)
    await addMedicationRefillReminder();

    // No-show deposits on cash bookings (services/noShowPolicy.js)
    await addNoShowDeposits();

    // Orders v1 (orders table, status history, link claims to orders, add 'order' notification type)
    await createOrdersTables();

    // Inventory v1 (stock items and their adjustment log). The migration
    // existed but was never registered here, so the live database never got
    // the table and every /api/inventory call failed. After orders, which
    // the adjustment log references.
    await createInventoryTable();

    // Create appointment reminders tables
    await AppointmentReminder.createTable();
    await AppointmentReminder.createNotificationHistoryTable();

    // Notes a patient adds to an appointment after booking
    await AppointmentNote.createTable();

    // Run appointment reminders migration
    await addAppointmentReminders();
    await fixAppointmentReminderHistory();

    // In-app reminders. Runs after patients and appointments exist, since it
    // references both.
    await createInAppNotifications();

    // App Settings: units, privacy, quiet hours (models/PatientSettings.js)
    await addPatientAppSettings();

    // Saved cards: the patient's Stripe customer (services/savedCards.js)
    await addStripeCustomers();

    // prescription_qr_access, which every prescription QR link depends on.
    // The migration existed and was never registered here, so the table was
    // never created and no QR token could be stored.
    await addQRCodeOneTimeUse();

    // Create pharmacy partnership tables
    await addPharmacyPartnerships();

    // Add pharmacy tier features columns
    await addPharmacyTierFeatures();

    // Update tier constraint to include 'enterprise'
    await updatePharmacyTierConstraint();

    // Initialize default pharmacy groups and tiers
    await initializePharmacyGroups();

    // Review hiding, support replies and the admin audit event types. Last,
    // so doctor_reviews and support_tickets exist.
    await addAdminModeration();

    // Every doctor and pharmacy on the Basic tier for now. After the default
    // pharmacy groups exist.
    await assignBasicTier();

    // The admins' shared notification feed. Its read/dismissed rows point at
    // admins, which no earlier step creates, so make sure that exists first.
    await Admin.createTable();
    await AdminNotification.createTable();

    // Appointments' copy of payment status/method follows the payments table.
    await syncAppointmentPaymentStatus();
    
    console.log('✅ Database initialization completed successfully');
    return true;
  } catch (error) {
    console.error('❌ Database initialization failed:', error);
    throw error;
  }
};

// Run initialization if this script is executed directly
if (require.main === module) {
  initializeDatabase()
    .then(() => {
      console.log('👍 All tables created successfully');
      process.exit(0);
    })
    .catch((error) => {
      console.error('👎 Failed to initialize database:', error);
      process.exit(1);
    });
}

module.exports = { initializeDatabase };
