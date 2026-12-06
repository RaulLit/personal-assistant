import { DateTime } from "luxon";
import type { App, Turn } from "./app";
import { parseClock, setBriefingEnabled, setBriefingTime, setPlace, setTimezone } from "./profile";
import type { InlineKeyboard } from "./telegram/client";
import { escapeHtml } from "./telegram/format";
import type { InboundEvent } from "./telegram/types";
import { isValidTimeZone } from "./time/parse";
import { geocode, placeLabel, type Place } from "./weather";

/** "city" and "time" are first-run setup; the settings_* steps change one thing from /settings. */
export type OnboardingStep = "city" | "time" | "settings_city" | "settings_time";

const STEP = "onboarding_step";
const PLACES = "onboarding_places";
const BRIEFING_CHOICES = ["06:30", "07:00", "07:30", "08:00"];

export interface ButtonOutcome {
  toast: string;
  /** Appended to the tapped message, which loses its buttons. */
  status?: string;
}

export async function startOnboarding(app: App, turn: Turn): Promise<void> {
  app.repo.setSetting(STEP, "city");
  await app.tg.sendMessage(
    turn.chatId,
    "Hi! I'm your personal assistant: reminders, appointments, to-dos and lists, notes, and a morning briefing.\n\n" +
      "First, which city are you in? I use it for your timezone and weather.",
  );
}

export async function askCity(app: App, turn: Turn): Promise<void> {
  app.repo.setSetting(STEP, "settings_city");
  await app.tg.sendMessage(turn.chatId, "Which city are you in? (Or send a timezone like Asia/Kolkata.)");
}

export async function askBriefingTime(app: App, turn: Turn, step: OnboardingStep = "settings_time"): Promise<void> {
  app.repo.setSetting(STEP, step);
  const buttons: InlineKeyboard = [
    BRIEFING_CHOICES.map((t) => ({ text: t, data: `ob:t:${t}` })),
    [{ text: "No briefing", data: "ob:t:off" }],
  ];
  await app.tg.sendMessage(turn.chatId, "What time should I send your morning briefing? Tap one or type a time like 7:15.", { buttons });
}

export async function handleOnboardingReply(app: App, event: InboundEvent, turn: Turn): Promise<void> {
  const step = app.repo.settings().onboardingStep as OnboardingStep;
  const text = event.text.trim();
  if (/^(cancel|stop)$/i.test(text) && step.startsWith("settings_")) {
    app.repo.deleteSetting(STEP);
    await app.tg.sendMessage(turn.chatId, "OK, nothing changed.");
    return;
  }

  if (step === "city" || step === "settings_city") {
    if (text.includes("/") && isValidTimeZone(text)) {
      await setTimezone(app, turn, text);
      await afterPlace(app, turn, step, `Timezone set to ${text}`);
      return;
    }
    let places: Place[];
    try {
      places = (await geocode(text)).slice(0, 3);
    } catch {
      await app.tg.sendMessage(turn.chatId, "I couldn't reach the location service. Send a timezone like Asia/Kolkata instead, or try again.");
      return;
    }
    if (!places.length) {
      await app.tg.sendMessage(
        turn.chatId,
        `I couldn't find "${escapeHtml(text)}". Try "City, Country", or send a timezone like Asia/Kolkata.`,
      );
      return;
    }
    app.repo.setSetting(PLACES, JSON.stringify(places));
    const buttons: InlineKeyboard = places.map((p, i) => [{ text: `${placeLabel(p)} (${p.timezone})`.slice(0, 60), data: `ob:p:${i}` }]);
    await app.tg.sendMessage(turn.chatId, "Which one is it? Or type another city.", { buttons });
    return;
  }

  if (step === "time" || step === "settings_time") {
    if (/^(off|no|none|skip|never|no briefing)$/i.test(text)) {
      await chooseBriefing(app, turn, step, "off");
      return;
    }
    const hhmm = parseClock(text);
    if (!hhmm) {
      await app.tg.sendMessage(turn.chatId, 'Please send a time like 7:30 or 7:30am, or "off".');
      return;
    }
    await chooseBriefing(app, turn, step, hhmm);
    return;
  }

  app.repo.deleteSetting(STEP);
}

/** Handles `ob:p:<index>` (pick a place) and `ob:t:<HH:mm|off>` (briefing time). */
export async function handleOnboardingButton(app: App, turn: Turn, data: string): Promise<ButtonOutcome> {
  const step = app.repo.settings().onboardingStep as OnboardingStep | null;
  const [, kind, ...rest] = data.split(":");
  const value = rest.join(":");

  if (kind === "p" && (step === "city" || step === "settings_city")) {
    const places = JSON.parse(app.repo.getSetting(PLACES) ?? "[]") as Place[];
    const place = places[Number(value)];
    if (!place) return { toast: "Please type your city again." };
    await setPlace(app, turn, place);
    app.repo.deleteSetting(PLACES);
    const label = `${placeLabel(place)} (${place.timezone})`;
    await afterPlace(app, turn, step, `Location set to ${label}`);
    return { toast: "Saved", status: `📍 ${label}` };
  }
  if (kind === "t" && (step === "time" || step === "settings_time")) {
    await chooseBriefing(app, turn, step, value);
    return { toast: "Saved", status: value === "off" ? "No briefing" : `⏰ ${value}` };
  }
  return { toast: "That setup step is over. Use /settings to change things." };
}

async function afterPlace(app: App, turn: Turn, step: OnboardingStep, confirmation: string): Promise<void> {
  const tz = app.repo.settings().tz;
  const localNow = DateTime.fromMillis(app.now(), { zone: tz }).toFormat("HH:mm");
  if (step === "settings_city") {
    app.repo.deleteSetting(STEP);
    await app.tg.sendMessage(turn.chatId, `${escapeHtml(confirmation)}. Your local time is ${localNow}.`);
    return;
  }
  await app.tg.sendMessage(turn.chatId, `${escapeHtml(confirmation)}. Your local time is ${localNow}.`);
  await askBriefingTime(app, turn, "time");
}

async function chooseBriefing(app: App, turn: Turn, step: OnboardingStep, value: string): Promise<void> {
  const firstRun = step === "time";
  app.repo.deleteSetting(STEP);
  if (firstRun) app.repo.setSetting("onboarded", true);
  const result = value === "off" ? await setBriefingEnabled(app, turn, false) : await setBriefingTime(app, turn, value);
  if (!result.ok) {
    app.repo.setSetting(STEP, step);
    await app.tg.sendMessage(turn.chatId, escapeHtml(result.message));
    return;
  }
  if (!firstRun) {
    await app.tg.sendMessage(turn.chatId, `${escapeHtml(result.confirmation)}.`);
    return;
  }
  await app.tg.sendMessage(
    turn.chatId,
    `All set! ${escapeHtml(result.confirmation)}.\n\n` +
      "Just message me naturally, for example:\n" +
      "• remind me to call mom tomorrow at 6pm\n" +
      "• dentist appointment friday 3pm\n" +
      "• add milk and eggs to my shopping list\n" +
      "• my sister's birthday is 14 June\n\n" +
      "/help lists the commands, which keep working even when the daily AI allowance runs out.",
  );
}
