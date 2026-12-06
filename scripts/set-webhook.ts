/**
 * Registers the Worker as the bot's webhook and sets the command menu.
 *
 *   npm run set-webhook -- --env-file .env.dev
 *
 * Reads TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and WORKER_URL.
 */
import { TelegramClient } from "../src/telegram/client";
import { BOT_COMMANDS } from "../src/telegram/commands-list";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing ${name}. Set it in the env file or the environment.`);
    process.exit(1);
  }
  return v;
}

const envFile = arg("--env-file") ?? ".env";
try {
  process.loadEnvFile(envFile);
} catch {
  console.warn(`No ${envFile} found; using the current environment.`);
}

const token = required("TELEGRAM_BOT_TOKEN");
const secret = required("TELEGRAM_WEBHOOK_SECRET");
if (secret.length < 32 || !/^[A-Za-z0-9_-]+$/.test(secret)) {
  console.error("TELEGRAM_WEBHOOK_SECRET must be at least 32 characters of A-Z, a-z, 0-9, _ or -.");
  process.exit(1);
}
const url = new URL("/telegram/webhook", required("WORKER_URL")).toString();

const tg = new TelegramClient(token);
await tg.setWebhook({
  url,
  secret_token: secret,
  allowed_updates: ["message", "callback_query"],
  drop_pending_updates: true,
});
await tg.setMyCommands([...BOT_COMMANDS]);

const info = await tg.getWebhookInfo();
console.log(JSON.stringify(info, null, 2));
if (info.url !== url) {
  console.error(`Webhook URL mismatch: expected ${url}`);
  process.exit(1);
}
if (info.last_error_message) {
  console.warn(`Telegram reports a recent delivery error: ${info.last_error_message}`);
}
console.log(`Webhook set to ${url}`);
