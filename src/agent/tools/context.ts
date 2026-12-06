import type { ActionResult, App, Turn } from "../../app";
import type { InlineKeyboard } from "../../telegram/client";

export interface Effect {
  line: string;
  undoId: number | null;
}

/** Shared by the tools in one turn; the loop turns it into confirmation lines and buttons. */
export interface ToolContext {
  app: App;
  turn: Turn;
  effects: Effect[];
  buttons: InlineKeyboard;
}

export function newToolContext(app: App, turn: Turn): ToolContext {
  return { app, turn, effects: [], buttons: [] };
}

/** Records a change for the reply and returns the text the model sees. */
export function report(ctx: ToolContext, result: ActionResult): string {
  if (!result.ok) return `Not done: ${result.message}`;
  if (!result.confirmation) return "Already up to date.";
  ctx.effects.push({ line: result.confirmation, undoId: result.undoId });
  return `${result.confirmation}. (Shown to the user.)`;
}
