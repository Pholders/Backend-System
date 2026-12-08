const Appointment = require('../models/Appointment');

/**
 * What a patient's missed appointments mean for how they can pay.
 *
 * Counted over the last 90 days, by the date of the missed appointment
 * (a doctor marks one with POST /appointments/:id/no-show):
 *   0 no-shows  any method, as before
 *   1 no-show   paying at the clinic needs a deposit paid by card first
 *               (NO_SHOW_DEPOSIT rand, default R50, never more than the fee).
 *               It is taken off the bill at the clinic, paid back if the
 *               booking is cancelled 24 hours or more ahead, and kept for
 *               the doctor if the patient misses it or cancels later.
 *   2 or more   card only, until older no-shows pass 90 days and the count
 *               drops below two again
 */
const WINDOW_DAYS = 90;
const CARD_ONLY_AFTER = 2;
const DEPOSIT_AFTER = 1;
const DEFAULT_DEPOSIT = 50;
const DEPOSIT_REFUND_CUTOFF_HOURS = 24;

function depositSetting() {
  const configured = Number(process.env.NO_SHOW_DEPOSIT);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_DEPOSIT;
}

/** The deposit for a consultation fee: the setting, capped at the fee. */
function depositFor(consultationFee) {
  const fee = Number(consultationFee);
  const deposit = depositSetting();
  if (!Number.isFinite(fee) || fee <= 0) return deposit;
  return Math.min(deposit, Math.round(fee * 100) / 100);
}

function formatRand(amount) {
  const value = Number(amount);
  return Number.isInteger(value) ? `R${value}` : `R${value.toFixed(2)}`;
}

function dateOnly(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().split('T')[0];
}

/**
 * The rules for a patient, from their recent no-shows.
 * @param {{ count: number, oldest: Date|string|null }} noShows
 *   no-shows in the window and the earliest of them (it leaves the window first)
 * @returns {{ level: 'none'|'deposit'|'card_only', noShowCount: number,
 *   cardOnly: boolean, depositRequired: boolean, depositAmount: number|null,
 *   reason: string|null, until: string|null }}
 */
function policyFor({ count = 0, oldest = null } = {}, consultationFee = null) {
  const noShowCount = Number(count) || 0;

  if (noShowCount >= CARD_ONLY_AFTER) {
    // Card only until the oldest no-show in the window is 90 days old; a
    // third one would keep it going, which is the point.
    let until = null;
    const start = oldest ? new Date(oldest) : null;
    if (start && !Number.isNaN(start.getTime())) {
      start.setUTCDate(start.getUTCDate() + WINDOW_DAYS);
      until = dateOnly(start);
    }
    return {
      level: 'card_only',
      noShowCount,
      cardOnly: true,
      depositRequired: false,
      depositAmount: null,
      reason: 'Because you missed more than one appointment recently, '
        + 'please pay by card to book.'
        + (until ? ` You can pay at the clinic again from ${until}.` : ''),
      until
    };
  }

  if (noShowCount >= DEPOSIT_AFTER) {
    const depositAmount = depositFor(consultationFee);
    return {
      level: 'deposit',
      noShowCount,
      cardOnly: false,
      depositRequired: true,
      depositAmount,
      reason: `Because you missed an appointment, please pay a ${formatRand(depositAmount)} `
        + 'deposit to book and pay at the clinic. We take it off your bill there.',
      until: null
    };
  }

  return {
    level: 'none',
    noShowCount,
    cardOnly: false,
    depositRequired: false,
    depositAmount: null,
    reason: null,
    until: null
  };
}

/** The rules for a patient, read from their appointments. */
async function forPatient(patientId, consultationFee = null) {
  const noShows = await Appointment.recentNoShows(patientId, WINDOW_DAYS);
  return policyFor(noShows, consultationFee);
}

/** Whether a method is allowed, and the reason when it isn't. */
function checkMethod(policy, paymentMethod) {
  if (policy.cardOnly && paymentMethod !== 'stripe') {
    return { allowed: false, code: 'NO_SHOW_CARD_ONLY', reason: policy.reason };
  }
  return { allowed: true };
}

module.exports = {
  WINDOW_DAYS,
  DEPOSIT_REFUND_CUTOFF_HOURS,
  depositFor,
  formatRand,
  policyFor,
  forPatient,
  checkMethod
};
