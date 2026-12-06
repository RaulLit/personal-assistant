import { DateTime } from "luxon";

/** e.g. "Tue 9 Dec, 09:00" in the user's timezone. */
export function formatLocal(ms: number, tz: string): string {
  return DateTime.fromMillis(ms, { zone: tz }).toFormat("ccc d LLL, HH:mm");
}

/** e.g. "09:00" in the user's timezone. */
export function formatLocalTime(ms: number, tz: string): string {
  return DateTime.fromMillis(ms, { zone: tz }).toFormat("HH:mm");
}

/** Relative day label: "today", "tomorrow", or "Tue 9 Dec", plus the time. */
export function formatWhen(ms: number, tz: string, now: number): string {
  const t = DateTime.fromMillis(ms, { zone: tz });
  const today = DateTime.fromMillis(now, { zone: tz }).startOf("day");
  const days = Math.round(t.startOf("day").diff(today, "days").days);
  const time = t.toFormat("HH:mm");
  if (days === 0) return `today ${time}`;
  if (days === 1) return `tomorrow ${time}`;
  if (days > 1 && days < 7) return `${t.toFormat("cccc")} ${time}`;
  return t.year === today.year ? t.toFormat("ccc d LLL, HH:mm") : t.toFormat("ccc d LLL yyyy, HH:mm");
}
