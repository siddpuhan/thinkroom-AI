function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format();
    return true;
  } catch {
    return false;
  }
}

function toCalendarDayUtcMs(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  const month = Number(parts.find((p) => p.type === 'month')?.value);
  const day = Number(parts.find((p) => p.type === 'day')?.value);
  return Date.UTC(year, month - 1, day);
}

export function formatTaskDeadlineLabel(deadline, deadlineTimezone, now = new Date()) {
  if (!deadline) return null;
  try {
    const d = new Date(deadline);
    if (Number.isNaN(d.getTime())) return null;

    if (!isValidTimeZone(deadlineTimezone)) {
      const formatted = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC',
        month: 'short',
        day: 'numeric',
      }).format(d);
      return `📅 ${formatted} UTC`;
    }

    const tz = deadlineTimezone.trim();
    const dayDiff = Math.round((toCalendarDayUtcMs(d, tz) - toCalendarDayUtcMs(now, tz)) / 86_400_000);
    if (dayDiff < 0) return '⚠ Overdue';
    if (dayDiff === 0) return '⏰ Today';
    if (dayDiff === 1) return '⏰ Tomorrow';
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      month: 'short',
      day: 'numeric',
    }).format(d);
    return `📅 ${formatted}`;
  } catch {
    return null;
  }
}
