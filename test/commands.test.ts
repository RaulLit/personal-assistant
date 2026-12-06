import { DateTime } from "luxon";
import { afterEach, describe, expect, it } from "vitest";
import type { Assistant } from "../src/assistant";
import { parseTodo } from "../src/commands";
import type { TgUpdate } from "../src/telegram/types";
import { buttonUpdate, inAssistant, keyboardOf, mockModel, mockTelegram, OWNER_ID, textResult, textUpdate } from "./helpers";

let tg: ReturnType<typeof mockTelegram> | undefined;
afterEach(() => tg?.restore());

const TZ = "Asia/Kolkata";

/** Fresh state with chat AI switched off, so every path here must work without the model. */
async function reset(a: Assistant) {
  for (const s of await a.listSchedules()) await a.cancelSchedule(s.id);
  for (const t of ["reminders", "tasks", "notes", "memories", "undo_log", "pending_actions", "messages", "settings", "usage_daily"]) {
    a.repo.run(`DELETE FROM ${t}`);
  }
  a.clock = () => Date.now();
  a.repo.setSetting("chat_id", OWNER_ID);
  a.repo.setSetting("tz", TZ);
  a.repo.setSetting("onboarded", true);
  a.repo.setSetting("ai_off_until", Date.now() + 3600_000);
  const model = mockModel([textResult("the model must not be called")]);
  a.modelFactory = () => model;
  return model;
}

async function deliver(a: Assistant, update: TgUpdate) {
  a.repo.insertUpdate(update.update_id, JSON.stringify(update));
  await a.processUpdate({ updateId: update.update_id });
  const row = a.repo.getUpdate(update.update_id)!;
  expect(row.status, row.error ?? "").toBe("done");
  return row;
}

const lastSend = () => tg!.calls.filter((c) => c.method === "sendMessage").at(-1)!;
const answers = () => tg!.calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.body.text);

describe("command parsing", () => {
  it("parses /todo lists and items", () => {
    expect(parseTodo("buy milk")).toEqual({ items: [{ text: "buy milk" }] });
    expect(parseTodo("shopping: eggs, bread ,")).toEqual({ list: "shopping", items: [{ text: "eggs" }, { text: "bread" }] });
    expect(parseTodo("call bank re: loan")).toEqual({ items: [{ text: "call bank re: loan" }] });
    expect(parseTodo("a\nb")).toEqual({ items: [{ text: "a" }, { text: "b" }] });
  });
});

