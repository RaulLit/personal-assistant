import { describe, expect, it, vi } from "vitest";
import { TelegramClient, TelegramError } from "../src/telegram/client";
import { chunk, escapeHtml, stripHtml } from "../src/telegram/format";
import { toInboundEvent, type TgUpdate } from "../src/telegram/types";

const user = { id: 111, is_bot: false, first_name: "Me" };
const privateChat = { id: 111, type: "private" as const };

function textUpdate(text: string, extra: Record<string, unknown> = {}): TgUpdate {
  return {
    update_id: 1,
    message: { message_id: 10, from: user, chat: privateChat, date: 1_700_000_000, text, ...extra },
  };
}

describe("toInboundEvent", () => {
  it("parses plain text", () => {
    const ev = toInboundEvent(textUpdate("buy milk"))!;
    expect(ev).toMatchObject({
      updateId: 1,
      userId: 111,
      chatId: 111,
      chatType: "private",
      sentAt: 1_700_000_000_000,
      kind: "text",
      text: "buy milk",
      isForwarded: false,
      command: null,
      messageId: 10,
    });
  });

  it("parses commands with args and @botname", () => {
    const ev = toInboundEvent(
      textUpdate("/Remind@my_bot tomorrow 9am call mom", {
        entities: [{ type: "bot_command", offset: 0, length: 14 }],
      }),
    )!;
    expect(ev.kind).toBe("command");
    expect(ev.command).toBe("remind");
    expect(ev.args).toBe("tomorrow 9am call mom");
  });

  it("parses commands without entities", () => {
    const ev = toInboundEvent(textUpdate("/tasks"))!;
    expect(ev).toMatchObject({ kind: "command", command: "tasks", args: "" });
  });

  it("does not treat a mid-text slash or a forwarded command as a command", () => {
    expect(toInboundEvent(textUpdate("and/or"))!.kind).toBe("text");
    const fwd = toInboundEvent(textUpdate("/start", { forward_origin: { type: "user" } }))!;
    expect(fwd.kind).toBe("text");
    expect(fwd.isForwarded).toBe(true);
  });

  it("parses button taps using the receive time", () => {
    const ev = toInboundEvent(
      {
        update_id: 2,
        callback_query: {
          id: "cb1",
          from: user,
          data: "done:r:5",
          message: { message_id: 77, chat: privateChat, date: 1 },
        },
      },
      123_456,
    )!;
    expect(ev).toMatchObject({
      kind: "button",
      callbackData: "done:r:5",
      callbackQueryId: "cb1",
      messageId: 77,
      sentAt: 123_456,
      chatType: "private",
    });
  });

  it("marks non-text messages unsupported and ignores edits", () => {
    const photo: TgUpdate = {
      update_id: 3,
      message: { message_id: 11, from: user, chat: privateChat, date: 1, caption: "look" },
    };
    expect(toInboundEvent(photo)!.kind).toBe("unsupported");
    expect(toInboundEvent({ update_id: 4, edited_message: textUpdate("x").message })).toBeNull();
  });

  it("reports the chat type of group messages", () => {
    const ev = toInboundEvent(textUpdate("hi", { chat: { id: -5, type: "group" } }))!;
    expect(ev.chatType).toBe("group");
  });
});

