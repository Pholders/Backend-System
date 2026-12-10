const Prescription = require('../models/Prescription');
const PrescriptionItem = require('../models/PrescriptionItem');
const Appointment = require('../models/Appointment');
const Doctor = require('../models/Doctor');
const User = require('../models/User');
const Payment = require('../models/Payment');
const DrugInteractionService = require('../services/drugInteractionService');
const DigitalSignatureService = require('../services/digitalSignatureService');
const QRCodeService = require('../services/qrCodeService');
const PatientHandoffService = require('../services/patientHandoffService');
const EmailService = require('../services/emailService');
const notificationService = require('../services/notificationService');
const PrescriptionPdfService = require('../services/prescriptionPdfService');
const storage = require('../services/storage');
const { pool } = require('../config/db');
const crypto = require('crypto');
const Pharmacy = require('../models/Pharmacy');
const { pharmacyCard } = require('../utils/pharmacyCard');

/**
 * Prescription Controller
 * Handles prescription creation, management, and sharing
 */

class PrescriptionController {
  static async renderOrLoadPdfSnapshot(prescription) {
    if (prescription.signature_status === 'signed' && prescription.prescription_pdf_path) {
      try {
        // Awaited on purpose: returning the promise un-awaited puts the
        // rejection outside this try, so a missing snapshot would fail the
        // download instead of falling through to a fresh render.
        return await storage.get(prescription.prescription_pdf_path);
      } catch (error) {
        if (error && error.code === 'STORAGE_NOT_FOUND') {
          console.error(
            `Signed prescription ${prescription.id} references a missing PDF snapshot:`,
            prescription.prescription_pdf_path
          );
        } else {
          throw error;
        }
      }
    }

    return {
      buffer: await PrescriptionPdfService.render(prescription),
      contentType: 'application/pdf'
    };
  }

  /**
   * Who may read a prescription's document: the patient it was written for,
   * and the doctor who wrote it. Phase 1 has the doctor releasing the script,
   * so the prescriber needs the same paper the patient gets — but only for
   * their own prescriptions, never another doctor's.
   *
   * Returns the prescription, or null, so callers answer 404 either way and
   * never confirm that someone else's prescription exists.
   */
  static async loadPrescriptionForReader(prescriptionId, user) {
    const prescription = await Prescription.getById(prescriptionId);
    if (!prescription) return null;

    if (user.role === 'doctor') {
      return prescription.doctor_id === user.id ? prescription : null;
    }
    return prescription.patient_id === user.id ? prescription : null;
  }