describe("commands without AI", () => {
  it("/remind sets one-off and recurring reminders with Undo", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      const model = await reset(a);
      await deliver(a, textUpdate("/remind tomorrow 9am call mom"));
      const r = a.repo.one<{ id: number; text: string; fire_at: number }>(`SELECT id, text, fire_at FROM reminders`)!;
      expect(r.text).toBe("call mom");
      expect(DateTime.fromMillis(r.fire_at, { zone: TZ }).toFormat("HH:mm")).toBe("09:00");
      expect(lastSend().body.text).toBe(`✓ Reminder set: #${r.id} call mom: tomorrow 09:00`);
      expect(keyboardOf(lastSend())).toEqual([[{ text: "Undo", data: expect.stringMatching(/^undo:\d+$/) }]]);

      await deliver(a, textUpdate("/remind every weekday 9:30 standup"));
      expect(lastSend().body.text).toMatch(/standup: .* \(every weekday at 09:30\)$/);

      await deliver(a, textUpdate("/remind sometime call bob"));
      expect(lastSend().body.text).toMatch(/^I couldn't work out a time/);
      await deliver(a, textUpdate("/remind"));
      expect(lastSend().body.text).toMatch(/^Usage:/);

      await deliver(a, textUpdate("/reminders"));
      expect(lastSend().body.text).toMatch(/^<b>Upcoming<\/b>\n#\d+ call mom: tomorrow 09:00/);
      expect(keyboardOf(lastSend())[0]!.map((b) => b.data)).toContain(`rcancel:${r.id}`);
      expect(model.doGenerateCalls).toHaveLength(0);
    });
  });

  it("/todo, /tasks and /done manage tasks and lists", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      await deliver(a, textUpdate("/todo shopping: eggs, bread"));
      expect(lastSend().body.text).toBe("✓ Added to shopping: eggs, bread");
      await deliver(a, textUpdate("/todo renew passport"));
      await deliver(a, textUpdate("/tasks"));
      expect(lastSend().body.text).toMatch(/^<b>todo<\/b>\n#\d+ renew passport\n\n<b>shopping<\/b>\n#\d+ eggs\n#\d+ bread\n\nTap ✓/);
      await deliver(a, textUpdate("/tasks shopping"));
      expect(lastSend().body.text).toMatch(/^<b>shopping<\/b>\n#\d+ eggs\n#\d+ bread\n\nOther lists: todo/);

      await deliver(a, textUpdate("/done eggs"));
      expect(lastSend().body.text).toBe("✓ Done: eggs");
      await deliver(a, textUpdate("/done 999"));
      expect(lastSend().body.text).toBe("No matching task #999.");
      await deliver(a, textUpdate("/todo eggplant"));
      await deliver(a, textUpdate("/done e"));
      expect(lastSend().body.text).toMatch(/^Which one\?/);
    });
  });

  it("/note, /notes, /memory, /briefing, /settings, /usage and unknown commands", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      const model = await reset(a);
      await deliver(a, textUpdate("/note gate code for guests is on the fridge"));
      expect(lastSend().body.text).toMatch(/^✓ Note saved: #\d+ gate code for guests/);
      await deliver(a, textUpdate("/notes fridge"));
      expect(lastSend().body.text).toMatch(/gate code/);

      await deliver(a, textUpdate("/memory"));
      expect(lastSend().body.text).toMatch(/^I haven't saved anything/);

      await deliver(a, textUpdate("/briefing"));
      expect(lastSend().body.text).toMatch(/^<b>Good (morning|afternoon|evening)!<\/b>/);

      await deliver(a, textUpdate("/settings"));
      expect(lastSend().body.text).toBe("Location: not set\nTimezone: Asia/Kolkata\nMorning briefing: 07:30 daily");
      expect(keyboardOf(lastSend()).flat().map((b) => b.data)).toEqual(["set:city", "set:time", "set:toggle"]);
      await deliver(a, textUpdate("/settings briefing 8:15"));
      expect(lastSend().body.text).toBe("✓ Morning briefing set for 08:15 daily");
      const job = (await a.listSchedules()).find((s) => s.callback === "sendBriefing")!;
      expect(DateTime.fromSeconds(job.time, { zone: TZ }).toFormat("HH:mm")).toBe("08:15");

      await deliver(a, textUpdate("/usage"));
      expect(lastSend().body.text).toMatch(/^<b>AI usage today<\/b>: 0 of 10,000 free neurons/);
      expect(lastSend().body.text).toMatch(/Resets at 05:30 your time\.\n\nChat AI is paused/);

      await deliver(a, textUpdate("/frobnicate"));
      expect(lastSend().body.text).toBe("I don't know /frobnicate. See /help.");
      await deliver(a, textUpdate("/help"));
      expect(lastSend().body.text).toContain("/remind tomorrow 9am call mom");
      expect(model.doGenerateCalls).toHaveLength(0);
    });
  });

  it("/export sends every user table as a JSON document", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      await deliver(a, textUpdate("/todo export me"));
      await deliver(a, textUpdate("/export"));
      const doc = tg!.calls.find((c) => c.method === "sendDocument")!;
      expect(doc.body.document).toMatch(/^\[file assistant-export-\d{4}-\d{2}-\d{2}\.json\]$/);
      expect(doc.body.chat_id).toBe(String(OWNER_ID));
    });
  });

  it("chat without AI explains the pause instead of calling the model", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      const model = await reset(a);
      await deliver(a, textUpdate("what's up?"));
      expect(lastSend().body.text).toMatch(/AI allowance is used up/);
      expect(model.doGenerateCalls).toHaveLength(0);
    });
  });
});

