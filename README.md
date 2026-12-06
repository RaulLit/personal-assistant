# Personal Assistant on Cloudflare

A personal AI assistant you talk to on Telegram. It runs entirely on Cloudflare's free tier, using Workers, a Durable Object with built-in SQLite, and Workers AI.

Message it the way you would a human assistant:

> remind me to call mom tomorrow at 6pm
> dentist appointment friday 3pm, remind me an hour before
> add milk, eggs and bread to shopping
> my sister Anu's birthday is 14 June
> what's the weather like?

It also sends you a morning briefing with the weather, today's reminders and appointments, tasks that are due, and upcoming birthdays.

## Features

- **Reminders and appointments.** Covers one-off reminders ("in 20 minutes", "friday 3pm") and recurring ones ("every weekday at 9am", "every month on the 15th at 10am"). Appointments get an alert ahead of time, 30 minutes by default. Every reminder has **Done** and **Snooze** buttons.
- **Tasks and lists.** There's a default to-do list plus any named lists you like (shopping, packing and so on), with due dates.
- **Notes.** Save notes and find them later with full-text search.
- **Memory.** The assistant remembers lasting facts you mention, such as people, preferences and important dates. It tells you each time it saves one and offers an **Undo** button. It refuses to store passwords, card numbers, one-time codes and keys.
- **Morning briefing.** Sent daily at a time you choose, in your timezone.
- **Undo everywhere.** Every change it makes shows a confirmation with an Undo button. Deleting more than 3 items at once asks you to tap Confirm first.
- **Works without AI.** Slash commands like `/remind`, `/todo` and `/tasks` don't use the AI. They keep working after the daily free AI allowance runs out.
- **Your data stays yours.** `/export` sends all your data as a JSON file.

## How it works (short version)

```mermaid
flowchart LR
  TG[Telegram] -->|webhook| W[Worker]
  W -->|RPC| DO[Assistant Durable Object<br/>SQLite + alarms]
  DO -->|chat + tools| AI[Workers AI]
  DO -->|replies, reminders, briefing| TG
  DO -->|weather| OM[Open-Meteo]
```

Telegram delivers each message to a Worker. The Worker checks the webhook secret and your user ID, then hands the message to a Durable Object that holds all your data in SQLite. The Durable Object runs the AI model with a set of tools (reminders, tasks, notes, memory, settings, weather). It uses durable alarms for reminders and the daily briefing.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design.

## Requirements

- A Cloudflare account. The free plan is enough.
- A Telegram account.
- Node.js 22 or newer, and npm.
- The `openssl` command, used to generate a random webhook secret. Any other random-string generator works too.

## Setup

These steps deploy two bots: a **dev** bot for trying out changes, and your **real** bot. To skip the dev bot, follow only the steps marked "real".

### 1. Clone and install

```bash
git clone <this-repo-url> personal-assistant
cd personal-assistant
npm install
```

### 2. Create your Telegram bots

