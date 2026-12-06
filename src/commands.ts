import { DateTime } from "luxon";
import { budgetState, usageToday } from "./agent/budget";
import type { ActionResult, App, Turn } from "./app";
import { composeBriefing } from "./briefing";
import { listMemories, formatMemory } from "./memory";
import { formatNote, recentNotes, saveNote, searchNotes } from "./notes";
import { askBriefingTime, askCity, startOnboarding } from "./onboarding";
import { describeSettings, setBriefingEnabled, setBriefingTime, setCity, setTimezone } from "./profile";
import { createReminder, describeReminder, listReminders, localDate } from "./reminders";
import { addTasks, completeTasks, findOpenTasks, formatTask, listTasks, normalizeList, taskLists, type NewTask } from "./tasks";
import type { InlineKeyboard } from "./telegram/client";
import { escapeHtml } from "./telegram/format";
import type { InboundEvent } from "./telegram/types";
import { formatLocalTime } from "./time/format";
import { splitWhen } from "./time/parse";
import { parseRecurrencePhrase } from "./time/recurrence";
import { undoButton } from "./undo";

const LIST_BUTTONS = 10;

export const HELP_TEXT = `Just message me naturally, for example:
• remind me to call mom tomorrow at 6pm
• dentist appointment friday 3pm, remind me an hour before
• add milk, eggs and bread to shopping
• what's on my to-do list?
• my sister's birthday is 14 June

<b>Commands</b> (these work even when the daily AI allowance runs out):
/remind tomorrow 9am call mom
/remind every weekday 9:30 standup
/reminders: upcoming reminders
/todo buy milk, or /todo shopping: eggs, bread
/tasks or /tasks shopping: open tasks
/done 3, or /done milk: complete a task
/note text: save a note
/notes, or /notes wifi: recent notes or search
/memory: what I remember about you
/briefing: today's briefing now
/settings: city, timezone, briefing
/usage: today's AI usage
/export: download all your data`;

export async function handleCommand(app: App, event: InboundEvent, turn: Turn): Promise<void> {
  const args = event.args.trim();
  switch (event.command) {
    case "start":
      return startOnboarding(app, turn);
    case "help":
      return send(app, turn, HELP_TEXT);
    case "remind":
      return remind(app, turn, args);
    case "reminders":
      return reminders(app, turn);
    case "todo":
      return todo(app, turn, args);
    case "tasks":
      return tasks(app, turn, args);
    case "done":
      return done(app, turn, args);
    case "note":
      if (!args) return send(app, turn, "Usage: /note text to save");
      return reply(app, turn, saveNote(app, turn, { body: args }));
    case "notes":
      return notes(app, turn, args);
    case "memory":
      return memory(app, turn);
    case "briefing":
      return send(app, turn, await composeBriefing(app));
    case "settings":
      return settings(app, turn, args);
    case "usage":
      return usage(app, turn);
    case "export":
      return exportData(app, turn);
    default:
      return send(app, turn, `I don't know /${escapeHtml(event.command ?? "")}. See /help.`);
  }
}

async function send(app: App, turn: Turn, html: string, buttons?: InlineKeyboard): Promise<void> {
  await app.tg.sendMessage(turn.chatId, html, { buttons: buttons?.length ? buttons : undefined });
}

/** Sends a confirmation with its Undo button, or the error message. */
export async function reply(app: App, turn: Turn, result: ActionResult): Promise<void> {
  if (!result.ok) return send(app, turn, escapeHtml(result.message));
  const buttons = result.undoId !== null ? [[undoButton(result.undoId)]] : undefined;
  return send(app, turn, `✓ ${escapeHtml(result.confirmation)}`, buttons);
}

async function remind(app: App, turn: Turn, args: string): Promise<void> {
  if (!args) return send(app, turn, "Usage: /remind tomorrow 9am call mom\nor: /remind every monday 9am team sync");
  const tz = app.repo.settings().tz;
  const now = app.now();
  const recurring = parseRecurrencePhrase(args, localDate(now, tz));
  if (recurring) {
    if (!recurring.rest) return send(app, turn, "What should I remind you about?");
    return reply(app, turn, await createReminder(app, turn, { text: recurring.rest, recurrence: recurring.rule }));
  }
  const { when, what } = splitWhen(args, { now, tz });
  if (!when.ok) return send(app, turn, escapeHtml(when.message));
  if (!what) return send(app, turn, "What should I remind you about?");
  return reply(app, turn, await createReminder(app, turn, { text: what, at: when.at }));
}

