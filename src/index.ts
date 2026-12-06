import { getAgentByName } from "agents";
import { isAllowedUser, secretMatches } from "./auth";
import { toInboundEvent, type TgUpdate } from "./telegram/types";

export { Assistant } from "./assistant";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" && request.method === "GET") {
      return new Response("ok");
    }
    if (pathname === "/telegram/webhook" && request.method === "POST") {
      return handleWebhook(request, env);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const provided = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!secretMatches(provided, env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response("Unauthorized", { status: 401 });
  }

  let update: TgUpdate;
  try {
    update = await request.json<TgUpdate>();
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  const event = toInboundEvent(update);
  if (!event || event.chatType !== "private" || !isAllowedUser(event.userId, env.ALLOWED_TELEGRAM_USER_IDS)) {
    return new Response("ok");
  }

  const agent = await getAgentByName(env.ASSISTANT, String(event.userId));
  await agent.receiveUpdate(update);
  return new Response("ok");
}
