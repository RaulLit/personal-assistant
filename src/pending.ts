import type { ActionResult, App, Turn } from "./app";
import { forget } from "./memory";
import { deleteNotes } from "./notes";
import { cancelReminders } from "./reminders";
import type { InlineKeyboard } from "./telegram/client";
import { deleteTasks } from "./tasks";

/** Deleting more than this many items at once needs a Confirm tap. */
export const BULK_CONFIRM_THRESHOLD = 3;
const PENDING_TTL_MS = 30 * 60_000;

export type PendingKind = "delete_tasks" | "delete_notes" | "cancel_reminders" | "forget_memories";

interface PendingRow {
  id: number;
  kind: PendingKind;
  payload: string;
  status: "pending" | "done" | "cancelled";
  expires_at: number;
}

export function needsConfirm(ids: readonly number[]): boolean {
  return ids.length > BULK_CONFIRM_THRESHOLD;
}

export function createPending(app: App, kind: PendingKind, ids: number[], label: string): { id: number; buttons: InlineKeyboard; message: string } {
  const now = app.now();
  const id = app.repo.one<{ id: number }>(
    `INSERT INTO pending_actions (kind, payload, created_at, expires_at) VALUES (?, ?, ?, ?) RETURNING id`,
    kind,
    JSON.stringify({ ids, label }),
    now,
    now + PENDING_TTL_MS,
  )!.id;
  return {
    id,
    buttons: [[{ text: `Confirm: ${label}`.slice(0, 60), data: `confirm:${id}` }, { text: "Cancel", data: `cancel:${id}` }]],
    message: `Waiting for the user to tap Confirm to ${label}.`,
  };
}

export async function executePending(app: App, turn: Turn, id: number): Promise<ActionResult> {
  const row = app.repo.one<PendingRow>(`SELECT * FROM pending_actions WHERE id = ?`, id);
  if (!row || row.status !== "pending") return { ok: false, message: "That request was already handled." };
  if (row.expires_at < app.now()) {
    app.repo.run(`UPDATE pending_actions SET status = 'cancelled' WHERE id = ?`, id);
    return { ok: false, message: "That request expired. Ask again if you still want it." };
  }
  app.repo.run(`UPDATE pending_actions SET status = 'done' WHERE id = ?`, id);
  const { ids } = JSON.parse(row.payload) as { ids: number[] };
  switch (row.kind) {
    case "delete_tasks":
      return deleteTasks(app, turn, ids);
    case "delete_notes":
      return deleteNotes(app, turn, ids);
    case "forget_memories":
      return forget(app, turn, ids);
    case "cancel_reminders":
      return cancelReminders(app, turn, ids);
  }
}

export function cancelPending(app: App, id: number): boolean {
  return app.repo.run(`UPDATE pending_actions SET status = 'cancelled' WHERE id = ? AND status = 'pending'`, id) > 0;
}

export function prunePending(app: App): void {
  app.repo.run(`DELETE FROM pending_actions WHERE expires_at < ?`, app.now() - 24 * 3600_000);
}
