import type { LanguageModelV4Content, LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { vi } from "vitest";
import type { Assistant } from "../src/assistant";
import type { TgUpdate } from "../src/telegram/types";

export const OWNER_ID = 111;
export const WEBHOOK_SECRET = "test-secret-0123456789abcdef0123456789";

export interface TgCall {
  method: string;
  body: Record<string, unknown>;
}

/**
 * Intercepts Telegram Bot API calls made with the global fetch. Other hosts go to `other`,
 * or get a 404 when it returns nothing.
 */
export function mockTelegram(
  handler?: (call: TgCall) => unknown,
  other?: (url: URL) => Response | Promise<Response> | undefined,
) {
  const calls: TgCall[] = [];
  let nextId = 1000;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.telegram.org") return (await other?.(url)) ?? new Response("not mocked", { status: 404 });
    const method = url.pathname.split("/").pop()!;
    const raw = init?.body;
    const body =
      raw instanceof FormData
        ? Object.fromEntries([...raw.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `[file ${(v as File).name}]`]))
        : raw
          ? (JSON.parse(String(raw)) as Record<string, unknown>)
          : {};
    const call = { method, body };
    calls.push(call);
    const custom = handler?.(call);
    if (custom instanceof Response) return custom;
    const result = custom ?? (method === "sendMessage" ? { message_id: nextId++ } : true);
    return Response.json({ ok: true, result });
  });
  return {
    calls,
    spy,
    sent: () => calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text)),
    restore: () => spy.mockRestore(),
  };
}

let updateSeq = 1;
export function nextUpdateId(): number {
  return updateSeq++;
}

export function textUpdate(
  text: string,
  opts: { updateId?: number; userId?: number; chatType?: "private" | "group"; date?: number } = {},
): TgUpdate {
  const userId = opts.userId ?? OWNER_ID;
  const isCommand = text.startsWith("/");
  const cmdLen = isCommand ? text.split(/\s/)[0]!.length : 0;
  return {
    update_id: opts.updateId ?? nextUpdateId(),
    message: {
      message_id: Math.floor(Math.random() * 1e6),
      from: { id: userId, is_bot: false, first_name: "Test" },
      chat: { id: opts.chatType === "group" ? -100 : userId, type: opts.chatType ?? "private" },
      date: opts.date ?? Math.floor(Date.now() / 1000),
      text,
      ...(isCommand ? { entities: [{ type: "bot_command", offset: 0, length: cmdLen }] } : {}),
    },
  };
}

export function buttonUpdate(
  data: string,
  opts: { updateId?: number; messageId?: number; text?: string; keyboard?: { text: string; data: string }[][] } = {},
): TgUpdate {
  return {
    update_id: opts.updateId ?? nextUpdateId(),
    callback_query: {
      id: `cb-${Math.random()}`,
      from: { id: OWNER_ID, is_bot: false, first_name: "Test" },
      data,
      message: {
        message_id: opts.messageId ?? 1,
        chat: { id: OWNER_ID, type: "private" },
        date: 0,
        text: opts.text,
        reply_markup: opts.keyboard
          ? { inline_keyboard: opts.keyboard.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) }
          : undefined,
      },
    },
  };
}

/** The inline keyboard of a recorded Telegram call, as { text, data } buttons. */
export function keyboardOf(call: TgCall | undefined): { text: string; data: string }[][] {
  const markup = call?.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] } | undefined;
  return (markup?.inline_keyboard ?? []).map((row) => row.map((b) => ({ text: b.text, data: b.callback_data })));
}

export function postWebhook(update: unknown, secret: string | null = WEBHOOK_SECRET): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret !== null) headers["X-Telegram-Bot-Api-Secret-Token"] = secret;
  return exports.default.fetch("https://example.com/telegram/webhook", {
    method: "POST",
    headers,
    body: JSON.stringify(update),
  });
}

export function assistantStub(name: string = String(OWNER_ID)) {
  return env.ASSISTANT.get(env.ASSISTANT.idFromName(name));
}

export function inAssistant<R>(
  fn: (a: Assistant, state: DurableObjectState) => R | Promise<R>,
  name?: string,
): Promise<R> {
  return runInDurableObject(assistantStub(name), (instance: Assistant, state) => fn(instance, state));
}

export function generateResult(
  content: LanguageModelV4Content[],
  usage: { input: number; output: number } = { input: 1000, output: 100 },
): LanguageModelV4GenerateResult {
  const hasToolCall = content.some((c) => c.type === "tool-call");
  return {
    content,
    finishReason: { unified: hasToolCall ? "tool-calls" : "stop", raw: undefined },
    usage: {
      inputTokens: { total: usage.input, noCache: usage.input, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: usage.output, text: usage.output, reasoning: 0 },
    },
    warnings: [],
  };
}

export function textResult(text: string, usage?: { input: number; output: number }) {
  return generateResult([{ type: "text", text }], usage);
}

export function toolCallResult(toolName: string, input: unknown, id = `call-${Math.random()}`) {
  return generateResult([{ type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) }]);
}

/** A mock model that returns the given results in order (the last one repeats). */
export function mockModel(results: LanguageModelV4GenerateResult[], modelId = "@cf/zai-org/glm-4.7-flash") {
  let i = 0;
  return new MockLanguageModelV4({
    modelId,
    doGenerate: async () => results[Math.min(i++, results.length - 1)]!,
  });
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}
