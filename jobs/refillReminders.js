/**
 * Refill reminders. Tells a patient the day before a medication's
 * next_refill_date (and on the day, if the day before was missed), from
 * REFILL_REMINDER_HOUR South African time. Gated by the patient's
 * refill_reminders preference (type 'medication', subType 'refill').
 *
 * Claiming a medication and stamping refill_reminded_for happen in one
 * statement, so overlapping runs or server instances never send the same
 * reminder twice. A failed send is released and retried on the next run.
 *
 * Uses a plain interval rather than node-cron, which is not installed.
 */

const { pool } = require('../config/db');
const notificationService = require('../services/notificationService');

const ZONE = 'Africa/Johannesburg';
const INTERVAL_MINUTES = 30;
const REFILL_REMINDER_HOUR = Number.parseInt(process.env.REFILL_REMINDER_HOUR || '9', 10);
const REMINDABLE_STATUSES = ['active', 'critical'];

function refillReminderMessage({ name, refills_remaining: refillsRemaining, due_today: dueToday }) {
  const when = dueToday ? 'today' : 'tomorrow';
  if (Number(refillsRemaining) > 0) {
    return {
      title: 'Refill due',
      body: `Your refill of ${name} is due ${when}. You have ${refillsRemaining} refill`
        + `${Number(refillsRemaining) === 1 ? '' : 's'} left.`,
    };
  }
  return {
    title: 'Medication running out',
    body: `Your ${name} runs out ${when} and has no refills left. `
      + 'Book an appointment with your doctor for a new prescription.',
  };
}

async function runRefillReminders(
  db = pool,
  send = notificationService.sendToPatient,
  { fromHour = REFILL_REMINDER_HOUR } = {}
) {
  const claimed = await db.query(
    `WITH due AS (
       SELECT m.id
       FROM medications m
       WHERE m.status = ANY($2::text[])
         AND m.next_refill_date IS NOT NULL
         AND EXTRACT(HOUR FROM now() AT TIME ZONE $1) >= $3
         AND m.next_refill_date BETWEEN (now() AT TIME ZONE $1)::date
                                    AND (now() AT TIME ZONE $1)::date + 1
         AND m.refill_reminded_for IS DISTINCT FROM m.next_refill_date
       FOR UPDATE OF m SKIP LOCKED
     )
     UPDATE medications m
     SET refill_reminded_for = m.next_refill_date
     FROM due
     WHERE m.id = due.id
     RETURNING m.id, m.patient_id, m.name, m.refills_remaining,
       m.next_refill_date = (now() AT TIME ZONE $1)::date AS due_today`,
    [ZONE, REMINDABLE_STATUSES, fromHour]
  );

  let sent = 0;
  let failed = 0;
  for (const medication of claimed.rows) {
    try {
      const result = await send({
        patientId: medication.patient_id,
        type: 'medication',
        subType: 'refill',
        ...refillReminderMessage(medication),
        data: { action: 'view_medication', medicationId: medication.id },
      });
      if (result && result.delivered) sent += 1;
    } catch (error) {
      failed += 1;
      console.error(`Refill reminder for medication ${medication.id} failed:`, error.message);
      await db.query(
        'UPDATE medications SET refill_reminded_for = NULL WHERE id = $1',
        [medication.id]
      ).catch(() => {});
    }
  }
  return { claimed: claimed.rows.length, sent, failed };
}

let intervalId = null;
let running = false;

async function runOnce() {
  if (running) return null; // a slow run must not overlap the next
  running = true;
  try {
    const result = await runRefillReminders();
    if (result.claimed) {
      console.log(`💊 Refill reminders: ${result.sent}/${result.claimed} sent, ${result.failed} failed`);
    }
    return result;
  } catch (error) {
    console.error('Refill reminders job failed:', error.message);
    return null;
  } finally {
    running = false;
  }
}

function start() {
  if (intervalId) return;
  runOnce();
  intervalId = setInterval(runOnce, INTERVAL_MINUTES * 60 * 1000);
  console.log(
    `✅ Refill reminders job started (every ${INTERVAL_MINUTES} minutes, `
    + `from ${String(REFILL_REMINDER_HOUR).padStart(2, '0')}:00)`
  );
}

function stop() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
}

module.exports = { start, stop, runOnce, runRefillReminders, refillReminderMessage };
