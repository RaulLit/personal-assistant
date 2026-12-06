import { DateTime } from "luxon";
import { afterEach, describe, expect, it } from "vitest";
import type { Assistant } from "../src/assistant";
import { armBriefing, composeBriefing, nextBriefingSlot, sendBriefing } from "../src/briefing";
import {
  cancelReminder,
  completeReminder,
  createReminder,
  fireReminder,
  getReminder,
  listReminders,
  rearmReminder,
  rescheduleAll,
  snoozeReminder,
  updateReminder,
  type ReminderResult,
  type ReminderRow,
} from "../src/reminders";
import { applyUndo } from "../src/undo";
import { inAssistant, mockModel, mockTelegram, OWNER_ID, textResult } from "./helpers";

const TZ = "Asia/Kolkata";
const turn = { updateId: null, chatId: OWNER_ID };
const MIN = 60_000;
const HOUR = 60 * MIN;

let tg: ReturnType<typeof mockTelegram> | undefined;
afterEach(() => tg?.restore());

const at = (iso: string, zone = TZ) => DateTime.fromISO(iso, { zone }).toMillis();

/** Fresh state on the shared test Durable Object, with a fake clock far in the future so no real alarm fires. */
async function setup(a: Assistant, startIso: string, tz = TZ) {
  for (const s of await a.listSchedules()) await a.cancelSchedule(s.id);
  for (const table of ["reminders", "settings", "undo_log", "tasks", "memories"]) a.repo.run(`DELETE FROM ${table}`);
  let t = at(startIso, tz);
  a.clock = () => t;
  const model = mockModel([textResult("the model should not be called")]);
  a.modelFactory = () => model;
  a.repo.setSetting("chat_id", OWNER_ID);
  a.repo.setSetting("tz", tz);
  return {
    set: (ms: number) => (t = ms),
    advance: (ms: number) => (t += ms),
    model,
  };
}

function created(r: ReminderResult): ReminderRow {
  if (!r.ok) throw new Error(r.message);
  return r.reminder;
}

async function armed(a: Assistant, callback = "fireReminder") {
  return (await a.listSchedules())
    .filter((s) => s.callback === callback)
    .map((s) => ({ id: s.id, time: s.time * 1000, payload: s.payload as Record<string, number> }));
}

