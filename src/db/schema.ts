/**
 * Versioned schema migrations. Only ever append a new entry: never edit or reorder an existing one,
 * and only add tables, columns, indexes or triggers. Rolling code back does not roll data back.
 */
export const MIGRATIONS: readonly (readonly string[])[] = [
  // v1
  [
    `CREATE TABLE updates (
      update_id INTEGER PRIMARY KEY,
      received_at INTEGER NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      side_effects INTEGER NOT NULL DEFAULT 0,
      effects_summary TEXT NOT NULL DEFAULT '',
      error TEXT,
      finished_at INTEGER
    )`,
    `CREATE INDEX updates_received_at ON updates(received_at)`,

    `CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      update_id INTEGER,
      created_at INTEGER NOT NULL
    )`,

    `CREATE TABLE reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'reminder',
      event_at INTEGER,
      lead_minutes INTEGER NOT NULL DEFAULT 0,
      recurrence TEXT,
      fire_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      schedule_id TEXT,
      last_fired_occurrence INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX reminders_status_fire ON reminders(status, fire_at)`,

    `CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      list TEXT NOT NULL DEFAULT 'todo',
      due_date TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    )`,
    `CREATE INDEX tasks_status_list ON tasks(status, list)`,

    `CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tags, content='notes', content_rowid='id')`,
    `CREATE TRIGGER notes_fts_insert AFTER INSERT ON notes BEGIN
      INSERT INTO notes_fts(rowid, title, body, tags) VALUES (new.id, new.title, new.body, new.tags);
    END`,
    `CREATE TRIGGER notes_fts_delete AFTER DELETE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, title, body, tags) VALUES ('delete', old.id, old.title, old.body, old.tags);
    END`,
    `CREATE TRIGGER notes_fts_update AFTER UPDATE OF title, body, tags ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, title, body, tags) VALUES ('delete', old.id, old.title, old.body, old.tags);
      INSERT INTO notes_fts(rowid, title, body, tags) VALUES (new.id, new.title, new.body, new.tags);
    END`,

    `CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      date_md TEXT,
      date_year INTEGER,
      pinned INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX memories_active_kind_subject ON memories(kind, subject) WHERE status = 'active'`,
    `CREATE INDEX memories_date_md ON memories(date_md) WHERE date_md IS NOT NULL`,
    `CREATE VIRTUAL TABLE memories_fts USING fts5(subject, content, content='memories', content_rowid='id')`,
    `CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, subject, content) VALUES (new.id, new.subject, new.content);
    END`,
    `CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, subject, content) VALUES ('delete', old.id, old.subject, old.content);
    END`,
    `CREATE TRIGGER memories_fts_update AFTER UPDATE OF subject, content ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, subject, content) VALUES ('delete', old.id, old.subject, old.content);
      INSERT INTO memories_fts(rowid, subject, content) VALUES (new.id, new.subject, new.content);
    END`,

    `CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,

    `CREATE TABLE usage_daily (
      day TEXT PRIMARY KEY,
      neurons REAL NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      calls INTEGER NOT NULL DEFAULT 0
    )`,

    `CREATE TABLE undo_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      update_id INTEGER,
      label TEXT NOT NULL,
      ops TEXT NOT NULL,
      undone INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,

    `CREATE TABLE pending_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
  ],
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** Applies any migrations newer than the stored version. Safe to call on every start. */
export function migrate(storage: DurableObjectStorage): number {
  const sql = storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)`);
  const row = sql.exec<{ version: number }>(`SELECT version FROM schema_version WHERE id = 1`).toArray()[0];
  const current = row?.version ?? 0;
  if (current > SCHEMA_VERSION) {
    console.warn(`Stored schema v${current} is newer than this code (v${SCHEMA_VERSION}); running on additive schema`);
    return current;
  }
  for (let v = current; v < SCHEMA_VERSION; v++) {
    storage.transactionSync(() => {
      for (const stmt of MIGRATIONS[v]!) sql.exec(stmt);
      sql.exec(
        `INSERT INTO schema_version (id, version) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version`,
        v + 1,
      );
    });
  }
  return SCHEMA_VERSION;
}
