import type { LanguageModel } from "ai";
import { createAI, type CloudflareLanguageModelId } from "agents/models/ai-sdk";

/** Shared with scripts/eval-model.ts so the test run matches production. */
export const CHAT_MODEL_OPTIONS = {
  reasoningEffort: null,
  chatTemplateKwargs: { enable_thinking: false },
} as const;

/** The chat model with thinking turned off, falling back to FALLBACK_MODEL_ID before any output. */
export function createChatModel(env: Env, sessionAffinity?: string): LanguageModel {
  const ai = createAI({ binding: env.AI });
  const fallback = env.FALLBACK_MODEL_ID && env.FALLBACK_MODEL_ID !== env.MODEL_ID ? [env.FALLBACK_MODEL_ID] : [];
  return ai(env.MODEL_ID as CloudflareLanguageModelId, {
    ...CHAT_MODEL_OPTIONS,
    fallback: fallback as CloudflareLanguageModelId[],
    sessionAffinity,
  });
}
