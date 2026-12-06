import { describe, expect, it } from "vitest";
import { resolveWhen, splitWhen } from "../src/time/parse";
import { describeRecurrence, nextOccurrence, parseRecurrencePhrase, type Recurrence } from "../src/time/recurrence";

const IST = "Asia/Kolkata";
const NY = "America/New_York";
/** Sunday 6 Dec 2026, 11:00 IST. */
const NOW_IST = Date.UTC(2026, 11, 6, 5, 30);

function at(input: Parameters<typeof resolveWhen>[0], now = NOW_IST, tz = IST): string {
  const r = resolveWhen(input, { now, tz });
  if (!r.ok) throw new Error(r.message);
  return new Date(r.at).toISOString();
}

describe("resolveWhen", () => {
  it("parses explicit times in the user's timezone", () => {
    expect(at({ whenText: "tomorrow 9am" })).toBe("2026-12-07T03:30:00.000Z");
    expect(at({ whenText: "tomorrow at 6:30pm" })).toBe("2026-12-07T13:00:00.000Z");
    expect(at({ whenText: "March 3 2027 10:00" })).toBe("2027-03-03T04:30:00.000Z");
  });

  it("uses the plan's defaults for parts of the day", () => {
    expect(at({ whenText: "tomorrow morning" })).toBe("2026-12-07T03:30:00.000Z");
    expect(at({ whenText: "tomorrow afternoon" })).toBe("2026-12-07T08:30:00.000Z");
    expect(at({ whenText: "this evening" })).toBe("2026-12-06T12:30:00.000Z");
    expect(at({ whenText: "tonight" })).toBe("2026-12-06T15:30:00.000Z");
  });

  it("defaults a bare date to 09:00 and moves a passed time-of-day forward", () => {
    expect(at({ whenText: "friday" })).toBe("2026-12-11T03:30:00.000Z");
    expect(at({ whenText: "dec 25" })).toBe("2026-12-25T03:30:00.000Z");
    expect(at({ whenText: "at 9am" })).toBe("2026-12-07T03:30:00.000Z");
  });

  it("handles relative durations exactly", () => {
    expect(at({ whenText: "in 2 hours" })).toBe("2026-12-06T07:30:00.000Z");
    expect(at({ whenText: "in 10 minutes" })).toBe("2026-12-06T05:40:00.000Z");
  });

  it("keeps wall-clock time across a DST change (America/New_York)", () => {
    const fri = Date.UTC(2027, 2, 12, 15); // Fri 12 Mar 2027 10:00 EST; DST starts Sun 14 Mar
    expect(at({ whenText: "monday 9am" }, fri, NY)).toBe("2027-03-15T13:00:00.000Z");
    expect(at({ whenText: "tomorrow 9am" }, fri, NY)).toBe("2027-03-13T14:00:00.000Z");
  });

  it("falls back to the model's structured date and time", () => {
    expect(at({ whenText: "the usual time", date: "2026-12-08", time: "07:15" })).toBe("2026-12-08T01:45:00.000Z");
    expect(at({ date: "2026-12-09" })).toBe("2026-12-09T03:30:00.000Z");
    expect(at({ time: "10:00" })).toBe("2026-12-07T04:30:00.000Z");
  });

  it("rejects times in the past and unparseable input", () => {
    const past = resolveWhen({ whenText: "yesterday 9am" }, { now: NOW_IST, tz: IST });
    expect(past).toMatchObject({ ok: false, reason: "past" });
    const pastStructured = resolveWhen({ date: "2026-12-01", time: "10:00" }, { now: NOW_IST, tz: IST });
    expect(pastStructured).toMatchObject({ ok: false, reason: "past" });
    expect(resolveWhen({ whenText: "whenever" }, { now: NOW_IST, tz: IST })).toMatchObject({ ok: false, reason: "unparsed" });
    expect(resolveWhen({ time: "25:00" }, { now: NOW_IST, tz: IST })).toMatchObject({ ok: false, reason: "unparsed" });
  });

  it("splits the time phrase from the reminder text", () => {
    const { when, what } = splitWhen("call mom tomorrow at 6:30pm", { now: NOW_IST, tz: IST });
    expect(what).toBe("call mom");
    expect(when.ok && new Date(when.at).toISOString()).toBe("2026-12-07T13:00:00.000Z");
    expect(splitWhen("tomorrow 9am to submit the report", { now: NOW_IST, tz: IST }).what).toBe("submit the report");
  });
});

function next(rule: Recurrence, after: number, tz = IST): string {
  const t = nextOccurrence(rule, after, tz);
  if (t === null) throw new Error("no occurrence");
  return new Date(t).toISOString();
}

function series(rule: Recurrence, after: number, n: number, tz = IST): string[] {
  const out: string[] = [];
  let t = after;
  for (let i = 0; i < n; i++) {
    t = nextOccurrence(rule, t, tz)!;
    out.push(new Date(t).toISOString().slice(0, 16));
  }
  return out;
}

