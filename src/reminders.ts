import { DateTime } from "luxon";
import type { ActionResult, App, Turn } from "./app";
import type { InlineKeyboard } from "./telegram/client";
import { escapeHtml } from "./telegram/format";
import { formatLocalTime, formatWhen } from "./time/format";
import { describeRecurrence, nextOccurrence, validateRecurrence, type Recurrence } from "./time/recurrence";
import { logUndo, snapshot, type UndoOp } from "./undo";

export interface ReminderRow {
  id: number;
  text: string;
  kind: "reminder" | "appointment";
  /** Event time of the current instance (for plain reminders, the reminder time). */
  event_at: number;
  lead_minutes: number;
  recurrence: string | null;
  /** When the notification fires: event_at minus the lead time, or a snooze time. */
  fire_at: number;
  status: "active" | "fired" | "done" | "cancelled" | "deleted";
  schedule_id: string | null;
  /** The fire_at value last delivered, so a re-run job doesn't send it twice. */
  last_fired_occurrence: number | null;
  created_at: number;
  updated_at: number;
}

export interface FireReminderPayload {
  reminderId: number;
  /** The fire_at this job was scheduled for. */
  occurrence: number;
}

export interface NewReminder {
  text: string;
  kind?: "reminder" | "appointment";
  /** One-off event time (epoch ms). Ignored when `recurrence` is set. */
  at?: number;
  leadMinutes?: number;
  recurrence?: Recurrence;
}

export type ReminderResult =
  | { ok: true; reminder: ReminderRow; undoId: number | null; confirmation: string }
  | { ok: false; message: string };

export const DEFAULT_APPOINTMENT_LEAD_MINUTES = 30;
const MAX_LEAD_MINUTES = 7 * 24 * 60;
const MAX_TEXT = 500;
const PAST_GRACE_MS = 30_000;

export function getReminder(app: App, id: number): ReminderRow | undefined {
  return app.repo.one<ReminderRow>(`SELECT * FROM reminders WHERE id = ?`, id);
}

export function parseRule(row: ReminderRow): Recurrence | null {
  return row.recurrence ? (JSON.parse(row.recurrence) as Recurrence) : null;
}

export function localDate(ms: number, tz: string): string {
  return DateTime.fromMillis(ms, { zone: tz }).toISODate()!;
}

/** First instance for a rule whose alert is still in the future. */
function firstEvent(rule: Recurrence, leadMinutes: number, now: number, tz: string): number | null {
  return nextOccurrence(rule, now + leadMinutes * 60_000, tz);
}

export async function createReminder(app: App, turn: Turn, input: NewReminder): Promise<ReminderResult> {
  const text = input.text.trim().slice(0, MAX_TEXT);
  if (!text) return { ok: false, message: "What should I remind you about?" };
  const kind = input.kind ?? "reminder";
  const lead = input.leadMinutes ?? (kind === "appointment" ? DEFAULT_APPOINTMENT_LEAD_MINUTES : 0);
  if (!Number.isInteger(lead) || lead < 0 || lead > MAX_LEAD_MINUTES) {
    return { ok: false, message: "The alert lead time must be between 0 minutes and 7 days." };
  }

  const now = app.now();
  const tz = app.repo.settings().tz;
  let rule: Recurrence | null = null;
  let eventAt: number;
  if (input.recurrence) {
    const err = validateRecurrence(input.recurrence);
    if (err) return { ok: false, message: `I couldn't use that repeat rule (${err}).` };
    rule = { ...input.recurrence, anchor: input.recurrence.anchor ?? localDate(now, tz) };
    const first = firstEvent(rule, lead, now, tz);
    if (first === null) return { ok: false, message: "That repeat rule never happens." };
    eventAt = first;
  } else {
    if (input.at === undefined) return { ok: false, message: "When should I remind you?" };
    if (input.at < now - PAST_GRACE_MS) return { ok: false, message: "That time has already passed." };
    eventAt = Math.max(input.at, now);
  }
  const fireAt = Math.max(eventAt - lead * 60_000, now);

  const row = app.repo.one<ReminderRow>(
    `INSERT INTO reminders (text, kind, event_at, lead_minutes, recurrence, fire_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?) RETURNING *`,
    text,
    kind,
    eventAt,
    lead,
    rule ? JSON.stringify(rule) : null,
    fireAt,
    now,
    now,
  )!;
  try {
    row.schedule_id = await arm(app, row);
  } catch (err) {
    app.repo.run(`DELETE FROM reminders WHERE id = ?`, row.id);
    throw err;
  }

  const confirmation = `${kind === "appointment" ? "Appointment saved" : "Reminder set"}: ${describeReminder(row, tz, now)}`;
  const undoId = logUndo(app.repo, turn.updateId, `${kind} "${text}"`, [{ table: "reminders", id: row.id, before: null }]);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, reminder: row, undoId, confirmation };
}

