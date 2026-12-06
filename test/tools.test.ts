import { DateTime } from "luxon";
import { afterEach, describe, expect, it } from "vitest";
import { newToolContext, type ToolContext } from "../src/agent/tools/context";
import { buildTools } from "../src/agent/tools/index";
import { TOOL_SPECS } from "../src/agent/tools/specs";
import type { Assistant } from "../src/assistant";
import { ftsQuery } from "../src/db/fts";
import { looksSecret, parseMemoryDate } from "../src/memory";
import { executePending } from "../src/pending";
import { parseClock } from "../src/profile";
import { applyUndo } from "../src/undo";
import { inAssistant, mockModel, mockTelegram, OWNER_ID, textResult, textUpdate, toolCallResult, generateResult } from "./helpers";

let tg: ReturnType<typeof mockTelegram> | undefined;
afterEach(() => tg?.restore());

const TZ = "Asia/Kolkata";
const turn = { updateId: null, chatId: OWNER_ID };

async function reset(a: Assistant) {
  for (const s of await a.listSchedules()) await a.cancelSchedule(s.id);
  for (const t of ["reminders", "tasks", "notes", "memories", "undo_log", "pending_actions", "messages", "settings", "usage_daily"]) {
    a.repo.run(`DELETE FROM ${t}`);
  }
  a.clock = () => Date.now();
  a.repo.setSetting("chat_id", OWNER_ID);
  a.repo.setSetting("tz", TZ);
  a.repo.setSetting("onboarded", true);
}

type Tools = ReturnType<typeof buildTools>;
async function call<N extends keyof Tools>(ctx: ToolContext, name: N, input: unknown): Promise<string> {
  const tools = buildTools(ctx);
  const t = tools[name] as unknown as { execute: (i: unknown, o: unknown) => Promise<string> };
  return t.execute(input, { toolCallId: "t1", messages: [], context: {} });
}

describe("pure helpers", () => {
  it("refuses secrets but keeps ordinary facts", () => {
    for (const s of [
      "card 4111 1111 1111 1111",
      "my OTP is 482913",
      "wifi password is hunter2",
      "bank pin: 4821",
      "my api key is sk-abcdefghijklmnop1234",
      "CVV 123",
    ]) {
      expect(looksSecret(s), s).toBe(true);
    }
    for (const s of ["Mom's birthday is 12 March", "Call 98765 43210 for the plumber", "Prefers tea over coffee", "Order #1234567890123 shipped"]) {
      expect(looksSecret(s), s).toBe(false);
    }
  });

  it("builds safe full-text queries", () => {
    expect(ftsQuery("What is my wife's name?")).toBe('"wife"* OR "name"*');
    expect(ftsQuery('a "quoted" OR NEAR(x)')).toBe('"quoted"* OR "near"*');
    expect(ftsQuery("the and of")).toBeNull();
  });

  it("parses clock times and memory dates", () => {
    expect(parseClock("7")).toBe("07:00");
    expect(parseClock("7:30am")).toBe("07:30");
    expect(parseClock("7.30 pm")).toBe("19:30");
    expect(parseClock("12am")).toBe("00:00");
    expect(parseClock("25:00")).toBeNull();
    expect(parseMemoryDate("03-12")).toEqual({ md: "03-12", year: null });
    expect(parseMemoryDate("1990-02-29")).toEqual({ md: "02-29", year: 1990 });
    expect(parseMemoryDate("02-30")).toBeNull();
  });

  it("keeps tool schemas small", () => {
    expect(Object.keys(TOOL_SPECS)).toHaveLength(16);
    const size = JSON.stringify(Object.values(TOOL_SPECS).map((s) => s.description)).length;
    expect(size).toBeLessThan(2000);
  });
});

