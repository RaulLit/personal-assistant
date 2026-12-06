import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAllowedUser, secretMatches } from "../src/auth";
import { inAssistant, mockTelegram, postWebhook, textUpdate, waitFor } from "./helpers";

let tg: ReturnType<typeof mockTelegram>;
beforeEach(() => {
  tg = mockTelegram();
});
afterEach(() => tg.restore());

describe("routes", () => {
  it("serves /health", async () => {
    const res = await exports.default.fetch("https://example.com/health");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("does not expose the agent router or other paths", async () => {
    for (const [method, path] of [
      ["GET", "/agents/assistant/111"],
      ["POST", "/agents/assistant/111"],
      ["GET", "/telegram/webhook"],
      ["GET", "/"],
      ["POST", "/health"],
    ] as const) {
      const res = await exports.default.fetch(`https://example.com${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });
});

describe("webhook", () => {
  it("rejects a missing or wrong secret with 401", async () => {
    expect((await postWebhook(textUpdate("hi"), null)).status).toBe(401);
    expect((await postWebhook(textUpdate("hi"), "wrong")).status).toBe(401);
    expect((await postWebhook(textUpdate("hi"), "test-secret-0123456789abcdef012345678X")).status).toBe(401);
  });

  it("ignores strangers without reaching the agent", async () => {
    const update = textUpdate("hello", { userId: 999 });
    const res = await postWebhook(update);
    expect(res.status).toBe(200);
    const stored = await inAssistant((a) => a.repo.getUpdate(update.update_id), "999");
    expect(stored).toBeUndefined();
    expect(tg.calls).toHaveLength(0);
  });

  it("ignores the owner's group chats", async () => {
    const update = textUpdate("hello", { chatType: "group" });
    const res = await postWebhook(update);
    expect(res.status).toBe(200);
    expect(await inAssistant((a) => a.repo.getUpdate(update.update_id))).toBeUndefined();
    expect(tg.calls).toHaveLength(0);
  });

  it("forwards the owner's private messages to the agent", async () => {
    const update = textUpdate("hello");
    const res = await postWebhook(update);
    expect(res.status).toBe(200);
    const row = await inAssistant((a) => a.repo.getUpdate(update.update_id));
    expect(row?.update_id).toBe(update.update_id);
    await waitFor(async () => tg.sent().length > 0);
  });

  it("returns 400 for a malformed body with a valid secret", async () => {
    const res = await exports.default.fetch("https://example.com/telegram/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "test-secret-0123456789abcdef0123456789" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
  });
});

describe("auth helpers", () => {
  it("compares secrets exactly and fails closed when unset", () => {
    expect(secretMatches("abc", "abc")).toBe(true);
    expect(secretMatches("abd", "abc")).toBe(false);
    expect(secretMatches("ab", "abc")).toBe(false);
    expect(secretMatches("", "")).toBe(false);
    expect(secretMatches("abc", undefined)).toBe(false);
  });

  it("parses the allow list", () => {
    expect(isAllowedUser(111, "111")).toBe(true);
    expect(isAllowedUser(222, " 111 , 222 ")).toBe(true);
    expect(isAllowedUser(333, "111,222")).toBe(false);
    expect(isAllowedUser(111, "")).toBe(false);
  });
});