/** Schedules the reminder's current fire_at and stores the schedule ID. */
async function arm(app: App, row: ReminderRow): Promise<string> {
  const id = await app.schedule(new Date(row.fire_at), "fireReminder", {
    reminderId: row.id,
    occurrence: row.fire_at,
  } satisfies FireReminderPayload);
  app.repo.run(`UPDATE reminders SET schedule_id = ? WHERE id = ?`, id, row.id);
  return id;
}

async function disarm(app: App, row: ReminderRow): Promise<void> {
  if (row.schedule_id) await app.cancelSchedule(row.schedule_id);
}

/** Makes the stored schedule match the row: cancel what's there, re-arm if still active. */
export async function rearmReminder(app: App, id: number): Promise<void> {
  const row = getReminder(app, id);
  if (!row) return;
  await disarm(app, row);
  if (row.status === "active") await arm(app, row);
  else app.repo.run(`UPDATE reminders SET schedule_id = NULL WHERE id = ?`, id);
}

/** Runs from the scheduler. Never calls a model. */
export async function fireReminder(app: App, payload: FireReminderPayload): Promise<void> {
  const row = getReminder(app, payload.reminderId);
  if (!row || row.status !== "active" || row.fire_at !== payload.occurrence) return;
  if (row.last_fired_occurrence === payload.occurrence) return;

  const settings = app.repo.settings();
  const now = app.now();
  if (settings.chatId !== null) {
    await app.tg.sendMessage(settings.chatId, reminderMessage(row, settings.tz), { buttons: reminderButtons(row.id) });
  }

  const rule = parseRule(row);
  if (!rule) {
    app.repo.run(
      `UPDATE reminders SET status = 'fired', last_fired_occurrence = ?, schedule_id = NULL, updated_at = ? WHERE id = ?`,
      payload.occurrence,
      now,
      row.id,
    );
    return;
  }

  const lead = row.lead_minutes * 60_000;
  const nextEvent = nextOccurrence(rule, Math.max(row.event_at, now + lead), settings.tz);
  if (nextEvent === null) {
    app.repo.run(
      `UPDATE reminders SET status = 'done', last_fired_occurrence = ?, schedule_id = NULL, updated_at = ? WHERE id = ?`,
      payload.occurrence,
      now,
      row.id,
    );
    return;
  }
  const next: ReminderRow = { ...row, event_at: nextEvent, fire_at: nextEvent - lead };
  const scheduleId = await app.schedule(new Date(next.fire_at), "fireReminder", {
    reminderId: row.id,
    occurrence: next.fire_at,
  } satisfies FireReminderPayload);
  app.repo.run(
    `UPDATE reminders SET event_at = ?, fire_at = ?, schedule_id = ?, last_fired_occurrence = ?, updated_at = ? WHERE id = ?`,
    next.event_at,
    next.fire_at,
    scheduleId,
    payload.occurrence,
    now,
    row.id,
  );
}

export function reminderButtons(id: number): InlineKeyboard {
  return [
    [
      { text: "Done", data: `done:${id}` },
      { text: "Snooze 10m", data: `snz:${id}:10` },
      { text: "Snooze 1h", data: `snz:${id}:60` },
    ],
  ];
}

