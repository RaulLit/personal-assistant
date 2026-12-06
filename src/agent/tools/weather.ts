import { tool } from "ai";
import { describeWeatherCode, forecast, formatDay, geocode, placeLabel } from "../../weather";
import type { ToolContext } from "./context";
import { TOOL_SPECS } from "./specs";

export function weatherTools(ctx: ToolContext) {
  const { app } = ctx;
  return {
    get_weather: tool({
      ...TOOL_SPECS.get_weather,
      execute: async ({ city }) => {
        const s = app.repo.settings();
        let lat = s.lat;
        let lon = s.lon;
        let tz = s.tz;
        let label = s.city ?? "your area";
        try {
          if (city) {
            const place = (await geocode(city))[0];
            if (!place) return `Couldn't find ${city}.`;
            ({ latitude: lat, longitude: lon, timezone: tz } = place);
            label = placeLabel(place);
          }
          if (lat === null || lon === null) return "No city set. Ask the user for their city.";
          const f = await forecast(lat, lon, tz);
          const lines = [label];
          if (f.currentTemp !== null && f.currentCode !== null) {
            lines.push(`Now: ${Math.round(f.currentTemp)}°C, ${describeWeatherCode(f.currentCode)}`);
          }
          if (f.today) lines.push(formatDay("Today", f.today));
          if (f.tomorrow) lines.push(formatDay("Tomorrow", f.tomorrow));
          return lines.join("\n");
        } catch {
          return "The weather service is unavailable right now.";
        }
      },
    }),
  };
}
