import type { LanguageModel } from "ai";
import { Agent, type AgentContext } from "agents";
import { createChatModel } from "./agent/model";
import type { App, JobName } from "./app";
import { sendBriefing, type BriefingPayload } from "./briefing";
import { Repo } from "./db/repo";
import { migrate } from "./db/schema";
import { prunePending } from "./pending";
import { fireReminder, type FireReminderPayload } from "./reminders";
import { routeEvent } from "./router";
import { TelegramClient } from "./telegram/client";
import { escapeHtml } from "./telegram/format";
import { toInboundEvent, type InboundEvent, type TgUpdate } from "./telegram/types";

export const STALE_AFTER_MS = 10 * 60_000;
export const MAX_ATTEMPTS = 2;
const UPDATE_RETENTION_MS = 7 * 24 * 3600_000;
const MESSAGE_RETENTION = 200;
const UNDO_RETENTION_MS = 30 * 24 * 3600_000;

export class Assistant extends Agent<Env> {
  readonly repo: Repo;
  readonly app: App;
  /** Test seams: replaced in tests to control time and the model. */
  clock: () => number = () => Date.now();
  modelFactory: () => LanguageModel = () => createChatModel(this.env, this.sessionAffinity);
  telegram: TelegramClient;

  constructor(ctx: AgentContext, env: Env) {
    super(ctx, env);
    migrate(ctx.storage);
    this.repo = new Repo(ctx.storage, () => this.clock());
    this.telegram = new TelegramClient(env.TELEGRAM_BOT_TOKEN);
    const self = this;
    this.app = {
      env,
      repo: this.repo,
      get tg() {
        return self.telegram;
      },
      now: () => self.clock(),
      schedule: async (when: Date, callback: JobName, payload: Record<string, unknown>) => {
        const s = await self.schedule(when, callback, payload, {
          idempotent: true,
          retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 5000 },
        });
        return s.id;
      },
      cancelSchedule: async (id: string) => {
        await self.cancelSchedule(id);
      },
      languageModel: () => self.modelFactory(),
    };
  }

  /** Called by the Worker over RPC. Must stay fast: store, dedupe, and hand off to a job. */
  async receiveUpdate(update: TgUpdate): Promise<void> {
    if (!this.repo.insertUpdate(update.update_id, JSON.stringify(update))) return;
    try {
      await this.schedule(
        0,
        "processUpdate",
        { updateId: update.update_id },
        { retry: { maxAttempts: MAX_ATTEMPTS, baseDelayMs: 500, maxDelayMs: 2000 } },
      );
    } catch (err) {
      this.repo.deleteUpdate(update.update_id);
      throw err;
    }
  }

  async processUpdate(payload: { updateId: number }): Promise<void> {
    const row = this.repo.getUpdate(payload.updateId);
    if (!row || row.status === "done" || row.status === "failed" || row.status === "skipped") return;

    const event = toInboundEvent(JSON.parse(row.payload) as TgUpdate, row.received_at);
    if (!event) {
      this.repo.finishUpdate(row.update_id, "skipped");
      return;
    }

    const attempt = this.repo.startUpdateAttempt(row.update_id);
    if (this.repo.getSetting("chat_id") !== String(event.chatId)) {
      this.repo.setSetting("chat_id", event.chatId);
    }

    if (attempt > 1 && row.side_effects) {
      await this.notifyIncomplete(event, row.effects_summary);
      this.repo.finishUpdate(row.update_id, "done", "interrupted after side effects");
      return;
    }
    if (attempt > MAX_ATTEMPTS) {
      await this.notifyIncomplete(event, "");
      this.repo.finishUpdate(row.update_id, "failed", row.error ?? "too many attempts");
      return;
    }
    if (this.clock() - event.sentAt > STALE_AFTER_MS) {
      await this.notifyStale(event);
      this.repo.finishUpdate(row.update_id, "skipped", "stale");
      return;
    }

    try {
      await routeEvent(this.app, event);
      this.repo.finishUpdate(row.update_id, "done");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("processUpdate failed", { updateId: row.update_id, attempt, message });
      const current = this.repo.getUpdate(row.update_id);
      if (attempt < MAX_ATTEMPTS && !current?.side_effects) {
        this.repo.run(`UPDATE updates SET status = 'pending', error = ? WHERE update_id = ?`, message, row.update_id);
        throw err;
      }
      await this.notifyIncomplete(event, current?.effects_summary ?? "");
      this.repo.finishUpdate(row.update_id, "failed", message);
    } finally {
      this.housekeeping();
    }
  }

  async fireReminder(payload: FireReminderPayload): Promise<void> {
    await fireReminder(this.app, payload);
  }

  async sendBriefing(payload: BriefingPayload): Promise<void> {
    await sendBriefing(this.app, payload);
  }

  private async notifyStale(event: InboundEvent): Promise<void> {
    if (event.kind === "button") {
      await this.safely(() => this.telegram.answerCallbackQuery(event.callbackQueryId!, "That button expired."));
      return;
    }
    const when = new Date(event.sentAt).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: this.repo.settings().tz,
    });
    await this.safely(() =>
      this.telegram.sendMessage(
        event.chatId,
        `I missed your message from ${when} while I was offline, so I didn't act on it. Please resend it if it's still needed.`,
        { replyTo: event.messageId ?? undefined },
      ),
    );
  }

  private async notifyIncomplete(event: InboundEvent, effects: string): Promise<void> {
    if (event.kind === "button" && event.callbackQueryId) {
      await this.safely(() => this.telegram.answerCallbackQuery(event.callbackQueryId!, "Something went wrong."));
    }
    const text = effects
      ? `I was interrupted before I could finish, but I had already done this:\n${escapeHtml(effects)}\n\nCheck and resend anything that's missing.`
      : "Sorry, something went wrong and I couldn't finish that. Please try again.";
    await this.safely(() => this.telegram.sendMessage(event.chatId, text, { replyTo: event.messageId ?? undefined }));
  }

  private async safely(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      console.error("telegram notify failed", err instanceof Error ? err.message : err);
    }
  }

  private housekeeping(): void {
    this.repo.pruneUpdates(this.clock() - UPDATE_RETENTION_MS);
    this.repo.pruneMessages(MESSAGE_RETENTION);
    this.repo.run(`DELETE FROM undo_log WHERE created_at < ?`, this.clock() - UNDO_RETENTION_MS);
    prunePending(this.app);
  }
}
