import type { ActionResult, App, Turn } from "./app";
import { ftsQuery } from "./db/fts";
import { logUndo, snapshot, type UndoOp } from "./undo";

export interface NoteRow {
  id: number;
  title: string;
  body: string;
  tags: string;
  status: "active" | "deleted";
  created_at: number;
  updated_at: number;
}

const MAX_BODY = 4000;

export function noteLabel(n: Pick<NoteRow, "title" | "body">): string {
  const base = n.title || n.body.split("\n")[0]!;
  return base.length > 50 ? `${base.slice(0, 49)}…` : base;
}

export function saveNote(app: App, turn: Turn, input: { body: string; title?: string; tags?: string[] }): ActionResult & { id?: number } {
  const body = input.body.trim().slice(0, MAX_BODY);
  if (!body) return { ok: false, message: "The note is empty." };
  const title = (input.title ?? "").trim().slice(0, 100);
  const tags = (input.tags ?? []).map((t) => t.trim().toLowerCase().replace(/^#/, "")).filter(Boolean).join(" ");
  const now = app.now();
  const id = app.repo.one<{ id: number }>(
    `INSERT INTO notes (title, body, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id`,
    title,
    body,
    tags,
    now,
    now,
  )!.id;
  const confirmation = `Note saved: #${id} ${noteLabel({ title, body })}`;
  const undoId = logUndo(app.repo, turn.updateId, "save note", [{ table: "notes", id, before: null }]);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, confirmation, undoId, id };
}

export function searchNotes(app: App, query: string, limit = 5): NoteRow[] {
  const q = ftsQuery(query);
  if (!q) return recentNotes(app, limit);
  return app.repo.all<NoteRow>(
    `SELECT n.* FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid
     WHERE notes_fts MATCH ? AND n.status = 'active' ORDER BY rank LIMIT ?`,
    q,
    limit,
  );
}

export function recentNotes(app: App, limit = 10): NoteRow[] {
  return app.repo.all<NoteRow>(`SELECT * FROM notes WHERE status = 'active' ORDER BY id DESC LIMIT ?`, limit);
}

export function deleteNotes(app: App, turn: Turn, ids: number[]): ActionResult {
  const rows = ids
    .map((id) => app.repo.one<NoteRow>(`SELECT * FROM notes WHERE id = ? AND status = 'active'`, id))
    .filter((r): r is NoteRow => !!r);
  if (!rows.length) return { ok: false, message: `No matching note${ids.length === 1 ? ` #${ids[0]}` : "s"}.` };
  const ops: UndoOp[] = rows.map((r) => ({ table: "notes", id: r.id, before: snapshot(app.repo, "notes", r.id) }));
  const now = app.now();
  app.repo.tx(() => {
    for (const r of rows) app.repo.run(`UPDATE notes SET status = 'deleted', updated_at = ? WHERE id = ?`, now, r.id);
  });
  const confirmation = `Deleted note${rows.length === 1 ? "" : "s"}: ${rows.map(noteLabel).join(", ")}`;
  const undoId = logUndo(app.repo, turn.updateId, `delete ${rows.length} note(s)`, ops);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, confirmation, undoId };
}

export function formatNote(n: NoteRow, full = false): string {
  const body = full ? n.body : n.body.length > 200 ? `${n.body.slice(0, 199)}…` : n.body;
  return `#${n.id}${n.title ? ` ${n.title}:` : ""} ${body}${n.tags ? ` [${n.tags}]` : ""}`;
}
