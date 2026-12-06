import { handleChat } from "./agent/loop";
import type { App } from "./app";
import { handleButton } from "./buttons";
import { handleCommand } from "./commands";
import { handleOnboardingReply, startOnboarding } from "./onboarding";
import type { InboundEvent } from "./telegram/types";

export async function routeEvent(app: App, event: InboundEvent): Promise<void> {
  const turn = { updateId: event.updateId, chatId: event.chatId };
  switch (event.kind) {
    case "button":
      return handleButton(app, event, turn);
    case "command":
      return handleCommand(app, event, turn);
    case "unsupported":
      await app.tg.sendMessage(event.chatId, "I can only read text messages for now.");
      return;
    case "text": {
      const settings = app.repo.settings();
      if (settings.onboardingStep) return handleOnboardingReply(app, event, turn);
      if (!settings.onboarded) return startOnboarding(app, turn);
      return handleChat(app, event, turn);
    }
  }
}
