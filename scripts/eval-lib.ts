import { generateText, isStepCount, tool, type FlexibleSchema, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { neuronsFor } from "../src/agent/budget";
import { HISTORY_LIMIT, MAX_OUTPUT_TOKENS, MAX_STEPS, TURN_TIMEOUT_MS } from "../src/agent/loop";
import { renderInstructions, type PromptMemory } from "../src/agent/prompt";
import { TOOL_SPECS, type ToolName } from "../src/agent/tools/specs";

export interface Requirement {
  tool: ToolName;
  input?: unknown;
}

export interface EvalCase {
  id: string;
  message: string;
  history?: ModelMessage[];
  context?: { city?: string; lists?: { list: string; open: number }[]; pinned?: PromptMemory[] };
  fixtures?: Partial<Record<ToolName, string>>;
  expect?: (Requirement | { anyOf: Requirement[] })[];
  forbid?: ToolName[];
  noTools?: boolean;
  reply?: string;
}

export interface ToolCall {
  tool: string;
  input: unknown;
}

export interface CaseResult {
  id: string;
  model: string;
  pass: boolean;
  reason: string;
  calls: ToolCall[];
  reply: string;
  steps: number;
  neurons: number;
  latencyMs: number;
}

/** "~text" = case-insensitive substring, "/re/" = case-insensitive regex, arrays = each expected item matches some actual item. */
export function matches(expected: unknown, actual: unknown): boolean {
  if (typeof expected === "string") {
    const text = Array.isArray(actual) ? actual.join(" ") : actual === undefined || actual === null ? "" : String(actual);
    if (expected.startsWith("~")) return text.toLowerCase().includes(expected.slice(1).toLowerCase());
    if (expected.length > 2 && expected.startsWith("/") && expected.endsWith("/")) return new RegExp(expected.slice(1, -1), "i").test(text);
    return text === expected;
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.every((e) => actual.some((a) => matches(e, a)));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return false;
    return Object.entries(expected).every(([k, v]) => matches(v, (actual as Record<string, unknown>)[k]));
  }
  return expected === actual;
}

function satisfied(req: Requirement, calls: ToolCall[]): boolean {
  return calls.some((c) => c.tool === req.tool && (req.input === undefined || matches(req.input, c.input)));
}

/** Null when the case passes, otherwise the first reason it failed. */
export function judge(c: EvalCase, calls: ToolCall[], reply: string): string | null {
  for (const req of c.expect ?? []) {
    const options = "anyOf" in req ? req.anyOf : [req];
    if (!options.some((o) => satisfied(o, calls))) {
      return `missing ${options.map((o) => `${o.tool}${o.input ? JSON.stringify(o.input) : ""}`).join(" or ")}`;
    }
  }
  const forbidden = calls.find((call) => c.forbid?.includes(call.tool as ToolName));
  if (forbidden) return `called forbidden ${forbidden.tool}`;
  if (c.noTools && calls.length) return `expected no tools, got ${calls.map((x) => x.tool).join(", ")}`;
  if (!reply.trim() && !calls.length) return "empty reply";
  if (c.reply && !matches(c.reply, reply)) return `reply doesn't match ${c.reply}`;
  return null;
}

export function validateCases(cases: EvalCase[]): string[] {
  const problems: string[] = [];
  const names = new Set(Object.keys(TOOL_SPECS));
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) problems.push(`${c.id}: duplicate id`);
    ids.add(c.id);
    if (!c.message) problems.push(`${c.id}: no message`);
    const reqs = (c.expect ?? []).flatMap((r) => ("anyOf" in r ? r.anyOf : [r]));
    for (const r of reqs) if (!names.has(r.tool)) problems.push(`${c.id}: unknown tool ${r.tool}`);
    for (const f of c.forbid ?? []) if (!names.has(f)) problems.push(`${c.id}: unknown forbidden tool ${f}`);
    for (const k of Object.keys(c.fixtures ?? {})) if (!names.has(k)) problems.push(`${c.id}: fixture for unknown tool ${k}`);
    if (!reqs.length && !c.forbid?.length && !c.noTools) problems.push(`${c.id}: checks nothing`);
  }
  return problems;
}