async function reminders(app: App, turn: Turn): Promise<void> {
  const rows = listReminders(app, 30);
  if (!rows.length) return send(app, turn, "No upcoming reminders. Try /remind tomorrow 9am call mom");
  const tz = app.repo.settings().tz;
  const lines = rows.map((r) => escapeHtml(describeReminder(r, tz, app.now())));
  const buttons = rowsOf(rows.slice(0, LIST_BUTTONS).map((r) => ({ text: `✕ #${r.id}`, data: `rcancel:${r.id}` })), 5);
  return send(app, turn, `<b>Upcoming</b>\n${lines.join("\n")}\n\nTap ✕ to cancel one.`, buttons);
}

/** "/todo buy milk", "/todo shopping: eggs, bread", or one task per line. */
export function parseTodo(args: string): { list?: string; items: NewTask[] } {
  const m = /^([\p{L}\p{N}_-]{1,20}(?: [\p{L}\p{N}_-]{1,20})?):\s*([\s\S]+)$/u.exec(args);
  if (m) {
    return { list: m[1], items: m[2]!.split(/[,\n]/).map((t) => ({ text: t.trim() })).filter((t) => t.text) };
  }
  return { items: args.split("\n").map((t) => ({ text: t.trim() })).filter((t) => t.text) };
}

async function todo(app: App, turn: Turn, args: string): Promise<void> {
  if (!args) return send(app, turn, "Usage: /todo buy milk\nor: /todo shopping: eggs, bread");
  const { list, items } = parseTodo(args);
  return reply(app, turn, addTasks(app, turn, items, list));
}

async function tasks(app: App, turn: Turn, args: string): Promise<void> {
  const list = args ? normalizeList(args) : undefined;
  const rows = listTasks(app, { list, limit: 50 });
  if (!rows.length) return send(app, turn, list ? `The ${escapeHtml(list)} list is empty.` : "No open tasks. Add one with /todo");
  const lines: string[] = [];
  let current = "";
  for (const r of rows) {
    if (!list && r.list !== current) lines.push(`${lines.length ? "\n" : ""}<b>${escapeHtml((current = r.list))}</b>`);
    lines.push(escapeHtml(formatTask(r, app)));
  }
  if (list) lines.unshift(`<b>${escapeHtml(list)}</b>`);
  const otherLists = taskLists(app).filter((l) => l.list !== list);
  if (list && otherLists.length) lines.push(`\nOther lists: ${otherLists.map((l) => escapeHtml(l.list)).join(", ")}`);
  const buttons = rowsOf(rows.slice(0, LIST_BUTTONS).map((r) => ({ text: `✓ #${r.id}`, data: `tdone:${r.id}` })), 5);
  return send(app, turn, `${lines.join("\n")}\n\nTap ✓ to complete one.`, buttons);
}

