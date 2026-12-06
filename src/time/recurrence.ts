import { DateTime } from "luxon";

/** ISO weekday: 1 = Monday ... 7 = Sunday. */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface Recurrence {
  freq: "daily" | "weekly" | "monthly" | "yearly";
  /** Every N days/weeks/months/years. */
  interval: number;
  /** Weekly: which days. Defaults to the anchor's weekday. */
  weekdays?: Weekday[];
  /** Monthly and yearly: day of month, or "last". Days past a month's end clamp to its last day. */
  monthDay?: number | "last";
  /** Yearly: 1-12. */
  month?: number;
  /** Local wall-clock time, "HH:mm". */
  time: string;
  /** Local "YYYY-MM-DD" the series counts intervals from. */
  anchor?: string;
}

export const WEEKDAY_NAMES = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type WeekdayName = (typeof WEEKDAY_NAMES)[number];

export function weekdayFromName(name: string): Weekday | null {
  const i = WEEKDAY_NAMES.indexOf(name.slice(0, 3).toLowerCase() as WeekdayName);
  return i === -1 ? null : ((i + 1) as Weekday);
}

export function validateRecurrence(rule: Recurrence): string | null {
  if (!Number.isInteger(rule.interval) || rule.interval < 1 || rule.interval > 366) return "interval must be 1-366";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.time)) return "time must be HH:mm";
  if (rule.weekdays && (rule.weekdays.length === 0 || rule.weekdays.some((d) => d < 1 || d > 7))) return "bad weekdays";
  if (typeof rule.monthDay === "number" && (rule.monthDay < 1 || rule.monthDay > 31)) return "monthDay must be 1-31";
  if (rule.freq === "yearly" && (!rule.month || rule.month < 1 || rule.month > 12)) return "yearly needs a month";
  if (rule.anchor && !DateTime.fromISO(rule.anchor).isValid) return "bad anchor date";
  return null;
}

/** The first occurrence strictly after `afterUtc`, computed in `tz` so it follows DST. */
export function nextOccurrence(rule: Recurrence, afterUtc: number, tz: string): number | null {
  const [hour, minute] = rule.time.split(":").map(Number) as [number, number];
  const startLocal = DateTime.fromMillis(afterUtc, { zone: tz }).startOf("day");
  const anchor = rule.anchor ? DateTime.fromISO(rule.anchor, { zone: tz }).startOf("day") : startLocal;
  const at = (d: DateTime) => d.set({ hour, minute, second: 0, millisecond: 0 }).toMillis();

  switch (rule.freq) {
    case "daily": {
      for (let i = 0; i <= 366 * rule.interval + 1; i++) {
        const day = startLocal.plus({ days: i });
        const offset = Math.round(day.diff(anchor, "days").days);
        if (mod(offset, rule.interval) !== 0) continue;
        const t = at(day);
        if (t > afterUtc) return t;
      }
      return null;
    }
    case "weekly": {
      const days = rule.weekdays?.length ? rule.weekdays : [anchor.weekday as Weekday];
      const anchorWeek = anchor.startOf("week");
      for (let i = 0; i <= 7 * rule.interval + 7; i++) {
        const day = startLocal.plus({ days: i });
        if (!days.includes(day.weekday as Weekday)) continue;
        const weeks = Math.round(day.startOf("week").diff(anchorWeek, "weeks").weeks);
        if (mod(weeks, rule.interval) !== 0) continue;
        const t = at(day);
        if (t > afterUtc) return t;
      }
      return null;
    }
    case "monthly": {
      const monthDay = rule.monthDay ?? anchor.day;
      const anchorMonth = anchor.startOf("month");
      for (let i = 0; i <= 12 * rule.interval + 1; i++) {
        const month = startLocal.startOf("month").plus({ months: i });
        const months = Math.round(month.diff(anchorMonth, "months").months);
        if (mod(months, rule.interval) !== 0) continue;
        const t = at(clampDay(month, monthDay));
        if (t > afterUtc) return t;
      }
      return null;
    }
    case "yearly": {
      const monthDay = rule.monthDay ?? anchor.day;
      for (let i = 0; i <= rule.interval + 1; i++) {
        const year = startLocal.year + i;
        if (mod(year - anchor.year, rule.interval) !== 0) continue;
        const month = DateTime.fromObject({ year, month: rule.month ?? anchor.month, day: 1 }, { zone: tz });
        const t = at(clampDay(month, monthDay));
        if (t > afterUtc) return t;
      }
      return null;
    }
  }
}

function clampDay(monthStart: DateTime, monthDay: number | "last"): DateTime {
  const last = monthStart.daysInMonth!;
  return monthStart.set({ day: monthDay === "last" ? last : Math.min(monthDay, last) });
}

function mod(a: number, n: number): number {
  return ((a % n) + n) % n;
}

const DAY_NAME = "(mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs?|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)";
const DAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function describeRecurrence(rule: Recurrence): string {
  const every = (unit: string) => (rule.interval === 1 ? `every ${unit}` : `every ${rule.interval} ${unit}s`);
  const ordinal = (d: number | "last") => (d === "last" ? "last day" : `${d}${suffix(d)}`);
  switch (rule.freq) {
    case "daily":
      return `${every("day")} at ${rule.time}`;
    case "weekly": {
      const days = [...(rule.weekdays ?? [])].sort();
      const label =
        days.join() === "1,2,3,4,5" && rule.interval === 1
          ? "every weekday"
          : days.join() === "6,7" && rule.interval === 1
            ? "every weekend day"
            : `${every("week")}${days.length ? ` on ${days.map((d) => DAY_LABELS[d - 1]).join(", ")}` : ""}`;
      return `${label} at ${rule.time}`;
    }
    case "monthly":
      return `${every("month")}${rule.monthDay ? ` on the ${ordinal(rule.monthDay)}` : ""} at ${rule.time}`;
    case "yearly": {
      const day = rule.monthDay === "last" ? "last day of" : String(rule.monthDay ?? "");
      return `${every("year")} on ${day} ${MONTH_LABELS[(rule.month ?? 1) - 1]} at ${rule.time}`.replace(/\s+/g, " ");
    }
  }
}