describe("tools against the repository", () => {
  it("remember upserts by kind and subject, refuses secrets, and undoes", async () => {
    await inAssistant(async (a) => {
      await reset(a);
      const ctx = newToolContext(a.app, turn);
      expect(await call(ctx, "remember", { kind: "person", subject: "Wife's name", content: "Wife's name is Priya", pinned: true })).toBe(
        "Noted: Wife's name is Priya. (Shown to the user.)",
      );
      await call(ctx, "remember", { kind: "person", subject: "wife's name", content: "Wife's name is Priya Sharma" });
      expect(await call(ctx, "remember", { kind: "person", subject: "WIFE'S NAME", content: "Wife's name is Priya Sharma" })).toBe(
        "Already up to date.",
      );
      const rows = a.repo.all<{ content: string; pinned: number }>(`SELECT content, pinned FROM memories WHERE status = 'active'`);
      expect(rows).toEqual([{ content: "Wife's name is Priya Sharma", pinned: 1 }]);

      expect(await call(ctx, "remember", { kind: "fact", subject: "bank", content: "Bank PIN is 4821" })).toMatch(/^Not done: Not saved/);
      expect(ctx.effects.map((e) => e.line)).toEqual(["Noted: Wife's name is Priya", "Noted: Wife's name is Priya Sharma"]);

      applyUndo(a.repo, ctx.effects[1]!.undoId!);
      expect(a.repo.one(`SELECT content FROM memories WHERE status = 'active'`)).toEqual({ content: "Wife's name is Priya" });
      applyUndo(a.repo, ctx.effects[0]!.undoId!);
      expect(a.repo.all(`SELECT id FROM memories WHERE status = 'active'`)).toEqual([]);

      await call(ctx, "remember", { kind: "date", subject: "Mom's birthday", content: "Mom's birthday is 12 March", date: "1965-03-12" });
      expect(await call(ctx, "search_memory", { query: "when is mom's birthday" })).toMatch(/Mom's birthday: Mom's birthday is 12 March \(1965-03-12\)/);
      expect(await call(ctx, "forget", { subject: "mom's birthday" })).toBe("Forgot: Mom's birthday. (Shown to the user.)");
    });
  });

  it("adds tasks to named lists with due dates, and completes by matching text", async () => {
    await inAssistant(async (a) => {
      await reset(a);
      const ctx = newToolContext(a.app, turn);
      const tomorrow = DateTime.now().setZone(TZ).plus({ days: 1 }).toISODate();
      expect(
        await call(ctx, "add_tasks", { items: [{ text: "milk" }, { text: "eggs" }], list: "Shopping list" }),
      ).toBe("Added to shopping: milk, eggs. (Shown to the user.)");
      await call(ctx, "add_tasks", { items: [{ text: "Renew passport", due: "tomorrow" }, { text: "Call bank", due: "someday maybe" }] });
      expect(a.repo.all(`SELECT text, list, due_date FROM tasks ORDER BY id`)).toEqual([
        { text: "milk", list: "shopping", due_date: null },
        { text: "eggs", list: "shopping", due_date: null },
        { text: "Renew passport", list: "todo", due_date: tomorrow },
        { text: "Call bank", list: "todo", due_date: null },
      ]);
      expect(ctx.effects[1]!.line).toBe('Added: Renew passport (due tomorrow), Call bank. I couldn\'t read the due date "someday maybe"');

      const list = await call(ctx, "list_tasks", {});
      expect(list.split("\n")[0]).toBe("Lists: todo (2), shopping (2)");
      expect(list).toContain("[shopping]");

      expect(await call(ctx, "complete_task", { match: "milk" })).toBe("Done: milk. (Shown to the user.)");
      await call(ctx, "add_tasks", { items: [{ text: "Call mom" }] });
      expect(await call(ctx, "complete_task", { match: "call" })).toMatch(/^Several tasks match; pick ids:\n#\d+ Call bank\n#\d+ Call mom$/);
    });
  });

  it("asks for confirmation before deleting more than 3 items", async () => {
    await inAssistant(async (a) => {
      await reset(a);
      const ctx = newToolContext(a.app, turn);
      await call(ctx, "add_tasks", { items: ["a", "b", "c", "d"].map((text) => ({ text })) });
      const ids = a.repo.all<{ id: number }>(`SELECT id FROM tasks`).map((r) => r.id);

      expect(await call(ctx, "delete_task", { ids })).toBe("Waiting for the user to tap Confirm to delete 4 tasks.");
      expect(a.repo.all(`SELECT id FROM tasks WHERE status = 'open'`)).toHaveLength(4);
      const confirm = ctx.buttons[0]![0]!.data;
      expect(ctx.buttons[0]!.map((b) => b.text)).toEqual(["Confirm: delete 4 tasks", "Cancel"]);

      const pendingId = Number(confirm.split(":")[1]);
      const result = await executePending(a.app, turn, pendingId);
      expect(result).toMatchObject({ ok: true, confirmation: "Deleted: a, b, c, d" });
      expect(a.repo.all(`SELECT id FROM tasks WHERE status = 'open'`)).toHaveLength(0);
      expect(await executePending(a.app, turn, pendingId)).toEqual({ ok: false, message: "That request was already handled." });

      expect(await call(ctx, "delete_task", { ids: ids.slice(0, 2) })).toBe("Not done: No matching tasks.");
    });
  });

  it("saves, searches and deletes notes", async () => {
    await inAssistant(async (a) => {
      await reset(a);
      const ctx = newToolContext(a.app, turn);
      await call(ctx, "save_note", { title: "Wifi at parents", body: "Network is HomeNet, router in the hall", tags: ["home"] });
      await call(ctx, "save_note", { body: "Book ideas: Dune, Piranesi" });
      expect(await call(ctx, "search_notes", { query: "router" })).toMatch(/^#\d+ Wifi at parents: Network is HomeNet, router in the hall \[home\]$/);
      expect(await call(ctx, "search_notes", { query: "piranesi" })).toMatch(/Book ideas/);
      expect(await call(ctx, "search_notes", { query: "nothing like this" })).toBe("No matching notes.");
      const id = a.repo.one<{ id: number }>(`SELECT id FROM notes WHERE title = ''`)!.id;
      expect(await call(ctx, "delete_note", { ids: [id] })).toBe("Deleted note: Book ideas: Dune, Piranesi. (Shown to the user.)");
      expect(await call(ctx, "search_notes", { query: "piranesi" })).toBe("No matching notes.");
    });
  });

  it("creates reminders from the user's words and recurring phrases", async () => {
    await inAssistant(async (a) => {
      await reset(a);
      const ctx = newToolContext(a.app, turn);
      expect(await call(ctx, "create_reminder", { text: "call mom", when: "tomorrow 9am" })).toMatch(
        /^Reminder set: #\d+ call mom: tomorrow 09:00\. \(Shown to the user\.\)$/,
      );
      expect(await call(ctx, "create_reminder", { text: "standup", when: "every weekday at 9:30" })).toMatch(
        /\(every weekday at 09:30\)/,
      );
      expect(
        await call(ctx, "create_reminder", { text: "rent", repeat: { freq: "monthly", month_day: 1, time: "10:00" } }),
      ).toMatch(/\(every month on the 1st at 10:00\)/);
      expect(await call(ctx, "create_reminder", { text: "x", when: "whenever" })).toMatch(/^Not done: I couldn't work out a time/);
      expect(await call(ctx, "create_reminder", { text: "x" })).toBe("Not done: No time given. Ask the user when.");

      const list = await call(ctx, "list_reminders", {});
      expect(list.split("\n")).toHaveLength(3);
      const id = Number(/#(\d+) call mom/.exec(list)![1]);
      expect(await call(ctx, "update_reminder", { id, when: "tomorrow 6pm" })).toMatch(/Updated: #\d+ call mom: tomorrow 18:00/);
      expect(await call(ctx, "cancel_reminder", { ids: [id] })).toBe("Cancelled: call mom. (Shown to the user.)");
    });
  });

  it("changes settings and re-arms the briefing", async () => {
    tg = mockTelegram(undefined, (url) =>
      url.hostname === "geocoding-api.open-meteo.com"
        ? Response.json({
            results: [{ name: "London", admin1: "England", country: "United Kingdom", latitude: 51.5, longitude: -0.12, timezone: "Europe/London" }],
          })
        : undefined,
    );
    await inAssistant(async (a) => {
      await reset(a);
      const ctx = newToolContext(a.app, turn);
      expect(await call(ctx, "update_settings", { city: "London", briefing_time: "6:45am" })).toBe(
        "Location set to London, England, United Kingdom (Europe/London). (Shown to the user.)\nMorning briefing set for 06:45 daily. (Shown to the user.)",
      );
      const s = a.repo.settings();
      expect(s).toMatchObject({ tz: "Europe/London", briefingTime: "06:45", city: "London, England, United Kingdom" });
      const job = (await a.listSchedules()).find((j) => j.id === s.briefingScheduleId)!;
      expect(DateTime.fromSeconds(job.time, { zone: "Europe/London" }).toFormat("HH:mm")).toBe("06:45");
      expect(ctx.effects.every((e) => e.undoId === null)).toBe(true);
    });
  });
});

describe("agent loop", () => {
  async function chat(a: Assistant, text: string) {
    const update = textUpdate(text);
    a.repo.insertUpdate(update.update_id, JSON.stringify(update));
    await a.processUpdate({ updateId: update.update_id });
    return a.repo.getUpdate(update.update_id)!;
  }

  it("runs a tool, then replies with a confirmation line and an Undo button", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      const model = mockModel([toolCallResult("create_reminder", { text: "call mom", when: "tomorrow 9am" }), textResult("Done.")]);
      a.modelFactory = () => model;
      const row = await chat(a, "remind me to call mom tomorrow at 9");

      expect(row.status).toBe("done");
      expect(row.side_effects).toBe(1);
      const reminder = a.repo.one<{ id: number; text: string }>(`SELECT id, text FROM reminders`)!;
      expect(tg!.sent()).toEqual([`✓ Reminder set: #${reminder.id} call mom: tomorrow 09:00`]);
      const markup = tg!.calls.at(-1)!.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] };
      expect(markup.inline_keyboard).toEqual([[{ text: "Undo", callback_data: expect.stringMatching(/^undo:\d+$/) }]]);

      expect(model.doGenerateCalls).toHaveLength(2);
      const first = model.doGenerateCalls[0]!;
      expect(first.tools?.map((t) => (t as { name: string }).name)).toContain("create_reminder");
      expect(JSON.stringify(first.prompt)).toContain(`(${TZ})`);
      expect(a.repo.recentMessages(1)[0]!.content).toBe(`✓ Reminder set: #${reminder.id} call mom: tomorrow 09:00`);
    });
  });

  it("numbers several changes and gives each its own Undo", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      a.modelFactory = () =>
        mockModel([
          generateResult([
            { type: "tool-call", toolCallId: "c1", toolName: "add_tasks", input: JSON.stringify({ items: [{ text: "milk" }], list: "shopping" }) },
            {
              type: "tool-call",
              toolCallId: "c2",
              toolName: "remember",
              input: JSON.stringify({ kind: "preference", subject: "milk", content: "Prefers oat milk" }),
            },
          ]),
          textResult("Added. Oat milk, right?"),
        ]);
      await chat(a, "add oat milk to shopping, I only drink oat milk");
      expect(tg!.sent()[0]).toBe("Added. Oat milk, right?\n\n1. Added to shopping: milk\n2. Noted: Prefers oat milk");
      const markup = tg!.calls.at(-1)!.body.reply_markup as { inline_keyboard: { text: string }[][] };
      expect(markup.inline_keyboard[0]!.map((b) => b.text)).toEqual(["Undo 1", "Undo 2"]);
    });
  });

  it("puts pinned and relevant memories in the prompt", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      const ctx = newToolContext(a.app, turn);
      await call(ctx, "remember", { kind: "person", subject: "name", content: "User's name is Ravi", pinned: true });
      await call(ctx, "remember", { kind: "person", subject: "dentist", content: "Dentist is Dr. Mehta on FC Road" });
      await call(ctx, "remember", { kind: "preference", subject: "coffee", content: "Takes coffee black" });
      const model = mockModel([textResult("Dr. Mehta, on FC Road.")]);
      a.modelFactory = () => model;
      await chat(a, "who is my dentist again?");
      const prompt = JSON.stringify(model.doGenerateCalls[0]!.prompt);
      expect(prompt).toContain("User's name is Ravi");
      expect(prompt).toContain("Dentist is Dr. Mehta on FC Road");
      expect(prompt).not.toContain("Takes coffee black");
      expect(tg!.sent()[0]).toBe("Dr. Mehta, on FC Road.");
    });
  });

  it("stops after 5 model steps", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      const model = mockModel([toolCallResult("list_tasks", {})]);
      a.modelFactory = () => model;
      const row = await chat(a, "loop forever");
      expect(model.doGenerateCalls).toHaveLength(5);
      expect(row.status).toBe("done");
      expect(tg!.sent()[0]).toBe("I couldn't work that out. Could you rephrase?");
    });
  });

  it("lets the model recover from invalid tool input", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      const model = mockModel([toolCallResult("add_tasks", { items: [] }), textResult("What should I add?")]);
      a.modelFactory = () => model;
      await chat(a, "add stuff");
      expect(tg!.sent()[0]).toBe("What should I add?");
      expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toMatch(/error/i);
    });
  });
});