describe("buttons", () => {
  it("Done and Snooze on a fired reminder", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      await deliver(a, textUpdate("/remind in 2 hours stretch"));
      const id = a.repo.one<{ id: number }>(`SELECT id FROM reminders`)!.id;
      const keyboard = [
        [
          { text: "Done", data: `done:${id}` },
          { text: "Snooze 10m", data: `snz:${id}:10` },
          { text: "Snooze 1h", data: `snz:${id}:60` },
        ],
      ];

      await deliver(a, buttonUpdate(`snz:${id}:10`, { text: "⏰ stretch", keyboard, messageId: 50 }));
      const until = DateTime.now().setZone(TZ).plus({ minutes: 10 }).toFormat("HH:mm");
      expect(answers().at(-1)).toBe(`Snoozed until ${until}`);
      const edit = tg!.calls.find((c) => c.method === "editMessageText")!;
      expect(edit.body).toMatchObject({ message_id: 50, text: `⏰ stretch\n\n<i>💤 Snoozed until ${until}</i>` });
      expect(edit.body.reply_markup).toBeUndefined();

      await deliver(a, buttonUpdate(`done:${id}`, { text: "⏰ stretch", keyboard }));
      expect(answers().at(-1)).toBe("Done: stretch");
      expect(a.repo.one(`SELECT status FROM reminders WHERE id = ?`, id)).toEqual({ status: "done" });
      expect((await a.listSchedules()).filter((s) => s.callback === "fireReminder")).toHaveLength(0);
    });
  });

  it("Undo reverts once and re-arms reminders", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      await deliver(a, textUpdate("/todo water plants"));
      const undo = keyboardOf(lastSend())[0]![0]!.data;
      await deliver(a, buttonUpdate(undo, { text: "✓ Added: water plants", keyboard: [[{ text: "Undo", data: undo }]] }));
      expect(answers().at(-1)).toBe("Undone");
      expect(a.repo.one(`SELECT status FROM tasks`)).toEqual({ status: "deleted" });
      await deliver(a, buttonUpdate(undo));
      expect(answers().at(-1)).toBe("Already undone.");

      await deliver(a, textUpdate("/remind tomorrow 8am gym"));
      const r = a.repo.one<{ id: number }>(`SELECT id FROM reminders`)!;
      await deliver(a, textUpdate(`/reminders`));
      await deliver(a, buttonUpdate(`rcancel:${r.id}`, { text: "Upcoming", keyboard: keyboardOf(lastSend()) }));
      expect((await a.listSchedules()).filter((s) => s.callback === "fireReminder")).toHaveLength(0);
      const after = tg!.calls.filter((c) => c.method === "editMessageText").at(-1)!;
      const undoCancel = keyboardOf(after).flat().find((b) => b.data.startsWith("undo:"))!.data;
      expect(keyboardOf(after).flat().some((b) => b.data === `rcancel:${r.id}`)).toBe(false);

      await deliver(a, buttonUpdate(undoCancel));
      expect(a.repo.one(`SELECT status FROM reminders`)).toEqual({ status: "active" });
      const jobs = (await a.listSchedules()).filter((s) => s.callback === "fireReminder");
      expect(jobs.map((j) => (j.payload as { reminderId: number }).reminderId)).toEqual([r.id]);
    });
  });

  it("Confirm and Cancel for bulk deletes, and ✓ on task lists", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      await deliver(a, textUpdate("/todo a\nb\nc\nd\ne"));
      const ids = a.repo.all<{ id: number }>(`SELECT id FROM tasks`).map((t) => t.id);
      const pending = (n: number) =>
        a.repo.one<{ id: number }>(
          `INSERT INTO pending_actions (kind, payload, created_at, expires_at) VALUES ('delete_tasks', ?, ?, ?) RETURNING id`,
          JSON.stringify({ ids: ids.slice(0, n), label: `delete ${n} tasks` }),
          Date.now(),
          Date.now() + 60_000,
        )!.id;

      const p1 = pending(4);
      await deliver(a, buttonUpdate(`cancel:${p1}`, { text: "Delete 4?", keyboard: [[{ text: "Confirm", data: `confirm:${p1}` }, { text: "Cancel", data: `cancel:${p1}` }]] }));
      expect(answers().at(-1)).toBe("Cancelled");
      await deliver(a, buttonUpdate(`confirm:${p1}`));
      expect(answers().at(-1)).toBe("That request was already handled.");
      expect(a.repo.all(`SELECT id FROM tasks WHERE status = 'open'`)).toHaveLength(5);

      const p2 = pending(4);
      await deliver(a, buttonUpdate(`confirm:${p2}`, { text: "Delete 4?", keyboard: [[{ text: "Confirm", data: `confirm:${p2}` }, { text: "Cancel", data: `cancel:${p2}` }]] }));
      expect(answers().at(-1)).toBe("Deleted: a, b, c, d");
      const edited = tg!.calls.filter((c) => c.method === "editMessageText").at(-1)!;
      expect(keyboardOf(edited)).toEqual([[{ text: "Undo", data: expect.stringMatching(/^undo:\d+$/) }]]);

      await deliver(a, buttonUpdate(`tdone:${ids[4]}`));
      expect(answers().at(-1)).toBe("Done: e");
      expect(a.repo.all(`SELECT id FROM tasks WHERE status = 'open'`)).toHaveLength(0);
    });
  });

  it("answers every tap exactly once, including bad data", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await reset(a);
      for (const data of ["bogus", "done:abc", "snz:1:7", "undo:99999", "confirm:424242"]) {
        const before = answers().length;
        await deliver(a, buttonUpdate(data));
        expect(answers().length - before, data).toBe(1);
      }
      expect(answers()).toEqual([
        "That button no longer works.",
        "That button no longer works.",
        "Unknown snooze time.",
        "Nothing to undo.",
        "That request was already handled.",
      ]);
    });
  });
});