async function done(app: App, turn: Turn, args: string): Promise<void> {
  if (!args) return send(app, turn, "Usage: /done 3, /done 3 4, or /done milk");
  const ids = args.split(/[\s,#]+/).filter(Boolean);
  if (ids.every((x) => /^\d+$/.test(x))) return reply(app, turn, completeTasks(app, turn, ids.map(Number)));
  const found = findOpenTasks(app, args);
  if (!found.length) return send(app, turn, `No open task matches "${escapeHtml(args)}". See /tasks`);
  if (found.length > 1) {
    const buttons = rowsOf(found.slice(0, LIST_BUTTONS).map((r) => ({ text: `✓ #${r.id}`, data: `tdone:${r.id}` })), 5);
    return send(app, turn, `Which one?\n${found.slice(0, LIST_BUTTONS).map((r) => escapeHtml(formatTask(r, app))).join("\n")}`, buttons);
  }
  return reply(app, turn, completeTasks(app, turn, [found[0]!.id]));
}

async function notes(app: App, turn: Turn, args: string): Promise<void> {
  const rows = args ? searchNotes(app, args, 10) : recentNotes(app, 10);
  if (!rows.length) return send(app, turn, args ? "No matching notes." : "No notes yet. Save one with /note");
  return send(app, turn, rows.map((n) => escapeHtml(formatNote(n))).join("\n\n"));
}

async function memory(app: App, turn: Turn): Promise<void> {
  const rows = listMemories(app, 40);
  if (!rows.length) return send(app, turn, "I haven't saved anything about you yet. Tell me things like \"my sister's birthday is 14 June\".");
  const buttons = rowsOf(rows.slice(0, LIST_BUTTONS).map((m) => ({ text: `✕ #${m.id}`, data: `mforget:${m.id}` })), 5);
  return send(app, turn, `<b>What I remember</b>\n${rows.map((m) => escapeHtml(formatMemory(m))).join("\n")}\n\nTap ✕ to forget one.`, buttons);
}

async function settings(app: App, turn: Turn, args: string): Promise<void> {
  const [key, ...rest] = args.split(/\s+/);
  const value = rest.join(" ").trim();
  switch (key?.toLowerCase()) {
    case "city":
      return value ? reply(app, turn, await setCity(app, turn, value)) : askCity(app, turn);
    case "tz":
    case "timezone":
      return value ? reply(app, turn, await setTimezone(app, turn, value)) : send(app, turn, "Usage: /settings tz Asia/Kolkata");
    case "briefing":
      if (!value) return askBriefingTime(app, turn);
      if (/^(off|no)$/i.test(value)) return reply(app, turn, await setBriefingEnabled(app, turn, false));
      if (/^(on|yes)$/i.test(value)) return reply(app, turn, await setBriefingEnabled(app, turn, true));
      return reply(app, turn, await setBriefingTime(app, turn, value));
    case undefined:
    case "": {
      const s = app.repo.settings();
      const buttons: InlineKeyboard = [
        [
          { text: "📍 City", data: "set:city" },
          { text: "⏰ Briefing time", data: "set:time" },
        ],
        [{ text: s.briefingEnabled ? "Turn briefing off" : "Turn briefing on", data: "set:toggle" }],
      ];
      return send(app, turn, escapeHtml(describeSettings(app)), buttons);
    }
    default:
      return send(app, turn, "Usage: /settings, /settings city Pune, /settings tz Asia/Kolkata, /settings briefing 7:30 (or off)");
  }
}

async function usage(app: App, turn: Turn): Promise<void> {
  const tz = app.repo.settings().tz;
  const b = budgetState(app.repo, app.env);
  const u = usageToday(app.repo);
  const lines = [
    `<b>AI usage today</b>: ${Math.round(u.neurons).toLocaleString("en-US")} of 10,000 free neurons`,
    `Chat turns off at ${b.hard.toLocaleString("en-US")}. Calls: ${u.calls}, tokens in/out: ${u.inputTokens.toLocaleString("en-US")}/${u.outputTokens.toLocaleString("en-US")}.`,
    `Resets at ${formatLocalTime(b.resetAt, tz)} your time.`,
  ];
  if (b.level === "off") lines.push("\nChat AI is paused until then. Commands, reminders and the briefing still work.");
  return send(app, turn, lines.join("\n"));
}

const EXPORT_TABLES = ["reminders", "tasks", "notes", "memories", "settings", "messages", "usage_daily"] as const;

async function exportData(app: App, turn: Turn): Promise<void> {
  const data: Record<string, unknown> = { exported_at: new Date(app.now()).toISOString() };
  for (const table of EXPORT_TABLES) data[table] = app.repo.all(`SELECT * FROM ${table} ORDER BY rowid`);
  await app.tg.sendChatAction(turn.chatId, "upload_document").catch(() => undefined);
  const day = DateTime.fromMillis(app.now(), { zone: app.repo.settings().tz }).toISODate();
  await app.tg.sendDocument(turn.chatId, `assistant-export-${day}.json`, JSON.stringify(data, null, 2), "All your data as JSON.");
}

function rowsOf<T>(items: T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size));
  return rows;
}
