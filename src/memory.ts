import type { ActionResult, App, Turn } from "./app";
import { ftsQuery } from "./db/fts";
import { logUndo, snapshot, type UndoOp } from "./undo";

export const MEMORY_KINDS = ["fact", "preference", "person", "date"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export interface MemoryRow {
  id: number;
  kind: MemoryKind;
  subject: string;
  content: string;
  date_md: string | null;
  date_year: number | null;
  pinned: number;
  status: "active" | "deleted";
  created_at: number;
  updated_at: number;
}

export interface NewMemory {
  kind: MemoryKind;
  /** Short key, e.g. "wife's name" or "mom's birthday". Same kind + subject updates the entry. */
  subject: string;
  content: string;
  /** "MM-DD" or "YYYY-MM-DD" for important dates. */
  date?: string | null;
  pinned?: boolean;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(pass(word|code|phrase)?|passwd|pwd)\b/i,
  /\bpins?\b[^\d\n]{0,15}\d{4,8}\b/i,
  /\b(otp|one[- ]time (pass)?code|verification code|2fa|security code|auth(entication)? code|login code)\b/i,
  /\b(cvv|cvc)\b/i,
  /\b(api[ _-]?key|secret[ _-]?key|access[ _-]?token|private[ _-]?key|seed phrase|recovery phrase|bearer token)\b/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}/,
];

/** True when text looks like a password, card number, one-time code or key. */
export function looksSecret(text: string): boolean {
  if (SECRET_PATTERNS.some((p) => p.test(text))) return true;
  for (const m of text.matchAll(/\b\d(?:[ -]?\d){12,18}\b/g)) {
    if (luhn(m[0].replace(/\D/g, ""))) return true;
  }
  return false;
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function parseMemoryDate(date: string): { md: string; year: number | null } | null {
  const m = /^(?:(\d{4})-|--)?(\d{2})-(\d{2})$/.exec(date.trim());
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  const daysIn = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!daysIn || day < 1 || day > daysIn) return null;
  return { md: `${m[2]}-${m[3]}`, year: m[1] ? Number(m[1]) : null };
}

export type RememberResult = ActionResult & { unchanged?: boolean };

export function remember(app: App, turn: Turn, input: NewMemory): RememberResult {
  const subject = input.subject.trim().replace(/\s+/g, " ").slice(0, 80);
  const content = input.content.trim().slice(0, 300);
  if (!subject || !content) return { ok: false, message: "Nothing to remember." };
  if (!MEMORY_KINDS.includes(input.kind)) return { ok: false, message: `Unknown memory kind ${input.kind}.` };
  if (looksSecret(`${subject} ${content}`)) {
    return { ok: false, message: "Not saved: I don't store passwords, card numbers, one-time codes or keys." };
  }
  let date: { md: string; year: number | null } | null = null;
  if (input.date) {
    date = parseMemoryDate(input.date);
    if (!date) return { ok: false, message: `Bad date "${input.date}". Use MM-DD or YYYY-MM-DD.` };
  }

  const now = app.now();
  const existing = app.repo.one<MemoryRow>(
    `SELECT * FROM memories WHERE status = 'active' AND kind = ? AND lower(subject) = lower(?)`,
    input.kind,
    subject,
  );
  const confirmation = `Noted: ${content}`;
  let ops: UndoOp[];
  if (existing) {
    const pinned = input.pinned === undefined ? existing.pinned : Number(input.pinned);
    const dateMd = date?.md ?? existing.date_md;
    const dateYear = date ? date.year : existing.date_year;
    if (existing.content === content && existing.pinned === pinned && existing.date_md === dateMd && existing.date_year === dateYear) {
      return { ok: true, confirmation: "", undoId: null, unchanged: true };
    }
    ops = [{ table: "memories", id: existing.id, before: snapshot(app.repo, "memories", existing.id) }];
    app.repo.run(
      `UPDATE memories SET subject = ?, content = ?, date_md = ?, date_year = ?, pinned = ?, updated_at = ? WHERE id = ?`,
      subject,
      content,
      dateMd,
      dateYear,
      pinned,
      now,
      existing.id,
    );
  } else {
    const id = app.repo.one<{ id: number }>(
      `INSERT INTO memories (kind, subject, content, date_md, date_year, pinned, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      input.kind,
      subject,
      content,
      date?.md ?? null,
      date?.year ?? null,
      Number(input.pinned ?? false),
      now,
      now,
    )!.id;
    ops = [{ table: "memories", id, before: null }];
  }
  const undoId = logUndo(app.repo, turn.updateId, `remember "${subject}"`, ops);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, confirmation, undoId };
}

export function searchMemory(app: App, query: string, limit = 5): MemoryRow[] {
  const q = ftsQuery(query);
  if (!q) return [];
  return app.repo.all<MemoryRow>(
    `SELECT m.* FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
     WHERE memories_fts MATCH ? AND m.status = 'active' ORDER BY rank LIMIT ?`,
    q,
    limit,
  );
}

export function pinnedMemories(app: App, limit = 10): MemoryRow[] {
  return app.repo.all<MemoryRow>(
    `SELECT * FROM memories WHERE status = 'active' AND pinned = 1 ORDER BY updated_at DESC LIMIT ?`,
    limit,
  );
}

export function listMemories(app: App, limit = 50): MemoryRow[] {
  return app.repo.all<MemoryRow>(
    `SELECT * FROM memories WHERE status = 'active' ORDER BY pinned DESC, kind, subject LIMIT ?`,
    limit,
  );
}

export function findMemories(app: App, subject: string): MemoryRow[] {
  return app.repo.all<MemoryRow>(
    `SELECT * FROM memories WHERE status = 'active' AND lower(subject) = lower(?)`,
    subject.trim(),
  );
}

export function forget(app: App, turn: Turn, ids: number[]): ActionResult {
  const rows = ids
    .map((id) => app.repo.one<MemoryRow>(`SELECT * FROM memories WHERE id = ? AND status = 'active'`, id))
    .filter((r): r is MemoryRow => !!r);
  if (!rows.length) return { ok: false, message: "No matching memory." };
  const ops: UndoOp[] = rows.map((r) => ({ table: "memories", id: r.id, before: snapshot(app.repo, "memories", r.id) }));
  const now = app.now();
  app.repo.tx(() => {
    for (const r of rows) app.repo.run(`UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ?`, now, r.id);
  });
  const confirmation = `Forgot: ${rows.map((r) => r.subject).join(", ")}`;
  const undoId = logUndo(app.repo, turn.updateId, `forget ${rows.length} memory(s)`, ops);
  app.repo.recordEffect(turn.updateId, confirmation);
  return { ok: true, confirmation, undoId };
}

export function formatMemory(m: MemoryRow): string {
  const date = m.date_md ? ` (${m.date_year ? `${m.date_year}-` : ""}${m.date_md})` : "";
  return `#${m.id} ${m.pinned ? "📌 " : ""}${m.subject}: ${m.content}${date}`;
}
