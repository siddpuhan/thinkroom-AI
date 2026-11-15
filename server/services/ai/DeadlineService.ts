export interface DeadlineCandidate {
  iso: string;
  precision: "date" | "datetime";
  timezone: string;
  source_text: string;
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}

function normalizedOffset(value: string): string | null {
  if (value.endsWith("Z")) return "+00:00";
  return value.match(/([+-]\d{2}:\d{2})$/)?.[1] || null;
}

function timezoneOffsetAt(date: Date, timezone: string): string | null {
  const part = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    timeZoneName: "longOffset",
    hour: "2-digit"
  }).formatToParts(date).find(item => item.type === "timeZoneName")?.value;
  if (!part) return null;
  if (part === "GMT") return "+00:00";
  const match = part.match(/^GMT([+-])(\d{2}):(\d{2})$/);
  return match ? `${match[1]}${match[2]}:${match[3]}` : null;
}

export class DeadlineService {
  static normalizeRelativeDateOnly(sourceText: string, observedAt: Date, timezone: string): DeadlineCandidate | null {
    if (!isValidTimezone(timezone) || Number.isNaN(observedAt.getTime())) return null;
    const weekdayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const match = sourceText.trim().toLowerCase().match(/^(?:by\s+|on\s+)?(?:(this|next)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/);
    if (!match) return null;

    const observedParts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(observedAt).map(part => [part.type, part.value]));
    const observedWeekday = weekdayNames.indexOf(observedParts.weekday.toLowerCase());
    const targetWeekday = weekdayNames.indexOf(match[2]);
    let dayDelta = (targetWeekday - observedWeekday + 7) % 7;
    if (match[1] === "next") dayDelta = dayDelta === 0 ? 7 : dayDelta + 7;

    const targetDate = new Date(Date.UTC(
      Number(observedParts.year),
      Number(observedParts.month) - 1,
      Number(observedParts.day) + dayDelta,
      12
    ));
    const targetParts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(targetDate).map(part => [part.type, part.value]));
    const localDate = `${targetParts.year}-${targetParts.month}-${targetParts.day}`;
    const offset = timezoneOffsetAt(targetDate, timezone);
    if (!offset) return null;
    return {
      iso: `${localDate}T23:59:59${offset}`,
      precision: "date",
      timezone,
      source_text: sourceText
    };
  }

  static validate(candidate: DeadlineCandidate): string | null {
    if (!isValidTimezone(candidate.timezone)) return `Invalid IANA timezone: ${candidate.timezone}`;
    const instant = new Date(candidate.iso);
    if (Number.isNaN(instant.getTime())) return "Invalid ISO deadline";
    const suppliedOffset = normalizedOffset(candidate.iso);
    const expectedOffset = timezoneOffsetAt(instant, candidate.timezone);
    if (!suppliedOffset || !expectedOffset || suppliedOffset !== expectedOffset) {
      return `Deadline offset ${suppliedOffset || "missing"} does not match ${candidate.timezone} (${expectedOffset || "unknown"})`;
    }
    if (candidate.precision === "date") {
      const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
        timeZone: candidate.timezone,
        hourCycle: "h23",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit"
      }).formatToParts(instant).map(part => [part.type, part.value]));
      if (parts.hour !== "23" || parts.minute !== "59" || parts.second !== "59") {
        return "Date-only deadlines must use the local end-of-day convention and retain precision=date";
      }
    }
    return null;
  }
}
