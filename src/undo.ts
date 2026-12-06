import type { Repo, SqlValue } from "./db/repo";

export type UndoTable = "reminders" | "tasks" | "notes" | "memories";

export interface UndoOp {
  table: UndoTable;
  id: number;
  /** Row before the change, or null if the change created it. */
  before: Record<string, SqlValue> | null;
}

const TABLES: ReadonlySet<string> = new Set<UndoTable>(["reminders", "tasks", "notes", "memories"]);

export function snapshot(repo: Repo, table: UndoTable, id: number): Record<string, SqlValue> | null {
  if (!TABLES.has(table)) throw new Error(`bad table ${table}`);
  return repo.one<Record<string, SqlValue>>(`SELECT * FROM ${table} WHERE id = ?`, id) ?? null;
}

export function logUndo(repo: Repo, updateId: number | null, label: string, ops: UndoOp[]): number {
  const row = repo.one<{ id: number }>(
    `INSERT INTO undo_log (update_id, label, ops, created_at) VALUES (?, ?, ?, ?) RETURNING id`,
    updateId,
    label,
    JSON.stringify(ops),
    repo.now(),
  );
  return row!.id;
}

export type UndoResult = { ok: true; label: string; reminderIds: number[] } | { ok: false; message: string };

/** Restores rows to their logged state. Callers re-arm reminder schedules for `reminderIds`. */
export function applyUndo(repo: Repo, undoId: number): UndoResult {
  const entry = repo.one<{ label: string; ops: string; undone: number }>(
    `SELECT label, ops, undone FROM undo_log WHERE id = ?`,
    undoId,
  );
  if (!entry) return { ok: false, message: "Nothing to undo." };
  if (entry.undone) return { ok: false, message: "Already undone." };

  const ops = JSON.parse(entry.ops) as UndoOp[];
  const reminderIds: number[] = [];
  repo.tx(() => {
    for (const op of [...ops].reverse()) {
      if (!TABLES.has(op.table)) continue;
      if (op.before === null) {
        repo.run(`UPDATE ${op.table} SET status = 'deleted', updated_at = ? WHERE id = ?`, repo.now(), op.id);
      } else {
        // schedule_id stays current so the caller's re-arm cancels the job that is actually pending.
        const cols = Object.keys(op.before).filter((c) => c !== "id" && c !== "schedule_id" && /^[a-z_]+$/.test(c));
        repo.run(
          `UPDATE ${op.table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
          ...cols.map((c) => op.before![c] ?? null),
          op.id,
        );
      }
      if (op.table === "reminders") reminderIds.push(op.id);
    }
    repo.run(`UPDATE undo_log SET undone = 1 WHERE id = ?`, undoId);
  });
  return { ok: true, label: entry.label, reminderIds };
}

export function undoButton(undoId: number) {
  return { text: "Undo", data: `undo:${undoId}` };
}