export function reminderMessage(row: ReminderRow, tz: string): string {
  const rule = parseRule(row);
  const snoozed = row.fire_at !== row.event_at - row.lead_minutes * 60_000;
  let text =
    row.kind === "appointment"
      ? `📅 <b>${escapeHtml(row.text)}</b> at ${formatLocalTime(row.event_at, tz)}`
      : `⏰ <b>${escapeHtml(row.text)}</b>`;
  if (row.kind === "appointment" && row.event_at > row.fire_at) {
    const mins = Math.round((row.event_at - row.fire_at) / 60_000);
    text += ` (in ${mins >= 120 ? `${Math.round(mins / 60)} h` : `${mins} min`})`;
  }
  if (snoozed && row.kind !== "appointment") text += " (snoozed)";
  if (rule) text += `\n<i>${describeRecurrence(rule)}</i>`;
  return text;
}

/** One line for lists and confirmations, e.g. "#4 Call mom: tomorrow 09:00 (every weekday at 09:00)". */
export function describeReminder(row: ReminderRow, tz: string, now: number): string {
  const rule = parseRule(row);
  const shown = row.kind === "appointment" ? row.event_at : row.fire_at;
  let s = `#${row.id} ${row.text}: ${formatWhen(shown, tz, now)}`;
  if (row.kind === "appointment" && row.lead_minutes > 0) s += `, alert ${row.lead_minutes} min before`;
  if (rule) s += ` (${describeRecurrence(rule)})`;
  return s;
}

export function listReminders(app: App, limit = 20): ReminderRow[] {
  return app.repo.all<ReminderRow>(
    `SELECT * FROM reminders WHERE status = 'active' ORDER BY fire_at ASC LIMIT ?`,
    limit,
  );
}

export async function snoozeReminder(app: App, turn: Turn, id: number, minutes: number): Promise<ReminderResult> {
  const row = getReminder(app, id);
  if (!row || row.status === "deleted" || row.status === "cancelled") return { ok: false, message: "That reminder no longer exists." };
  const now = app.now();
  const tz = app.repo.settings().tz;
  const fireAt = now + minutes * 60_000;

  if (row.recurrence) {
    return createReminder(app, turn, { text: row.text, at: fireAt });
  }

  const before = snapshot(app.repo, "reminders", id);
  await disarm(app, row);
  app.repo.run(`UPDATE reminders SET status = 'active', fire_at = ?, updated_at = ? WHERE id = ?`, fireAt, now, id);
  const updated = getReminder(app, id)!;
  updated.schedule_id = await arm(app, updated);
  const confirmation = `Snoozed until ${formatLocalTime(fireAt, tz)}: ${row.text}`;
  const undoId = logUndo(app.repo, turn.updateId, `snooze "${row.text}"`, [{ table: "reminders", id, before }]);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, reminder: updated, undoId, confirmation };
}

export async function completeReminder(app: App, turn: Turn, id: number): Promise<ReminderResult> {
  const row = getReminder(app, id);
  if (!row || row.status === "deleted" || row.status === "cancelled") return { ok: false, message: "That reminder no longer exists." };
  if (row.recurrence) {
    return { ok: true, reminder: row, undoId: null, confirmation: `Done for now. Next: ${formatWhen(row.event_at, app.repo.settings().tz, app.now())}` };
  }
  if (row.status === "done") return { ok: true, reminder: row, undoId: null, confirmation: "Already done." };
  const before = snapshot(app.repo, "reminders", id);
  await disarm(app, row);
  app.repo.run(`UPDATE reminders SET status = 'done', schedule_id = NULL, updated_at = ? WHERE id = ?`, app.now(), id);
  const confirmation = `Done: ${row.text}`;
  const undoId = logUndo(app.repo, turn.updateId, `done "${row.text}"`, [{ table: "reminders", id, before }]);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, reminder: getReminder(app, id)!, undoId, confirmation };
}

export async function cancelReminder(app: App, turn: Turn, id: number): Promise<ReminderResult> {
  const result = await cancelReminders(app, turn, [id]);
  return result.ok ? { ...result, reminder: getReminder(app, id)! } : result;
}

