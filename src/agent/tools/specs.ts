import { z } from "zod";

/**
 * Tool names, descriptions and input schemas, with no runtime dependencies so the model test run
 * (scripts/eval-model.ts) can reuse them with in-memory implementations. Keep descriptions short:
 * every word here is sent with every model call.
 */

const id = z.number().int().positive();
const ids = z.array(id).min(1).max(50);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:mm");

export const repeatSchema = z.object({
  freq: z.enum(["daily", "weekly", "monthly", "yearly"]),
  interval: z.number().int().min(1).max(366).optional().describe("Every N units, default 1"),
  weekdays: z.array(z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"])).optional().describe("weekly only"),
  month_day: z.union([z.number().int().min(1).max(31), z.literal("last")]).optional().describe("monthly/yearly"),
  month: z.number().int().min(1).max(12).optional().describe("yearly only"),
  time: hhmm.describe("Local HH:mm"),
});
export type RepeatInput = z.infer<typeof repeatSchema>;

const whenFields = {
  when: z.string().max(100).optional().describe("The user's own time words, e.g. 'tomorrow 9am', 'in 20 min', 'fri 3pm'"),
  date: z.string().optional().describe("Fallback only if `when` can't express it: local YYYY-MM-DD"),
  time: z.string().optional().describe("Fallback only: local HH:mm"),
};

export const TOOL_SPECS = {
  create_reminder: {
    description: "Set a reminder, appointment or recurring reminder. The exact time is computed from `when` in the user's timezone.",
    inputSchema: z.object({
      text: z.string().min(1).max(300).describe("What to remind about, e.g. 'call mom'"),
      ...whenFields,
      kind: z.enum(["reminder", "appointment"]).optional().describe("'appointment' for events (alert comes before)"),
      alert_minutes_before: z.number().int().min(0).max(10080).optional().describe("Appointments only, default 30"),
      repeat: repeatSchema.optional().describe("Only for recurring reminders"),
    }),
  },
  list_reminders: {
    description: "List upcoming reminders and appointments with their ids.",
    inputSchema: z.object({}),
  },
  update_reminder: {
    description: "Change a reminder's text, time, alert or repeat rule.",
    inputSchema: z.object({
      id,
      text: z.string().min(1).max(300).optional(),
      ...whenFields,
      alert_minutes_before: z.number().int().min(0).max(10080).optional(),
      repeat: repeatSchema.nullable().optional().describe("null stops repeating"),
    }),
  },
  cancel_reminder: {
    description: "Cancel reminders by id.",
    inputSchema: z.object({ ids }),
  },
  add_tasks: {
    description: "Add to-dos or list items, one entry per item. Use `list` for named lists like 'shopping'.",
    inputSchema: z.object({
      items: z
        .array(z.object({ text: z.string().min(1).max(300), due: z.string().optional().describe("e.g. 'friday' or YYYY-MM-DD") }))
        .min(1)
        .max(30),
      list: z.string().max(30).optional().describe("Default 'todo'"),
    }),
  },
  list_tasks: {
    description: "List open tasks with ids, optionally for one list.",
    inputSchema: z.object({ list: z.string().optional(), include_done: z.boolean().optional() }),
  },
  complete_task: {
    description: "Mark tasks done, by ids or by matching text.",
    inputSchema: z.object({ ids: ids.optional(), match: z.string().optional(), list: z.string().optional() }),
  },
  delete_task: {
    description: "Delete tasks, by ids or by matching text.",
    inputSchema: z.object({ ids: ids.optional(), match: z.string().optional(), list: z.string().optional() }),
  },
  save_note: {
    description: "Save a note the user asks to keep.",
    inputSchema: z.object({
      body: z.string().min(1).max(4000),
      title: z.string().max(100).optional(),
      tags: z.array(z.string()).max(5).optional(),
    }),
  },
  search_notes: {
    description: "Search saved notes.",
    inputSchema: z.object({ query: z.string().min(1).max(200) }),
  },
  delete_note: {
    description: "Delete notes by id.",
    inputSchema: z.object({ ids }),
  },
  remember: {
    description:
      "Save a lasting fact about the user (people, preferences, work, health, important dates). Same kind+subject updates it.",
    inputSchema: z.object({
      kind: z.enum(["fact", "preference", "person", "date"]),
      subject: z.string().min(1).max(80).describe("Short key, e.g. \"wife's name\", \"mom's birthday\""),
      content: z.string().min(1).max(300).describe("Full sentence, e.g. \"Wife's name is Priya\""),
      date: z.string().optional().describe("For dates: MM-DD, or YYYY-MM-DD if the year is known"),
      pinned: z.boolean().optional().describe("true for core profile facts needed in most chats"),
    }),
  },
  search_memory: {
    description: "Search what you know about the user.",
    inputSchema: z.object({ query: z.string().min(1).max(200) }),
  },
  forget: {
    description: "Forget saved memories, by ids or exact subject.",
    inputSchema: z.object({ ids: ids.optional(), subject: z.string().optional() }),
  },
  update_settings: {
    description: "Change the user's city (sets timezone), timezone, or morning briefing time/on-off.",
    inputSchema: z.object({
      city: z.string().max(100).optional(),
      timezone: z.string().max(60).optional().describe("IANA name, only if no city"),
      briefing_time: z.string().max(10).optional().describe("e.g. 07:30"),
      briefing_enabled: z.boolean().optional(),
    }),
  },
  get_weather: {
    description: "Current weather and forecast for the user's city or a named city.",
    inputSchema: z.object({ city: z.string().max(100).optional() }),
  },
} as const;

export type ToolName = keyof typeof TOOL_SPECS;
export type ToolInput<N extends ToolName> = z.infer<(typeof TOOL_SPECS)[N]["inputSchema"]>;
