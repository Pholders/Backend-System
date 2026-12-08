const Payment = require('../models/Payment');
const Appointment = require('../models/Appointment');
const Doctor = require('../models/Doctor');
const AuditLog = require('../models/AuditLog');
const notificationService = require('../services/notificationService');
const doctorNotifications = require('../services/doctorNotifications');
const SavedCards = require('../services/savedCards');
const StripeService = require('../services/stripeService');
const noShowPolicy = require('../services/noShowPolicy');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || '');

class PaymentController {
  /**
   * Initialize payment (used before confirming appointment)
   * Validates payment method and returns payment details.
   * If the appointment already has a pending payment, it is resumed (same
   * paymentId and Stripe client secret) rather than duplicated, so a patient
   * can come back and finish a payment they left.
   */
  static async initializePayment(req, res) {
    try {
      const { appointmentId, paymentMethod, medicalAidNumber = null, medicalAidProvider = null } = req.body;
      const patientId = req.user.id;

      // Validate required fields
      if (!appointmentId || !paymentMethod) {
        return res.status(400).json({
          success: false,
          message: 'Appointment ID and payment method are required'
        });
      }

      // Get appointment details
      const appointment = await Appointment.findById(appointmentId);
      if (!appointment) {
        return res.status(404).json({
          success: false,
          message: 'Appointment not found'
        });
      }

      // Verify appointment belongs to patient
      if (appointment.patient_id !== patientId) {
        await AuditLog.logSecurityEvent(
          req,
          patientId,
          'patient',
          req.user.email,
          'payment_init',
          'failed',
          `Unauthorized attempt to initialize payment for appointment ${appointmentId}`
        );

        return res.status(403).json({
          success: false,
          message: 'This appointment does not belong to you'
        });
      }

      // Validate payment method
      const validMethods = ['stripe', 'cash_on_arrival', 'medical_aid'];
      if (!validMethods.includes(paymentMethod)) {
        return res.status(400).json({
          success: false,
          message: `Invalid payment method. Must be one of: ${validMethods.join(', ')}`
        });
      }

      // Validate medical aid method for returning patients only
      if (paymentMethod === 'medical_aid') {
        // Check if patient has completed appointments before (is returning)
        const completedAppointments = await Appointment.getByPatientIdAndStatus(patientId, 'completed');

        if (!completedAppointments || completedAppointments.length === 0) {
          return res.status(400).json({
            success: false,
            message: 'Medical aid payment is only available for returning patients with completed appointments'
          });
        }

        // Validate medical aid details
        if (!medicalAidNumber || !medicalAidProvider) {
          return res.status(400).json({
            success: false,
            message: 'Medical aid number and provider are required for medical aid payment'
          });
        }
      }

      if (appointment.status !== 'pending_payment') {
        return res.status(409).json({
          success: false,
          message: appointment.status === 'cancelled'
            ? 'This appointment was cancelled and can no longer be paid for'
            : 'This appointment is not awaiting payment'
        });
      }

      const doctor = await Doctor.findById(appointment.doctor_id);
      const consultationFee = Doctor.consultationFeeFor(doctor);

      // Missed appointments limit how a patient can pay (services/noShowPolicy.js)
      const policy = await noShowPolicy.forPatient(patientId, consultationFee);
      const check = noShowPolicy.checkMethod(policy, paymentMethod);
      if (!check.allowed) {
        return res.status(403).json({
          success: false,
          code: check.code,
          message: check.reason,
          data: { noShowPolicy: policy }
        });
      }
      const depositAmount = paymentMethod === 'cash_on_arrival' && policy.depositRequired
        ? policy.depositAmount
        : null;

      // Two attempts: if a parallel request creates the pending payment between our
      // lookup and insert, the unique index rejects ours and we resume theirs instead.
      for (let attempt = 0; attempt < 2; attempt++) {
        const existing = await Payment.findPendingByAppointment(appointment.id);
        if (existing) {
          const resumed = await PaymentController._resumePendingPayment(existing, paymentMethod, depositAmount);

          if (resumed?.error) {
            return res.status(resumed.error).json({ success: false, message: resumed.message });
          }

          if (resumed) {
            await AuditLog.logSecurityEvent(
              req,
              patientId,
              'patient',
              req.user.email,
              'payment_init',
              'success',
              `Payment ${resumed.paymentId} resumed for appointment ${appointment.id} - Method: ${resumed.paymentMethod} - Status: ${resumed.status}`
            );

            return res.status(200).json({
              success: true,
              message: resumed.status === 'completed'
                ? 'Payment already completed'
                : 'Pending payment resumed',
              data: resumed
            });
          }
        }

        // Create payment record
        let payment;
        try {
          payment = await Payment.create({
            appointment_id: appointment.id,
            patient_id: patientId,
            doctor_id: appointment.doctor_id,
            amount: consultationFee,
            payment_method: paymentMethod,
            medical_aid_number: medicalAidNumber,
            medical_aid_provider: medicalAidProvider,
            deposit_amount: depositAmount
          });
        } catch (createError) {
          if (createError.code === '23505' && attempt === 0) continue;
          throw createError;
        }

        // A card payment, or the card deposit on a cash booking
        let stripeIntent = null;
        let checkout = null;
        if (paymentMethod === 'stripe' || depositAmount !== null) {
          const chargeNow = depositAmount !== null ? depositAmount : consultationFee;
          // The patient's Stripe customer, so the payment sheet offers their
          // saved cards. Without it they type a card, as before.
          checkout = await SavedCards.checkoutCustomer(patientId);
          try {
            stripeIntent = await stripe.paymentIntents.create({
              amount: Math.round(chargeNow * 100), // Convert to cents
              currency: 'zar',
              ...(checkout ? { customer: checkout.customerId } : {}),
              metadata: {
                appointmentId: appointment.id,
                patientId: patientId,
                doctorId: appointment.doctor_id,
                paymentId: payment.id,
                ...(depositAmount !== null ? { kind: 'no_show_deposit' } : {})
              }
            }, {
              idempotencyKey: `appointment-payment-${payment.id}`
            });

            // Update payment record with Stripe intent ID
            payment = await Payment.setStripePaymentIntent(payment.id, stripeIntent.id);
          } catch (stripeError) {
            console.error('Stripe error:', stripeError);
            // Don't leave a pending row behind that has no PaymentIntent to resume
            await Payment.cancelIfPending(payment.id);
            return res.status(500).json({
              success: false,
              message: 'Failed to initialize Stripe payment',
              error: stripeError.message
            });
          }
        }

        await AuditLog.logSecurityEvent(
          req,
          patientId,
          'patient',
          req.user.email,
          'payment_init',
          'success',
          `Payment initialized for appointment ${appointment.id} - Method: ${paymentMethod}`
        );

        return res.status(200).json({
          success: true,
          message: depositAmount !== null
            ? policy.reason
            : 'Payment initialized successfully',
          data: PaymentController._initPaymentData(payment, {
            status: 'pending',
            clientSecret: stripeIntent ? stripeIntent.client_secret : null,
            resumed: false,
            checkout: stripeIntent ? checkout : null
          })
        });
      }

      throw new Error('Could not create or resume a payment for this appointment');
    } catch (error) {
      console.error('Error initializing payment:', error);
      return res.status(500).json({
        success: false,
        message: 'Error initializing payment',
        error: error.message
      });
    }
  }

