import { tool } from "ai";
import { findMemories, forget, formatMemory, remember, searchMemory } from "../../memory";
import { createPending, needsConfirm } from "../../pending";
import { report, type ToolContext } from "./context";
import { TOOL_SPECS } from "./specs";

export function memoryTools(ctx: ToolContext) {
  const { app, turn } = ctx;
  return {
    remember: tool({
      ...TOOL_SPECS.remember,
      execute: async (input) => report(ctx, remember(app, turn, input)),
    }),

    search_memory: tool({
      ...TOOL_SPECS.search_memory,
      execute: async ({ query }) => {
        const rows = searchMemory(app, query, 8);
        return rows.length ? rows.map(formatMemory).join("\n") : "Nothing saved about that.";
      },
    }),

    forget: tool({
      ...TOOL_SPECS.forget,
      execute: async (input) => {
        const ids = input.ids?.length ? input.ids : input.subject ? findMemories(app, input.subject).map((m) => m.id) : [];
        if (!ids.length) return "Not done: no matching memory. Use search_memory to find ids.";
        if (needsConfirm(ids)) {
          const pending = createPending(app, "forget_memories", ids, `forget ${ids.length} memories`);
          ctx.buttons.push(...pending.buttons);
          return pending.message;
        }
        return report(ctx, forget(app, turn, ids));
      },
    }),
  };
}
