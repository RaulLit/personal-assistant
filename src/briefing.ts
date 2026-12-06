import { DateTime } from "luxon";
import type { App } from "./app";
import type { UserSettings } from "./db/repo";
import type { ReminderRow } from "./reminders";
import { escapeHtml } from "./telegram/format";
import { formatLocalTime } from "./time/format";
import { forecast, formatDay } from "./weather";

export interface BriefingPayload {
  /** The local briefing time this job was scheduled for (epoch ms). */
  slot: number;
}

/** A briefing this late is skipped instead of sent (the next one is still armed). */
const STALE_BRIEFING_MS = 6 * 60 * 60_000;
const UPCOMING_DATE_DAYS = 7;

export function nextBriefingSlot(time: string, tz: string, after: number): number {
  const [hour, minute] = time.split(":").map(Number) as [number, number];
  const base = DateTime.fromMillis(after, { zone: tz });
  let slot = base.set({ hour, minute, second: 0, millisecond: 0 });
  if (slot.toMillis() <= after) slot = base.plus({ days: 1 }).set({ hour, minute, second: 0, millisecond: 0 });
  return slot.toMillis();
}

/** Cancels any armed briefing and schedules the next one if the briefing is on. Returns the slot or null. */
export async function armBriefing(app: App): Promise<number | null> {
  const s = app.repo.settings();
  if (s.briefingScheduleId) {
    await app.cancelSchedule(s.briefingScheduleId);
    app.repo.deleteSetting("briefing_schedule_id");
  }
  if (!s.briefingEnabled || !s.onboarded || s.chatId === null) return null;
  const slot = nextBriefingSlot(s.briefingTime, s.tz, app.now());
  const id = await app.schedule(new Date(slot), "sendBriefing", { slot } satisfies BriefingPayload);
  app.repo.setSetting("briefing_schedule_id", id);
  return slot;
}

/** Runs from the scheduler. Deterministic: never calls a model. */
export async function sendBriefing(app: App, payload: BriefingPayload): Promise<void> {
  if (app.repo.getSetting("briefing_last_slot") === String(payload.slot)) return;
  const s = app.repo.settings();
  const now = app.now();
  if (s.briefingEnabled && s.chatId !== null && now - payload.slot < STALE_BRIEFING_MS) {
    await app.tg.sendMessage(s.chatId, await composeBriefing(app, s));
  }

  let nextId: string | null = null;
  if (s.briefingEnabled && s.chatId !== null) {
    const next = nextBriefingSlot(s.briefingTime, s.tz, Math.max(now, payload.slot));
    nextId = await app.schedule(new Date(next), "sendBriefing", { slot: next } satisfies BriefingPayload);
  }
  app.repo.tx(() => {
    app.repo.setSetting("briefing_last_slot", payload.slot);
    if (nextId) app.repo.setSetting("briefing_schedule_id", nextId);
    else app.repo.deleteSetting("briefing_schedule_id");
  });
}

export async function composeBriefing(app: App, s: UserSettings = app.repo.settings()): Promise<string> {
  const now = app.now();
  const local = DateTime.fromMillis(now, { zone: s.tz });
  const dayStart = local.startOf("day").toMillis();
  const dayEnd = local.endOf("day").toMillis();
  const today = local.toISODate()!;
  const out: string[] = [`<b>Good ${partOfDay(local.hour)}!</b> It's ${local.toFormat("cccc d LLLL")}.`];

  if (s.lat !== null && s.lon !== null) {
    try {
      const f = await forecast(s.lat, s.lon, s.tz);
      if (f.today) out.push(`🌤 ${escapeHtml(formatDay(s.city ?? "Today", f.today))}`);
    } catch (err) {
      console.warn(JSON.stringify({ event: "briefing_weather_failed", error: String(err) }));
    }
  }

  const schedule = app.repo.all<ReminderRow>(
    `SELECT * FROM reminders WHERE status = 'active'
       AND CASE WHEN kind = 'appointment' THEN event_at ELSE fire_at END BETWEEN ? AND ?
     ORDER BY CASE WHEN kind = 'appointment' THEN event_at ELSE fire_at END`,
    dayStart,
    dayEnd,
  );
  if (schedule.length) {
    out.push("", "<b>Today</b>");
    for (const r of schedule) {
      const at = r.kind === "appointment" ? r.event_at : r.fire_at;
      out.push(`${r.kind === "appointment" ? "📅" : "⏰"} ${formatLocalTime(at, s.tz)} ${escapeHtml(r.text)}`);
    }
  }

  const tasks = app.repo.all<{ text: string; due_date: string; list: string }>(
    `SELECT text, due_date, list FROM tasks WHERE status = 'open' AND due_date IS NOT NULL AND due_date <= ?
     ORDER BY due_date, id LIMIT 10`,
    today,
  );
  const openCount = app.repo.one<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'open'`)?.n ?? 0;
  if (tasks.length) {
    out.push("", "<b>Tasks due</b>");
    for (const t of tasks) out.push(`• ${escapeHtml(t.text)}${t.due_date < today ? " <i>(overdue)</i>" : ""}`);
  }
  const otherOpen = openCount - tasks.length;
  if (otherOpen > 0) out.push(`${tasks.length ? "" : "\n"}${otherOpen} other open task${otherOpen === 1 ? "" : "s"}. /tasks to see them.`);

  const dates = upcomingDates(app, local);
  if (dates.length) {
    out.push("", "<b>Coming up</b>");
    for (const d of dates) out.push(d);
  }

  if (!schedule.length && !tasks.length && !dates.length) out.push("", "Nothing scheduled today.");
  return out.join("\n");
}

function partOfDay(hour: number): string {
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  return "evening";
}

function upcomingDates(app: App, local: DateTime): string[] {
  const days: { md: string; label: string; year: number }[] = [];
  for (let i = 0; i < UPCOMING_DATE_DAYS; i++) {
    const d = local.plus({ days: i });
    const label = i === 0 ? "Today" : i === 1 ? "Tomorrow" : d.toFormat("ccc d LLL");
    days.push({ md: d.toFormat("MM-dd"), label, year: d.year });
    if (d.month === 2 && d.day === 28 && !d.isInLeapYear) days.push({ md: "02-29", label, year: d.year });
  }
  const rows = app.repo.all<{ subject: string; date_md: string; date_year: number | null }>(
    `SELECT subject, date_md, date_year FROM memories
     WHERE status = 'active' AND date_md IN (${days.map(() => "?").join(", ")})`,
    ...days.map((d) => d.md),
  );
  const out: string[] = [];
  for (const day of days) {
    for (const r of rows.filter((x) => x.date_md === day.md)) {
      const years = r.date_year ? day.year - r.date_year : null;
      out.push(`🎉 ${day.label}: ${escapeHtml(r.subject)}${years && years > 0 ? ` (${years} years)` : ""}`);
    }
  }
  return out;
}