  /**
   * Decide what to do with an appointment's existing pending payment.
   * Returns the response data to resume it, `{ error, message }` when it can't
   * be replaced yet, or null once it has been retired and a new payment is needed.
   */
  static async _resumePendingPayment(existing, paymentMethod, depositAmount = null) {
    // A different method, or a cash booking whose deposit rule changed since
    // (a no-show was recorded meanwhile): replace it.
    const depositChanged = paymentMethod === 'cash_on_arrival'
      && Payment.hasDeposit(existing) !== (depositAmount !== null);
    if (existing.payment_method !== paymentMethod || depositChanged) {
      // Patient switched method: cancel the old PaymentIntent (if any) first
      const outcome = await StripeService.cancelPendingPayment(existing);
      if (outcome === 'completed') {
        // The card payment went through after all, so there is nothing left to pay
        const payment = await Payment.getById(existing.id);
        return PaymentController._initPaymentData(payment, { status: 'completed', resumed: true });
      }
      if (outcome === 'processing') {
        return {
          error: 409,
          message: 'Your card payment for this appointment is still processing. Please check again shortly.'
        };
      }
      return null;
    }

    if (paymentMethod !== 'stripe' && !Payment.hasDeposit(existing)) {
      return PaymentController._initPaymentData(existing, { status: 'pending', resumed: true });
    }

    const intentId = Payment.stripeIntentIdOf(existing);
    let intent = null;
    if (intentId) {
      try {
        intent = await stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] });
      } catch (stripeError) {
        if (stripeError.code !== 'resource_missing') throw stripeError;
      }
    }

    if (!intent || intent.status === 'canceled') {
      // Nothing left to resume; retire the row so a fresh payment can be created
      await Payment.cancelIfPending(existing.id);
      return null;
    }

    if (intent.status === 'succeeded') {
      const { payment } = await StripeService.completeFromIntent(existing, intent);
      return PaymentController._initPaymentData(payment, {
        status: 'completed',
        clientSecret: intent.client_secret,
        resumed: true
      });
    }

    // requires_payment_method, requires_confirmation, requires_action, processing
    return PaymentController._initPaymentData(existing, {
      status: 'pending',
      clientSecret: intent.client_secret,
      resumed: true,
      stripeStatus: intent.status
    });
  }

  /**
   * Response body for POST /payments/initialize
   */
  static _initPaymentData(payment, { status, clientSecret = null, resumed, stripeStatus = null, checkout = null }) {
    const deposit = Payment.hasDeposit(payment) ? Number(payment.deposit_amount) : null;
    return {
      paymentId: payment.id,
      appointmentId: payment.appointment_id,
      amount: Number(payment.amount),
      paymentMethod: payment.payment_method,
      // A no-show deposit: paid by card now, the rest at the clinic
      depositRequired: deposit !== null,
      depositAmount: deposit,
      amountDueNow: deposit !== null
        ? deposit
        : (payment.payment_method === 'stripe' ? Number(payment.amount) : 0),
      status,
      resumed,
      stripeClientSecret: clientSecret,
      stripePaymentIntentId: Payment.stripeIntentIdOf(payment),
      stripeStatus,
      stripePublicKey: process.env.STRIPE_PUBLIC_KEY || null,
      // For the payment sheet to offer saved cards; null on a resumed payment
      stripeCustomerId: checkout?.customerId || null,
      stripeEphemeralKey: checkout?.ephemeralKey || null
    };
  }

  /**
   * Confirm Stripe payment
   * Safe to call again for a payment that is already completed.
   */
  static async confirmStripePayment(req, res) {
    try {
      const { paymentId, stripePaymentIntentId } = req.body;
      const patientId = req.user.id;

      if (!paymentId || !stripePaymentIntentId) {
        return res.status(400).json({
          success: false,
          message: 'Payment ID and Stripe Payment Intent ID are required'
        });
      }

      const payment = await Payment.getById(paymentId);
      if (!payment) {
        return res.status(404).json({
          success: false,
          message: 'Payment not found'
        });
      }

      // Verify payment belongs to patient
      if (payment.patient_id !== patientId) {
        await AuditLog.logSecurityEvent(
          req,
          patientId,
          'patient',
          req.user.email,
          'payment_confirm',
          'failed',
          `Unauthorized attempt to confirm payment ${paymentId}`
        );

        return res.status(403).json({
          success: false,
          message: 'This payment does not belong to you'
        });
      }

      if (payment.payment_method !== 'stripe' && !Payment.hasDeposit(payment)) {
        return res.status(400).json({
          success: false,
          message: 'This payment is not a Stripe payment'
        });
      }

      const expectedPaymentIntentId = Payment.stripeIntentIdOf(payment);
      if (expectedPaymentIntentId && expectedPaymentIntentId !== stripePaymentIntentId) {
        return res.status(400).json({
          success: false,
          message: 'Stripe Payment Intent does not match this payment'
        });
      }

      // Already confirmed (an earlier confirm whose response was lost, or the webhook)
      if (payment.payment_status === 'completed') {
        return res.status(200).json({
          success: true,
          message: 'Payment already confirmed',
          data: {
            paymentId: payment.id,
            status: 'completed',
            transactionId: payment.stripe_transaction_id,
            receiptUrl: payment.receipt_url,
            alreadyConfirmed: true
          }
        });
      }

      try {
        const intent = await stripe.paymentIntents.retrieve(stripePaymentIntentId, {
          expand: ['latest_charge']
        });

        // Without a stored PaymentIntent ID, make sure this one was made for this appointment
        if (!expectedPaymentIntentId && String(intent.metadata?.appointmentId) !== String(payment.appointment_id)) {
          return res.status(400).json({
            success: false,
            message: 'Stripe Payment Intent does not match this payment'
          });
        }

        if (intent.status === 'succeeded') {
          const { payment: updatedPayment, newlyCompleted } = await StripeService.completeFromIntent(payment, intent);

          if (newlyCompleted) {
            await AuditLog.logSecurityEvent(
              req,
              patientId,
              'patient',
              req.user.email,
              'payment_confirm',
              'success',
              `Stripe payment confirmed for appointment ${payment.appointment_id}`
            );
          }

          return res.status(200).json({
            success: true,
            message: newlyCompleted ? 'Payment confirmed successfully' : 'Payment already confirmed',
            data: {
              paymentId: updatedPayment.id,
              status: 'completed',
              transactionId: updatedPayment.stripe_transaction_id,
              receiptUrl: updatedPayment.receipt_url,
              alreadyConfirmed: !newlyCompleted
            }
          });
        } else if (intent.status === 'processing') {
          return res.status(200).json({
            success: true,
            message: 'Payment is processing',
            data: {
              paymentId: payment.id,
              status: 'pending'
            }
          });
        } else {
          return res.status(400).json({
            success: false,
            message: `Payment failed with status: ${intent.status}`
          });
        }
      } catch (stripeError) {
        console.error('Stripe verification error:', stripeError);
        return res.status(500).json({
          success: false,
          message: 'Failed to verify Stripe payment',
          error: stripeError.message
        });
      }
    } catch (error) {
      console.error('Error confirming payment:', error);
      return res.status(500).json({
        success: false,
        message: 'Error confirming payment',
        error: error.message
      });
    }
  }

  /**
   * Complete cash on arrival payment
   */
  static async completeCashPayment(req, res) {
    try {
      const { paymentId } = req.body;
      const patientId = req.user.id;

      if (!paymentId) {
        return res.status(400).json({
          success: false,
          message: 'Payment ID is required'
        });
      }

      const payment = await Payment.getById(paymentId);
      if (!payment) {
        return res.status(404).json({
          success: false,
          message: 'Payment not found'
        });
      }

      // Verify payment belongs to patient
      if (payment.patient_id !== patientId) {
        await AuditLog.logSecurityEvent(
          req,
          patientId,
          'patient',
          req.user.email,
          'payment_cash',
          'failed',
          `Unauthorized attempt to process cash payment ${paymentId}`
        );

        return res.status(403).json({
          success: false,
          message: 'This payment does not belong to you'
        });
      }

      // Verify it's a cash payment
      if (payment.payment_method !== 'cash_on_arrival') {
        return res.status(400).json({
          success: false,
          message: 'This payment is not marked as cash on arrival'
        });
      }

      // A booking with a no-show deposit is confirmed by paying the deposit
      // (confirm-stripe), not here.
      if (Payment.hasDeposit(payment)) {
        if (payment.payment_status === 'completed') {
          return res.status(200).json({
            success: true,
            message: 'Your deposit is paid and your appointment is confirmed.',
            data: {
              paymentId: payment.id,
              status: 'completed',
              amount: payment.amount,
              depositAmount: Number(payment.deposit_amount),
              appointmentId: payment.appointment_id
            }
          });
        }
        return res.status(409).json({
          success: false,
          code: 'NO_SHOW_DEPOSIT_REQUIRED',
          message: `Please pay the ${noShowPolicy.formatRand(payment.deposit_amount)} deposit to confirm this booking.`
        });
      }

      // The rules may have changed since this payment was started
      if (payment.payment_status === 'pending') {
        const policy = await noShowPolicy.forPatient(patientId, payment.amount);
        if (policy.cardOnly || policy.depositRequired) {
          return res.status(policy.cardOnly ? 403 : 409).json({
            success: false,
            code: policy.cardOnly ? 'NO_SHOW_CARD_ONLY' : 'NO_SHOW_DEPOSIT_REQUIRED',
            message: policy.reason,
            data: { noShowPolicy: policy }
          });
        }
      }

      // Update payment status to completed
      const updatedPayment = await Payment.updatePaymentStatus(paymentId, 'completed');

      // Confirm payment and change appointment status from pending_payment to scheduled
      await Appointment.confirmPaymentAndSchedule(payment.appointment_id);

      await AuditLog.logSecurityEvent(
        req,
        patientId,
        'patient',
        req.user.email,
        'payment_cash',
        'success',
        `Cash on arrival payment confirmed for appointment ${payment.appointment_id}`
      );

      // Notify patient — fire-and-forget
      notificationService.sendToPatient({
        patientId,
        type: 'appointment',
        title: 'Appointment Confirmed — Pay on Arrival',
        body: `Your appointment is confirmed. Please bring R${payment.amount} on the day of your visit.`,
        data: { appointmentId: payment.appointment_id, paymentId: payment.id }
      }).catch(err => console.error('Notification error (non-blocking):', err.message));
      doctorNotifications.bookingConfirmed(payment.appointment_id, 'cash_on_arrival');

      return res.status(200).json({
        success: true,
        message: 'Cash payment confirmed. You will pay during the appointment.',
        data: {
          paymentId: updatedPayment.id,
          status: 'completed',
          amount: payment.amount,
          appointmentId: payment.appointment_id
        }
      });
    } catch (error) {
      console.error('Error completing cash payment:', error);
      return res.status(500).json({
        success: false,
        message: 'Error completing cash payment',
        error: error.message
      });
    }
  }

  /**
   * Complete medical aid payment
   */
  static async completeMedicalAidPayment(req, res) {
    try {
      const { paymentId, medicalAidNumber, medicalAidProvider } = req.body;
      const patientId = req.user.id;

      if (!paymentId || !medicalAidNumber || !medicalAidProvider) {
        return res.status(400).json({
          success: false,
          message: 'Payment ID, medical aid number, and provider are required'
        });
      }

      const payment = await Payment.getById(paymentId);
      if (!payment) {
        return res.status(404).json({
          success: false,
          message: 'Payment not found'
        });
      }

      // Verify payment belongs to patient
      if (payment.patient_id !== patientId) {
        await AuditLog.logSecurityEvent(
          req,
          patientId,
          'patient',
          req.user.email,
          'payment_medical_aid',
          'failed',
          `Unauthorized attempt to process medical aid payment ${paymentId}`
        );

        return res.status(403).json({
          success: false,
          message: 'This payment does not belong to you'
        });
      }

      // Verify it's a medical aid payment
      if (payment.payment_method !== 'medical_aid') {
        return res.status(400).json({
          success: false,
          message: 'This payment is not marked as medical aid'
        });
      }

      // Update payment with medical aid details
      const query = `
        UPDATE payments
        SET 
          payment_status = 'completed',
          medical_aid_number = $2,
          medical_aid_provider = $3,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING *;
      `;

      const { query: dbQuery } = require('../config/db');
      const result = await dbQuery(query, [paymentId, medicalAidNumber, medicalAidProvider]);
      const updatedPayment = result.rows[0];

      // Confirm payment and change appointment status from pending_payment to scheduled
      await Appointment.confirmPaymentAndSchedule(payment.appointment_id);

      await AuditLog.logSecurityEvent(
        req,
        patientId,
        'patient',
        req.user.email,
        'payment_medical_aid',
        'success',
        `Medical aid payment confirmed - Provider: ${medicalAidProvider}`
      );

      // Notify patient — fire-and-forget
      notificationService.sendToPatient({
        patientId,
        type: 'appointment',
        title: 'Medical Aid Claim Submitted',
        body: `Your medical aid claim has been submitted to ${medicalAidProvider}. Your appointment is confirmed.`,
        data: { appointmentId: payment.appointment_id, paymentId }
      }).catch(err => console.error('Notification error (non-blocking):', err.message));
      doctorNotifications.bookingConfirmed(payment.appointment_id, 'medical_aid');

      return res.status(200).json({
        success: true,
        message: 'Medical aid payment confirmed. Claim will be submitted to your provider.',
        data: {
          paymentId: updatedPayment.id,
          status: 'completed',
          amount: payment.amount,
          appointmentId: payment.appointment_id,
          medicalAidProvider: medicalAidProvider,
          medicalAidNumber: medicalAidNumber
        }
      });
    } catch (error) {
      console.error('Error completing medical aid payment:', error);
      return res.status(500).json({
        success: false,
        message: 'Error completing medical aid payment',
        error: error.message
      });
    }
  }

  /**
   * Get payment status
   */
  static async getPaymentStatus(req, res) {
    try {
      const { appointmentId } = req.params;
      const patientId = req.user.id;

      const appointment = await Appointment.findById(appointmentId);
      if (!appointment) {
        return res.status(404).json({
          success: false,
          message: 'Appointment not found'
        });
      }

      // Verify appointment belongs to patient
      if (appointment.patient_id !== patientId) {
        return res.status(403).json({
          success: false,
          message: 'This appointment does not belong to you'
        });
      }

      const payment = await Payment.getByAppointmentId(appointmentId);
      if (!payment) {
        return res.status(404).json({
          success: false,
          message: 'No payment found for this appointment'
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Payment status retrieved successfully',
        data: {
          paymentId: payment.id,
          appointmentId: payment.appointment_id,
          amount: payment.amount,
          paymentMethod: payment.payment_method,
          paymentStatus: payment.payment_status,
          createdAt: payment.created_at
        }
      });
    } catch (error) {
      console.error('Error fetching payment status:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching payment status',
        error: error.message
      });
    }
  }

  /**
   * Get patient payment history
   */
  static async getPaymentHistory(req, res) {
    try {
      const patientId = req.user.id;
      const limit = parseInt(req.query.limit) || 20;
      const offset = parseInt(req.query.offset) || 0;

      const payments = await Payment.getByPatientId(patientId, limit, offset);

      return res.status(200).json({
        success: true,
        message: 'Payment history retrieved successfully',
        data: {
          payments: payments.map(p => ({
            paymentId: p.id,
            appointmentId: p.appointment_id,
            doctorName: `${p.doctor_first_name} ${p.doctor_last_name}`,
            specialization: p.specialization,
            appointmentDate: p.appointment_date,
            timeSlot: p.time_slot,
            amount: p.amount,
            paymentMethod: p.payment_method,
            paymentStatus: p.payment_status,
            depositAmount: p.deposit_amount != null ? Number(p.deposit_amount) : null,
            depositStatus: p.deposit_status || null,
            medicalAidProvider: p.medical_aid_provider || null,
            createdAt: p.created_at,
            updatedAt: p.updated_at
          })),
          pagination: {
            limit,
            offset,
            total: payments.length
          }
        }
      });
    } catch (error) {
      console.error('Error fetching payment history:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching payment history',
        error: error.message
      });
    }
  }

  static async getDoctorPaymentHistory(req, res) {
    try {
      const doctorId = req.user.id;
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      const { status, search, startDate, endDate } = req.query;
      const validStatuses = ['pending', 'completed', 'failed', 'cancelled'];

      if (status && !validStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          message: `Invalid status. Allowed: ${validStatuses.join(', ')}`,
        });
      }

      const result = await Payment.getDoctorPaymentHistory(doctorId, {
        status: status || null,
        search: search ? String(search).trim() : null,
        startDate: startDate || null,
        endDate: endDate || null,
        limit,
        offset,
      });

      return res.status(200).json({
        success: true,
        message: 'Doctor payment history retrieved successfully',
        data: {
          payments: result.payments.map((payment) => ({
            paymentId: payment.id,
            appointmentId: payment.appointment_id,
            patientId: payment.patient_id,
            patientName: [payment.patient_first_name, payment.patient_last_name]
              .filter(Boolean)
              .join(' '),
            patientEmail: payment.patient_email,
            service: 'consultation',
            appointmentDate: payment.appointment_date,
            timePeriod: payment.time_period,
            timeSlot: payment.time_slot,
            amount: payment.amount,
            paymentMethod: payment.payment_method,
            paymentStatus: payment.payment_status,
            transactionReference: payment.stripe_transaction_id,
            receiptUrl: payment.receipt_url,
            createdAt: payment.created_at,
            updatedAt: payment.updated_at,
          })),
          pagination: {
            total: result.total,
            limit,
            offset,
            returned: result.payments.length,
          },
        },
      });
    } catch (error) {
      console.error('Error fetching doctor payment history:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching doctor payment history',
        error: error.message,
      });
    }
  }

  static async getDoctorPaymentSummary(req, res) {
    try {
      const summary = await Payment.getDoctorPaymentSummary(req.user.id, {
        startDate: req.query.startDate || null,
        endDate: req.query.endDate || null,
      });

      return res.status(200).json({
        success: true,
        message: 'Doctor payment summary retrieved successfully',
        data: {
          totalPayments: Number(summary.total_payments),
          completedPayments: Number(summary.completed_count),
          completedAmount: Number(summary.completed_amount),
          pendingPayments: Number(summary.pending_count),
          pendingAmount: Number(summary.pending_amount),
          failedPayments: Number(summary.failed_count),
          cancelledPayments: Number(summary.cancelled_count),
          currency: 'ZAR',
        },
      });
    } catch (error) {
      console.error('Error fetching doctor payment summary:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching doctor payment summary',
        error: error.message,
      });
    }
  }

  /**
   * Get payment methods available for patient
   */
  static async getAvailablePaymentMethods(req, res) {
    try {
      const patientId = req.user.id;

      // Check if patient has completed appointments (is returning)
      const completedAppointments = await Appointment.getByPatientIdAndStatus(patientId, 'completed');
      const isReturningPatient = completedAppointments && completedAppointments.length > 0;

      // Optional ?doctorId= caps the deposit at that doctor's fee
      let consultationFee = null;
      if (req.query && req.query.doctorId) {
        const doctor = await Doctor.findById(req.query.doctorId);
        if (doctor) consultationFee = Doctor.consultationFeeFor(doctor);
      }
      const policy = await noShowPolicy.forPatient(patientId, consultationFee);

      const availableMethods = [
        {
          method: 'stripe',
          label: 'Credit/Debit Card (Stripe)',
          description: 'Pay securely with your credit or debit card',
          available: true
        },
        {
          method: 'cash_on_arrival',
          label: 'Cash on Arrival',
          description: 'Pay in cash when you arrive at the clinic',
          available: !policy.cardOnly,
          restricted: policy.cardOnly ? policy.reason : null,
          depositRequired: policy.depositRequired,
          depositAmount: policy.depositAmount
        },
        {
          method: 'medical_aid',
          label: 'Medical Aid',
          description: 'Use your medical aid for payment',
          available: isReturningPatient && !policy.cardOnly,
          restricted: policy.cardOnly
            ? policy.reason
            : (!isReturningPatient ? 'Only available for returning patients with completed appointments' : null)
        }
      ];

      return res.status(200).json({
        success: true,
        message: 'Available payment methods retrieved successfully',
        data: {
          isReturningPatient,
          availableMethods,
          noShowPolicy: policy
        }
      });
    } catch (error) {
      console.error('Error fetching payment methods:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching payment methods',
        error: error.message
      });
    }
  }

  /**
   * Create Stripe Payment Intent
   * Initialize a payment for a specific appointment
   */
  static async createStripePaymentIntent(req, res) {
    try {
      const { appointmentId } = req.body;
      const patientId = req.user.id;

      if (!appointmentId) {
        return res.status(400).json({
          success: false,
          message: 'Appointment ID is required'
        });
      }

      const appointment = await Appointment.findById(appointmentId);
      if (!appointment) {
        return res.status(404).json({
          success: false,
          message: 'Appointment not found'
        });
      }

      // Verify appointment belongs to patient
      if (appointment.patient_id !== patientId) {
        return res.status(403).json({
          success: false,
          message: 'This appointment does not belong to you'
        });
      }

      const doctor = await Doctor.findById(appointment.doctor_id);
      const consultationFee = Doctor.consultationFeeFor(doctor);

      const StripeService = require('../services/stripeService');

      // Create payment intent
      const intentResult = await StripeService.createPaymentIntent(
        appointmentId,
        patientId,
        consultationFee,
        ['card', 'alipay', 'bancontact'] // Supported methods
      );

      // Create payment record
      const payment = await Payment.create({
        appointment_id: appointmentId,
        patient_id: patientId,
        doctor_id: appointment.doctor_id,
        amount: consultationFee,
        payment_method: 'stripe',
        stripe_payment_intent_id: intentResult.paymentIntentId
      });

      // Calculate breakdown
      const breakdown = StripeService.calculatePaymentBreakdown(consultationFee);

      res.status(200).json({
        success: true,
        message: 'Payment intent created successfully',
        data: {
          paymentId: payment.id,
          appointmentId,
          clientSecret: intentResult.clientSecret,
          amount: consultationFee,
          currency: 'ZAR',
          breakdown: breakdown.breakdown,
          supportedMethods: ['card', 'alipay', 'bancontact', 'apple_pay', 'google_pay'],
          paymentIntentId: intentResult.paymentIntentId
        }
      });
    } catch (error) {
      console.error('❌ Error creating payment intent:', error);
      res.status(500).json({
        success: false,
        message: 'Error creating payment intent',
        error: error.message
      });
    }
  }

  /**
   * Get Payment Methods for Customer
   * Retrieve saved payment methods
   */
  static async getStripePaymentMethods(req, res) {
    try {
      // Was Appointment.findPatient, which doesn't exist, so this always
      // failed. Same cards as Profile > Payment Methods.
      const paymentMethods = await SavedCards.list(req.user.id);
      res.status(200).json({
        success: true,
        message: paymentMethods.length ? 'Payment methods retrieved' : 'No saved payment methods',
        data: { count: paymentMethods.length, paymentMethods }
      });
    } catch (error) {
      console.error('❌ Error fetching payment methods:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching payment methods',
        error: error.message
      });
    }
  }


  /**
   * Process Stripe Webhook
   * Handle payment status updates from Stripe
   */
  static async handleStripeWebhook(req, res) {
    try {
      const sig = req.headers['stripe-signature'];

      if (!sig) {
        return res.status(400).json({
          success: false,
          message: 'Missing Stripe signature'
        });
      }

      const StripeService = require('../services/stripeService');
      const verification = StripeService.verifyWebhookSignature(req.rawBody, sig);

      if (!verification.valid) {
        return res.status(400).json({
          success: false,
          message: 'Invalid webhook signature'
        });
      }

      const event = verification.event;

      // Handle different event types
      switch (event.type) {
        case 'payment_intent.succeeded':
          console.log('✅ Payment succeeded');
          const successResult = await StripeService.handlePaymentIntentWebhook(event.data.object);
          break;

        case 'payment_intent.payment_failed':
          console.log('❌ Payment failed');
          const failResult = await StripeService.handlePaymentIntentWebhook(event.data.object);
          break;

        case 'payment_intent.canceled':
          console.log('🚫 Payment canceled');
          const canceledPayment = await Payment.getByStripeIntent(event.data.object.id);
          if (canceledPayment) {
            await Payment.cancelIfPending(canceledPayment.id);
          }
          break;

        case 'charge.dispute.created':
          console.log('⚠️ Charge dispute created');
          await StripeService.handleChargeDispute(event.data.object);
          break;

        case 'charge.refunded':
          console.log('💰 Charge refunded');
          const refundedCharge = event.data.object;
          // Update payment record
          break;

        default:
          console.log(`⚠️ Unhandled event type: ${event.type}`);
      }

      // Acknowledge receipt of event
      res.status(200).json({
        success: true,
        message: 'Webhook received and processed',
        eventType: event.type
      });
    } catch (error) {
      console.error('❌ Error processing webhook:', error);
      res.status(500).json({
        success: false,
        message: 'Error processing webhook',
        error: error.message
      });
    }
  }

  /**
   * Get Payment Status
   * Check the current status of a payment
   */
  static async getPaymentStatus(req, res) {
    try {
      const { paymentId } = req.params;
      const patientId = req.user.id;

      const payment = await Payment.getById(paymentId);
      if (!payment) {
        return res.status(404).json({
          success: false,
          message: 'Payment not found'
        });
      }

      // Verify payment belongs to patient
      if (payment.patient_id !== patientId) {
        return res.status(403).json({
          success: false,
          message: 'This payment does not belong to you'
        });
      }

      // If Stripe payment, verify with Stripe
      if (payment.payment_method === 'stripe' && payment.stripe_payment_intent_id) {
        const StripeService = require('../services/stripeService');
        const stripeStatus = await StripeService.getPaymentIntentStatus(payment.stripe_payment_intent_id);

        return res.status(200).json({
          success: true,
          message: 'Payment status retrieved',
          data: {
            paymentId: payment.id,
            status: payment.payment_status,
            stripeStatus: stripeStatus.status,
            amount: payment.amount,
            method: payment.payment_method,
            createdAt: payment.created_at,
            updatedAt: payment.updated_at
          }
        });
      }

      res.status(200).json({
        success: true,
        message: 'Payment status retrieved',
        data: {
          paymentId: payment.id,
          status: payment.payment_status,
          amount: payment.amount,
          method: payment.payment_method,
          createdAt: payment.created_at,
          updatedAt: payment.updated_at
        }
      });
    } catch (error) {
      console.error('❌ Error fetching payment status:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching payment status',
        error: error.message
      });
    }
  }

  /**
   * Request Refund
   * Patient can request refund within cancellation policy
   */
  static async requestRefund(req, res) {
    try {
      const { paymentId, reason } = req.body;
      const patientId = req.user.id;

      if (!paymentId || !reason) {
        return res.status(400).json({
          success: false,
          message: 'Payment ID and refund reason are required'
        });
      }

      const payment = await Payment.getById(paymentId);
      if (!payment) {
        return res.status(404).json({
          success: false,
          message: 'Payment not found'
        });
      }

      // Verify payment belongs to patient
      if (payment.patient_id !== patientId) {
        return res.status(403).json({
          success: false,
          message: 'This payment does not belong to you'
        });
      }

      // Check if payment is completed
      if (payment.payment_status !== 'completed') {
        return res.status(400).json({
          success: false,
          message: 'Only completed payments can be refunded'
        });
      }

      // Check appointment timing (must be 24 hours before)
      const appointment = await Appointment.findById(payment.appointment_id);
      const appointmentTime = new Date(appointment.appointment_date + ' ' + appointment.time_slot);
      const hoursUntilAppointment = (appointmentTime - new Date()) / (1000 * 60 * 60);

      if (hoursUntilAppointment < 24) {
        return res.status(400).json({
          success: false,
          message: 'Refunds must be requested at least 24 hours before the appointment'
        });
      }

      // Process refund
      if (payment.payment_method === 'stripe') {
        const StripeService = require('../services/stripeService');
        const refundResult = await StripeService.createRefund(
          payment.stripe_payment_intent_id,
          reason
        );

        if (refundResult.success) {
          // Record refund in database
          await Payment.recordRefund(
            paymentId,
            refundResult.amount,
            refundResult.platformFeeRetained,
            reason
          );

          // Cancel appointment
          await Appointment.updateStatus(payment.appointment_id, 'cancelled');

          return res.status(200).json({
            success: true,
            message: 'Refund processed successfully',
            data: {
              refundAmount: refundResult.amount,
              platformFeeRetained: refundResult.platformFeeRetained,
              refundId: refundResult.refundId,
              status: refundResult.status
            }
          });
        }
      } else if (payment.payment_method === 'cash_on_arrival') {
        // Mark as refunded
        await Payment.recordRefund(paymentId, payment.amount, payment.amount * 0.1, reason);
        await Appointment.updateStatus(payment.appointment_id, 'cancelled');

        return res.status(200).json({
          success: true,
          message: 'Refund recorded. Cash will not be collected.',
          data: {
            refundAmount: payment.amount * 0.9,
            platformFeeRetained: payment.amount * 0.1
          }
        });
      }

      res.status(500).json({
        success: false,
        message: 'Refund processing not available for this payment method'
      });
    } catch (error) {
      console.error('❌ Error processing refund:', error);
      res.status(500).json({
        success: false,
        message: 'Error processing refund',
        error: error.message
      });
    }
  }

  /**
   * Get Payment Breakdown
   * Show fee breakdown before payment
   */
  static async getPaymentBreakdown(req, res) {
    try {
      const { appointmentId } = req.params;

      const appointment = await Appointment.findById(appointmentId);
      if (!appointment) {
        return res.status(404).json({
          success: false,
          message: 'Appointment not found'
        });
      }

      const doctor = await Doctor.findById(appointment.doctor_id);
      const consultationFee = Doctor.consultationFeeFor(doctor);

      const StripeService = require('../services/stripeService');
      const breakdown = StripeService.calculatePaymentBreakdown(consultationFee);

      res.status(200).json({
        success: true,
        message: 'Payment breakdown calculated',
        data: breakdown
      });
    } catch (error) {
      console.error('❌ Error calculating breakdown:', error);
      res.status(500).json({
        success: false,
        message: 'Error calculating payment breakdown',
        error: error.message
      });
    }
  }

  /**
   * Test Stripe Connection
   * Verify Stripe API keys are configured
   */
  static async testStripeConnection(req, res) {
    try {
      const StripeService = require('../services/stripeService');
      const result = await StripeService.testConnection();

      if (result.success) {
        res.status(200).json({
          success: true,
          message: result.message,
          stripeConfigured: true
        });
      } else {
        res.status(500).json({
          success: false,
          message: 'Stripe API connection failed',
          error: result.error
        });
      }
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Error testing Stripe connection',
        error: error.message
      });
    }
  }
}

module.exports = PaymentController;
