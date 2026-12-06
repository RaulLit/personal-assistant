/**
 * Runs the real agent loop (same prompt, tools, step cap and model options as production) against
 * scripts/eval-cases.json with in-memory tools, and reports pass rate, neurons and latency per model.
 *
 *   npm run eval
 *   npm run eval -- --models @cf/zai-org/glm-4.7-flash --only reminder-weekly,compound
 *   npm run eval -- --dry          # validate the cases without calling any model
 *
 * Reads CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI permission) from --env-file
 * (default .env). Calls use the same daily neuron allowance as the bot: about 100 neurons per case.
 */
import { createAI, type CloudflareLanguageModelId } from "agents/models/ai-sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { CHAT_MODEL_OPTIONS } from "../src/agent/model";
import { recommend, runCase, summarize, validateCases, type CaseResult, type EvalCase } from "./eval-lib";

const DEFAULT_MODELS = ["@cf/zai-org/glm-4.7-flash", "@cf/google/gemma-4-26b-a4b-it"];
const PASS_THRESHOLD = 0.9;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const casesPath = arg("--cases") ?? "scripts/eval-cases.json";
let cases = (JSON.parse(readFileSync(casesPath, "utf8")) as { cases: EvalCase[] }).cases;
const only = arg("--only")?.split(",");
if (only) cases = cases.filter((c) => only.includes(c.id));

const problems = validateCases(cases);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
const models = arg("--models")?.split(",") ?? DEFAULT_MODELS;
const tz = arg("--tz") ?? "Asia/Kolkata";
const estimate = cases.length * models.length * 100;
if (process.argv.includes("--dry")) {
  console.log(`${cases.length} cases OK. Would run ${models.join(", ")} (about ${estimate} neurons).`);
  process.exit(0);
}

const envFile = arg("--env-file") ?? ".env";
try {
  process.loadEnvFile(envFile);
} catch {
  console.warn(`No ${envFile} found; using the current environment.`);
}
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CLOUDFLARE_API_TOKEN;
if (!accountId || !apiToken) {
  console.error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI permission) in the env file or environment.");
  process.exit(1);
}
const ai = createAI({ accountId, apiToken });

console.log(`Running ${cases.length} cases on ${models.length} model(s); roughly ${estimate} neurons from today's allowance.\n`);
const results: CaseResult[] = [];
for (const modelId of models) {
  console.log(modelId);
  const model = ai(modelId as CloudflareLanguageModelId, CHAT_MODEL_OPTIONS);
  for (const c of cases) {
    const r = await runCase(model, modelId, c, tz);
    results.push(r);
    const tools = r.calls.map((x) => x.tool).join(",") || "-";
    console.log(
      `  ${r.pass ? "✓" : "✗"} ${c.id.padEnd(28)} ${(r.latencyMs / 1000).toFixed(1).padStart(5)}s ${r.neurons.toFixed(0).padStart(4)} neurons  [${tools}]${r.pass ? "" : `  ${r.reason}`}`,
    );
  }
  console.log();
}

const summaries = models.map((m) => summarize(m, results));
console.log(`${"model".padEnd(40)}${"pass".padEnd(10)}${"neurons/turn".padEnd(14)}p50     p95`);
for (const s of summaries) {
  console.log(
    `${s.model.padEnd(40)}${`${s.passed}/${s.total}`.padEnd(10)}${s.avgNeurons.toFixed(1).padEnd(14)}${(s.p50 / 1000).toFixed(1)}s    ${(s.p95 / 1000).toFixed(1)}s`,
  );
}
const pick = recommend(summaries, PASS_THRESHOLD);
console.log();
if (pick.primary) {
  console.log(`Recommended MODEL_ID: ${pick.primary}`);
  console.log(pick.fallback ? `Recommended FALLBACK_MODEL_ID: ${pick.fallback}` : "No second model passed; keep FALLBACK_MODEL_ID equal to MODEL_ID or pick the next best.");
  console.log("Set them in wrangler.jsonc (top level and env.dev), then deploy.");
} else {
  console.log(`No model reached ${PASS_THRESHOLD * 100}%. Check the failures above before changing prompts or tools.`);
}

const out = arg("--out");
if (out) writeFileSync(out, JSON.stringify({ summaries, results }, null, 2));
