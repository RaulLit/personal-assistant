import * as chrono from "chrono-node";
import { DateTime } from "luxon";

export interface WhenInput {
  /** The user's own phrase, e.g. "tomorrow morning" or "next friday at 3pm". */
  whenText?: string;
  /** Model-supplied fallback, local "YYYY-MM-DD". */
  date?: string;
  /** Model-supplied fallback, local "HH:mm". */
  time?: string;
}

export interface WhenContext {
  now: number;
  tz: string;
}

export type WhenResult =
  | { ok: true; at: number; matchedText: string; index: number }
  | { ok: false; reason: "unparsed" | "past"; message: string };

const DEFAULT_TIME = { hour: 9, minute: 0 };
const CASUAL_TIMES: Record<string, { hour: number; minute: number }> = {
  morning: { hour: 9, minute: 0 },
  afternoon: { hour: 14, minute: 0 },
  evening: { hour: 18, minute: 0 },
  tonight: { hour: 21, minute: 0 },
  night: { hour: 21, minute: 0 },
};
/** Tolerates a few seconds of model and queue latency for "in 1 minute"-style requests. */
const PAST_GRACE_MS = 30_000;

export function tzOffsetMinutes(now: number, tz: string): number {
  return DateTime.fromMillis(now, { zone: tz }).offset;
}

export function isValidTimeZone(tz: string): boolean {
  return DateTime.local().setZone(tz).isValid;
}

/**
 * Resolves a reminder time in the user's timezone. The phrase is parsed by chrono; the model's
 * structured date/time is only a fallback for phrasing chrono can't read. Times in the past are
 * rejected rather than guessed.
 */
export function resolveWhen(input: WhenInput, ctx: WhenContext): WhenResult {
  const parsed = input.whenText ? parsePhrase(input.whenText, ctx) : null;
  let at: number | null = parsed?.at ?? null;
  if (at === null && (input.date || input.time)) {
    at = fromStructured(input.date, input.time, ctx);
  }
  if (at === null) {
    return {
      ok: false,
      reason: "unparsed",
      message: `I couldn't work out a time from "${input.whenText ?? ""}". Try e.g. "tomorrow 9am" or "in 2 hours".`,
    };
  }
  if (at < ctx.now - PAST_GRACE_MS) {
    return { ok: false, reason: "past", message: "That time has already passed. When should it be instead?" };
  }
  return { ok: true, at: Math.max(at, ctx.now), matchedText: parsed?.text ?? "", index: parsed?.index ?? -1 };
}

/** Splits "call mom tomorrow at 6pm" into a time and the remaining text ("call mom"). */
export function splitWhen(text: string, ctx: WhenContext): { when: WhenResult; what: string } {
  const when = resolveWhen({ whenText: text }, ctx);
  if (!when.ok || when.index < 0) return { when, what: text.trim() };
  const before = text.slice(0, when.index);
  const after = text.slice(when.index + when.matchedText.length);
  const what = `${before} ${after}`
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(to|that|about|at|on)\s+/i, "")
    .replace(/\s+(at|on|by)$/i, "")
    .trim();
  return { when, what };
}

function parsePhrase(text: string, ctx: WhenContext): { at: number; text: string; index: number } | null {
  const ref = { instant: new Date(ctx.now), timezone: tzOffsetMinutes(ctx.now, ctx.tz) };
  const result = chrono.parse(text, ref, { forwardDate: true })[0];
  if (!result) return null;
  const c = result.start;
  const tags = c.tags();

  if (tags.has("result/relativeDate") && c.isCertain("hour")) {
    return { at: c.date().getTime(), text: result.text, index: result.index };
  }

  let hour = c.get("hour") ?? DEFAULT_TIME.hour;
  let minute = c.get("minute") ?? 0;
  if (!c.isCertain("hour")) {
    const casual = Object.keys(CASUAL_TIMES).find(
      (k) => tags.has(`casualReference/${k}`) || new RegExp(`\\b${k}\\b`, "i").test(result.text),
    );
    ({ hour, minute } = casual ? CASUAL_TIMES[casual]! : DEFAULT_TIME);
  }

  const local = DateTime.fromObject(
    { year: c.get("year")!, month: c.get("month")!, day: c.get("day")!, hour, minute },
    { zone: ctx.tz },
  );
  if (!local.isValid) return null;
  return { at: local.toMillis(), text: result.text, index: result.index };
}

function fromStructured(date: string | undefined, time: string | undefined, ctx: WhenContext): number | null {
  const today = DateTime.fromMillis(ctx.now, { zone: ctx.tz });
  const d = date ? DateTime.fromISO(date, { zone: ctx.tz }) : today;
  if (!d.isValid) return null;
  const t = time ? /^(\d{1,2}):(\d{2})$/.exec(time) : null;
  if (time && !t) return null;
  const hour = t ? Number(t[1]) : DEFAULT_TIME.hour;
  const minute = t ? Number(t[2]) : DEFAULT_TIME.minute;
  if (hour > 23 || minute > 59) return null;
  let local = d.set({ hour, minute, second: 0, millisecond: 0 });
  if (!date && local.toMillis() < ctx.now) local = local.plus({ days: 1 });
  return local.toMillis();
}
