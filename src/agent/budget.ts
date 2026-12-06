import type { Repo } from "../db/repo";

/** Neurons per million tokens, from https://developers.cloudflare.com/workers-ai/platform/pricing/ */
export const NEURONS_PER_M: Record<string, { input: number; output: number }> = {
  "@cf/zai-org/glm-4.7-flash": { input: 5500, output: 36400 },
  "@cf/google/gemma-4-26b-a4b-it": { input: 9091, output: 27273 },
  "@cf/qwen/qwen3-30b-a3b-fp8": { input: 4625, output: 30475 },
  "@cf/meta/llama-3.2-3b-instruct": { input: 4625, output: 30475 },
  "@cf/ibm-granite/granite-4.0-h-micro": { input: 1542, output: 10158 },
  "@cf/openai/gpt-oss-20b": { input: 18182, output: 27273 },
};
/** Deliberately pessimistic, so an unlisted model can't silently overspend. */
const UNKNOWN_MODEL_RATE = { input: 27273, output: 109091 };

export type BudgetLevel = "ok" | "warn" | "off";

export interface BudgetState {
  level: BudgetLevel;
  neurons: number;
  soft: number;
  hard: number;
  /** When the daily allowance resets (next 00:00 UTC), epoch ms. */
  resetAt: number;
}

export interface UsageToday {
  neurons: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
}

export function neuronsFor(model: string, inputTokens: number, outputTokens: number): number {
  const rate = NEURONS_PER_M[model] ?? UNKNOWN_MODEL_RATE;
  return (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000;
}

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

export function recordUsage(repo: Repo, model: string, inputTokens: number, outputTokens: number): number {
  const neurons = neuronsFor(model, inputTokens, outputTokens);
  repo.run(
    `INSERT INTO usage_daily (day, neurons, input_tokens, output_tokens, calls) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(day) DO UPDATE SET
       neurons = neurons + excluded.neurons,
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       calls = calls + 1`,
    utcDay(repo.now()),
    neurons,
    inputTokens,
    outputTokens,
  );
  return neurons;
}

export function usageToday(repo: Repo): UsageToday {
  const row = repo.one<{ neurons: number; input_tokens: number; output_tokens: number; calls: number }>(
    `SELECT neurons, input_tokens, output_tokens, calls FROM usage_daily WHERE day = ?`,
    utcDay(repo.now()),
  );
  return {
    neurons: row?.neurons ?? 0,
    inputTokens: row?.input_tokens ?? 0,
    outputTokens: row?.output_tokens ?? 0,
    calls: row?.calls ?? 0,
  };
}

export function budgetState(repo: Repo, env: Pick<Env, "NEURON_SOFT_LIMIT" | "NEURON_HARD_LIMIT">): BudgetState {
  const now = repo.now();
  const soft = Number(env.NEURON_SOFT_LIMIT) || 8000;
  const hard = Number(env.NEURON_HARD_LIMIT) || 9500;
  const neurons = usageToday(repo).neurons;
  const offUntil = repo.settings().aiOffUntil;
  const level: BudgetLevel = offUntil > now || neurons >= hard ? "off" : neurons >= soft ? "warn" : "ok";
  return { level, neurons, soft, hard, resetAt: nextUtcMidnight(now) };
}

/** Turns chat AI off until the next 00:00 UTC, when Workers AI resets the free allowance. */
export function markAiOff(repo: Repo): number {
  const until = nextUtcMidnight(repo.now());
  repo.setSetting("ai_off_until", until);
  return until;
}

/** Returns true once per UTC day when usage first crosses the soft limit. */
export function shouldWarn(repo: Repo, state: BudgetState): boolean {
  if (state.level !== "warn") return false;
  const today = utcDay(repo.now());
  if (repo.getSetting("budget_warned_day") === today) return false;
  repo.setSetting("budget_warned_day", today);
  return true;
}

const QUOTA_PATTERN = /4006|daily free allocation|used up your daily|neurons? (limit|quota)|exceeded.*neurons/i;

/** Detects Workers AI's "daily free allocation used up" error anywhere in an error chain. */
export function isQuotaError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 5) return false;
  const e = err as {
    message?: unknown;
    responseBody?: unknown;
    cause?: unknown;
    attempts?: { error: unknown }[];
    errors?: unknown[];
    lastError?: unknown;
  };
  for (const text of [e.message, e.responseBody]) {
    if (typeof text === "string" && QUOTA_PATTERN.test(text)) return true;
  }
  const nested = [e.cause, e.lastError, ...(e.attempts?.map((a) => a.error) ?? []), ...(e.errors ?? [])];
  return nested.some((n) => isQuotaError(n, depth + 1));
}