describe("nextOccurrence", () => {
  it("daily in Asia/Kolkata", () => {
    const rule: Recurrence = { freq: "daily", interval: 1, time: "09:00" };
    expect(next(rule, NOW_IST)).toBe("2026-12-07T03:30:00.000Z");
    expect(next({ ...rule, time: "12:00" }, NOW_IST)).toBe("2026-12-06T06:30:00.000Z");
  });

  it("every other day counts from the anchor", () => {
    const rule: Recurrence = { freq: "daily", interval: 2, time: "08:00", anchor: "2026-12-05" };
    expect(series(rule, NOW_IST, 3)).toEqual(["2026-12-07T02:30", "2026-12-09T02:30", "2026-12-11T02:30"]);
  });

  it("follows DST in America/New_York", () => {
    const rule: Recurrence = { freq: "daily", interval: 1, time: "09:00" };
    expect(series(rule, Date.UTC(2027, 2, 12, 15), 3, NY)).toEqual([
      "2027-03-13T14:00",
      "2027-03-14T13:00",
      "2027-03-15T13:00",
    ]);
    expect(series(rule, Date.UTC(2027, 10, 5, 14), 3, NY)).toEqual([
      "2027-11-06T13:00",
      "2027-11-07T14:00",
      "2027-11-08T14:00",
    ]);
  });

  it("still fires on the day when the time falls in a DST gap", () => {
    const rule: Recurrence = { freq: "daily", interval: 1, time: "02:30" };
    const t = nextOccurrence(rule, Date.UTC(2027, 2, 13, 12), NY)!;
    expect(new Date(t).toISOString().slice(0, 10)).toBe("2027-03-14");
  });

  it("weekly on several days", () => {
    const rule: Recurrence = { freq: "weekly", interval: 1, weekdays: [1, 3, 5], time: "18:00" };
    expect(series(rule, NOW_IST, 4)).toEqual([
      "2026-12-07T12:30",
      "2026-12-09T12:30",
      "2026-12-11T12:30",
      "2026-12-14T12:30",
    ]);
  });

  it("every two weeks from the anchor week", () => {
    const rule: Recurrence = { freq: "weekly", interval: 2, weekdays: [1], time: "10:00", anchor: "2026-12-07" };
    expect(series(rule, NOW_IST, 3)).toEqual(["2026-12-07T04:30", "2026-12-21T04:30", "2027-01-04T04:30"]);
  });

  it("monthly on the last day, including leap years", () => {
    const rule: Recurrence = { freq: "monthly", interval: 1, monthDay: "last", time: "10:00" };
    expect(series(rule, Date.UTC(2027, 0, 15), 3)).toEqual(["2027-01-31T04:30", "2027-02-28T04:30", "2027-03-31T04:30"]);
    expect(next(rule, Date.UTC(2028, 1, 1))).toBe("2028-02-29T04:30:00.000Z");
  });

  it("monthly on the 31st clamps to shorter months", () => {
    const rule: Recurrence = { freq: "monthly", interval: 1, monthDay: 31, time: "09:00" };
    expect(series(rule, Date.UTC(2027, 2, 1), 3)).toEqual(["2027-03-31T03:30", "2027-04-30T03:30", "2027-05-31T03:30"]);
  });

  it("yearly on Feb 29 falls on Feb 28 in common years", () => {
    const rule: Recurrence = { freq: "yearly", interval: 1, month: 2, monthDay: 29, time: "08:00" };
    expect(series(rule, Date.UTC(2027, 0, 1), 3)).toEqual(["2027-02-28T02:30", "2028-02-29T02:30", "2029-02-28T02:30"]);
  });

  it("describes rules for confirmations", () => {
    expect(describeRecurrence({ freq: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5], time: "09:00" })).toBe(
      "every weekday at 09:00",
    );
    expect(describeRecurrence({ freq: "weekly", interval: 2, weekdays: [1, 4], time: "18:00" })).toBe(
      "every 2 weeks on Mon, Thu at 18:00",
    );
    expect(describeRecurrence({ freq: "monthly", interval: 1, monthDay: "last", time: "10:00" })).toBe(
      "every month on the last day at 10:00",
    );
    expect(describeRecurrence({ freq: "yearly", interval: 1, month: 3, monthDay: 5, time: "09:00" })).toBe(
      "every year on 5 Mar at 09:00",
    );
  });
});

describe("parseRecurrencePhrase", () => {
  const anchor = "2026-12-06";
  it.each([
    ["every weekday at 9am stand-up", { freq: "weekly", weekdays: [1, 2, 3, 4, 5], time: "09:00" }, "stand-up"],
    ["daily 7:30 take vitamins", { freq: "daily", interval: 1, time: "07:30" }, "take vitamins"],
    ["every mon, thu at 18:00 gym", { freq: "weekly", weekdays: [1, 4], time: "18:00" }, "gym"],
    ["every friday ask dad about the car", { freq: "weekly", weekdays: [5], time: "09:00" }, "ask dad about the car"],
    ["every month on the last day at 10am pay rent", { freq: "monthly", monthDay: "last", time: "10:00" }, "pay rent"],
    ["every month on the 15th at 10am pay card bill", { freq: "monthly", monthDay: 15, time: "10:00" }, "pay card bill"],
    ["every year on 5 mar at 9am mom's birthday", { freq: "yearly", month: 3, monthDay: 5, time: "09:00" }, "mom's birthday"],
    ["water the plants every 3 days at 8am", { freq: "daily", interval: 3, time: "08:00" }, "water the plants"],
  ] as const)("%s", (text, expected, rest) => {
    const parsed = parseRecurrencePhrase(text, anchor);
    expect(parsed?.rule).toMatchObject({ ...expected, anchor });
    expect(parsed?.rest).toBe(rest);
  });

  it("returns null for one-off phrases", () => {
    expect(parseRecurrencePhrase("call mom tomorrow at 6pm", anchor)).toBeNull();
  });
});
