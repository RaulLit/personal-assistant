import { tool } from "ai";
import { deleteNotes, formatNote, saveNote, searchNotes } from "../../notes";
import { createPending, needsConfirm } from "../../pending";
import { report, type ToolContext } from "./context";
import { TOOL_SPECS } from "./specs";

export function noteTools(ctx: ToolContext) {
  const { app, turn } = ctx;
  return {
    save_note: tool({
      ...TOOL_SPECS.save_note,
      execute: async (input) => report(ctx, saveNote(app, turn, input)),
    }),

    search_notes: tool({
      ...TOOL_SPECS.search_notes,
      execute: async ({ query }) => {
        const rows = searchNotes(app, query, 5);
        return rows.length ? rows.map((n) => formatNote(n)).join("\n") : "No matching notes.";
      },
    }),

    delete_note: tool({
      ...TOOL_SPECS.delete_note,
      execute: async ({ ids }) => {
        if (needsConfirm(ids)) {
          const pending = createPending(app, "delete_notes", ids, `delete ${ids.length} notes`);
          ctx.buttons.push(...pending.buttons);
          return pending.message;
        }
        return report(ctx, deleteNotes(app, turn, ids));
      },
    }),
  };
}
