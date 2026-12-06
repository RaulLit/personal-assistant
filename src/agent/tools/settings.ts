import { tool } from "ai";
import { setBriefingEnabled, setBriefingTime, setCity, setTimezone } from "../../profile";
import { report, type ToolContext } from "./context";
import { TOOL_SPECS } from "./specs";

export function settingsTools(ctx: ToolContext) {
  const { app, turn } = ctx;
  return {
    update_settings: tool({
      ...TOOL_SPECS.update_settings,
      execute: async (input) => {
        const out: string[] = [];
        if (input.city) out.push(report(ctx, await setCity(app, turn, input.city)));
        else if (input.timezone) out.push(report(ctx, await setTimezone(app, turn, input.timezone)));
        if (input.briefing_time) out.push(report(ctx, await setBriefingTime(app, turn, input.briefing_time)));
        else if (input.briefing_enabled !== undefined) out.push(report(ctx, await setBriefingEnabled(app, turn, input.briefing_enabled)));
        return out.length ? out.join("\n") : "Nothing to change.";
      },
    }),
  };
}
