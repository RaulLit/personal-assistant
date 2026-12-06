import type { ToolContext } from "./context";
import { memoryTools } from "./memory";
import { noteTools } from "./notes";
import { reminderTools } from "./reminders";
import { settingsTools } from "./settings";
import { taskTools } from "./tasks";
import { weatherTools } from "./weather";

export function buildTools(ctx: ToolContext) {
  return {
    ...reminderTools(ctx),
    ...taskTools(ctx),
    ...noteTools(ctx),
    ...memoryTools(ctx),
    ...settingsTools(ctx),
    ...weatherTools(ctx),
  };
}