describe("reminders", () => {
  it("fires a one-off reminder once and ignores duplicate or outdated jobs", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      const clock = await setup(a, "2030-03-10T08:00");
      const row = created(await createReminder(a.app, turn, { text: "Call mom", at: at("2030-03-10T10:00") }));
      expect(row.fire_at).toBe(at("2030-03-10T10:00"));

      const jobs = await armed(a);
      expect(jobs).toEqual([{ id: row.schedule_id, time: row.fire_at, payload: { reminderId: row.id, occurrence: row.fire_at } }]);

      clock.set(row.fire_at);
      await fireReminder(a.app, { reminderId: row.id, occurrence: row.fire_at });
      await fireReminder(a.app, { reminderId: row.id, occurrence: row.fire_at });
      await fireReminder(a.app, { reminderId: row.id, occurrence: row.fire_at - HOUR });

      expect(tg!.sent()).toEqual(["⏰ <b>Call mom</b>"]);
      const markup = tg!.calls[0]!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
      expect(markup.inline_keyboard[0]!.map((b) => b.callback_data)).toEqual([`done:${row.id}`, `snz:${row.id}:10`, `snz:${row.id}:60`]);
      expect(getReminder(a.app, row.id)!.status).toBe("fired");
      expect(clock.model.doGenerateCalls).toHaveLength(0);
    });
  });

  it("rejects past times and empty text", async () => {
    await inAssistant(async (a) => {
      await setup(a, "2030-03-10T08:00");
      expect(await createReminder(a.app, turn, { text: "x", at: at("2030-03-10T07:00") })).toMatchObject({ ok: false });
      expect(await createReminder(a.app, turn, { text: "  ", at: at("2030-03-10T09:00") })).toMatchObject({ ok: false });
      expect(await armed(a)).toHaveLength(0);
    });
  });

  it("re-arms a recurring reminder for its next occurrence", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      const clock = await setup(a, "2030-03-11T08:00"); // a Monday
      const row = created(
        await createReminder(a.app, turn, {
          text: "Standup",
          recurrence: { freq: "weekly", interval: 1, weekdays: [1, 3], time: "09:00" },
        }),
      );
      expect(row.event_at).toBe(at("2030-03-11T09:00"));

      clock.set(row.fire_at);
      await fireReminder(a.app, { reminderId: row.id, occurrence: row.fire_at });
      const after = getReminder(a.app, row.id)!;
      expect(after.status).toBe("active");
      expect(after.event_at).toBe(at("2030-03-13T09:00"));
      expect(after.last_fired_occurrence).toBe(row.fire_at);
      const next = (await armed(a)).find((j) => j.id === after.schedule_id);
      expect(next).toMatchObject({ time: after.fire_at, payload: { reminderId: row.id, occurrence: after.fire_at } });
      expect(tg!.sent()[0]).toBe("⏰ <b>Standup</b>\n<i>every week on Mon, Wed at 09:00</i>");

      await fireReminder(a.app, { reminderId: row.id, occurrence: row.fire_at });
      expect(tg!.sent()).toHaveLength(1);
    });
  });

  it("keeps a daily reminder at 09:00 local across a DST change", async () => {
    tg = mockTelegram();
    const NY = "America/New_York";
    await inAssistant(async (a) => {
      const clock = await setup(a, "2030-03-09T08:00", NY);
      const row = created(
        await createReminder(a.app, turn, { text: "Pills", recurrence: { freq: "daily", interval: 1, time: "09:00" } }),
      );
      expect(row.fire_at).toBe(Date.UTC(2030, 2, 9, 14));
      clock.set(row.fire_at);
      await fireReminder(a.app, { reminderId: row.id, occurrence: row.fire_at });
      expect(getReminder(a.app, row.id)!.fire_at).toBe(Date.UTC(2030, 2, 10, 13));
    });
  });

  it("alerts before an appointment and shows the event time", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      const clock = await setup(a, "2030-03-10T08:00");
      const row = created(await createReminder(a.app, turn, { text: "Dentist", kind: "appointment", at: at("2030-03-10T15:00") }));
      expect(row.lead_minutes).toBe(30);
      expect(row.fire_at).toBe(at("2030-03-10T14:30"));
      clock.set(row.fire_at);
      await fireReminder(a.app, { reminderId: row.id, occurrence: row.fire_at });
      expect(tg!.sent()).toEqual(["📅 <b>Dentist</b> at 15:00 (in 30 min)"]);

      const soon = created(await createReminder(a.app, turn, { text: "Call", kind: "appointment", at: a.app.now() + 10 * MIN }));
      expect(soon.fire_at).toBe(a.app.now());
    });
  });

  it("snoozes a fired reminder and undoes the snooze", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      const clock = await setup(a, "2030-03-10T08:00");
      const row = created(await createReminder(a.app, turn, { text: "Stretch", at: at("2030-03-10T09:00") }));
      clock.set(row.fire_at);
      await fireReminder(a.app, { reminderId: row.id, occurrence: row.fire_at });

      clock.advance(MIN);
      const snoozed = await snoozeReminder(a.app, turn, row.id, 10);
      if (!snoozed.ok) throw new Error(snoozed.message);
      expect(snoozed.confirmation).toBe("Snoozed until 09:11: Stretch");
      const s = getReminder(a.app, row.id)!;
      expect(s).toMatchObject({ status: "active", fire_at: at("2030-03-10T09:11") });
      expect((await armed(a)).some((j) => j.payload.occurrence === s.fire_at)).toBe(true);

      clock.set(s.fire_at);
      await fireReminder(a.app, { reminderId: row.id, occurrence: s.fire_at });
      expect(tg!.sent()).toEqual(["⏰ <b>Stretch</b>", "⏰ <b>Stretch</b> (snoozed)"]);

      const again = await snoozeReminder(a.app, turn, row.id, 60);
      if (!again.ok) throw new Error(again.message);
      const undo = applyUndo(a.repo, again.undoId!);
      expect(undo).toEqual({ ok: true, label: 'snooze "Stretch"', reminderIds: [row.id] });
      await rearmReminder(a.app, row.id);
      expect(getReminder(a.app, row.id)!.status).toBe("fired");
      expect((await armed(a)).some((j) => j.payload.reminderId === row.id && j.payload.occurrence! > s.fire_at)).toBe(false);
    });
  });

  it("snoozing a recurring reminder creates a one-off copy", async () => {
    tg = mockTelegram();
    await inAssistant(async (a) => {
      await setup(a, "2030-03-10T08:00");
      const row = created(
        await createReminder(a.app, turn, { text: "Water", recurrence: { freq: "daily", interval: 1, time: "08:30" } }),
      );
      const copy = await snoozeReminder(a.app, turn, row.id, 10);
      if (!copy.ok) throw new Error(copy.message);
      expect(copy.reminder.id).not.toBe(row.id);
      expect(copy.reminder).toMatchObject({ text: "Water", recurrence: null, fire_at: at("2030-03-10T08:10") });
      expect(getReminder(a.app, row.id)!.fire_at).toBe(row.fire_at);
    });
  });

  it("completes, cancels, edits and undoes with matching schedules", async () => {
    await inAssistant(async (a) => {
      await setup(a, "2030-03-10T08:00");
      const one = created(await createReminder(a.app, turn, { text: "Pay rent", at: at("2030-03-10T12:00") }));
      const two = created(await createReminder(a.app, turn, { text: "Gym", at: at("2030-03-10T18:00") }));
      expect(listReminders(a.app).map((r) => r.text)).toEqual(["Pay rent", "Gym"]);

      await completeReminder(a.app, turn, one.id);
      expect(getReminder(a.app, one.id)!.status).toBe("done");
      expect((await armed(a)).map((j) => j.payload.reminderId)).toEqual([two.id]);

      const cancelled = await cancelReminder(a.app, turn, two.id);
      if (!cancelled.ok) throw new Error(cancelled.message);
      expect(await armed(a)).toHaveLength(0);
      applyUndo(a.repo, cancelled.undoId!);
      await rearmReminder(a.app, two.id);
      expect((await armed(a)).map((j) => j.payload)).toEqual([{ reminderId: two.id, occurrence: two.fire_at }]);

      const edited = await updateReminder(a.app, turn, two.id, { at: at("2030-03-10T19:30"), text: "Gym (legs)" });
      if (!edited.ok) throw new Error(edited.message);
      expect(edited.confirmation).toBe(`Updated: #${two.id} Gym (legs): today 19:30`);
      expect((await armed(a)).map((j) => j.payload)).toEqual([{ reminderId: two.id, occurrence: at("2030-03-10T19:30") }]);

      const created3 = await createReminder(a.app, turn, { text: "Temp", at: at("2030-03-10T20:00") });
      if (!created3.ok) throw new Error(created3.message);
      applyUndo(a.repo, created3.undoId!);
      await rearmReminder(a.app, created3.reminder.id);
      expect(getReminder(a.app, created3.reminder.id)!.status).toBe("deleted");
      expect((await armed(a)).map((j) => j.payload.reminderId)).toEqual([two.id]);
    });
  });

  it("recomputes recurring reminders after a timezone change and keeps one-offs at the same instant", async () => {
    await inAssistant(async (a) => {
      await setup(a, "2030-03-10T08:00");
      const daily = created(
        await createReminder(a.app, turn, { text: "Journal", recurrence: { freq: "daily", interval: 1, time: "21:00" } }),
      );
      const once = created(await createReminder(a.app, turn, { text: "Flight", at: at("2030-03-12T06:00") }));

      a.repo.setSetting("tz", "Europe/London");
      expect(await rescheduleAll(a.app, { recomputeRecurring: true })).toBe(2);
      const moved = getReminder(a.app, daily.id)!;
      expect(moved.event_at).toBe(at("2030-03-10T21:00", "Europe/London"));
      expect(getReminder(a.app, once.id)!.fire_at).toBe(once.fire_at);
      const jobs = await armed(a);
      expect(jobs.map((j) => j.payload).sort((x, y) => x.reminderId! - y.reminderId!)).toEqual([
        { reminderId: daily.id, occurrence: moved.fire_at },
        { reminderId: once.id, occurrence: once.fire_at },
      ]);

      expect(await rescheduleAll(a.app, { recomputeRecurring: false })).toBe(2);
      expect(await armed(a)).toHaveLength(2);
    });
  });
});

