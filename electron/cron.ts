// Dependency-free 5-field cron engine for scheduled Nexus jobs.
//
// Supports the classic POSIX five fields (minute hour day-of-month month
// day-of-week) plus the common macros (@hourly, @daily, @midnight,
// @weekly, @monthly, @yearly/@annually). Fields accept `*`, lists (`a,b`),
// ranges (`a-b`), steps (`*/n`, `a-b/n`), and three-letter month / weekday
// names (JAN-DEC, SUN-SAT). Day-of-week accepts 0-7 with both 0 and 7 meaning
// Sunday.
//
// Day-of-month + day-of-week semantics match Vixie cron: when BOTH fields are
// restricted the day matches if EITHER matches; when only one is restricted
// only that field decides.
//
// Evaluation defaults to local wall-clock time; an optional IANA timezone
// (e.g. "America/New_York", "UTC") may be passed to nextCronOccurrence.

export type CronSchedule = {
  expression: string;
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
};

const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

export class CronParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronParseError";
  }
}

function resolveName(raw: string, names: Record<string, number>): number | null {
  const upper = raw.trim().toUpperCase();
  if (Object.prototype.hasOwnProperty.call(names, upper)) return names[upper];
  return null;
}

function parseField(
  raw: string,
  options: { min: number; max: number; label: string; names?: Record<string, number>; wrapSeven?: boolean },
): number[] {
  const { min, max, label, names, wrapSeven } = options;
  const text = raw.trim();
  if (!text) throw new CronParseError(`Missing ${label} field.`);

  const values = new Set<number>();
  const parseAtom = (atomRaw: string, allowRange: boolean): { start: number; end: number } => {
    const atom = atomRaw.trim();
    if (!atom) throw new CronParseError(`Invalid ${label} field "${raw}".`);
    if (atom === "*") return { start: min, end: max };
    const named = names ? resolveName(atom, names) : null;
    if (named !== null) return { start: named, end: named };
    if (!/^\d+$/.test(atom)) throw new CronParseError(`Invalid ${label} value "${atom}".`);
    const value = Number(atom);
    const effectiveMax = wrapSeven && value === 7 ? 7 : max;
    if (value < min || value > effectiveMax) {
      throw new CronParseError(`${label} value ${value} is out of range (${min}-${max}).`);
    }
    if (!allowRange && value === 7 && wrapSeven) return { start: 0, end: 0 };
    return { start: value, end: value };
  };

  for (const part of text.split(",")) {
    const piece = part.trim();
    if (!piece) throw new CronParseError(`Empty list item in ${label} field "${raw}".`);
    const [baseRaw, stepRaw, ...extra] = piece.split("/");
    if (extra.length > 0) throw new CronParseError(`Invalid step syntax in ${label} field "${piece}".`);
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw.trim())) throw new CronParseError(`Invalid step "${stepRaw}" in ${label} field.`);
      step = Number(stepRaw.trim());
      if (step < 1) throw new CronParseError(`Step must be >= 1 in ${label} field.`);
    }
    let range: { start: number; end: number };
    if (baseRaw.trim() === "*") {
      range = { start: min, end: max };
    } else if (baseRaw.includes("-")) {
      const [aRaw, bRaw, ...rest] = baseRaw.split("-");
      if (rest.length > 0 || !aRaw.trim() || !bRaw.trim()) {
        throw new CronParseError(`Invalid range "${baseRaw}" in ${label} field.`);
      }
      const a = parseAtom(aRaw, true);
      const b = parseAtom(bRaw, true);
      if (a.start > b.end) throw new CronParseError(`Range start exceeds end in ${label} field "${baseRaw}".`);
      range = { start: a.start, end: b.end };
    } else {
      const single = parseAtom(baseRaw, false);
      if (stepRaw !== undefined) {
        // `a/n` means "from a through the field maximum, every n".
        range = { start: single.start, end: max };
      } else {
        range = { start: single.start, end: single.end };
      }
    }
    for (let value = range.start; value <= range.end; value += step) {
      if (wrapSeven && value === 7) values.add(0);
      else values.add(value);
    }
  }
  if (values.size === 0) throw new CronParseError(`Empty ${label} field "${raw}".`);
  return [...values].sort((a, b) => a - b);
}