export async function cancelReminders(app: App, turn: Turn, ids: number[]): Promise<ActionResult> {
  const rows = ids
    .map((id) => getReminder(app, id))
    .filter((r): r is ReminderRow => !!r && r.status !== "deleted" && r.status !== "cancelled");
  if (!rows.length) return { ok: false, message: ids.length === 1 ? `No reminder #${ids[0]}.` : "No matching reminders." };
  const ops: UndoOp[] = rows.map((r) => ({ table: "reminders", id: r.id, before: snapshot(app.repo, "reminders", r.id) }));
  for (const row of rows) {
    await disarm(app, row);
    app.repo.run(`UPDATE reminders SET status = 'cancelled', schedule_id = NULL, updated_at = ? WHERE id = ?`, app.now(), row.id);
  }
  const confirmation = `Cancelled: ${rows.map((r) => r.text).join(", ")}`;
  const label = rows.length === 1 ? `cancel "${rows[0]!.text}"` : `cancel ${rows.length} reminders`;
  const undoId = logUndo(app.repo, turn.updateId, label, ops);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, confirmation, undoId };
}

export interface ReminderChanges {
  text?: string;
  at?: number;
  leadMinutes?: number;
  recurrence?: Recurrence | null;
}

export async function updateReminder(app: App, turn: Turn, id: number, changes: ReminderChanges): Promise<ReminderResult> {
  const row = getReminder(app, id);
  if (!row || (row.status !== "active" && row.status !== "fired")) return { ok: false, message: `No active reminder #${id}.` };
  const now = app.now();
  const tz = app.repo.settings().tz;
  const text = changes.text?.trim().slice(0, MAX_TEXT) || row.text;
  const lead = changes.leadMinutes ?? row.lead_minutes;
  if (!Number.isInteger(lead) || lead < 0 || lead > MAX_LEAD_MINUTES) return { ok: false, message: "Bad lead time." };

  let rule = changes.recurrence === undefined ? parseRule(row) : changes.recurrence;
  let eventAt: number;
  if (changes.at !== undefined && changes.recurrence === undefined) rule = null;
  if (rule) {
    const err = validateRecurrence(rule);
    if (err) return { ok: false, message: `I couldn't use that repeat rule (${err}).` };
    rule = { ...rule, anchor: rule.anchor ?? localDate(now, tz) };
    const first = firstEvent(rule, lead, now, tz);
    if (first === null) return { ok: false, message: "That repeat rule never happens." };
    eventAt = first;
  } else {
    eventAt = changes.at ?? row.event_at;
    if (eventAt < now - PAST_GRACE_MS) return { ok: false, message: "That time has already passed." };
  }
  const fireAt = Math.max(eventAt - lead * 60_000, now);

  const before = snapshot(app.repo, "reminders", id);
  await disarm(app, row);
  app.repo.run(
    `UPDATE reminders SET text = ?, event_at = ?, lead_minutes = ?, recurrence = ?, fire_at = ?, status = 'active',
       schedule_id = NULL, updated_at = ? WHERE id = ?`,
    text,
    eventAt,
    lead,
    rule ? JSON.stringify(rule) : null,
    fireAt,
    now,
    id,
  );
  const updated = getReminder(app, id)!;
  updated.schedule_id = await arm(app, updated);
  const confirmation = `Updated: ${describeReminder(updated, tz, now)}`;
  const undoId = logUndo(app.repo, turn.updateId, `edit "${row.text}"`, [{ table: "reminders", id, before }]);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, reminder: updated, undoId, confirmation };
}

/**
 * Re-arms every active reminder. With `recomputeRecurring` (after a timezone change), recurring
 * reminders get their next instance recomputed in the new timezone; one-offs keep their instant.
 */
export async function rescheduleAll(app: App, opts: { recomputeRecurring: boolean }): Promise<number> {
  const now = app.now();
  const tz = app.repo.settings().tz;
  let count = 0;
  for (const row of app.repo.all<ReminderRow>(`SELECT * FROM reminders WHERE status = 'active'`)) {
    const rule = parseRule(row);
    if (rule && opts.recomputeRecurring) {
      const nextEvent = firstEvent(rule, row.lead_minutes, now, tz);
      if (nextEvent === null) continue;
      await disarm(app, row);
      const fireAt = nextEvent - row.lead_minutes * 60_000;
      app.repo.run(`UPDATE reminders SET event_at = ?, fire_at = ?, updated_at = ? WHERE id = ?`, nextEvent, fireAt, now, row.id);
      await arm(app, { ...row, event_at: nextEvent, fire_at: fireAt });
    } else {
      await arm(app, row);
    }
    count++;
  }
  return count;
}
