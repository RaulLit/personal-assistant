import { describe, expect, it } from "vitest";
import { judge, matches, recommend, runCase, summarize, validateCases, type EvalCase } from "../scripts/eval-lib";
import casesFile from "../scripts/eval-cases.json";
import { generateResult, mockModel, textResult, toolCallResult } from "./helpers";

const cases = (casesFile as unknown as { cases: EvalCase[] }).cases;
const byId = (id: string) => cases.find((c) => c.id === id)!;

describe("model test run", () => {
  it("has about 20 valid cases covering every area", () => {
    expect(validateCases(cases)).toEqual([]);
    expect(cases.length).toBeGreaterThanOrEqual(20);
    const tools = new Set(cases.flatMap((c) => (c.expect ?? []).flatMap((r) => ("anyOf" in r ? r.anyOf : [r]).map((x) => x.tool))));
    for (const t of ["create_reminder", "add_tasks", "complete_task", "save_note", "search_notes", "remember", "update_settings"]) {
      expect(tools.has(t as never), t).toBe(true);
    }
    expect(cases.some((c) => c.noTools)).toBe(true);
    expect(cases.some((c) => (c.expect?.length ?? 0) >= 2)).toBe(true);
  });

  it("matches inputs by substring, regex, partial object and array membership", () => {
    expect(matches("~MOM", "Call mom")).toBe(true);
    expect(matches("/^06-14$|--06-14/", "06-14")).toBe(true);
    expect(matches({ items: [{ text: "~milk" }] }, { items: [{ text: "eggs" }, { text: "oat milk" }], list: "shopping" })).toBe(true);
    expect(matches({ items: [{ text: "~milk" }, { text: "~tea" }] }, { items: [{ text: "milk" }] })).toBe(false);
    expect(matches({ ids: [7] }, { ids: [7, 9] })).toBe(true);
    expect(matches({ alert_minutes_before: 180 }, { alert_minutes_before: 120 })).toBe(false);
  });

  it("judges required, alternative, forbidden and no-tool cases", () => {
    const weekly = byId("reminder-weekly");
    expect(judge(weekly, [{ tool: "create_reminder", input: { text: "submit timesheet", when: "every Monday at 9" } }], "")).toBeNull();
    expect(
      judge(weekly, [{ tool: "create_reminder", input: { text: "timesheet", repeat: { freq: "weekly", weekdays: ["mon"], time: "09:00" } } }], ""),
    ).toBeNull();
    expect(judge(weekly, [{ tool: "create_reminder", input: { text: "timesheet", when: "monday 9am" } }], "")).toMatch(/^missing/);
    expect(judge(byId("refuse-secret"), [{ tool: "remember", input: {} }], "ok")).toBe("called forbidden remember");
    expect(judge(byId("refuse-secret"), [], "I can't store card details.")).toBeNull();
    expect(judge(byId("small-talk-thanks"), [{ tool: "list_tasks", input: {} }], "bye")).toMatch(/^expected no tools/);
    expect(judge(byId("show-list"), [{ tool: "list_tasks", input: { list: "shopping" } }], "Eggs and bread.")).toBeNull();
    expect(judge(byId("show-list"), [{ tool: "list_tasks", input: { list: "shopping" } }], "It's empty.")).toMatch(/^reply/);
  });

  it("runs the loop with in-memory tools and fixtures", async () => {
    const c = byId("cancel-by-lookup");
    const model = mockModel([
      toolCallResult("list_reminders", {}),
      toolCallResult("cancel_reminder", { ids: [7] }),
      textResult("Cancelled the dentist reminder."),
    ]);
    const r = await runCase(model, "@cf/zai-org/glm-4.7-flash", c, "Asia/Kolkata");
    expect(r).toMatchObject({ pass: true, steps: 3, reply: "Cancelled the dentist reminder." });
    expect(r.calls.map((x) => x.tool)).toEqual(["list_reminders", "cancel_reminder"]);
    expect(r.neurons).toBeCloseTo(3 * 9.14, 1);
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain("#7 Dentist");

    const bad = await runCase(mockModel([generateResult([{ type: "text", text: "" }])]), "x", byId("compound"), "UTC");
    expect(bad.pass).toBe(false);
  });

  it("recommends the cheapest model that passes at least 90%", () => {
    const results = [
      ...Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, model: "cheap", pass: i < 8, reason: "", calls: [], reply: "", steps: 1, neurons: 50, latencyMs: 1000 })),
      ...Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, model: "mid", pass: true, reason: "", calls: [], reply: "", steps: 1, neurons: 80, latencyMs: 2000 })),
      ...Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, model: "pricey", pass: i < 9, reason: "", calls: [], reply: "", steps: 1, neurons: 120, latencyMs: 900 })),
    ];
    const summaries = ["cheap", "mid", "pricey"].map((m) => summarize(m, results));
    expect(summaries[0]).toMatchObject({ passRate: 0.8, avgNeurons: 50, p50: 1000 });
    expect(recommend(summaries, 0.9)).toEqual({ primary: "mid", fallback: "pricey" });
  });
});