describe("onboarding", () => {
  it("asks for the city, confirms the timezone, sets the briefing and finishes", async () => {
    tg = mockTelegram(undefined, (url) =>
      url.hostname === "geocoding-api.open-meteo.com"
        ? Response.json({
            results: [
              { name: "Pune", admin1: "Maharashtra", country: "India", latitude: 18.52, longitude: 73.86, timezone: "Asia/Kolkata" },
              { name: "Pune", admin1: "Somewhere", country: "Elsewhere", latitude: 1, longitude: 1, timezone: "UTC" },
            ],
          })
        : undefined,
    );
    await inAssistant(async (a) => {
      await reset(a);
      a.repo.deleteSetting("onboarded");
      a.repo.setSetting("tz", "UTC");

      await deliver(a, textUpdate("hello"));
      expect(lastSend().body.text).toMatch(/which city are you in\?/);
      await deliver(a, textUpdate("Pune"));
      expect(lastSend().body.text).toBe("Which one is it? Or type another city.");
      expect(keyboardOf(lastSend()).map((r) => r[0]!.text)).toEqual([
        "Pune, Maharashtra, India (Asia/Kolkata)",
        "Pune, Somewhere, Elsewhere (UTC)",
      ]);

      await deliver(a, buttonUpdate("ob:p:0", { text: "Which one is it?" }));
      expect(a.repo.settings()).toMatchObject({ tz: "Asia/Kolkata", city: "Pune, Maharashtra, India", onboardingStep: "time" });
      expect(lastSend().body.text).toMatch(/^What time should I send your morning briefing\?/);

      await deliver(a, textUpdate("whenever"));
      expect(lastSend().body.text).toMatch(/^Please send a time/);
      await deliver(a, buttonUpdate("ob:t:07:00", { text: "What time?" }));
      const s = a.repo.settings();
      expect(s).toMatchObject({ onboarded: true, onboardingStep: null, briefingTime: "07:00", briefingEnabled: true });
      expect(lastSend().body.text).toMatch(/^All set! Morning briefing set for 07:00 daily\./);
      const job = (await a.listSchedules()).find((j) => j.id === s.briefingScheduleId)!;
      expect(DateTime.fromSeconds(job.time, { zone: TZ }).toFormat("HH:mm")).toBe("07:00");

      await deliver(a, buttonUpdate("ob:t:08:00"));
      expect(answers().at(-1)).toBe("That setup step is over. Use /settings to change things.");
    });
  });

  it("accepts a timezone when the city can't be found", async () => {
    tg = mockTelegram(undefined, (url) => (url.hostname === "geocoding-api.open-meteo.com" ? Response.json({}) : undefined));
    await inAssistant(async (a) => {
      await reset(a);
      a.repo.setSetting("onboarding_step", "settings_city");
      await deliver(a, textUpdate("Atlantis"));
      expect(lastSend().body.text).toMatch(/^I couldn't find "Atlantis"/);
      await deliver(a, textUpdate("Europe/Berlin"));
      expect(a.repo.settings()).toMatchObject({ tz: "Europe/Berlin", onboardingStep: null });
      expect(lastSend().body.text).toMatch(/^Timezone set to Europe\/Berlin\. Your local time is \d\d:\d\d\.$/);
    });
  });
});
