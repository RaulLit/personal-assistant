import type { ActionResult, App, Turn } from "./app";
import { armBriefing } from "./briefing";
import { rescheduleAll } from "./reminders";
import { isValidTimeZone } from "./time/parse";
import { geocode, placeLabel, type Place } from "./weather";

/** "7", "7am", "7:30", "7.30 pm", "19:00" -> "HH:mm". */
export function parseClock(text: string): string | null {
  const m = /^\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*$/i.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const ampm = m[3]?.toLowerCase().replace(/\./g, "");
  if (minute > 59) return null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    if (ampm === "pm" && hour !== 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
  } else if (hour > 23) {
    return null;
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** Stores a place and timezone. Re-arms everything when the timezone changes. */
export async function setPlace(app: App, turn: Turn, place: Place): Promise<ActionResult> {
  const before = app.repo.settings();
  const label = placeLabel(place);
  app.repo.tx(() => {
    app.repo.setSetting("city", label);
    app.repo.setSetting("lat", place.latitude);
    app.repo.setSetting("lon", place.longitude);
    app.repo.setSetting("tz", place.timezone);
  });
  return finishTimezoneChange(app, turn, before.tz, `Location set to ${label} (${place.timezone})`);
}

export async function setTimezone(app: App, turn: Turn, tz: string): Promise<ActionResult> {
  if (!isValidTimeZone(tz)) return { ok: false, message: `Unknown timezone "${tz}". Use a name like Asia/Kolkata.` };
  const before = app.repo.settings().tz;
  app.repo.setSetting("tz", tz);
  return finishTimezoneChange(app, turn, before, `Timezone set to ${tz}`);
}

async function finishTimezoneChange(app: App, turn: Turn, oldTz: string, confirmation: string): Promise<ActionResult> {
  app.repo.recordEffect(turn.updateId, confirmation);
  if (app.repo.settings().tz !== oldTz) await rescheduleAll(app, { recomputeRecurring: true });
  await armBriefing(app);
  return { ok: true, confirmation, undoId: null };
}

/** Looks up a city and stores the best match. */
export async function setCity(app: App, turn: Turn, city: string): Promise<ActionResult> {
  let places: Place[];
  try {
    places = await geocode(city);
  } catch {
    return { ok: false, message: "I couldn't reach the location service. Try again in a minute." };
  }
  const place = places[0];
  if (!place) return { ok: false, message: `I couldn't find "${city}". Try adding the country, e.g. "Pune, India".` };
  return setPlace(app, turn, place);
}

export async function setBriefingTime(app: App, turn: Turn, time: string): Promise<ActionResult> {
  const hhmm = parseClock(time);
  if (!hhmm) return { ok: false, message: `I couldn't read "${time}" as a time. Try 07:30 or 7:30am.` };
  app.repo.setSetting("briefing_time", hhmm);
  app.repo.setSetting("briefing_enabled", true);
  const confirmation = `Morning briefing set for ${hhmm} daily`;
  app.repo.recordEffect(turn.updateId, confirmation);
  await armBriefing(app);
  return { ok: true, confirmation, undoId: null };
}

export async function setBriefingEnabled(app: App, turn: Turn, enabled: boolean): Promise<ActionResult> {
  app.repo.setSetting("briefing_enabled", enabled);
  const confirmation = enabled ? `Morning briefing on (${app.repo.settings().briefingTime})` : "Morning briefing off";
  app.repo.recordEffect(turn.updateId, confirmation);
  await armBriefing(app);
  return { ok: true, confirmation, undoId: null };
}

export function describeSettings(app: App): string {
  const s = app.repo.settings();
  return [
    `Location: ${s.city ?? "not set"}`,
    `Timezone: ${s.tz}`,
    `Morning briefing: ${s.briefingEnabled ? `${s.briefingTime} daily` : "off"}`,
  ].join("\n");
}