function suffix(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return "th";
  return ["th", "st", "nd", "rd"][n % 10] ?? "th";
}

/**
 * Parses simple recurring phrases for the /remind command, e.g. "every weekday at 9am",
 * "daily 7:30", "every mon, thu at 18:00", "every month on the last day at 10am",
 * "every year on 5 mar". Returns the rule and the remaining text, or null.
 */
export function parseRecurrencePhrase(
  text: string,
  anchorDate: string,
): { rule: Recurrence; rest: string } | null {
  const m = /\b(every|each|daily|weekly|monthly|yearly|annually)\b/i.exec(text);
  if (!m) return null;
  const tail = text.slice(m.index);
  const tm = findTime(tail);
  const time = tm?.time ?? "09:00";

  const lower = tail.toLowerCase();
  let rule: Recurrence | null = null;
  const intervalMatch = /every\s+(\d+)\s+(day|week|month|year)s?/i.exec(lower);
  const interval = intervalMatch ? Number(intervalMatch[1]) : 1;

  if (/\bweekdays?\b/.test(lower) && !/weekends?/.test(lower)) {
    rule = { freq: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5], time };
  } else if (/\bweekends?\b/.test(lower)) {
    rule = { freq: "weekly", interval: 1, weekdays: [6, 7], time };
  } else if (/\b(daily|every\s+(\d+\s+)?days?|each\s+day)\b/.test(lower)) {
    rule = { freq: "daily", interval, time };
  } else if (/\b(monthly|every\s+(\d+\s+)?months?)\b/.test(lower)) {
    const dm = /\b(last)\s+day\b|\b(\d{1,2})(?:st|nd|rd|th)\b/.exec(lower);
    const monthDay: number | "last" | undefined = dm ? (dm[1] ? "last" : Number(dm[2])) : undefined;
    rule = { freq: "monthly", interval, monthDay, time };
  } else if (/\b(yearly|annually|every\s+(\d+\s+)?years?)\b/.test(lower)) {
    const md = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b/.exec(
      lower,
    );
    if (!md) return null;
    const monthName = (md[2] ?? md[3])!;
    const day = Number(md[1] ?? md[4]);
    rule = { freq: "yearly", interval, month: MONTH_LABELS.findIndex((x) => x.toLowerCase() === monthName) + 1, monthDay: day, time };
  } else {
    const days = [...lower.matchAll(new RegExp(`\\b${DAY_NAME}\\b`, "g"))]
      .map((d) => weekdayFromName(d[1]!))
      .filter((d): d is Weekday => d !== null);
    if (days.length > 0 || /\b(weekly|every\s+(\d+\s+)?weeks?)\b/.test(lower)) {
      rule = { freq: "weekly", interval, weekdays: days.length ? [...new Set(days)] : undefined, time };
    }
  }
  if (!rule) return null;
  rule.anchor = anchorDate;
  if (validateRecurrence(rule)) return null;

  let consumed = tail;
  if (tm) consumed = consumed.replace(tm.raw, " ");
  consumed = consumed
    .replace(/\b(every|each)\s+(\d+\s+)?(day|week|month|year|weekday|weekend)s?\b/gi, " ")
    .replace(/\b(daily|weekly|monthly|yearly|annually)\b/gi, " ")
    .replace(/\b(on\s+)?(the\s+)?(last\s+day|\d{1,2}(st|nd|rd|th))(\s+of\s+the\s+month)?\b/gi, " ")
    .replace(new RegExp(`\\b(on\\s+)?(${DAY_NAME}\\b(\\s*(,|and)\\s*)?)+`, "gi"), " ")
    .replace(/\b(on\s+)?(\d{1,2}\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(\s+\d{1,2}(st|nd|rd|th)?)?\b/gi, " ")
    .replace(/\b(every|each)\b/gi, " ");
  const rest = `${text.slice(0, m.index)} ${consumed}`
    .replace(/\b(at|on|every)\b\s*$/i, "")
    .replace(/^\s*(to|that)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(to|that)\s+/i, "");
  return { rule, rest };
}

/** A bare number only counts as a time with am/pm, minutes, or a leading "at". */
function findTime(text: string): { time: string; raw: string } | null {
  const named = /(?:\bat\s+)?\b(noon|midnight)\b/i.exec(text);
  if (named) return { time: named[1]!.toLowerCase() === "noon" ? "12:00" : "00:00", raw: named[0] };
  const re = /(?:\bat\s+)?\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?![\d:]|\s*(?:st|nd|rd|th)\b)/gi;
  for (const m of text.matchAll(re)) {
    const hasAt = /^at\s/i.test(m[0]);
    if (!m[2] && !m[3] && !hasAt) continue;
    let h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    const ampm = m[3]?.toLowerCase();
    if (ampm === "pm" && h < 12) h += 12;
    if (ampm === "am" && h === 12) h = 0;
    if (h > 23 || min > 59) continue;
    return { time: `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`, raw: m[0] };
  }
  return null;
}