1. Open [@BotFather](https://t.me/BotFather) in Telegram and send `/newbot`. Follow the prompts and keep the **bot token** it gives you private.
2. Repeat for a second bot if you want a dev bot.
3. Message [@userinfobot](https://t.me/userinfobot) to get your numeric **Telegram user ID**.

### 3. Allow only yourself

Open `wrangler.jsonc` and put your Telegram user ID in `ALLOWED_TELEGRAM_USER_IDS`. It appears in two places: the top-level `vars` (real bot) and `env.dev.vars` (dev bot).

```jsonc
"ALLOWED_TELEGRAM_USER_IDS": "123456789",
```

Messages from anyone else are silently ignored. Separate several IDs with commas, but note that the assistant is designed for one person.

You can also rename the Workers by changing `name` (real) and `env.dev.name` (dev).

### 4. Sign in to Cloudflare

```bash
npx wrangler login
```

### 5. Set the secrets

Generate a webhook secret for each bot:

```bash
openssl rand -hex 32
```

Store each bot's token and webhook secret on its Worker. Paste each value when prompted. If Wrangler offers to create the Worker, answer yes.

```bash
# real bot
npx wrangler secret put TELEGRAM_BOT_TOKEN --env ''
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET --env ''

# dev bot
npx wrangler secret put TELEGRAM_BOT_TOKEN --env dev
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET --env dev
```

### 6. Deploy

```bash
npm run deploy        # real bot
npm run deploy:dev    # dev bot
```

Each deploy prints the Worker's URL, for example `https://personal-assistant.<your-subdomain>.workers.dev`. On your first deploy, Cloudflare may ask you to choose a `workers.dev` subdomain.

### 7. Connect Telegram to the Worker

The webhook script reads its settings from an env file. Create `.env` for the real bot, and `.env.dev` for the dev bot:

```bash
TELEGRAM_BOT_TOKEN=<the bot token>
TELEGRAM_WEBHOOK_SECRET=<the same secret you stored on the Worker>
WORKER_URL=https://personal-assistant.<your-subdomain>.workers.dev
```

Then register the webhook and the bot's command menu:

```bash
npm run set-webhook                          # real bot, reads .env
npm run set-webhook -- --env-file .env.dev   # dev bot
```

The script prints Telegram's webhook status and exits with an error if the URL doesn't match.

> Don't put placeholder `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ACCOUNT_ID` lines in `.env`. Wrangler loads `.env` automatically, and a placeholder token breaks every `wrangler` command with "Invalid format for Authorization header". Add those two lines only when you have real values, which `npm run eval` needs (see below).

### 8. Say hello

Open your bot in Telegram and send `/start`. It asks for your city, which sets your timezone and weather location, and when you'd like the morning briefing. After that, just talk to it.

### Smoke test

- Telegram's webhook status shows no `last_error_message`. `npm run set-webhook` prints it.
- `/start` setup completes.
- "remind me in 2 minutes to stretch" arrives on time with Done and Snooze buttons.
- After "remind me every weekday at 9am to check email", `/reminders` shows the correct next run.
- The next morning's briefing arrives.
- A different Telegram account gets no reply.

## Commands

Normal messages go to the AI. Commands work even when the daily AI allowance is used up.

| Command | What it does |
|---|---|
| `/start` | Run setup again (city and briefing time) |
| `/help` | Examples and the command list |
| `/remind tomorrow 9am call mom` | Set a reminder. Also `/remind every weekday 9:30 standup` |
| `/reminders` | Upcoming reminders, with Cancel buttons |
| `/todo buy milk` | Add a task. Use `/todo shopping: eggs, bread` for a named list |
| `/tasks` or `/tasks shopping` | Open tasks, with Done buttons |
| `/done 3` or `/done milk` | Complete a task |
| `/note text` | Save a note |
| `/notes` or `/notes wifi` | Recent notes, or search them |
| `/memory` | What the assistant remembers about you, with Forget buttons |
| `/briefing` | Send today's briefing now |
| `/settings` | City, timezone and briefing time, with buttons. Also `/settings city Pune`, `/settings tz Asia/Kolkata`, `/settings briefing 7:30`, `/settings briefing off` |
| `/usage` | Today's AI usage against the daily limit |
| `/export` | Download all your data as JSON |

## Configuration

Everything is set in `wrangler.jsonc`, in the top-level `vars` for the real bot and in `env.dev.vars` for the dev bot.

| Variable | Default | Meaning |
|---|---|---|
| `ALLOWED_TELEGRAM_USER_IDS` | `""` | Comma-separated Telegram user IDs allowed to use the bot. Empty means nobody. |
| `MODEL_ID` | `@cf/google/gemma-4-26b-a4b-it` | The Workers AI chat model. |
| `FALLBACK_MODEL_ID` | `@cf/zai-org/glm-4.7-flash` | Used only if the main model fails before replying. |
| `NEURON_SOFT_LIMIT` | `8000` | Above this daily usage, the bot warns you once. |
| `NEURON_HARD_LIMIT` | `9500` | Above this, chat AI turns off until 00:00 UTC. Commands keep working. |

Secrets, set with `wrangler secret put`:

| Secret | Meaning |
|---|---|
| `TELEGRAM_BOT_TOKEN` | The bot token from @BotFather. |
| `TELEGRAM_WEBHOOK_SECRET` | A random string of at least 32 characters, made of `A-Z a-z 0-9 _ -`. Telegram sends it with every update, and the Worker rejects requests without it. |

After changing `wrangler.jsonc`, run `npm run types` to regenerate `worker-configuration.d.ts`.

## Free-tier limits and cost

Everything here fits on the Cloudflare free plan:

- **Workers AI** gives 10,000 neurons per day, reset at 00:00 UTC. A chat message costs about 40 neurons with the default model, so the default limits allow roughly 200 AI messages a day. The built-in meter ignores the prompt-caching discount, so it reads somewhat higher than the Cloudflare dashboard. Check the dashboard during your first week, and adjust `NEURON_SOFT_LIMIT` if needed.
- **Workers** allow 100,000 requests per day and 10 ms of CPU per request. The Worker only checks the request and forwards it.
- **Durable Objects** on SQLite storage are included in the free plan.
- **Open-Meteo**, used for weather and city lookup, is free and needs no API key.

## Choosing a model

`npm run eval` runs 24 realistic test conversations (`scripts/eval-cases.json`) against one or more models. It uses the same prompt, tools and settings as production, and reports each model's pass rate, neurons per message and latency. It then recommends the cheapest model that passes at least 90%.

```bash
npm run eval -- --dry                                    # check the cases, no AI calls
npm run eval                                             # default: GLM-4.7-Flash and Gemma 4
npm run eval -- --models @cf/qwen/qwen3-30b-a3b-fp8 --only reminder-weekly,compound
```

The eval needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in `.env`, from a token with Workers AI permission. It uses your daily neuron allowance, about 100 neurons per case per model.

When we ran it on 6 December 2026, Gemma 4 passed 24/24 and GLM-4.7-Flash passed 18/24, at nearly the same cost per message.

## Development

```bash
npm test            # all tests (Vitest inside the Workers runtime; no network, no AI)
npm run typecheck   # TypeScript
npm run types       # regenerate Env types after editing wrangler.jsonc
npm run deploy:dev  # deploy to the dev bot
```

Telegram can't deliver webhooks to `localhost`, so live testing happens on the dev bot. Tests use a mock AI model and a mocked Telegram API, so they never use your neuron allowance.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before making changes. [AGENTS.md](AGENTS.md) has the rules that AI coding agents (and humans) should follow in this repo.

## Operations

- **Logs:** run `npx wrangler tail personal-assistant` (or `personal-assistant-dev`), or check Workers Logs in the Cloudflare dashboard. Each AI message logs an `ai_turn` line with its neuron cost and latency.
- **Rollback:** `npx wrangler rollback` restores the previous code. It does **not** roll back data.
- **Backups:** send `/export` before risky changes.
- **Never rename or delete the `Assistant` class**, and never edit an existing migration tag in `wrangler.jsonc`. Either one deletes all stored data.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| The bot never replies | Your user ID isn't in `ALLOWED_TELEGRAM_USER_IDS`, the webhook isn't registered (`npm run set-webhook`), or the chat is a group (only private chats are answered). |
| `getWebhookInfo` shows `401 Unauthorized` | The secret in your env file doesn't match the Worker's `TELEGRAM_WEBHOOK_SECRET`. Set both to the same value and run `npm run set-webhook` again. |
| `wrangler` fails with "Invalid format for Authorization header" | `.env` contains a placeholder `CLOUDFLARE_API_TOKEN`. Remove it or use a real token. |
| "Today's free AI allowance is used up" | The daily neuron limit was reached. Chat comes back at 00:00 UTC, and commands still work. |
| Reminders fire at the wrong hour | Your timezone is wrong. Fix it with `/settings city <your city>`; existing reminders are rescheduled automatically. |

## License

No license has been chosen yet. Add one before sharing the project publicly.
