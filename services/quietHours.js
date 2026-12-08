/**
 * Quiet hours: while they last, notifications still land in the inbox but
 * no push is sent, so the phone stays silent.
 *
 * Medication dose reminders always push: a dose due at 23:00 is the reason
 * the reminder exists. Anything sent with `urgent: true` pushes too.
 *
 * Times are the patient's wall clock. The app serves South Africa, so it is
 * Africa/Johannesburg (QUIET_HOURS_TIMEZONE to change it).
 */
const DEFAULT_TIMEZONE = 'Africa/Johannesburg';

/** 'HH:MM' or 'HH:MM:SS' to minutes after midnight, or null. */
function toMinutes(value) {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(value || ''));
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/** Minutes after midnight on the wall clock of `timeZone` at `now`. */
function wallClockMinutes(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour').value);
  const minute = Number(parts.find((p) => p.type === 'minute').value);
  return hour * 60 + minute;
}

/** Whether `minutes` falls in [start, end), which may run past midnight. */
function inWindow(minutes, start, end) {
  if (start === end) return false;
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

/**
 * Whether a push should be held back now.
 * @param {object} prefs   notification_preferences row
 * @param {object} message { type, subType, urgent }
 */
function shouldSilence(prefs, { type, subType = null, urgent = false } = {}, now = new Date()) {
  if (!prefs || !prefs.quiet_hours_enabled || urgent) return false;
  if (type === 'medication' && !subType) return false; // dose reminders

  const start = toMinutes(prefs.quiet_hours_start);
  const end = toMinutes(prefs.quiet_hours_end);
  if (start === null || end === null) return false;

  const timeZone = process.env.QUIET_HOURS_TIMEZONE || DEFAULT_TIMEZONE;
  return inWindow(wallClockMinutes(now, timeZone), start, end);
}

module.exports = { shouldSilence, toMinutes, inWindow };
