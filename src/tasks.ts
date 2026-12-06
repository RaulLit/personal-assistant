import { DateTime } from "luxon";
import type { ActionResult, App, Turn } from "./app";
import { resolveWhen } from "./time/parse";
import { logUndo, snapshot, type UndoOp } from "./undo";

export interface TaskRow {
  id: number;
  text: string;
  list: string;
  due_date: string | null;
  status: "open" | "done" | "deleted";
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export const DEFAULT_LIST = "todo";
const MAX_TEXT = 300;

export function normalizeList(list: string | undefined | null): string {
  const l = (list ?? "")
    .toLowerCase()
    .replace(/\blist\b/g, "")
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 30);
  return !l || l === "to do" || l === "to-do" || l === "todos" || l === "tasks" ? DEFAULT_LIST : l;
}

/** "2030-03-12" stays as is; phrases like "friday" resolve to a local date. */
export function parseDueDate(app: App, due: string | undefined | null): string | null | undefined {
  if (!due?.trim()) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(due.trim())) return DateTime.fromISO(due.trim()).isValid ? due.trim() : undefined;
  const tz = app.repo.settings().tz;
  const r = resolveWhen({ whenText: due }, { now: app.now(), tz });
  return r.ok ? DateTime.fromMillis(r.at, { zone: tz }).toISODate()! : undefined;
}

export interface NewTask {
  text: string;
  due?: string | null;
}

export function addTasks(app: App, turn: Turn, items: NewTask[], list?: string): ActionResult & { ids?: number[] } {
  const listName = normalizeList(list);
  const now = app.now();
  const clean = items.map((i) => ({ text: i.text.trim().slice(0, MAX_TEXT), due: i.due })).filter((i) => i.text);
  if (!clean.length) return { ok: false, message: "What should I add?" };

  const unreadable: string[] = [];
  const rows = clean.map((i) => {
    const due = parseDueDate(app, i.due);
    if (due === undefined) unreadable.push(i.due!);
    return { text: i.text, due: due ?? null };
  });
  const ids = app.repo.tx(() =>
    rows.map(
      (r) =>
        app.repo.one<{ id: number }>(
          `INSERT INTO tasks (text, list, due_date, status, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?) RETURNING id`,
          r.text,
          listName,
          r.due,
          now,
          now,
        )!.id,
    ),
  );

  const names = rows.map((r) => (r.due ? `${r.text} (due ${formatDue(r.due, app)})` : r.text)).join(", ");
  let confirmation = listName === DEFAULT_LIST ? `Added: ${names}` : `Added to ${listName}: ${names}`;
  if (unreadable.length) confirmation += `. I couldn't read the due date "${unreadable[0]}"`;
  const ops: UndoOp[] = ids.map((id) => ({ table: "tasks", id, before: null }));
  const undoId = logUndo(app.repo, turn.updateId, `add ${ids.length} task(s)`, ops);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, confirmation, undoId, ids };
}

export function listTasks(app: App, opts: { list?: string; includeDone?: boolean; limit?: number } = {}): TaskRow[] {
  const statuses = opts.includeDone ? `('open', 'done')` : `('open')`;
  const limit = opts.limit ?? 50;
  if (opts.list) {
    return app.repo.all<TaskRow>(
      `SELECT * FROM tasks WHERE status IN ${statuses} AND list = ? ORDER BY status DESC, due_date IS NULL, due_date, id LIMIT ?`,
      normalizeList(opts.list),
      limit,
    );
  }
  return app.repo.all<TaskRow>(
    `SELECT * FROM tasks WHERE status IN ${statuses} ORDER BY list = '${DEFAULT_LIST}' DESC, list, status DESC, due_date IS NULL, due_date, id LIMIT ?`,
    limit,
  );
}

export function taskLists(app: App): { list: string; open: number }[] {
  return app.repo.all(`SELECT list, COUNT(*) AS open FROM tasks WHERE status = 'open' GROUP BY list ORDER BY list = ? DESC, list`, DEFAULT_LIST);
}

/** Open tasks whose text contains `match` (case-insensitive). */
export function findOpenTasks(app: App, match: string, list?: string): TaskRow[] {
  const like = `%${match.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  return list
    ? app.repo.all<TaskRow>(`SELECT * FROM tasks WHERE status = 'open' AND list = ? AND text LIKE ? ESCAPE '\\' ORDER BY id`, normalizeList(list), like)
    : app.repo.all<TaskRow>(`SELECT * FROM tasks WHERE status = 'open' AND text LIKE ? ESCAPE '\\' ORDER BY id`, like);
}

function changeTasks(
  app: App,
  turn: Turn,
  ids: number[],
  from: TaskRow["status"][],
  to: "done" | "deleted",
  verb: string,
): ActionResult {
  const now = app.now();
  const rows = ids
    .map((id) => app.repo.one<TaskRow>(`SELECT * FROM tasks WHERE id = ?`, id))
    .filter((r): r is TaskRow => !!r && from.includes(r.status));
  if (!rows.length) return { ok: false, message: `No matching task${ids.length === 1 ? ` #${ids[0]}` : "s"}.` };
  const ops: UndoOp[] = rows.map((r) => ({ table: "tasks", id: r.id, before: snapshot(app.repo, "tasks", r.id) }));
  app.repo.tx(() => {
    for (const r of rows) {
      app.repo.run(
        `UPDATE tasks SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?`,
        to,
        to === "done" ? now : r.completed_at,
        now,
        r.id,
      );
    }
  });
  const confirmation = `${verb}: ${rows.map((r) => r.text).join(", ")}`;
  const undoId = logUndo(app.repo, turn.updateId, `${verb.toLowerCase()} ${rows.length} task(s)`, ops);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, confirmation, undoId };
}

export function completeTasks(app: App, turn: Turn, ids: number[]): ActionResult {
  return changeTasks(app, turn, ids, ["open"], "done", "Done");
}

export function deleteTasks(app: App, turn: Turn, ids: number[]): ActionResult {
  return changeTasks(app, turn, ids, ["open", "done"], "deleted", "Deleted");
}

function formatDue(date: string, app: App): string {
  const tz = app.repo.settings().tz;
  const d = DateTime.fromISO(date, { zone: tz });
  const today = DateTime.fromMillis(app.now(), { zone: tz }).startOf("day");
  const days = Math.round(d.diff(today, "days").days);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days < 0) return `${d.toFormat("ccc d LLL")}, overdue`;
  return d.toFormat("ccc d LLL");
}

export function formatTask(t: TaskRow, app: App): string {
  const due = t.due_date && t.status === "open" ? ` (due ${formatDue(t.due_date, app)})` : "";
  return `#${t.id} ${t.status === "done" ? "✓ " : ""}${t.text}${due}`;
}
