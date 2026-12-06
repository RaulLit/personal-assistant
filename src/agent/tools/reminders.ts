import { tool } from "ai";
import type { App } from "../../app";
import { needsConfirm, createPending } from "../../pending";
import {
  cancelReminders,
  createReminder,
  describeReminder,
  getReminder,
  listReminders,
  localDate,
  updateReminder,
  type ReminderChanges,
} from "../../reminders";
import { resolveWhen } from "../../time/parse";
import { parseRecurrencePhrase, weekdayFromName, type Recurrence, type Weekday } from "../../time/recurrence";
import { report, type ToolContext } from "./context";
import { TOOL_SPECS, type RepeatInput } from "./specs";

export function toRecurrence(r: RepeatInput): Recurrence {
  return {
    freq: r.freq,
    interval: r.interval ?? 1,
    weekdays: r.weekdays?.map((d) => weekdayFromName(d) as Weekday),
    monthDay: r.month_day,
    month: r.month,
    time: r.time,
  };
}

type Timing = { ok: true; at?: number; recurrence?: Recurrence } | { ok: false; message: string };

/** Works out a one-off time or a repeat rule from the tool's `when`, `date`, `time` and `repeat`. */
export function timingFrom(app: App, input: { when?: string; date?: string; time?: string; repeat?: RepeatInput | null }): Timing {
  if (input.repeat) return { ok: true, recurrence: toRecurrence(input.repeat) };
  const tz = app.repo.settings().tz;
  const now = app.now();
  if (input.when) {
    const phrase = parseRecurrencePhrase(input.when, localDate(now, tz));
    if (phrase) return { ok: true, recurrence: phrase.rule };
  }
  if (!input.when && !input.date && !input.time) return { ok: false, message: "No time given. Ask the user when." };
  const r = resolveWhen({ whenText: input.when, date: input.date, time: input.time }, { now, tz });
  return r.ok ? { ok: true, at: r.at } : { ok: false, message: r.message };
}

export function reminderTools(ctx: ToolContext) {
  const { app, turn } = ctx;
  return {
    create_reminder: tool({
      ...TOOL_SPECS.create_reminder,
      execute: async (input) => {
        const timing = timingFrom(app, input);
        if (!timing.ok) return `Not done: ${timing.message}`;
        return report(
          ctx,
          await createReminder(app, turn, {
            text: input.text,
            kind: input.kind,
            leadMinutes: input.alert_minutes_before,
            at: timing.at,
            recurrence: timing.recurrence,
          }),
        );
      },
    }),

    list_reminders: tool({
      ...TOOL_SPECS.list_reminders,
      execute: async () => {
        const rows = listReminders(app);
        if (!rows.length) return "No upcoming reminders.";
        const tz = app.repo.settings().tz;
        return rows.map((r) => describeReminder(r, tz, app.now())).join("\n");
      },
    }),

    update_reminder: tool({
      ...TOOL_SPECS.update_reminder,
      execute: async (input) => {
        const changes: ReminderChanges = { text: input.text, leadMinutes: input.alert_minutes_before };
        if (input.repeat === null) changes.recurrence = null;
        if (input.repeat || input.when || input.date || input.time) {
          const timing = timingFrom(app, input);
          if (!timing.ok) return `Not done: ${timing.message}`;
          if (timing.recurrence) changes.recurrence = timing.recurrence;
          if (timing.at !== undefined) changes.at = timing.at;
        }
        return report(ctx, await updateReminder(app, turn, input.id, changes));
      },
    }),

    cancel_reminder: tool({
      ...TOOL_SPECS.cancel_reminder,
      execute: async ({ ids }) => {
        if (needsConfirm(ids)) {
          const found = ids.filter((id) => getReminder(app, id)?.status === "active");
          const pending = createPending(app, "cancel_reminders", found, `cancel ${found.length} reminders`);
          ctx.buttons.push(...pending.buttons);
          return pending.message;
        }
        return report(ctx, await cancelReminders(app, turn, ids));
      },
    }),
  };
}
