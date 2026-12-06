import { evictDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { SCHEMA_VERSION, migrate } from "../src/db/schema";
import type { TgUpdate } from "../src/telegram/types";
import type { Assistant } from "../src/assistant";
import {
  assistantStub,
  inAssistant,
  mockModel,
  mockTelegram,
  postWebhook,
  textResult,
  textUpdate,
  waitFor,
} from "./helpers";

let tg: ReturnType<typeof mockTelegram> | undefined;
afterEach(() => tg?.restore());

function withMockModel(a: Assistant): Assistant {
  a.modelFactory = () => mockModel([textResult("ok")]);
  return a;
}

function store(update: TgUpdate) {
  return inAssistant((a) => a.repo.insertUpdate(update.update_id, JSON.stringify(update)));
}

describe("receiveUpdate", () => {
  it("handles a re-delivered update once", async () => {
    tg = mockTelegram();
    const update = textUpdate("hello there");
    expect((await postWebhook(update)).status).toBe(200);
    expect((await postWebhook(update)).status).toBe(200);

    await waitFor(() => inAssistant((a) => a.repo.getUpdate(update.update_id)?.status === "done"));
    await new Promise((r) => setTimeout(r, 200));
    expect(tg.sent()).toHaveLength(1);
  });
});

describe("migrations", () => {
  it("re-running is a no-op and data survives a restart", async () => {
    await inAssistant((a, state) => {
      a.repo.setSetting("city", "Pune");
      expect(migrate(state.storage)).toBe(SCHEMA_VERSION);
      expect(migrate(state.storage)).toBe(SCHEMA_VERSION);
    });
    await evictDurableObject(assistantStub());
    const city = await inAssistant((a) => {
      const version = a.repo.one<{ version: number }>(`SELECT version FROM schema_version`)?.version;
      expect(version).toBe(SCHEMA_VERSION);
      return a.repo.getSetting("city");
    });
    expect(city).toBe("Pune");
  });
});

describe("processUpdate", () => {
  it("reports what was done instead of re-running an interrupted turn", async () => {
    tg = mockTelegram();
    const update = textUpdate("add milk and eggs");
    await store(update);
    await inAssistant((a) => {
      a.repo.startUpdateAttempt(update.update_id);
      a.repo.recordEffect(update.update_id, "Added to shopping: milk");
    });

    await inAssistant((a) => withMockModel(a).processUpdate({ updateId: update.update_id }));

    const sent = tg.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("interrupted");
    expect(sent[0]).toContain("Added to shopping: milk");
    const row = await inAssistant((a) => a.repo.getUpdate(update.update_id));
    expect(row?.status).toBe("done");
  });

  it("rethrows a first failure with no side effects so the job is retried", async () => {
    let failures = 1;
    tg = mockTelegram((call) =>
      call.method === "sendMessage" && failures-- > 0 ? Response.json({ ok: false, error_code: 502, description: "Bad Gateway" }, { status: 502 }) : undefined,
    );
    const update = textUpdate("hi");
    await store(update);

    await expect(inAssistant((a) => withMockModel(a).processUpdate({ updateId: update.update_id }))).rejects.toThrow(/Bad Gateway/);
    expect((await inAssistant((a) => a.repo.getUpdate(update.update_id)))?.status).toBe("pending");

    await inAssistant((a) => withMockModel(a).processUpdate({ updateId: update.update_id }));
    const row = await inAssistant((a) => a.repo.getUpdate(update.update_id));
    expect(row?.status).toBe("done");
    expect(row?.attempts).toBe(2);
  });

  it("gives up after the last attempt and tells the user", async () => {
    tg = mockTelegram((call) =>
      call.method === "sendMessage" && !String(call.body.text).includes("went wrong")
        ? Response.json({ ok: false, error_code: 502, description: "Bad Gateway" }, { status: 502 })
        : undefined,
    );
    const update = textUpdate("hi");
    await store(update);
    await expect(inAssistant((a) => withMockModel(a).processUpdate({ updateId: update.update_id }))).rejects.toThrow();
    await inAssistant((a) => withMockModel(a).processUpdate({ updateId: update.update_id }));

    const row = await inAssistant((a) => a.repo.getUpdate(update.update_id));
    expect(row?.status).toBe("failed");
    expect(tg.sent().at(-1)).toContain("something went wrong");
  });

  it("does not act on updates older than 10 minutes", async () => {
    tg = mockTelegram();
    const update = textUpdate("remind me to call mom", { date: Math.floor(Date.now() / 1000) - 20 * 60 });
    await store(update);
    await inAssistant((a) => withMockModel(a).processUpdate({ updateId: update.update_id }));

    expect(tg.sent()).toHaveLength(1);
    expect(tg.sent()[0]).toContain("missed your message");
    expect((await inAssistant((a) => a.repo.getUpdate(update.update_id)))?.status).toBe("skipped");
  });

  it("skips updates that are already finished", async () => {
    tg = mockTelegram();
    const update = textUpdate("hello");
    await store(update);
    await inAssistant((a) => a.repo.finishUpdate(update.update_id, "done"));
    await inAssistant((a) => withMockModel(a).processUpdate({ updateId: update.update_id }));
    expect(tg.calls).toHaveLength(0);
  });

  it("remembers the chat ID", async () => {
    tg = mockTelegram();
    const update = textUpdate("hello");
    await store(update);
    await inAssistant((a) => withMockModel(a).processUpdate({ updateId: update.update_id }));
    expect(await inAssistant((a) => a.repo.settings().chatId)).toBe(111);
  });
});