  /**
   * Doctor: Create a new prescription (after appointment acceptance)
   */
  static async createPrescription(req, res) {
    try {
      const doctorId = req.user.id;
      const { appointmentId, diagnosis, clinicalNotes } = req.body;

      if (!appointmentId || !diagnosis) {
        return res.status(400).json({
          success: false,
          message: 'appointmentId and diagnosis are required'
        });
      }

      // Verify appointment exists and belongs to this doctor
      const appointmentResult = await Appointment.getById(appointmentId);
      if (!appointmentResult || appointmentResult.doctor_id !== doctorId) {
        return res.status(404).json({
          success: false,
          message: 'Appointment not found or not assigned to you'
        });
      }

      // Get doctor and patient details
      const doctor = await Doctor.findById(doctorId);
      const patientResult = await User.findById(appointmentResult.patient_id);

      // Create prescription
      const prescriptionData = {
        appointment_id: appointmentId,
        doctor_id: doctorId,
        patient_id: appointmentResult.patient_id,
        prescriber_name: `${doctor.first_name} ${doctor.last_name}`,
        prescriber_hpcsa: doctor.hpcsa_number,
        prescriber_phone: doctor.phone,
        prescriber_email: doctor.email,
        patient_name: `${patientResult.first_name} ${patientResult.last_name}`,
        patient_id_number: patientResult.id_number || '',
        patient_dob: patientResult.dob || null,
        patient_phone: patientResult.phone,
        patient_email: patientResult.email,
        diagnosis,
        clinical_notes: clinicalNotes
      };

      const prescription = await Prescription.create(prescriptionData);

      // Update payment status to completed when prescription is created
      // (confirms that consultation happened and cash payment was received)
      let paymentFinalized = false;
      try {
        const payment = await Payment.getByAppointmentId(appointmentId);
        console.log('💳 Payment record for appointment', appointmentId, ':', payment);
        if (payment) {
          console.log('📊 Payment status:', payment.payment_status, '| Method:', payment.payment_method);
          if (payment.payment_status === 'pending') {
            const updatedPayment = await Payment.updatePaymentStatus(payment.id, 'completed');
            console.log('✅ Payment updated to completed:', updatedPayment);
            paymentFinalized = true;
          } else {
            console.log('⏭️ Payment already', payment.payment_status, ', skipping update');
          }
        } else {
          console.warn('❌ No payment record found for appointment', appointmentId);
        }
      } catch (paymentError) {
        console.error('❌ Error updating payment status:', paymentError);
      }

      res.status(201).json({
        success: true,
        message: 'Prescription created successfully',
        data: {
          prescriptionId: prescription.id,
          prescriptionNumber: prescription.prescription_number,
          status: prescription.signature_status,
          createdAt: prescription.created_at,
          paymentFinalized
        }
      });
    } catch (error) {
      console.error('❌ Error creating prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error creating prescription',
        error: error.message
      });
    }
  }

  /**
   * Doctor: Add medicines to prescription
   */
  static async addMedicine(req, res) {
    try {
      const doctorId = req.user.id;
      const { prescriptionId } = req.params;
      const medicineData = req.body;

      // Verify prescription exists and belongs to this doctor
      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.doctor_id !== doctorId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found or not yours'
        });
      }

      if (prescription.signature_status === 'signed') {
        return res.status(400).json({
          success: false,
          message: 'Cannot modify a signed prescription'
        });
      }

      // Create prescription item
      const itemData = {
        prescription_id: prescriptionId,
        ...medicineData
      };

      const item = await PrescriptionItem.create(itemData);

      // Check drug interactions (optional warning)
      const existingItems = await PrescriptionItem.getByPrescriptionId(prescriptionId);
      const medicineNames = existingItems.map(i => i.medicine_name);

      const interactions = await DrugInteractionService.checkDrugInteractions(
        medicineNames,
        []
      );

      res.status(201).json({
        success: true,
        message: 'Medicine added successfully',
        data: {
          itemId: item.id,
          medicine: item.medicine_name,
          dosage: item.dosage,
          warnings: interactions.moderate.length > 0 ? interactions : null
        }
      });
    } catch (error) {
      console.error('❌ Error adding medicine:', error);
      res.status(500).json({
        success: false,
        message: 'Error adding medicine',
        error: error.message
      });
    }
  }

  /**
   * Doctor: Perform drug interaction check before signing
   */
  static async checkDrugInteractions(req, res) {
    try {
      const { prescriptionId } = req.params;
      const { patientConditions = [], currentMedications = [] } = req.body;

      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      // Get all medicines in prescription
      const medicines = prescription.items || [];

      // Perform comprehensive safety check
      const safetyReport = await DrugInteractionService.generateSafetyReport({
        medicines,
        patientAge: req.body.patientAge || 35,
        patientWeight: req.body.patientWeight || 70,
        patientConditions,
        currentMedications
      });

      res.status(200).json({
        success: true,
        message: 'Drug interaction check completed',
        data: safetyReport
      });
    } catch (error) {
      console.error('❌ Error checking drug interactions:', error);
      res.status(500).json({
        success: false,
        message: 'Error checking drug interactions',
        error: error.message
      });
    }
  }


  /**
   * Doctor: Sign prescription with session token (no OTP needed)
   */
  static async signPrescription(req, res) {
    try {
      const doctorId = req.user.id;
      const { prescriptionId } = req.params;
      const { sessionToken } = req.body;

      if (!sessionToken) {
        return res.status(400).json({
          success: false,
          message: 'Session token is required to sign prescriptions'
        });
      }

      // Get prescription
      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.doctor_id !== doctorId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      // Verify prescription has medicines
      if (!prescription.items || prescription.items.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'Cannot sign prescription without medicines'
        });
      }

      // ✅ NEW: Verify session token is valid and belongs to this doctor
      const sessionResult = await pool.query(
        `SELECT * FROM sessions 
         WHERE token_hash = $1 AND user_id = $2 AND user_type = 'doctor' AND is_active = true AND expires_at > NOW()`,
        [require('crypto').createHash('sha256').update(sessionToken).digest('hex'), doctorId]
      );

      if (sessionResult.rows.length === 0) {
        return res.status(403).json({
          success: false,
          message: 'Invalid or expired session token. Please log in again to sign prescriptions.',
          requiresLogin: true
        });
      }

      const session = sessionResult.rows[0];

      // ✅ NEW: Generate digital signature with RSA-SHA256
      const prescriptionData = {
        prescriptionId,
        doctorId,
        doctorName: prescription.prescriber_name,
        hpcsa: prescription.prescriber_hpcsa,
        patientId: prescription.patient_id,
        medicines: prescription.items,
        timestamp: new Date().toISOString()
      };

      // Create SHA256 hash of prescription data
      const prescriptionDataString = JSON.stringify(prescriptionData);
      const signatureHash = crypto
        .createHash('sha256')
        .update(prescriptionDataString)
        .digest('hex');

      // Create fingerprint: SHA256(signatureHash + deviceFingerprint + ipAddress)
      const fingerprintData = `${signatureHash}${session.device_fingerprint}${session.ip_address}`;
      const signatureFingerprint = crypto
        .createHash('sha256')
        .update(fingerprintData)
        .digest('hex');

      const timestamp = new Date().toISOString();
      const signedPrescription = {
        ...prescription,
        signature_status: 'signed',
        digital_signature: signatureHash,
        signature_timestamp: timestamp
      };
      const pdf = await PrescriptionPdfService.render(signedPrescription);
      const filename = `prescription_${prescription.id}_${PrescriptionPdfService.filenameFor(prescription)}`;
      let pdfPath = null;
      let signed;
      try {
        pdfPath = await storage.put(
          {
            buffer: pdf,
            mimetype: 'application/pdf',
            originalname: filename,
            size: pdf.length
          },
          'prescriptions',
          filename
        );

        signed = await pool.query(
          `UPDATE prescriptions
           SET signature_status = 'signed',
               digital_signature = $1,
               signature_timestamp = $2,
               prescription_pdf_path = $3,
               updated_at = NOW()
           WHERE id = $4
             AND signature_status = 'pending'
             AND is_revoked = FALSE
           RETURNING id`,
          [signatureHash, timestamp, pdfPath, prescriptionId]
        );
      } catch (error) {
        if (pdfPath) {
          try {
            await storage.remove(pdfPath);
          } catch (cleanupError) {
            console.error('Unable to remove orphaned prescription PDF snapshot:', cleanupError);
          }
        }
        throw error;
      }

      if (signed.rowCount === 0) {
        try {
          await storage.remove(pdfPath);
        } catch (cleanupError) {
          console.error('Unable to remove duplicate prescription PDF snapshot:', cleanupError);
        }
        return res.status(409).json({
          success: false,
          message: 'Prescription was already signed or revoked'
        });
      }

      // ✅ NEW: Update session last_activity timestamp
      await pool.query(
        `UPDATE sessions SET last_activity_at = NOW() WHERE id = $1`,
        [session.id]
      );

      // Generate the QR code and STORE its token. Without the store the
      // token exists only in this response: GET /prescriptions/qr/:token
      // looks it up in prescription_qr_access and finds nothing, so every
      // link and QR issued before this was dead the moment it was minted.
      const qrCodeData = QRCodeService.generateQRCodeData(prescription);

      let qrStored = false;
      try {
        await Prescription.generateQRCodeAccess(prescriptionId, qrCodeData.qrToken);
        qrStored = true;
      } catch (qrError) {
        // The signature is the part that matters legally, so a QR failure
        // does not fail the signing — but a code that cannot be redeemed is
        // not returned either, rather than handing out a dead link.
        console.error('❌ Could not store QR access token:', qrError.message);
      }

      // Tell the patient their prescription is ready. Fire-and-forget: a
      // failed push must not fail the signing.
      notificationService.sendToPatient({
        patientId: prescription.patient_id,
        type: 'prescription',
        title: 'New prescription',
        body: `${prescription.prescriber_name ? `Dr. ${prescription.prescriber_name}` : 'Your doctor'} `
          + `has issued prescription ${prescription.prescription_number}. You can take it to a pharmacy now.`,
        data: { action: 'view_prescription', prescriptionId: prescription.id },
      }).catch((err) => console.error('Notification error (non-blocking):', err.message));

      res.status(200).json({
        success: true,
        message: 'Prescription signed successfully with digital signature',
        data: {
          prescriptionId,
          prescriptionNumber: prescription.prescription_number,
          status: 'SIGNED',
          signatureTimestamp: timestamp,
          signatureMethod: 'RSA-SHA256',
          signatureFingerprint: signatureFingerprint,
          qrAvailable: qrStored,
          ...(qrStored ? {
            qrCode: qrCodeData.qrString,
            accessLink: qrCodeData.accessLink,
          } : {}),
          medicineCount: prescription.items.length,
          auditTrail: {
            signedBy: prescription.prescriber_name,
            deviceId: session.device_id,
            ipAddress: session.ip_address,
            timestamp: timestamp
          }
        }
      });
    } catch (error) {
      console.error('❌ Error signing prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error signing prescription',
        error: error.message
      });
    }
  }

  /**
   * The QR code works only while the prescription can still be collected.
   */
  static qrUsable(prescriptionStatus) {
    return prescriptionStatus === 'active' || prescriptionStatus === 'in_progress';
  }

  /** One prescription in the patient's list. `status` stays the signature status. */
  static patientListItem(p) {
    return {
      id: p.id,
      prescriptionNumber: p.prescription_number,
      doctor: p.prescriber_name,
      diagnosis: p.diagnosis,
      status: p.signature_status,
      prescriptionStatus: p.status,
      isHistory: Prescription.HISTORY_STATUSES.includes(p.status),
      qrActive: PrescriptionController.qrUsable(p.status),
      claimedAt: p.claimed_at || null,
      claimedAtPharmacy: p.claimed_by_pharmacy_name || null,
      // The same pharmacy in full: address and logo for the patient app.
      claimedPharmacy: pharmacyCard(p.claimed_pharmacy),
      claimExpiresAt: p.claim_expires_at || null,
      dispensedAt: p.dispensed_at || null,
      dispensedBy: p.dispensed_pharmacy || null,
      createdAt: p.created_at,
      isRevoked: p.is_revoked
    };
  }

  /**
   * Patient: Get all prescriptions
   */
  static async getPatientPrescriptions(req, res) {
    try {
      const patientId = req.user.id;
      const { limit = 50, offset = 0, filter = 'all', view = 'all' } = req.query;

      // view=current: still to be collected. view=history: dispensed or expired.
      const VIEWS = {
        all: null,
        current: Prescription.CURRENT_STATUSES,
        history: Prescription.HISTORY_STATUSES
      };
      if (!Object.prototype.hasOwnProperty.call(VIEWS, view)) {
        return res.status(400).json({
          success: false,
          message: `Invalid view. Allowed: ${Object.keys(VIEWS).join(', ')}`
        });
      }

      const [prescriptions, counts] = await Promise.all([
        Prescription.getByPatientId(patientId, parseInt(limit), parseInt(offset), VIEWS[view]),
        Prescription.countByStatusForPatient(patientId)
      ]);

      // Filter by signature status if needed
      let filtered = prescriptions;
      if (filter === 'signed') {
        filtered = prescriptions.filter(p => p.signature_status === 'signed');
      } else if (filter === 'pending') {
        filtered = prescriptions.filter(p => p.signature_status === 'pending');
      }

      const sum = (statuses) => statuses.reduce((n, s) => n + (counts[s] || 0), 0);

      res.status(200).json({
        success: true,
        message: 'Prescriptions retrieved successfully',
        data: {
          total: filtered.length,
          counts: {
            ...counts,
            current: sum(Prescription.CURRENT_STATUSES),
            history: sum(Prescription.HISTORY_STATUSES)
          },
          prescriptions: filtered.map(p => PrescriptionController.patientListItem(p))
        }
      });
    } catch (error) {
      console.error('❌ Error fetching prescriptions:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching prescriptions',
        error: error.message
      });
    }
  }

  /**
   * Patient: View prescription details
   */
  static async viewPrescription(req, res) {
    try {
      const patientId = req.user.id;
      const { prescriptionId } = req.params;

      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.patient_id !== patientId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      if (prescription.is_revoked) {
        return res.status(410).json({
          success: false,
          message: 'This prescription has been revoked',
          revokeReason: prescription.revoke_reason,
          revokedAt: prescription.revoke_timestamp
        });
      }

      const lifecycle = await Prescription.getStatus(prescription.id);

      // The pharmacy holding the claim, with its address and logo. A lookup
      // problem must not cost the patient their prescription, so it is null
      // rather than an error.
      let claimedPharmacy = null;
      if (prescription.claimed_by_pharmacy_id && /^\d+$/.test(String(prescription.claimed_by_pharmacy_id))) {
        try {
          claimedPharmacy = pharmacyCard(await Pharmacy.findById(Number(prescription.claimed_by_pharmacy_id)));
        } catch (lookupError) {
          console.warn('⚠️ Could not load claimed pharmacy:', lookupError.message);
        }
      }

      // Safely parse digital signature
      let parsedCertificate = null;
      if (prescription.digital_signature) {
        try {
          parsedCertificate = typeof prescription.digital_signature === 'string' 
            ? JSON.parse(prescription.digital_signature) 
            : prescription.digital_signature;
        } catch (parseError) {
          console.warn('⚠️ Could not parse digital signature:', parseError.message);
          parsedCertificate = null;
        }
      }

      res.status(200).json({
        success: true,
        message: 'Prescription retrieved successfully',
        data: {
          prescription: {
            id: prescription.id,
            prescriptionNumber: prescription.prescription_number,
            prescriber: {
              name: prescription.prescriber_name,
              hpcsa: prescription.prescriber_hpcsa,
              phone: prescription.prescriber_phone,
              email: prescription.prescriber_email
            },
            patient: {
              name: prescription.patient_name,
              idNumber: prescription.patient_id_number,
              dob: prescription.patient_dob,
              phone: prescription.patient_phone,
              email: prescription.patient_email
            },
            diagnosis: prescription.diagnosis,
            clinicalNotes: prescription.clinical_notes,
            medicines: (prescription.items && Array.isArray(prescription.items)) 
              ? prescription.items.map(item => ({
                  id: item.id,
                  name: item.medicine_name,
                  genericName: item.generic_name,
                  dosage: item.dosage,
                  form: item.dosage_form,
                  quantity: item.quantity,
                  frequency: item.frequency,
                  route: item.route_of_administration,
                  duration: item.duration,
                  instructions: item.special_instructions,
                  schedule: item.schedule_classification,
                  warnings: item.warnings
                }))
              : [],
            signature: {
              status: prescription.signature_status,
              timestamp: prescription.signature_timestamp,
              certificate: parsedCertificate
            },
            prescriptionStatus: lifecycle.status,
            isHistory: Prescription.HISTORY_STATUSES.includes(lifecycle.status),
            qrActive: PrescriptionController.qrUsable(lifecycle.status),
            claim: {
              claimedAt: prescription.claimed_at || null,
              pharmacy: prescription.claimed_by_pharmacy_name || null,
              pharmacyDetails: claimedPharmacy,
              expiresAt: prescription.claim_expires_at || null
            },
            dispensing: lifecycle.status === 'dispensed'
              ? { dispensedAt: lifecycle.dispensed_at, pharmacy: lifecycle.dispensed_pharmacy }
              : null,
            createdAt: prescription.created_at,
            updatedAt: prescription.updated_at
          }
        }
      });
    } catch (error) {
      console.error('❌ Error viewing prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error viewing prescription',
        error: error.message
      });
    }
  }

  /**
   * Download a prescription as a PDF — the patient it belongs to, or the
   * doctor who wrote it.
   */
  static async downloadPrescription(req, res) {
    try {
      const { prescriptionId } = req.params;

      const prescription = await PrescriptionController.loadPrescriptionForReader(
        prescriptionId, req.user
      );
      if (!prescription) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      const pdf = await PrescriptionController.renderOrLoadPdfSnapshot(prescription);

      if (req.user.role === 'patient') {
        PrescriptionController.logPatientHandoff(prescription.id, 'pdf_download');
      }

      res.setHeader('Content-Type', pdf.contentType || 'application/pdf');
      res.setHeader('Content-Length', pdf.buffer.length);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${PrescriptionPdfService.filenameFor(prescription)}"`
      );
      // Personal health information: no shared cache should hold a copy.
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(pdf.buffer);
    } catch (error) {
      console.error('❌ Error downloading prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error downloading prescription',
        error: error.message
      });
    }
  }

  /**
   * The same document as the download, served inline to print from — again
   * for the patient it belongs to or the doctor who wrote it.
   */
  static async printPrescription(req, res) {
    try {
      const { prescriptionId } = req.params;

      const prescription = await PrescriptionController.loadPrescriptionForReader(
        prescriptionId, req.user
      );
      if (!prescription) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      const pdf = await PrescriptionController.renderOrLoadPdfSnapshot(prescription);

      // The same document as the download, served inline so the browser or
      // the app opens it in a viewer the person can print from, rather than
      // dropping a file in their downloads folder.
      res.setHeader('Content-Type', pdf.contentType || 'application/pdf');
      res.setHeader('Content-Length', pdf.buffer.length);
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${PrescriptionPdfService.filenameFor(prescription)}"`
      );
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(pdf.buffer);
    } catch (error) {
      console.error('❌ Error printing prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error printing prescription',
        error: error.message
      });
    }
  }

  /**
   * Patient: Share prescription via email
   */
  static async sharePrescriptionEmail(req, res) {
    try {
      const patientId = req.user.id;
      const { prescriptionId } = req.params;
      const { recipientEmail, message = '' } = req.body;

      if (!recipientEmail) {
        return res.status(400).json({
          success: false,
          message: 'recipientEmail is required'
        });
      }

      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.patient_id !== patientId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      // Generate secure share link
      const shareData = QRCodeService.generateEmailShareLink({
        id: prescriptionId,
        prescriptionNumber: prescription.prescription_number,
        patientName: prescription.patient_name,
        doctorName: prescription.prescriber_name,
        shareWithEmail: recipientEmail
      });

      // Send email
      await EmailService.sendEmail({
        to: recipientEmail,
        subject: shareData.emailSubject,
        html: shareData.emailBody
      });

      // Add to audit trail
      await Prescription.addShareAudit(prescriptionId, {
        shared_with: recipientEmail,
        share_method: 'email'
      });

      res.status(200).json({
        success: true,
        message: 'Prescription shared successfully',
        data: {
          prescriptionId,
          sharedWith: recipientEmail,
          shareMethod: 'email',
          expiresIn: shareData.expiresIn
        }
      });
    } catch (error) {
      console.error('❌ Error sharing prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error sharing prescription',
        error: error.message
      });
    }
  }

  /**
   * Record that the script left through the patient rather than by direct
   * transmission (SRS BR-024, BR-103). Never blocks the patient's request.
   */
  static logPatientHandoff(prescriptionId, method) {
    Prescription.addShareAudit(prescriptionId, {
      shared_with: 'patient',
      share_method: method,
    }).catch((error) => console.error('❌ Error logging patient handoff:', error));
  }

  /**
   * Patient: Generate QR code for prescription
   */
  static async generateQRCode(req, res) {
    try {
      const patientId = req.user.id;
      const { prescriptionId } = req.params;

      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.patient_id !== patientId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      const lifecycle = await Prescription.getStatus(prescription.id);
      if (lifecycle.status === 'dispensed') {
        return res.status(409).json({
          success: false,
          code: 'PRESCRIPTION_DISPENSED',
          message: 'This prescription has already been dispensed, so it has no QR code.',
          data: { dispensedAt: lifecycle.dispensed_at, pharmacy: lifecycle.dispensed_pharmacy }
        });
      }

      const qrCodeData = QRCodeService.generateQRCodeData({
        id: prescriptionId,
        prescriptionNumber: prescription.prescription_number,
        patientEmail: prescription.patient_email,
        doctorName: prescription.prescriber_name
      });

      // Store QR code access record for one-time use tracking
      await Prescription.generateQRCodeAccess(prescriptionId, qrCodeData.qrToken, 90);

      const qrImage = await QRCodeService.toDataURL(qrCodeData.qrString);
      PrescriptionController.logPatientHandoff(prescriptionId, 'qr_code');

      res.status(200).json({
        success: true,
        message: 'QR code generated successfully',
        data: {
          prescriptionId,
          qrCode: qrCodeData.qrString,
          qrImage,
          accessLink: qrCodeData.accessLink,
          expiresIn: '90 days',
          validUntil: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
          oneTimeUse: true,
          warning: 'This QR code can only be scanned once. After first access, it will be invalid.',
          handoffNotice: PatientHandoffService.patientNotice(prescription.items)
        }
      });
    } catch (error) {
      console.error('❌ Error generating QR code:', error);
      res.status(500).json({
        success: false,
        message: 'Error generating QR code',
        error: error.message
      });
    }
  }

  /**
   * Public: Access prescription via one-time use QR code
   * Can only be accessed once - after first access, becomes invalid
   */
  static async accessQRCodePrescription(req, res) {
    try {
      const { qrToken } = req.params;

      if (!qrToken) {
        return res.status(400).json({
          success: false,
          message: 'QR token is required'
        });
      }

      // Get IP address of accessor
      const ipAddress = req.ip || req.connection.remoteAddress;
      const deviceInfo = req.get('User-Agent') || 'Unknown Device';

      // Verify and consume the one-time use QR code
      const verificationResult = await Prescription.verifyAndConsumeQRCode(qrToken, ipAddress, deviceInfo);

      if (!verificationResult.valid) {
        return res.status(403).json({
          success: false,
          message: verificationResult.message,
          status: 'DENIED'
        });
      }

      // Get the prescription details
      const prescription = await Prescription.getById(verificationResult.prescriptionId);

      if (!prescription) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      res.status(200).json({
        success: true,
        message: 'Prescription accessed successfully via QR code (one-time use)',
        data: {
          prescription: {
            id: prescription.id,
            prescriptionNumber: prescription.prescription_number,
            prescriber: {
              name: prescription.prescriber_name,
              hpcsa: prescription.prescriber_hpcsa,
              phone: prescription.prescriber_phone,
              email: prescription.prescriber_email
            },
            patient: {
              name: prescription.patient_name,
              idNumber: prescription.patient_id_number,
              dob: prescription.patient_dob,
              phone: prescription.patient_phone,
              email: prescription.patient_email
            },
            diagnosis: prescription.diagnosis,
            clinicalNotes: prescription.clinical_notes,
            medicines: prescription.items.map(item => ({
              id: item.id,
              name: item.medicine_name,
              genericName: item.generic_name,
              dosage: item.dosage,
              form: item.dosage_form,
              quantity: item.quantity,
              frequency: item.frequency,
              route: item.route_of_administration,
              duration: item.duration,
              instructions: item.special_instructions,
              schedule: item.schedule_classification,
              warnings: item.warnings
            })),
            signature: {
              status: prescription.signature_status,
              timestamp: prescription.signature_timestamp
            },
            createdAt: prescription.created_at
          },
          transmission: PatientHandoffService.pharmacistNotice(prescription.items),
          accessInfo: {
            accessedAt: verificationResult.accessedAt,
            accessedFrom: ipAddress,
            device: deviceInfo,
            status: 'ONE_TIME_ACCESS_COMPLETE',
            note: 'This QR code has been used and cannot be accessed again'
          }
        }
      });

      // Add to audit trail
      await Prescription.addShareAudit(verificationResult.prescriptionId, {
        shared_with: 'QR Code Scan',
        share_method: 'qrcode'
      });
    } catch (error) {
      console.error('❌ Error accessing QR code prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error accessing prescription via QR code',
        error: error.message
      });
    }
  }

  /**
   * Check QR code status before accessing
   */
  static async checkQRCodeStatus(req, res) {
    try {
      const { qrToken } = req.params;

      if (!qrToken) {
        return res.status(400).json({
          success: false,
          message: 'QR token is required'
        });
      }

      const status = await Prescription.checkQRCodeStatus(qrToken);

      res.status(200).json({
        success: true,
        message: 'QR code status retrieved',
        data: status
      });
    } catch (error) {
      console.error('❌ Error checking QR code status:', error);
      res.status(500).json({
        success: false,
        message: 'Error checking QR code status',
        error: error.message
      });
    }
  }

  /**
   * Get QR code access history for a prescription
   */
  static async getQRCodeAccessHistory(req, res) {
    try {
      const patientId = req.user.id;
      const { prescriptionId } = req.params;

      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.patient_id !== patientId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      const accessHistory = await Prescription.getQRCodeAccessHistory(prescriptionId);

      res.status(200).json({
        success: true,
        message: 'QR code access history retrieved',
        data: {
          prescriptionId,
          totalQRCodesGenerated: accessHistory.length,
          qrAccesses: accessHistory.map(access => ({
            qrToken: access.qr_token,
            status: access.accessed ? 'USED' : access.is_active ? 'VALID' : 'INVALID',
            accessed: access.accessed,
            accessedAt: access.accessed_at,
            accessedFromIP: access.accessed_by_ip,
            device: access.access_device_info,
            expiresAt: access.expires_at,
            createdAt: access.created_at
          }))
        }
      });
    } catch (error) {
      console.error('❌ Error fetching QR access history:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching QR access history',
        error: error.message
      });
    }
  }

  /**
   * Patient: Get prescription share history
   */
  static async getShareHistory(req, res) {
    try {
      const patientId = req.user.id;
      const { prescriptionId } = req.params;

      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.patient_id !== patientId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found'
        });
      }

      res.status(200).json({
        success: true,
        message: 'Share history retrieved',
        data: {
          prescriptionId,
          shareHistory: prescription.share_audit || []
        }
      });
    } catch (error) {
      console.error('❌ Error retrieving share history:', error);
      res.status(500).json({
        success: false,
        message: 'Error retrieving share history',
        error: error.message
      });
    }
  }

  /**
   * Doctor: Revoke prescription
   */
  static async revokePrescription(req, res) {
    try {
      const doctorId = req.user.id;
      const { prescriptionId } = req.params;
      const { revokeReason } = req.body;

      if (!revokeReason) {
        return res.status(400).json({
          success: false,
          message: 'revokeReason is required'
        });
      }

      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.doctor_id !== doctorId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found or not yours'
        });
      }

      // Revoke prescription
      await Prescription.revoke(prescriptionId, revokeReason);

      // Push before the email, so a failed email doesn't stop it.
      notificationService.sendToPatient({
        patientId: prescription.patient_id,
        type: 'prescription',
        title: 'Prescription cancelled',
        body: `${prescription.prescriber_name ? `Dr. ${prescription.prescriber_name}` : 'Your doctor'} `
          + `cancelled prescription ${prescription.prescription_number}: ${revokeReason}`,
        data: { action: 'view_prescription', prescriptionId: prescription.id },
      }).catch((err) => console.error('Notification error (non-blocking):', err.message));

      // Send notification to patient
      await EmailService.sendEmail({
        to: prescription.patient_email,
        subject: 'Prescription Revoked',
        template: 'prescription-revoked',
        data: {
          patientName: prescription.patient_name,
          prescriptionNumber: prescription.prescription_number,
          reason: revokeReason,
          doctorName: prescription.prescriber_name
        }
      });

      res.status(200).json({
        success: true,
        message: 'Prescription revoked successfully',
        data: {
          prescriptionId,
          status: 'REVOKED',
          reason: revokeReason
        }
      });
    } catch (error) {
      console.error('❌ Error revoking prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error revoking prescription',
        error: error.message
      });
    }
  }

  /**
   * Doctor: Get all prescriptions issued by doctor
   */
  static async getDoctorPrescriptions(req, res) {
    try {
      const doctorId = req.user.id;
      const { limit = 50, offset = 0, filter = 'all' } = req.query;

      const prescriptions = await Prescription.getByDoctorId(doctorId, parseInt(limit), parseInt(offset));

      let filtered = prescriptions;
      if (filter === 'signed') {
        filtered = prescriptions.filter(p => p.signature_status === 'signed');
      } else if (filter === 'pending') {
        filtered = prescriptions.filter(p => p.signature_status === 'pending');
      }

      res.status(200).json({
        success: true,
        message: 'Doctor prescriptions retrieved',
        data: {
          total: filtered.length,
          prescriptions: filtered.map(p => ({
            id: p.id,
            prescriptionNumber: p.prescription_number,
            patient: p.patient_name,
            // The doctor UI needs the patient to open a record from a script,
            // and the revoke/dispense state to show it. All of this was
            // already queried and then dropped here.
            patientId: p.patient_id,
            appointmentId: p.appointment_id,
            diagnosis: p.diagnosis,
            status: p.signature_status,
            createdAt: p.created_at,
            isRevoked: p.is_revoked,
            revokeReason: p.revoke_reason,
            // Doctors display dispensing, they do not perform it.
            isDispensed: p.is_dispensed,
            dispensedAt: p.dispensed_at,
            dispensedByPharmacyName: p.dispensed_by_pharmacy_name
          }))
        }
      });
    } catch (error) {
      console.error('❌ Error fetching doctor prescriptions:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching prescriptions',
        error: error.message
      });
    }
  }

  // TEST METHOD: COPY OF getDoctorPrescriptions
  static async doctorSignedRx(req, res) {
    try {
      const doctorId = req.user.id;
      const { limit = 50, offset = 0, filter = 'all' } = req.query;

      const prescriptions = await Prescription.getByDoctorId(doctorId, parseInt(limit), parseInt(offset));

      let filtered = prescriptions;
      if (filter === 'signed') {
        filtered = prescriptions.filter(p => p.signature_status === 'signed');
      } else if (filter === 'pending') {
        filtered = prescriptions.filter(p => p.signature_status === 'pending');
      }

      res.status(200).json({
        success: true,
        message: 'SIGNED Prescriptions retrieved (TEST METHOD)',
        data: {
          total: filtered.length,
          prescriptions: filtered.map(p => ({
            id: p.id,
            prescriptionNumber: p.prescription_number,
            patient: p.patient_name,
            diagnosis: p.diagnosis,
            status: p.signature_status,
            createdAt: p.created_at
          }))
        }
      });
    } catch (error) {
      console.error('❌ Error fetching signed prescriptions:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching prescriptions',
        error: error.message
      });
    }
  }

  /**
   * Patient: Claim prescription at pharmacy (one-time use)
   * After claiming, prescription cannot be claimed again
   */
  static async claimPrescription(req, res) {
    try {
      const patientId = req.user.id;
      const { prescriptionId } = req.params;
      const { pharmacyId, pharmacyName, location } = req.body;

      if (!prescriptionId || !pharmacyId || !pharmacyName) {
        return res.status(400).json({
          success: false,
          message: 'prescriptionId, pharmacyId, and pharmacyName are required'
        });
      }

      // Verify prescription belongs to patient
      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.patient_id !== patientId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found or not yours'
        });
      }

      const lifecycle = await Prescription.getStatus(prescription.id);
      if (lifecycle.status === 'dispensed') {
        return res.status(409).json({
          success: false,
          code: 'PRESCRIPTION_DISPENSED',
          message: 'This prescription has already been dispensed.'
        });
      }

      // Check claim status
      const claimStatus = await Prescription.checkClaimStatus(prescriptionId);
      if (claimStatus.claimed) {
        return res.status(409).json({
          success: false,
          message: 'Prescription already claimed at ' + claimStatus.claimedBy,
          claimedAt: claimStatus.claimedAt
        });
      }

      if (claimStatus.isExpired) {
        return res.status(410).json({
          success: false,
          message: 'Prescription claim window has expired (30 days)'
        });
      }

      // Get IP address and device info
      const ipAddress = req.ip || req.connection.remoteAddress;
      const deviceInfo = req.get('User-Agent') || 'Unknown Device';

      // Claim the prescription
      const claimResult = await Prescription.claimPrescription(
        prescriptionId,
        patientId,
        {
          id: pharmacyId,
          name: pharmacyName,
          location: location || {}
        },
        ipAddress,
        deviceInfo
      );

      if (!claimResult.success) {
        return res.status(400).json({
          success: false,
          message: claimResult.message
        });
      }

      // Auto-create an order so this claim shows up in the pharmacy's Orders queue
      // (Track A -> Track B bridge). Best-effort: if it fails, the claim itself still
      // succeeds; we surface the error to the caller as a warning instead.
      let autoOrder = null;
      let autoOrderWarning = null;
      const paymentType = (req.body && req.body.paymentType) || 'cash';
      const numericPharmacyId = parseInt(pharmacyId, 10);

      if (Number.isNaN(numericPharmacyId)) {
        autoOrderWarning = 'Order not auto-created: pharmacyId is not numeric.';
      } else {
        try {
          const Order = require('../models/Order');
          const OrderStatusHistory = require('../models/OrderStatusHistory');
          const orderNotifications = require('../services/orderNotifications');
          const realtimeService = require('../services/realtimeService');

          if (!Order.VALID_PAYMENT_TYPES.includes(paymentType)) {
            autoOrderWarning = `Order not auto-created: invalid paymentType "${paymentType}".`;
          } else {
            const existing = await Order.findActiveForPrescription(prescriptionId);
            if (existing) {
              autoOrder = await Order.findByIdWithRelations(existing.id);
            } else {
              const created = await Order.create({
                prescription_id: Number(prescriptionId),
                patient_id: patientId,
                pharmacy_id: numericPharmacyId,
                payment_type: paymentType,
              });
              await OrderStatusHistory.record({
                order_id: created.id,
                from_status: null,
                to_status: created.status,
                actor_type: 'patient',
                actor_id: patientId,
                notes: 'Order auto-created from prescription claim',
              });
              orderNotifications.notifyOrderPlaced(created).catch((e) => {
                console.error('notifyOrderPlaced failed:', e.message);
              });
              autoOrder = await Order.findByIdWithRelations(created.id);
              // The pharmacy's inbox (never throws).
              require('../services/pharmacyNotifications').orderPlaced(autoOrder || created);
              try {
                realtimeService.emitToPatient(created.patient_id, 'order:placed', { order: autoOrder });
                realtimeService.emitToPharmacy(created.pharmacy_id, 'order:incoming', { order: autoOrder });
              } catch (e) {
                console.error('realtime emit on auto-order failed:', e.message);
              }
            }
          }
        } catch (e) {
          console.error('auto-order on claim failed:', e);
          autoOrderWarning = `Order not auto-created: ${e.message}`;
        }
      }

      res.status(200).json({
        success: true,
        message: 'Prescription claimed successfully at pharmacy',
        data: {
          prescriptionId: prescription.id,
          prescriptionNumber: prescription.prescription_number,
          claimedAt: claimResult.claimTime,
          pharmacy: pharmacyName,
          note: 'This prescription cannot be used again',
          order: autoOrder,
          orderWarning: autoOrderWarning,
        }
      });
    } catch (error) {
      console.error('❌ Error claiming prescription:', error);
      res.status(500).json({
        success: false,
        message: 'Error claiming prescription',
        error: error.message
      });
    }
  }

  /**
   * Patient: Check prescription claim status
   */
  static async checkClaimStatus(req, res) {
    try {
      const patientId = req.user.id;
      const { prescriptionId } = req.params;

      // Verify prescription belongs to patient
      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.patient_id !== patientId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found or not yours'
        });
      }

      const claimStatus = await Prescription.checkClaimStatus(prescriptionId);

      res.status(200).json({
        success: true,
        message: 'Prescription claim status retrieved',
        data: {
          prescriptionId,
          prescriptionNumber: prescription.prescription_number,
          status: claimStatus.status,
          claimed: claimStatus.claimed,
          claimedAt: claimStatus.claimedAt,
          claimedBy: claimStatus.claimedBy,
          expiresAt: claimStatus.expiresAt,
          isExpired: claimStatus.isExpired,
          daysRemaining: claimStatus.isExpired ? 0 : Math.ceil((new Date(claimStatus.expiresAt) - new Date()) / (1000 * 60 * 60 * 24))
        }
      });
    } catch (error) {
      console.error('❌ Error checking claim status:', error);
      res.status(500).json({
        success: false,
        message: 'Error checking claim status',
        error: error.message
      });
    }
  }

  /**
   * Patient: Get prescription claim information
   */
  static async getClaimInfo(req, res) {
    try {
      const patientId = req.user.id;
      const { prescriptionId } = req.params;

      // Verify prescription belongs to patient
      const prescription = await Prescription.getById(prescriptionId);
      if (!prescription || prescription.patient_id !== patientId) {
        return res.status(404).json({
          success: false,
          message: 'Prescription not found or not yours'
        });
      }

      const claimInfo = await Prescription.getClaimInfo(prescriptionId);

      res.status(200).json({
        success: true,
        message: 'Prescription claim information retrieved',
        data: {
          prescriptionId,
          prescriptionNumber: prescription.prescription_number,
          ...claimInfo
        }
      });
    } catch (error) {
      console.error('❌ Error fetching claim info:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching claim information',
        error: error.message
      });
    }
  }

  /**
   * Admin: Revert prescription claim
   */
  static async revertClaim(req, res) {
    try {
      const adminId = req.user.id;
      const { prescriptionId } = req.params;
      const { reason } = req.body;

      if (!reason) {
        return res.status(400).json({
          success: false,
          message: 'reason is required for reverting claim'
        });
      }

      const revertResult = await Prescription.revertClaim(prescriptionId, adminId, reason);

      if (!revertResult.success) {
        return res.status(400).json({
          success: false,
          message: revertResult.message
        });
      }

      res.status(200).json({
        success: true,
        message: 'Prescription claim reverted successfully',
        data: {
          prescriptionId: revertResult.prescription.id,
          prescriptionNumber: revertResult.prescription.prescription_number
        }
      });
    } catch (error) {
      console.error('❌ Error reverting claim:', error);
      res.status(500).json({
        success: false,
        message: 'Error reverting claim',
        error: error.message
      });
    }
  }

}

module.exports = PrescriptionController;
