import { tool } from "ai";
import { createPending, needsConfirm } from "../../pending";
import { addTasks, completeTasks, deleteTasks, findOpenTasks, formatTask, listTasks, taskLists } from "../../tasks";
import { report, type ToolContext } from "./context";
import { TOOL_SPECS } from "./specs";

type Target = { ids?: number[]; match?: string; list?: string };

/** Resolves ids or a text match to task ids; a vague match returns candidates for the model to pick. */
function resolveTargets(ctx: ToolContext, t: Target): { ids: number[] } | { message: string } {
  if (t.ids?.length) return { ids: t.ids };
  if (!t.match?.trim()) return { message: "Give ids or text to match." };
  const found = findOpenTasks(ctx.app, t.match, t.list);
  if (!found.length) return { message: `No open task matches "${t.match}".` };
  if (found.length > 1 && !found.every((f) => f.text.toLowerCase() === t.match!.trim().toLowerCase())) {
    return { message: `Several tasks match; pick ids:\n${found.slice(0, 10).map((f) => formatTask(f, ctx.app)).join("\n")}` };
  }
  return { ids: found.map((f) => f.id) };
}

export function taskTools(ctx: ToolContext) {
  const { app, turn } = ctx;
  return {
    add_tasks: tool({
      ...TOOL_SPECS.add_tasks,
      execute: async ({ items, list }) => report(ctx, addTasks(app, turn, items, list)),
    }),

    list_tasks: tool({
      ...TOOL_SPECS.list_tasks,
      execute: async ({ list, include_done }) => {
        const rows = listTasks(app, { list, includeDone: include_done, limit: 40 });
        const lists = taskLists(app);
        if (!rows.length) return list ? `The ${list} list is empty.` : "No open tasks.";
        let current = "";
        const lines: string[] = [];
        for (const r of rows) {
          if (!list && r.list !== current) lines.push(`[${(current = r.list)}]`);
          lines.push(formatTask(r, app));
        }
        if (!list && lists.length > 1) lines.unshift(`Lists: ${lists.map((l) => `${l.list} (${l.open})`).join(", ")}`);
        return lines.join("\n");
      },
    }),

    complete_task: tool({
      ...TOOL_SPECS.complete_task,
      execute: async (input) => {
        const t = resolveTargets(ctx, input);
        return "message" in t ? t.message : report(ctx, completeTasks(app, turn, t.ids));
      },
    }),

    delete_task: tool({
      ...TOOL_SPECS.delete_task,
      execute: async (input) => {
        const t = resolveTargets(ctx, input);
        if ("message" in t) return t.message;
        if (needsConfirm(t.ids)) {
          const pending = createPending(app, "delete_tasks", t.ids, `delete ${t.ids.length} tasks`);
          ctx.buttons.push(...pending.buttons);
          return pending.message;
        }
        return report(ctx, deleteTasks(app, turn, t.ids));
      },
    }),
  };
}
