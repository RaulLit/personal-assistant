export type SqlValue = string | number | null;

export interface UpdateRow {
  update_id: number;
  received_at: number;
  payload: string;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  attempts: number;
  side_effects: number;
  effects_summary: string;
  error: string | null;
}

export interface MessageRow {
  role: "user" | "assistant";
  content: string;
}

export interface UserSettings {
  chatId: number | null;
  tz: string;
  city: string | null;
  lat: number | null;
  lon: number | null;
  briefingTime: string;
  briefingEnabled: boolean;
  briefingScheduleId: string | null;
  onboardingStep: string | null;
  onboarded: boolean;
  aiOffUntil: number;
}

export const DEFAULT_TZ = "UTC";
export const DEFAULT_BRIEFING_TIME = "07:30";

/** Thin typed layer over the Durable Object's SQLite. All methods are synchronous. */
export class Repo {
  constructor(
    private readonly storage: DurableObjectStorage,
    readonly now: () => number = () => Date.now(),
  ) {}

  all<T>(query: string, ...bindings: SqlValue[]): T[] {
    return this.storage.sql.exec(query, ...bindings).toArray() as T[];
  }

  one<T>(query: string, ...bindings: SqlValue[]): T | undefined {
    return this.all<T>(query, ...bindings)[0];
  }

  run(query: string, ...bindings: SqlValue[]): number {
    return this.storage.sql.exec(query, ...bindings).rowsWritten;
  }

  tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  // --- updates ---------------------------------------------------------------

  /** Returns false when the update was already stored (Telegram re-delivery). */
  insertUpdate(updateId: number, payload: string): boolean {
    const rows = this.all(
      `INSERT INTO updates (update_id, received_at, payload) VALUES (?, ?, ?)
       ON CONFLICT(update_id) DO NOTHING RETURNING update_id`,
      updateId,
      this.now(),
      payload,
    );
    return rows.length > 0;
  }

  deleteUpdate(updateId: number): void {
    this.run(`DELETE FROM updates WHERE update_id = ?`, updateId);
  }

  getUpdate(updateId: number): UpdateRow | undefined {
    return this.one<UpdateRow>(`SELECT * FROM updates WHERE update_id = ?`, updateId);
  }

  /** Marks the update running and returns the attempt number (1 for the first run). */
  startUpdateAttempt(updateId: number): number {
    const row = this.one<{ attempts: number }>(
      `UPDATE updates SET attempts = attempts + 1, status = 'running' WHERE update_id = ? RETURNING attempts`,
      updateId,
    );
    return row?.attempts ?? 0;
  }

  finishUpdate(updateId: number, status: "done" | "failed" | "skipped", error?: string): void {
    this.run(
      `UPDATE updates SET status = ?, error = ?, finished_at = ? WHERE update_id = ?`,
      status,
      error ?? null,
      this.now(),
      updateId,
    );
  }

  /** Marks that this update changed data, so a re-run must not repeat it. */
  recordEffect(updateId: number | null, summary: string): void {
    if (updateId === null) return;
    this.run(
      `UPDATE updates SET side_effects = 1,
         effects_summary = CASE WHEN effects_summary = '' THEN ? ELSE effects_summary || char(10) || ? END
       WHERE update_id = ?`,
      summary,
      summary,
      updateId,
    );
  }

  pruneUpdates(olderThanMs: number): void {
    this.run(`DELETE FROM updates WHERE received_at < ? AND status IN ('done', 'failed', 'skipped')`, olderThanMs);
  }

  // --- messages --------------------------------------------------------------

  addMessage(role: MessageRow["role"], content: string, updateId: number | null): void {
    this.run(
      `INSERT INTO messages (role, content, update_id, created_at) VALUES (?, ?, ?, ?)`,
      role,
      content,
      updateId,
      this.now(),
    );
  }

  /** Most recent messages in chronological order. */
  recentMessages(limit: number): MessageRow[] {
    return this.all<MessageRow>(
      `SELECT role, content FROM (SELECT id, role, content FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id ASC`,
      limit,
    );
  }

  pruneMessages(keep: number): void {
    this.run(`DELETE FROM messages WHERE id <= (SELECT id FROM messages ORDER BY id DESC LIMIT 1 OFFSET ?)`, keep);
  }

  // --- settings --------------------------------------------------------------

  getSetting(key: string): string | undefined {
    return this.one<{ value: string }>(`SELECT value FROM settings WHERE key = ?`, key)?.value;
  }

  setSetting(key: string, value: string | number | boolean): void {
    const v = typeof value === "boolean" ? (value ? "1" : "0") : String(value);
    this.run(
      `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      v,
    );
  }

  deleteSetting(key: string): void {
    this.run(`DELETE FROM settings WHERE key = ?`, key);
  }

  settings(): UserSettings {
    const map = new Map(this.all<{ key: string; value: string }>(`SELECT key, value FROM settings`).map((r) => [r.key, r.value]));
    const num = (k: string) => (map.has(k) ? Number(map.get(k)) : null);
    return {
      chatId: num("chat_id"),
      tz: map.get("tz") ?? DEFAULT_TZ,
      city: map.get("city") ?? null,
      lat: num("lat"),
      lon: num("lon"),
      briefingTime: map.get("briefing_time") ?? DEFAULT_BRIEFING_TIME,
      briefingEnabled: (map.get("briefing_enabled") ?? "1") === "1",
      briefingScheduleId: map.get("briefing_schedule_id") ?? null,
      onboardingStep: map.get("onboarding_step") || null,
      onboarded: map.get("onboarded") === "1",
      aiOffUntil: num("ai_off_until") ?? 0,
    };
  }
}