describe("format", () => {
  it("escapes HTML special characters", () => {
    expect(escapeHtml(`<b>"Tom" & Jerry</b>`)).toBe("&lt;b&gt;&quot;Tom&quot; &amp; Jerry&lt;/b&gt;");
  });

  it("strips HTML back to plain text", () => {
    expect(stripHtml("<b>Hi</b> &amp; &lt;bye&gt;")).toBe("Hi & <bye>");
  });

  it("leaves short text as a single chunk", () => {
    expect(chunk("hello")).toEqual(["hello"]);
    expect(chunk("")).toEqual([""]);
  });

  it("splits on line boundaries within the limit", () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(30)}`);
    const parts = chunk(lines.join("\n"), 200);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(200);
    expect(parts.join("\n")).toBe(lines.join("\n"));
  });

  it("hard-splits long words without breaking entities or surrogate pairs", () => {
    const text = "a".repeat(30) + "&amp;" + "b".repeat(40);
    const parts = chunk(text, 32);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(32);
      expect(p).not.toMatch(/&[a-z]*$/);
    }
    expect(parts.join("")).toBe(text);

    const emoji = "a".repeat(31) + "😀" + "c".repeat(10);
    const eparts = chunk(emoji, 32);
    expect(eparts[0]).toBe("a".repeat(31));
    expect(eparts.join("")).toBe(emoji);
  });
});

function okResponse(result: unknown) {
  return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
}

function errResponse(code: number, description: string, extra: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ ok: false, error_code: code, description, ...extra }), { status: code });
}

function bodies(fetchMock: { mock: { calls: unknown[][] } }) {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
}

describe("TelegramClient", () => {
  it("sends HTML with buttons on the last chunk", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => okResponse({ message_id: 1 }));
    const tg = new TelegramClient("T", fetchMock as unknown as typeof fetch);
    const text = Array.from({ length: 300 }, (_, i) => `row ${i} ${"y".repeat(20)}`).join("\n");
    await tg.sendMessage(5, text, { buttons: [[{ text: "Undo", data: "undo:1" }]] });

    const sent = bodies(fetchMock);
    expect(sent.length).toBeGreaterThan(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.telegram.org/botT/sendMessage");
    expect(sent.every((b) => b.parse_mode === "HTML" && b.chat_id === 5)).toBe(true);
    expect(sent.slice(0, -1).every((b) => b.reply_markup === undefined)).toBe(true);
    expect(sent.at(-1).reply_markup).toEqual({ inline_keyboard: [[{ text: "Undo", callback_data: "undo:1" }]] });
  });

  it("retries as plain text when Telegram rejects the HTML", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(400, "Bad Request: can't parse entities"))
      .mockResolvedValueOnce(okResponse({ message_id: 9 }));
    const tg = new TelegramClient("T", fetchMock as unknown as typeof fetch);
    const ids = await tg.sendMessage(5, "<b>broken &amp; text");

    expect(ids).toEqual([9]);
    const [first, second] = bodies(fetchMock);
    expect(first.parse_mode).toBe("HTML");
    expect(second.parse_mode).toBeUndefined();
    expect(second.text).toBe("broken & text");
  });

  it("does not retry plain-text sends or non-400 errors", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => errResponse(403, "Forbidden: bot was blocked by the user"));
    const tg = new TelegramClient("T", fetchMock as unknown as typeof fetch);
    await expect(tg.sendMessage(5, "hi")).rejects.toBeInstanceOf(TelegramError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("waits and retries once on a short 429", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(errResponse(429, "Too Many Requests", { parameters: { retry_after: 1 } }))
        .mockResolvedValueOnce(okResponse({ message_id: 3 }));
      const tg = new TelegramClient("T", fetchMock as unknown as typeof fetch);
      const pending = tg.sendMessage(5, "hi", { html: false });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toEqual([3]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects callback data longer than 64 bytes", async () => {
    const tg = new TelegramClient("T", vi.fn() as unknown as typeof fetch);
    await expect(tg.sendMessage(5, "x", { buttons: [[{ text: "b", data: "d".repeat(65) }]] })).rejects.toThrow(
      /callback_data too long/,
    );
  });

  it("ignores 'message is not modified' on edits", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => errResponse(400, "Bad Request: message is not modified"));
    const tg = new TelegramClient("T", fetchMock as unknown as typeof fetch);
    await expect(tg.editMessageText(5, 6, "same")).resolves.toBeUndefined();
  });

  it("uploads documents as multipart form data", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => okResponse({ message_id: 1 }));
    const tg = new TelegramClient("T", fetchMock as unknown as typeof fetch);
    await tg.sendDocument(5, "export.json", '{"a":1}', "Backup");
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const form = init.body as FormData;
    expect(form.get("chat_id")).toBe("5");
    expect(form.get("caption")).toBe("Backup");
    const file = form.get("document") as File;
    expect(file.name).toBe("export.json");
    expect(await file.text()).toBe('{"a":1}');
  });
});