export function parseCronExpression(expression: string): CronSchedule {
  if (typeof expression !== "string") throw new CronParseError("Cron expression must be a string.");
  const trimmed = expression.trim();
  if (!trimmed) throw new CronParseError("Cron expression is empty.");
  if (trimmed.length > 120) throw new CronParseError("Cron expression is too long (max 120 characters).");
  const expanded = MACROS[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new CronParseError("Cron expression must have 5 fields: minute hour day-of-month month day-of-week.");
  }
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields;
  const minutes = parseField(minuteRaw, { min: 0, max: 59, label: "minute" });
  const hours = parseField(hourRaw, { min: 0, max: 23, label: "hour" });
  const daysOfMonth = parseField(domRaw, { min: 1, max: 31, label: "day-of-month" });
  const months = parseField(monthRaw, { min: 1, max: 12, label: "month", names: MONTH_NAMES });
  const daysOfWeek = parseField(dowRaw, { min: 0, max: 7, label: "day-of-week", names: DOW_NAMES, wrapSeven: true });
  return {
    expression: fields.join(" "),
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted: domRaw.trim() !== "*",
    dowRestricted: dowRaw.trim() !== "*",
  };
}

/** Validate a cron expression without throwing. */
export function validateCron(expression: string): { valid: true; schedule: CronSchedule } | { valid: false; error: string } {
  try {
    const schedule = parseCronExpression(expression);
    return { valid: true, schedule };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** True when `tz` is a recognized IANA timezone identifier. */
export function isValidTimezone(tz: string): boolean {
  const value = String(tz || "").trim();
  if (!value) return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();
function getTzFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = tzFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    tzFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

const SHORT_WEEKDAYS: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function datePartsInTz(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
} {
  const parts = getTzFormatter(timeZone).formatToParts(date);
  const out = { year: 0, month: 0, day: 0, hour: 0, minute: 0, dayOfWeek: 0 };
  for (const part of parts) {
    if (part.type === "year") out.year = Number(part.value);
    else if (part.type === "month") out.month = Number(part.value);
    else if (part.type === "day") out.day = Number(part.value);
    else if (part.type === "hour") out.hour = Number(part.value) % 24;
    else if (part.type === "minute") out.minute = Number(part.value);
    else if (part.type === "weekday") out.dayOfWeek = SHORT_WEEKDAYS[part.value] ?? 0;
  }
  return out;
}

function matchesDayValues(schedule: CronSchedule, dom: number, dow: number): boolean {
  const domMatch = schedule.daysOfMonth.includes(dom);
  const dowMatch = schedule.daysOfWeek.includes(dow);
  if (schedule.domRestricted && schedule.dowRestricted) return domMatch || dowMatch;
  if (schedule.domRestricted) return domMatch;
  if (schedule.dowRestricted) return dowMatch;
  return true;
}

function matchesDay(schedule: CronSchedule, date: Date): boolean {
  return matchesDayValues(schedule, date.getDate(), date.getDay());
}

/** True when the given Date's minute/hour/day fields match the schedule. */
export function cronMatches(scheduleOrExpression: CronSchedule | string, date: Date, timezone?: string): boolean {
  const schedule = typeof scheduleOrExpression === "string" ? parseCronExpression(scheduleOrExpression) : scheduleOrExpression;
  const tz = timezone?.trim();
  if (tz && isValidTimezone(tz)) {
    const parts = datePartsInTz(date, tz);
    if (!schedule.minutes.includes(parts.minute)) return false;
    if (!schedule.hours.includes(parts.hour)) return false;
    if (!schedule.months.includes(parts.month)) return false;
    return matchesDayValues(schedule, parts.day, parts.dayOfWeek);
  }
  if (!schedule.minutes.includes(date.getMinutes())) return false;
  if (!schedule.hours.includes(date.getHours())) return false;
  if (!schedule.months.includes(date.getMonth() + 1)) return false;
  return matchesDay(schedule, date);
}

/**
 * Next occurrence strictly AFTER `from`, at minute precision, in local time
 * (or the given IANA timezone when provided).
 * Returns null when the schedule can never fire (e.g. Feb 30) within ~8 years
 * (covers leap-day schedules across skipped leap years).
 */
export function nextCronOccurrence(
  scheduleOrExpression: CronSchedule | string,
  from: Date,
  options?: { timezone?: string },
): Date | null {
  const schedule = typeof scheduleOrExpression === "string" ? parseCronExpression(scheduleOrExpression) : scheduleOrExpression;
  const fromMs = from.getTime();
  if (!Number.isFinite(fromMs)) throw new CronParseError("Invalid reference date.");

  const firstMinute = new Date(fromMs);
  firstMinute.setSeconds(0, 0);
  const earliest = new Date(firstMinute.getTime() + 60_000);
  const tz = options?.timezone?.trim();

  if (tz) {
    if (!isValidTimezone(tz)) throw new CronParseError(`Invalid timezone "${tz}".`);
    // Coarse-to-fine scan over UTC minutes (jumps by day/hour when non-matching
    // so sparse schedules like annual cron remain instant).
    let cursorMs = earliest.getTime();
    const limitMs = cursorMs + (366 * 8 + 2) * 86_400_000;
    while (cursorMs <= limitMs) {
      const candidate = new Date(cursorMs);
      const parts = datePartsInTz(candidate, tz);
      if (!schedule.months.includes(parts.month) || !matchesDayValues(schedule, parts.day, parts.dayOfWeek)) {
        // Advance across the rest of the local day while keeping a 60m DST
        // safety buffer near midnight so DST transitions never skip a day.
        const minsLeftInDay = Math.max(1, (23 - parts.hour) * 60 + (60 - parts.minute));
        const jumpMins = minsLeftInDay > 120 ? minsLeftInDay - 60 : Math.min(minsLeftInDay, 60);
        cursorMs += jumpMins * 60_000;
        continue;
      }
      if (!schedule.hours.includes(parts.hour)) {
        const minsLeftInHour = Math.max(1, 60 - parts.minute);
        cursorMs += minsLeftInHour * 60_000;
        continue;
      }
      if (schedule.minutes.includes(parts.minute)) {
        return candidate;
      }
      cursorMs += 60_000;
    }
    return null;
  }

  let day = new Date(earliest.getFullYear(), earliest.getMonth(), earliest.getDate(), 0, 0, 0, 0);
  const MAX_DAYS = 366 * 8 + 2;
  for (let i = 0; i < MAX_DAYS; i++) {
    if (schedule.months.includes(day.getMonth() + 1) && matchesDay(schedule, day)) {
      for (const hour of schedule.hours) {
        // Construct local wall-clock dates (handles DST transitions the same
        // way the OS does; invalid spec times simply never match).
        for (const minute of schedule.minutes) {
          const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0);
          if (candidate.getHours() !== hour || candidate.getMinutes() !== minute) continue;
          if (candidate.getTime() >= earliest.getTime()) return candidate;
        }
      }
    }
    // Calendar-day increment (NOT +24h): across DST transitions a local day
    // can be 23 or 25 hours, and a fixed-ms step would revisit the same day.
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 0, 0, 0, 0);
  }
  return null;
}

/**
 * Parse a one-shot schedule string: relative offsets (`in 15m`, `in 2h`,
 * `in 1d`, `30m`, `2h30m`, `90s`) or ISO-8601 timestamps (`2026-12-26T09:00:00Z`).
 */
export function parseOneShotSchedule(input: string, now: Date = new Date()): { runAt: string; description: string } | null {
  const raw = String(input || "").trim();
  if (!raw) return null;
  const rel = raw.replace(/^in\s+/i, "").trim();
  if (/^(?:\d+\s*[dhms]\s*)+$/i.test(rel)) {
    let totalMs = 0;
    const regex = /(\d+)\s*([dhms])/gi;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(rel)) !== null) {
      const n = Number(m[1]);
      const unit = m[2].toLowerCase();
      if (unit === "d") totalMs += n * 86_400_000;
      else if (unit === "h") totalMs += n * 3_600_000;
      else if (unit === "m") totalMs += n * 60_000;
      else if (unit === "s") totalMs += n * 1_000;
    }
    if (totalMs <= 0) return null;
    const target = new Date(now.getTime() + totalMs);
    return { runAt: target.toISOString(), description: `Once in ${rel} (${target.toISOString()})` };
  }
  // ISO-8601 timestamp check (must include a date separator `-` or `T` to avoid plain numbers).
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) {
      const target = new Date(ms);
      return { runAt: target.toISOString(), description: `Once at ${target.toISOString()}` };
    }
  }
  return null;
}