const forecastBody = {
  current: { temperature_2m: 24.2, weather_code: 1 },
  daily: {
    time: ["2030-03-11", "2030-03-12"],
    weather_code: [61, 0],
    temperature_2m_max: [31.4, 30],
    temperature_2m_min: [19.6, 18],
    precipitation_probability_max: [70, 0],
  },
};

function openMeteo(ok: boolean) {
  return (url: URL) => {
    if (url.hostname !== "api.open-meteo.com") return undefined;
    return ok ? Response.json(forecastBody) : new Response("down", { status: 503 });
  };
}

async function seedBriefingData(a: Assistant) {
  a.repo.setSetting("city", "Pune");
  a.repo.setSetting("lat", 18.52);
  a.repo.setSetting("lon", 73.86);
  a.repo.setSetting("onboarded", true);
  await createReminder(a.app, turn, { text: "Team sync", kind: "appointment", at: at("2030-03-11T11:00"), leadMinutes: 10 });
  await createReminder(a.app, turn, { text: "Buy milk", at: at("2030-03-11T18:00") });
  await createReminder(a.app, turn, { text: "Next week", at: at("2030-03-18T18:00") });
  const now = a.app.now();
  a.repo.run(
    `INSERT INTO tasks (text, due_date, status, created_at, updated_at) VALUES
       ('File taxes', '2030-03-09', 'open', ?1, ?1), ('Call bank', '2030-03-11', 'open', ?1, ?1),
       ('Someday', NULL, 'open', ?1, ?1), ('Old', '2030-03-01', 'done', ?1, ?1)`,
    now,
  );
  a.repo.run(
    `INSERT INTO memories (kind, subject, content, date_md, date_year, created_at, updated_at) VALUES
       ('date', 'Mom''s birthday', 'Mom''s birthday is 12 March', '03-12', 1965, ?1, ?1),
       ('date', 'Far away', 'x', '06-01', NULL, ?1, ?1)`,
    now,
  );
}

