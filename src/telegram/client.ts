import { chunk, stripHtml } from "./format";

export interface InlineButton {
  text: string;
  data: string;
}

export type InlineKeyboard = InlineButton[][];

export interface SendOptions {
  /** Inline keyboard attached to the last chunk. */
  buttons?: InlineKeyboard;
  /** Text is Telegram HTML (default). Set false to send as-is. */
  html?: boolean;
  replyTo?: number;
}

export interface BotCommand {
  command: string;
  description: string;
}

export interface WebhookInfo {
  url: string;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
  allowed_updates?: string[];
}

export class TelegramError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`Telegram ${method} failed (${status}): ${description}`);
    this.name = "TelegramError";
  }
}

interface ApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

const CALLBACK_DATA_MAX_BYTES = 64;
const MAX_RETRY_AFTER_SECONDS = 10;

export class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
  ) {}

  async call<T>(method: string, body: Record<string, unknown> | FormData): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        ...(body instanceof FormData
          ? { body }
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as ApiResponse<T>;
      if (data.ok) return data.result as T;

      const retryAfter = data.parameters?.retry_after;
      const status = data.error_code ?? res.status;
      if (status === 429 && attempt === 1 && retryAfter !== undefined && retryAfter <= MAX_RETRY_AFTER_SECONDS) {
        await new Promise((r) => setTimeout(r, retryAfter * 1000));
        continue;
      }
      throw new TelegramError(method, status, data.description ?? res.statusText, retryAfter);
    }
  }

  /** Sends text split into 4096-character chunks. Returns the sent message IDs. */
  async sendMessage(chatId: number, text: string, opts: SendOptions = {}): Promise<number[]> {
    const html = opts.html ?? true;
    const parts = chunk(text);
    const ids: number[] = [];
    for (const [i, part] of parts.entries()) {
      const isLast = i === parts.length - 1;
      const body: Record<string, unknown> = {
        chat_id: chatId,
        text: part,
        link_preview_options: { is_disabled: true },
      };
      if (html) body.parse_mode = "HTML";
      if (i === 0 && opts.replyTo) body.reply_parameters = { message_id: opts.replyTo, allow_sending_without_reply: true };
      if (isLast && opts.buttons) body.reply_markup = toReplyMarkup(opts.buttons);
      ids.push(await this.sendWithPlainFallback(body));
    }
    return ids;
  }

  private async sendWithPlainFallback(body: Record<string, unknown>): Promise<number> {
    try {
      const msg = await this.call<{ message_id: number }>("sendMessage", body);
      return msg.message_id;
    } catch (err) {
      if (!(err instanceof TelegramError) || err.status !== 400 || body.parse_mode === undefined) throw err;
      const { parse_mode: _, ...plain } = body;
      const msg = await this.call<{ message_id: number }>("sendMessage", {
        ...plain,
        text: stripHtml(String(body.text)),
      });
      return msg.message_id;
    }
  }

  /** Replaces a bot message's text and buttons; pass no buttons to remove them. */
  async editMessageText(chatId: number, messageId: number, text: string, buttons?: InlineKeyboard): Promise<void> {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text: chunk(text)[0],
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    };
    if (buttons) body.reply_markup = toReplyMarkup(buttons);
    try {
      await this.call("editMessageText", body);
    } catch (err) {
      if (err instanceof TelegramError && err.description.includes("message is not modified")) return;
      throw err;
    }
  }

  /** Replaces a message's buttons; pass none to remove them. */
  async setButtons(chatId: number, messageId: number, buttons?: InlineKeyboard): Promise<void> {
    const body: Record<string, unknown> = { chat_id: chatId, message_id: messageId };
    if (buttons?.length) body.reply_markup = toReplyMarkup(buttons);
    try {
      await this.call("editMessageReplyMarkup", body);
    } catch (err) {
      if (err instanceof TelegramError && err.status === 400) return;
      throw err;
    }
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.call("answerCallbackQuery", text ? { callback_query_id: callbackQueryId, text } : { callback_query_id: callbackQueryId });
  }

  async sendChatAction(chatId: number, action: "typing" | "upload_document" = "typing"): Promise<void> {
    await this.call("sendChatAction", { chat_id: chatId, action });
  }

  async sendDocument(chatId: number, filename: string, content: string, caption?: string): Promise<void> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("document", new Blob([content], { type: "application/json" }), filename);
    if (caption) form.set("caption", caption);
    await this.call("sendDocument", form);
  }

  async setWebhook(params: {
    url: string;
    secret_token: string;
    allowed_updates: string[];
    drop_pending_updates: boolean;
  }): Promise<void> {
    await this.call("setWebhook", params);
  }

  async setMyCommands(commands: BotCommand[]): Promise<void> {
    await this.call("setMyCommands", { commands });
  }

  async getWebhookInfo(): Promise<WebhookInfo> {
    return this.call<WebhookInfo>("getWebhookInfo", {});
  }
}

function toReplyMarkup(buttons: InlineKeyboard) {
  const encoder = new TextEncoder();
  return {
    inline_keyboard: buttons.map((row) =>
      row.map((b) => {
        if (encoder.encode(b.data).length > CALLBACK_DATA_MAX_BYTES) {
          throw new Error(`callback_data too long: ${b.data}`);
        }
        return { text: b.text, callback_data: b.data };
      }),
    ),
  };
}