const DOW_LABELS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function pad(num: number): string {
  return String(num).padStart(2, "0");
}

function formatTimes(hours: number[], minutes: number[]): string {
  if (hours.length === 1 && minutes.length === 1) return `${pad(hours[0])}:${pad(minutes[0])}`;
  if (hours.length === 24 && minutes.length === 1) return `at :${pad(minutes[0])} every hour`;
  if (minutes.length === 1) return `at ${hours.map(pad).join(", ")}:${pad(minutes[0])}`;
  if (hours.length === 1) return `at ${hours[0]}:${minutes.map(pad).join(", ")}`;
  return `at ${hours.map(pad).join(", ")} (minutes ${minutes.map(pad).join(", ")})`;
}

/** Human-readable summary for the UI. Falls back to the raw expression. */
export function describeCron(expression: string): string {
  let schedule: CronSchedule;
  try {
    schedule = parseCronExpression(expression);
  } catch {
    return expression;
  }
  const { minutes, hours, daysOfMonth, months, daysOfWeek, domRestricted, dowRestricted } = schedule;
  const timeText = formatTimes(hours, minutes);

  // Pure interval patterns: */n in minute field with every hour.
  const minuteFull = minutes.length === 60;
  if (hours.length === 24 && !domRestricted && !dowRestricted && months.length === 12) {
    if (minuteFull) return "Every minute";
    if (minutes.length === 1) return `Every hour at :${pad(minutes[0])}`;
    const step = minutes.length > 1 ? minutes[1] - minutes[0] : 1;
    const isUniform = minutes.every((m, idx) => idx === 0 || m - minutes[idx - 1] === step);
    if (isUniform && minutes[minutes.length - 1] + step > 59) return `Every ${step} minutes`;
    return `At minutes ${minutes.map(pad).join(", ")} of every hour`;
  }

  let dayText = "";
  const monthText = months.length === 12 ? "" : `in ${months.map((m) => [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ][m - 1]).join(", ")}`;

  if (!domRestricted && !dowRestricted) {
    dayText = "Every day";
  } else if (domRestricted && !dowRestricted) {
    dayText = daysOfMonth.length === 1 ? `On day ${daysOfMonth[0]} of the month` : `On days ${daysOfMonth.join(", ")} of the month`;
  } else if (!domRestricted && dowRestricted) {
    const weekdays = [1, 2, 3, 4, 5];
    if (daysOfWeek.length === 5 && weekdays.every((d) => daysOfWeek.includes(d))) dayText = "Weekdays";
    else if (daysOfWeek.length === 7) dayText = "Every day";
    else dayText = `Every ${daysOfWeek.map((d) => DOW_LABELS[d]).join(", ")}`;
  } else {
    dayText = `On day ${daysOfMonth.join("/")} or every ${daysOfWeek.map((d) => DOW_LABELS[d]).join(", ")}`;
  }
  const monthSuffix = monthText ? ` ${monthText}` : "";
  const timeSuffix = timeText.startsWith("at ") ? timeText : `at ${timeText}`;
  return `${dayText}${monthSuffix} ${timeSuffix}`;
}
