import type { ActionResult, App, Turn } from "./app";
import { forget } from "./memory";
import { askBriefingTime, askCity, handleOnboardingButton, type ButtonOutcome } from "./onboarding";
import { cancelPending, executePending } from "./pending";
import { setBriefingEnabled } from "./profile";
import { cancelReminders, completeReminder, rearmReminder, snoozeReminder } from "./reminders";
import { completeTasks } from "./tasks";
import type { InlineKeyboard } from "./telegram/client";
import { escapeHtml } from "./telegram/format";
import type { InboundEvent } from "./telegram/types";
import { formatLocalTime } from "./time/format";
import { applyUndo, undoButton } from "./undo";

const SNOOZE_MINUTES = new Set([10, 15, 30, 60, 120, 1440]);
const TOAST_MAX = 190;

interface Outcome extends ButtonOutcome {
  /** "tapped" drops the tapped button, "row" drops its whole row, "all" drops every button. */
  remove?: "tapped" | "row" | "all";
  /** Buttons added to the message, e.g. Undo after a confirmed delete. */
  add?: InlineKeyboard;
}

/** Every tap is answered exactly once, even when the action fails. */
export async function handleButton(app: App, event: InboundEvent, turn: Turn): Promise<void> {
  const data = event.callbackData ?? "";
  let outcome: Outcome = { toast: "That button no longer works." };
  try {
    outcome = await dispatch(app, turn, data);
  } finally {
    await app.tg.answerCallbackQuery(event.callbackQueryId!, outcome.toast.slice(0, TOAST_MAX)).catch(() => undefined);
  }
  if (event.messageId !== null && (outcome.status || outcome.remove || outcome.add)) {
    await updateMessage(app, event, data, outcome).catch((err) =>
      console.warn(JSON.stringify({ event: "button_edit_failed", error: String(err) })),
    );
  }
}

async function dispatch(app: App, turn: Turn, data: string): Promise<Outcome> {
  const [action, a, b] = data.split(":");
  const id = Number(a);
  const needsId = action !== "ob" && action !== "set";
  if (needsId && !(Number.isSafeInteger(id) && id > 0)) return { toast: "That button no longer works.", remove: "tapped" };
  switch (action) {
    case "done": {
      const r = await completeReminder(app, turn, id);
      return r.ok ? { toast: r.confirmation, status: "✓ Done", remove: "row" } : failed(r);
    }
    case "snz": {
      const minutes = Number(b);
      if (!SNOOZE_MINUTES.has(minutes)) return { toast: "Unknown snooze time." };
      const r = await snoozeReminder(app, turn, id, minutes);
      if (!r.ok) return failed(r);
      const until = formatLocalTime(r.reminder.fire_at, app.repo.settings().tz);
      return { toast: `Snoozed until ${until}`, status: `💤 Snoozed until ${until}`, remove: "row" };
    }
    case "undo": {
      const r = applyUndo(app.repo, id);
      if (!r.ok) return { toast: r.message, remove: "tapped" };
      for (const reminderId of r.reminderIds) await rearmReminder(app, reminderId);
      app.repo.recordEffect(turn.updateId, `Undid ${r.label}`);
      return { toast: "Undone", status: `↩️ Undone: ${r.label}`, remove: "tapped" };
    }
    case "confirm": {
      const r = await executePending(app, turn, id);
      if (!r.ok) return { toast: r.message, remove: "row" };
      return { toast: r.confirmation, status: `✓ ${r.confirmation}`, remove: "row", add: r.undoId !== null ? [[undoButton(r.undoId)]] : undefined };
    }
    case "cancel":
      cancelPending(app, id);
      return { toast: "Cancelled", status: "Cancelled, nothing deleted.", remove: "row" };
    case "rcancel":
      return listAction(await cancelReminders(app, turn, [id]));
    case "tdone":
      return listAction(completeTasks(app, turn, [id]));
    case "mforget":
      return listAction(forget(app, turn, [id]));
    case "ob":
      return { ...(await handleOnboardingButton(app, turn, data)), remove: "all" };
    case "set":
      return settingsButton(app, turn, a);
    default:
      return { toast: "That button no longer works.", remove: "tapped" };
  }
}

function failed(r: Extract<ActionResult, { ok: false }>): Outcome {
  return { toast: r.message, remove: "row" };
}

/** Buttons on list messages (/tasks, /reminders, /memory): drop the tapped one, offer Undo. */
function listAction(r: ActionResult): Outcome {
  if (!r.ok) return { toast: r.message, remove: "tapped" };
  return { toast: r.confirmation, status: r.confirmation, remove: "tapped", add: r.undoId !== null ? [[undoButton(r.undoId)]] : undefined };
}

async function settingsButton(app: App, turn: Turn, which: string | undefined): Promise<Outcome> {
  switch (which) {
    case "city":
      await askCity(app, turn);
      return { toast: "Send your city" };
    case "time":
      await askBriefingTime(app, turn);
      return { toast: "Pick a time" };
    case "toggle": {
      const r = await setBriefingEnabled(app, turn, !app.repo.settings().briefingEnabled);
      return r.ok ? { toast: r.confirmation, status: r.confirmation, remove: "all" } : failed(r);
    }
    default:
      return { toast: "That button no longer works." };
  }
}

async function updateMessage(app: App, event: InboundEvent, data: string, o: Outcome): Promise<void> {
  let keyboard: InlineKeyboard = (event.keyboard ?? []).map((row) => [...row]);
  if (o.remove === "all") keyboard = [];
  else if (o.remove === "row") keyboard = keyboard.filter((row) => !row.some((btn) => btn.data === data));
  else if (o.remove === "tapped") keyboard = keyboard.map((row) => row.filter((btn) => btn.data !== data));
  keyboard = keyboard.filter((row) => row.length);
  // Undo buttons for list taps replace any earlier one, so a message never grows a pile of them.
  if (o.add) keyboard = [...keyboard.filter((row) => !row.some((btn) => btn.data.startsWith("undo:"))), ...o.add];

  const buttons = keyboard.length ? keyboard : undefined;
  if (o.status && event.text) {
    const text = `${escapeHtml(event.text)}\n\n<i>${escapeHtml(o.status)}</i>`;
    await app.tg.editMessageText(event.chatId, event.messageId!, text, buttons);
  } else {
    await app.tg.setButtons(event.chatId, event.messageId!, buttons);
  }
}