describe("morning briefing", () => {
  it("composes schedule, tasks, dates and weather without the model", async () => {
    tg = mockTelegram(undefined, openMeteo(true));
    await inAssistant(async (a) => {
      const clock = await setup(a, "2030-03-11T07:30");
      await seedBriefingData(a);
      const text = await composeBriefing(a.app);
      expect(text).toBe(
        [
          "<b>Good morning!</b> It's Monday 11 March.",
          "🌤 Pune: 20–31°C, rain, 70% chance of rain",
          "",
          "<b>Today</b>",
          "📅 11:00 Team sync",
          "⏰ 18:00 Buy milk",
          "",
          "<b>Tasks due</b>",
          "• File taxes <i>(overdue)</i>",
          "• Call bank",
          "1 other open task. /tasks to see them.",
          "",
          "<b>Coming up</b>",
          "🎉 Tomorrow: Mom's birthday (65 years)",
        ].join("\n"),
      );
      expect(clock.model.doGenerateCalls).toHaveLength(0);
    });
  });

  it("leaves out the weather line when Open-Meteo fails", async () => {
    tg = mockTelegram(undefined, openMeteo(false));
    await inAssistant(async (a) => {
      await setup(a, "2030-03-11T07:30");
      await seedBriefingData(a);
      const text = await composeBriefing(a.app);
      expect(text).not.toContain("🌤");
      expect(text).toContain("📅 11:00 Team sync");
    });
  });

  it("says when the day is empty", async () => {
    await inAssistant(async (a) => {
      await setup(a, "2030-03-11T13:00");
      expect(await composeBriefing(a.app)).toBe("<b>Good afternoon!</b> It's Monday 11 March.\n\nNothing scheduled today.");
    });
  });

  it("computes the next slot in local time", () => {
    expect(nextBriefingSlot("07:30", TZ, at("2030-03-11T07:00"))).toBe(at("2030-03-11T07:30"));
    expect(nextBriefingSlot("07:30", TZ, at("2030-03-11T07:30"))).toBe(at("2030-03-12T07:30"));
    expect(nextBriefingSlot("09:00", "America/New_York", at("2030-03-09T10:00", "America/New_York"))).toBe(Date.UTC(2030, 2, 10, 13));
  });

  it("arms, sends once per slot, and re-arms the next day", async () => {
    tg = mockTelegram(undefined, openMeteo(true));
    await inAssistant(async (a) => {
      const clock = await setup(a, "2030-03-10T20:00");
      expect(await armBriefing(a.app)).toBeNull();

      a.repo.setSetting("onboarded", true);
      const slot = (await armBriefing(a.app))!;
      expect(slot).toBe(at("2030-03-11T07:30"));
      expect(await armed(a, "sendBriefing")).toEqual([{ id: a.repo.settings().briefingScheduleId, time: slot, payload: { slot } }]);

      clock.set(slot);
      await sendBriefing(a.app, { slot });
      await sendBriefing(a.app, { slot });
      expect(tg!.sent()).toHaveLength(1);
      expect(tg!.sent()[0]).toContain("Good morning!");

      const next = at("2030-03-12T07:30");
      const jobs = await armed(a, "sendBriefing");
      expect(jobs.find((j) => j.id === a.repo.settings().briefingScheduleId)).toMatchObject({ time: next, payload: { slot: next } });

      clock.set(next + 7 * HOUR);
      await sendBriefing(a.app, { slot: next });
      expect(tg!.sent()).toHaveLength(1);
      const after = (await armed(a, "sendBriefing")).find((j) => j.id === a.repo.settings().briefingScheduleId);
      expect(after?.payload.slot).toBe(at("2030-03-13T07:30"));

      a.repo.setSetting("briefing_enabled", false);
      expect(await armBriefing(a.app)).toBeNull();
      expect(a.repo.settings().briefingScheduleId).toBeNull();
    });
  });
});
