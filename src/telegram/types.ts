export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
  language_code?: string;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
}

export interface TgMessageEntity {
  type: string;
  offset: number;
  length: number;
}

export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  text?: string;
  caption?: string;
  entities?: TgMessageEntity[];
  forward_origin?: unknown;
  forward_date?: number;
  reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] };
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export type InboundKind = "text" | "command" | "button" | "unsupported";

export interface InboundEvent {
  updateId: number;
  userId: number;
  chatId: number;
  chatType: TgChat["type"];
  /** Unix epoch milliseconds. Button taps carry no timestamp, so they use the receive time. */
  sentAt: number;
  kind: InboundKind;
  /** The user's text; for buttons, the plain text of the bot message carrying the button. */
  text: string;
  isForwarded: boolean;
  /** Lowercase command name without the slash or @botname suffix. */
  command: string | null;
  args: string;
  callbackData: string | null;
  callbackQueryId: string | null;
  /** The message the event refers to: the user's message, or the bot message carrying the tapped button. */
  messageId: number | null;
  /** Buttons only: the keyboard currently on that message. */
  keyboard?: { text: string; data: string }[][];
}

/** Returns null for update types the assistant does not handle (edits, channel posts, ...). */
export function toInboundEvent(update: TgUpdate, receivedAt: number = Date.now()): InboundEvent | null {
  const cb = update.callback_query;
  if (cb) {
    const chat = cb.message?.chat;
    if (!chat) return null;
    return {
      updateId: update.update_id,
      userId: cb.from.id,
      chatId: chat.id,
      chatType: chat.type,
      sentAt: receivedAt,
      kind: "button",
      text: cb.message?.text ?? "",
      isForwarded: false,
      command: null,
      args: "",
      callbackData: cb.data ?? null,
      callbackQueryId: cb.id,
      messageId: cb.message?.message_id ?? null,
      keyboard: (cb.message?.reply_markup?.inline_keyboard ?? []).map((row) =>
        row.filter((b) => b.callback_data !== undefined).map((b) => ({ text: b.text, data: b.callback_data! })),
      ),
    };
  }

  const msg = update.message;
  if (!msg?.from) return null;

  const base = {
    updateId: update.update_id,
    userId: msg.from.id,
    chatId: msg.chat.id,
    chatType: msg.chat.type,
    sentAt: msg.date * 1000,
    isForwarded: msg.forward_origin !== undefined || msg.forward_date !== undefined,
    callbackData: null,
    callbackQueryId: null,
    messageId: msg.message_id,
  };

  const text = msg.text;
  if (text === undefined) {
    return { ...base, kind: "unsupported", text: msg.caption ?? "", command: null, args: "" };
  }

  const parsed = base.isForwarded ? null : parseCommand(text, msg.entities);
  if (parsed) {
    return { ...base, kind: "command", text, command: parsed.command, args: parsed.args };
  }
  return { ...base, kind: "text", text, command: null, args: "" };
}

function parseCommand(
  text: string,
  entities: TgMessageEntity[] | undefined,
): { command: string; args: string } | null {
  const first = entities?.find((e) => e.offset === 0 && e.type === "bot_command");
  const head = first ? text.slice(0, first.length) : /^\/[A-Za-z0-9_]+(@[A-Za-z0-9_]+)?/.exec(text)?.[0];
  if (!head || !head.startsWith("/")) return null;
  const command = head.slice(1).split("@")[0]!.toLowerCase();
  if (!command) return null;
  return { command, args: text.slice(head.length).trim() };
}