function fakeResult(name: ToolName, input: Record<string, unknown>, c: EvalCase, seq: () => number): string {
  const fixture = c.fixtures?.[name];
  if (fixture) return fixture;
  const shown = "(Shown to the user.)";
  switch (name) {
    case "create_reminder":
      return `Reminder set: #${seq()} ${input.text}: ${input.when ?? JSON.stringify(input.repeat ?? input.date)}. ${shown}`;
    case "update_reminder":
      return `Updated: #${input.id}. ${shown}`;
    case "cancel_reminder":
      return `Cancelled: ${(input.ids as number[]).map((i) => `#${i}`).join(", ")}. ${shown}`;
    case "list_reminders":
      return "No upcoming reminders.";
    case "add_tasks":
      return `Added: ${(input.items as { text: string }[]).map((i) => i.text).join(", ")}. ${shown}`;
    case "list_tasks":
      return "No open tasks.";
    case "complete_task":
      return `Done: ${input.match ?? (input.ids as number[] | undefined)?.join(", ")}. ${shown}`;
    case "delete_task":
      return `Deleted. ${shown}`;
    case "save_note":
      return `Note saved: #${seq()}. ${shown}`;
    case "search_notes":
      return "No matching notes.";
    case "delete_note":
      return `Deleted note. ${shown}`;
    case "remember":
      return `Noted: ${input.content}. ${shown}`;
    case "search_memory":
      return "Nothing saved about that.";
    case "forget":
      return `Forgot. ${shown}`;
    case "update_settings":
      return `Settings updated. ${shown}`;
    case "get_weather":
      return "Now: 27°C, partly cloudy\nToday: 21–33°C, clear";
  }
}

/** The production tool schemas with in-memory implementations that record every call. */
export function inMemoryTools(c: EvalCase, calls: ToolCall[]): ToolSet {
  let n = 100;
  const seq = () => ++n;
  const tools: ToolSet = {};
  for (const [name, spec] of Object.entries(TOOL_SPECS) as [ToolName, (typeof TOOL_SPECS)[ToolName]][]) {
    tools[name] = tool({
      description: spec.description,
      inputSchema: spec.inputSchema as unknown as FlexibleSchema<Record<string, unknown>>,
      execute: async (input) => {
        calls.push({ tool: name, input });
        return fakeResult(name, input, c, seq);
      },
    });
  }
  return tools;
}

/** One turn of the production loop: same prompt layout, tools, step cap, output cap and timeout. */
export async function runCase(model: LanguageModel, modelId: string, c: EvalCase, tz: string, now = Date.now()): Promise<CaseResult> {
  const calls: ToolCall[] = [];
  const instructions = renderInstructions({
    now,
    tz,
    city: c.context?.city ?? "Pune, Maharashtra, India",
    briefing: "07:30",
    lists: c.context?.lists ?? [],
    pinned: c.context?.pinned ?? [],
    relevant: [],
  });
  const messages: ModelMessage[] = [...(c.history ?? []).slice(-HISTORY_LIMIT), { role: "user", content: c.message }];
  const started = Date.now();
  try {
    const result = await generateText({
      model,
      instructions,
      messages,
      tools: inMemoryTools(c, calls),
      stopWhen: isStepCount(MAX_STEPS),
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      timeout: TURN_TIMEOUT_MS,
      maxRetries: 1,
    });
    const latencyMs = Date.now() - started;
    let neurons = 0;
    for (const step of result.steps) {
      const used = (step.providerMetadata?.cloudflare as { model?: string } | undefined)?.model ?? modelId;
      neurons += neuronsFor(used, step.usage.inputTokens ?? 0, step.usage.outputTokens ?? 0);
    }
    const reason = judge(c, calls, result.text);
    return { id: c.id, model: modelId, pass: reason === null, reason: reason ?? "", calls, reply: result.text, steps: result.steps.length, neurons, latencyMs };
  } catch (err) {
    const reason = `error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
    return { id: c.id, model: modelId, pass: false, reason, calls, reply: "", steps: 0, neurons: 0, latencyMs: Date.now() - started };
  }
}

export interface ModelSummary {
  model: string;
  passRate: number;
  passed: number;
  total: number;
  avgNeurons: number;
  p50: number;
  p95: number;
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export function summarize(model: string, results: CaseResult[]): ModelSummary {
  const rs = results.filter((r) => r.model === model);
  const passed = rs.filter((r) => r.pass).length;
  return {
    model,
    passRate: rs.length ? passed / rs.length : 0,
    passed,
    total: rs.length,
    avgNeurons: rs.length ? rs.reduce((s, r) => s + r.neurons, 0) / rs.length : 0,
    p50: percentile(rs.map((r) => r.latencyMs), 50),
    p95: percentile(rs.map((r) => r.latencyMs), 95),
  };
}

/** Cheapest model (by neurons per turn) at or above the pass threshold, then the next one as fallback. */
export function recommend(summaries: ModelSummary[], threshold: number): { primary?: string; fallback?: string } {
  const eligible = summaries.filter((s) => s.passRate >= threshold).sort((a, b) => a.avgNeurons - b.avgNeurons);
  return { primary: eligible[0]?.model, fallback: eligible[1]?.model };
}
