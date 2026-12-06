import type { LanguageModel } from "ai";
import type { Repo } from "./db/repo";
import type { TelegramClient } from "./telegram/client";

export type JobName = "processUpdate" | "fireReminder" | "sendBriefing";

/** What handlers need from the Assistant Durable Object. */
export interface App {
  readonly env: Env;
  readonly repo: Repo;
  readonly tg: TelegramClient;
  now(): number;
  /** Schedules a durable one-off job and returns its schedule ID. Same callback + payload reuses the existing job. */
  schedule(when: Date, callback: JobName, payload: Record<string, unknown>): Promise<string>;
  cancelSchedule(id: string): Promise<void>;
  languageModel(): LanguageModel;
}

/** Per-update context passed to handlers that change data. */
export interface Turn {
  updateId: number | null;
  chatId: number;
}

/** Outcome of a data change: a one-line confirmation and the undo entry, or a message for the user. */
export type ActionResult = { ok: true; confirmation: string; undoId: number | null } | { ok: false; message: string };
