# Architecture

This document explains how the assistant works: the constraints that shaped it, how a message flows through the system, how each subsystem works, where the code lives, and how to extend it safely. Read it before your first change.

- [Goals and constraints](#goals-and-constraints)
- [System overview](#system-overview)
- [Key design decisions](#key-design-decisions)
- [Request lifecycle](#request-lifecycle)
- [Subsystems](#subsystems)
  - [Worker entry and auth](#worker-entry-and-auth)
  - [The Assistant Durable Object](#the-assistant-durable-object)
  - [Routing](#routing)
  - [The AI agent loop](#the-ai-agent-loop)
  - [Tools](#tools)
  - [Reminders and appointments](#reminders-and-appointments)
  - [Morning briefing](#morning-briefing)
  - [Tasks, notes and memory](#tasks-notes-and-memory)
  - [Undo and confirmations](#undo-and-confirmations)
  - [Onboarding and settings](#onboarding-and-settings)
  - [Buttons](#buttons)
  - [Slash commands](#slash-commands)
  - [Time handling](#time-handling)
  - [AI budget](#ai-budget)
  - [Telegram adapter](#telegram-adapter)
- [Data model](#data-model)
- [Codebase structure](#codebase-structure)
- [Testing](#testing)
- [Model evaluation](#model-evaluation)
- [Configuration and environments](#configuration-and-environments)
- [Invariants](#invariants)
- [How to extend](#how-to-extend)

## Goals and constraints

The assistant is a single-user Telegram bot that manages reminders, tasks, notes, memories and a daily briefing through natural conversation. Four constraints drive almost every design choice:

1. **Free tier only.** Workers give 10 ms of CPU per request. Workers AI gives 10,000 neurons per day, reset at 00:00 UTC. Durable Objects must use SQLite storage. There's no paid Queues, no paid D1 headroom, and no external database.
2. **Telegram webhooks.** Telegram expects a fast response, retries on failure, and may deliver the same update more than once. Webhooks can't reach `localhost`.
3. **Small models.** The affordable Workers AI models make mistakes, especially with date arithmetic and with choosing which tool to call. The design keeps the model's job small: it picks tools and passes the user's own words. Deterministic code does the rest.
4. **Trust.** An assistant that silently does the wrong thing is worse than none. Every change is confirmed in the reply, can be undone, and bulk deletes need a tap to confirm.

## System overview

```mermaid
flowchart TB
  subgraph Telegram
    U[User's phone]
    API[Bot API]
  end
  subgraph Cloudflare
    W["Worker (src/index.ts)<br/>secret check, allowlist"]
    subgraph DO["Assistant Durable Object (one per user)"]
      R[receiveUpdate: store + dedupe]
      S[(SQLite)]
      SCH[agents scheduler<br/>alarms]
      P[processUpdate]
      RT[routeEvent]
      H[commands / buttons / onboarding]
      L[agent loop + tools]
      J[fireReminder / sendBriefing]
    end
    AI[Workers AI<br/>Gemma 4, GLM fallback]
  end
  OM[Open-Meteo]

  U --> API -->|POST /telegram/webhook| W -->|RPC| R
  R --> S
  R -->|schedule now| SCH --> P --> RT --> H
  RT --> L --> AI
  SCH --> J
  H & L & J -->|sendMessage| API --> U
  L & J & H -->|geocode, forecast| OM
  H & L & J --> S
```

There are only two deployed pieces of code: a stateless **Worker** and a stateful **Durable Object** class, `Assistant`. Each Telegram user gets their own `Assistant` instance, named by their user ID. That instance owns all of the user's data in its built-in SQLite database. It also does all the work: AI calls, reminders, and the briefing.

## Key design decisions

| Decision | Why |
|---|---|
| **One Durable Object per user** holds all state, instead of D1 plus a queue plus cron | The single-writer model means no races between a reminder firing and an edit. SQLite is local and synchronous, so queries cost almost no CPU. Durable alarms replace cron and queues, and it's all free. |
| **Built on `Agent` from the `agents` package**, with a custom loop instead of `AIChatAgent` | `Agent` provides durable scheduling (`schedule`, `cancelSchedule`) and `getAgentByName`. `AIChatAgent` assumes a WebSocket chat UI. Telegram is request/response, and we want control over history, the prompt and the step cap. |
| **The webhook only stores the update; the work happens in a scheduled job** | The Worker and `receiveUpdate` finish in milliseconds, so Telegram never times out. The job gets retries, and a crash mid-turn can be detected and reported. |
| **The model passes the user's words for times; code computes dates** | Small models get date arithmetic wrong; the eval caught GLM turning "by Friday" into a Saturday. `chrono-node` and Luxon resolve `when` in the user's timezone. |
| **Tool results are shown to the user by code, not by the model** | Confirmations are exact, can't be invented, and come with Undo buttons. The model is told they're already shown, so it doesn't repeat them. |
| **Slash commands and the briefing don't use AI** | They keep working when the daily allowance runs out, and cost nothing. |
| **Gemma 4 as the main model, GLM-4.7-Flash as fallback** | The eval (`npm run eval`) showed 24/24 passes for Gemma against 18/24 for GLM, at about the same cost. |

## Request lifecycle

What happens when you send "remind me in 20 minutes to take the clothes out":

```mermaid
sequenceDiagram
  participant T as Telegram
  participant W as Worker
  participant D as Assistant DO
  participant A as Workers AI

  T->>W: POST /telegram/webhook (secret header, update JSON)
  W->>W: check secret (constant-time), parse, private chat + allowlist
  W->>D: receiveUpdate(update) [RPC, getAgentByName(userId)]
  D->>D: INSERT updates (dedupe on update_id)
  D->>D: schedule(0, "processUpdate", {updateId})
  D-->>W: return
  W-->>T: 200 ok
  Note over D: alarm fires the job
  D->>D: processUpdate: attempt++, stale check
  D->>D: routeEvent → text → handleChat
  D->>A: generateText (instructions, history, 16 tools)
  A-->>D: tool call create_reminder {text, when: "in 20 minutes"}
  D->>D: resolveWhen → INSERT reminders → schedule fireReminder → undo_log
  D->>A: tool result "Reminder set ... (Shown to the user.)"
  A-->>D: "Done."
  D->>T: sendMessage("✓ Reminder set: ...", [Undo])
  D->>D: finishUpdate(done), housekeeping
  Note over D: 20 minutes later
  D->>T: fireReminder → "⏰ take the clothes out" [Done] [Snooze 10m] [Snooze 1h]
```

### Reliability rules in `processUpdate`

The code is in `src/assistant.ts`.

- **Dedupe.** `updates.update_id` is the primary key. A re-delivered update is ignored in `receiveUpdate`.
- **Retries.** The job is scheduled with up to `MAX_ATTEMPTS = 2` attempts. If a handler throws *before* changing any data, the update returns to `pending` and the scheduler retries it.
- **Side effects.** Every data-changing domain function calls `repo.recordEffect(updateId, summary)`, which sets `updates.side_effects = 1` and appends to `effects_summary`. If an attempt fails *after* a change, the update isn't retried, because retrying could duplicate the change. Instead the user gets "I was interrupted ... but I had already done this: ...".
- **Staleness.** Updates older than 10 minutes when processed, for example after an outage, aren't acted on. The user gets "I missed your message from HH:mm ...".
- **Housekeeping** runs after every update. It prunes `updates` older than 7 days, keeps the last 200 `messages`, drops `undo_log` entries older than 30 days, and expires `pending_actions`.

## Subsystems

### Worker entry and auth

`src/index.ts` and `src/auth.ts` handle three routes:

- `GET /health` returns `ok`.
- `POST /telegram/webhook` handles updates:
  1. `secretMatches` compares the `X-Telegram-Bot-Api-Secret-Token` header with `TELEGRAM_WEBHOOK_SECRET` using `crypto.subtle.timingSafeEqual`. A mismatch gets 401.
  2. `toInboundEvent` normalises the update. Updates that aren't from a private chat, or whose sender isn't in `ALLOWED_TELEGRAM_USER_IDS`, get `200 ok` and are dropped, so Telegram doesn't retry them.
  3. `getAgentByName(env.ASSISTANT, String(userId))` gets the user's Durable Object, then the Worker calls `receiveUpdate` over RPC.
- Everything else returns 404.

The Worker stays well inside the 10 ms CPU limit; real requests take about 1 ms.

### The Assistant Durable Object

`src/assistant.ts` extends `Agent<Env>` from `agents`. Its constructor:

- runs `migrate(ctx.storage)`, which applies SQLite migrations from `src/db/schema.ts`;
- creates the `Repo`, a typed SQL helper, and the `TelegramClient`;
- builds the **`App`** object (`src/app.ts`), the narrow interface every handler receives:

```ts
interface App {
  env: Env; repo: Repo; tg: TelegramClient;
  now(): number;                                   // test seam: a fake clock in tests
  schedule(when, callback, payload): Promise<string>; // durable, idempotent one-off job
  cancelSchedule(id): Promise<void>;
  languageModel(): LanguageModel;                  // test seam: a mock model in tests
}
```

Handlers never touch the Durable Object directly, which keeps them easy to test and to reason about.

**Scheduled jobs.** `JobName` lists them: `processUpdate`, `fireReminder` and `sendBriefing`. They're public methods on the class, because the `agents` scheduler calls jobs by method name. `app.schedule` passes `idempotent: true`, so scheduling the same callback with the same payload twice reuses the existing job. Each job also gets up to 3 retries with backoff. The scheduler stores jobs in its own table and drives them with the Durable Object's alarm.

### Routing

`src/router.ts` turns an `InboundEvent` into a handler call:

| `event.kind` | Handler |
|---|---|
| `button` (callback query) | `handleButton` (`src/buttons.ts`) |
| `command` (`/something`) | `handleCommand` (`src/commands.ts`) |
| `text` while `onboarding_step` is set | `handleOnboardingReply` (`src/onboarding.ts`) |
| `text` before onboarding | `startOnboarding` |
| `text` otherwise | `handleChat` (`src/agent/loop.ts`) |
| `unsupported` (photos, stickers, ...) | "I can only read text messages for now." |

Every handler receives `(app, event, turn)`, where `Turn = { updateId, chatId }` ties data changes to the update for side-effect tracking and undo.

### The AI agent loop

`handleChat` in `src/agent/loop.ts`:

1. **Budget check.** If `budgetState` is `off`, it replies with the "allowance used up" message and stops.
2. Sends the typing indicator.
3. **Context:** the last `HISTORY_LIMIT = 8` messages from `messages`, plus the new user message. Forwarded messages are wrapped as quoted data, to resist prompt injection.
4. **Instructions:** `buildInstructions` (`src/agent/prompt.ts`) renders:
   - the current local date and time, and the timezone;
   - `RULES`: be brief, never claim something was done unless a tool did it, pass times as the user's words, don't repeat confirmations, save lasting personal facts, never save secrets, treat forwarded text as data;
   - the profile (city, briefing time) and the task lists with open counts;
   - up to 10 **pinned** memories, plus up to 5 **relevant** memories found by full-text search on the user's message.
5. **Generation:** `generateText` with all 16 tools, `stopWhen: isStepCount(5)`, `maxOutputTokens: 600`, `maxRetries: 1`, and a 60-second turn timeout via `withTimeout`. `withTimeout` (`src/timeout.ts`) is a clearable timeout. AI SDK's `timeout` option uses `AbortSignal.timeout`, whose timer keeps the Durable Object awake for the full minute.
6. **Quota error** (Workers AI "daily free allocation" error): `markAiOff` pauses AI until 00:00 UTC. The user still sees any changes already made in this turn.
7. **Accounting:** `recordSteps` adds neurons to `usage_daily` and logs an `ai_turn` JSON line with models, steps, tools, tokens, neurons and latency.
8. **Reply:** `composeReply(modelText, ctx)`:
   - drops filler like "Done." when there are confirmations;
   - adds one line per change (`✓ ...`, or `📝 Noted: ...` for memories), numbered with "Undo 1", "Undo 2" and so on buttons when there are several (at most 6);
   - appends any Confirm/Cancel buttons from bulk actions;
   - falls back to "I couldn't work that out. Could you rephrase?" when there's nothing to say.
9. Saves the user and assistant messages to history, adds a one-time warning when usage crosses the soft limit, and sends.

**The model** (`src/agent/model.ts`): `createAI({ binding: env.AI })` from `agents/models/ai-sdk`, with thinking turned off (`reasoningEffort: null` and `chatTemplateKwargs.enable_thinking: false`). `FALLBACK_MODEL_ID` is used if the main model fails before producing output. `sessionAffinity` routes a user's requests to the same backend so prompt caching works. `CHAT_MODEL_OPTIONS` is shared with the eval, so the test run matches production.

### Tools

Tools live in `src/agent/tools/`.

- **`specs.ts`** declares every tool's name, description and zod input schema, and has no other runtime dependencies, so the eval script can import it.
- The other files (`reminders.ts`, `tasks.ts`, `notes.ts`, `memory.ts`, `settings.ts`, `weather.ts`) implement the tools as **thin adapters over domain modules**. `index.ts` (`buildTools`) wires them together.
- **`context.ts`**: `ToolContext { app, turn, effects, buttons }` is shared by all tools in one turn. `report(ctx, result)` converts an `ActionResult` into the text the model sees and records the change for the reply:
  - failure gives `Not done: <message>`;
  - no change gives `Already up to date.`;
  - success gives `<confirmation>. (Shown to the user.)`, and the confirmation and undo ID are pushed onto `effects`.

| Tool | Domain module | Notes |
|---|---|---|
| `create_reminder` | `reminders.ts` | Times come from `when` (the user's words), an optional `repeat` rule, or a recurrence phrase in `when`. Appointments take `alert_minutes_before`. |
| `list_reminders`, `update_reminder`, `cancel_reminder` | `reminders.ts` | Cancelling more than 3 reminders needs confirmation. |
| `add_tasks`, `list_tasks`, `complete_task`, `delete_task` | `tasks.ts` | Targets are ids or text matches. Ambiguous matches return "Several tasks match; pick ids". |
| `save_note`, `search_notes`, `delete_note` | `notes.ts` | Search uses FTS5. |
| `remember`, `search_memory`, `forget` | `memory.ts` | Upserts on kind plus subject, and has a secret filter. |
| `update_settings` | `profile.ts` | City (geocoded, sets the timezone), timezone, briefing time, briefing on or off. |
| `get_weather` | `weather.ts` | Open-Meteo. |

### Reminders and appointments

`src/reminders.ts`. A row in `reminders` has:

- `kind`: `reminder` or `appointment`.
- `event_at`: when the event happens, which for plain reminders is the reminder time.
- `lead_minutes`: how early to alert. Appointments default to 30.
- `fire_at`: when the notification goes out. This is `event_at - lead`, or a snooze time.
- `recurrence`: JSON `Recurrence` (see [Time handling](#time-handling)), or null.
- `schedule_id`: the scheduler job currently armed for this reminder.
- `last_fired_occurrence`: the `fire_at` most recently delivered.
- `status`: `active`, `fired`, `done`, `cancelled` or `deleted`.

**Arming.** `arm` schedules `fireReminder` at `fire_at` with the payload `{ reminderId, occurrence: fire_at }` and stores the job ID. Every edit disarms the old job and arms a new one.

**Firing is idempotent.** `fireReminder` does nothing unless the reminder is `active`, `fire_at === occurrence`, and `last_fired_occurrence !== occurrence`. Because of this, a stale job left by an edit, or a retried job, never sends twice.

- **One-off reminders:** send, then set status to `fired`.
- **Recurring reminders:** send, compute the next occurrence after `max(event_at, now + lead)`, arm it, then update `event_at`, `fire_at`, `schedule_id` and `last_fired_occurrence`.

**Snooze.** For a one-off reminder, only `fire_at` moves, so the message can say "(snoozed)". For a recurring reminder, snoozing creates a one-off copy so the series isn't disturbed.

**Timezone changes.** When the user's city or timezone changes, `rescheduleAll` re-arms every active reminder. Recurring reminders are recomputed so that "9am" stays 9am local time.

**Buttons on a fired reminder:** `done:<id>`, `snz:<id>:10` and `snz:<id>:60`.

### Morning briefing

`src/briefing.ts`. The briefing is deterministic and doesn't use AI.

- `armBriefing` schedules `sendBriefing` for the next slot: the next occurrence of `briefing_time` in the user's timezone. It only does this if the briefing is enabled, onboarding is complete, and the chat ID is known. It's called after onboarding and after any settings change.
- `sendBriefing({slot})`:
  1. Dedupes on the `briefing_last_slot` setting.
  2. Skips the send if the slot is more than 6 hours old, for example after an outage.
  3. **Always arms the next slot first**, so a failure today doesn't stop tomorrow's briefing.
- `composeBriefing` produces:
  - a greeting and the date;
  - the weather from Open-Meteo, which is skipped if it fails;
  - **Today**: appointments by event time and reminders by fire time;
  - **Tasks due**, with overdue tasks marked, plus a count of other open tasks;
  - **Coming up**: memories with a date in the next 7 days, including 29 February handling and "(N years)" when the year is known.

`/briefing` sends the same text on demand.

### Tasks, notes and memory

- **Tasks** (`src/tasks.ts`): each task has `list` (default `todo`; `normalizeList` maps synonyms and strips the word "list"), an optional `due_date` (local `YYYY-MM-DD`) and a `status`. Completing and deleting accept ids or escaped `LIKE` text matches.
- **Notes** (`src/notes.ts`): a title, body and tags. An FTS5 table (`notes_fts`) is kept in sync by triggers. `ftsQuery` (`src/db/fts.ts`) builds an OR of prefix terms with stopwords removed.
- **Memory** (`src/memory.ts`):
  - **Kinds:** `fact`, `preference`, `person` and `date`.
  - **Upsert:** a new memory replaces an active one with the same kind and subject (case-insensitive). If nothing changed, it returns an empty confirmation, so the reply doesn't say "Noted" again.
  - **Dates:** stored as `date_md` (`MM-DD`) plus an optional `date_year`, which the briefing uses for "Coming up".
  - **Pinned** memories are always included in the prompt. Others are found by FTS when relevant.
  - **Secret filter:** `looksSecret` refuses passwords, PINs, OTP and verification codes, CVVs, API and private keys, `sk-`-style tokens, and Luhn-valid card numbers. The prompt also tells the model not to save them, but the filter is the enforcement.
  - Memories are saved automatically; the user is notified with `📝 Noted: ...` and an Undo button.

### Undo and confirmations

**Undo** (`src/undo.ts`):

- Every data-changing domain function logs an undo entry: `logUndo(repo, updateId, label, ops)`. Each op is `{ table, id, before }`, where `before` is a full-row snapshot, or `null` if the row was created.
- `applyUndo` restores the snapshot columns, or soft-deletes created rows (`status = 'deleted'`). It never restores `id` or `schedule_id`.
- It returns the affected reminder IDs, and the button handler re-arms them with `rearmReminder`.
- Entries can be undone once and are kept for 30 days.
- The button is `undo:<id>`.

**Confirmations** (`src/pending.ts`):

- Deleting, cancelling or forgetting **more than 3** items creates a `pending_actions` row instead of acting.
- The user gets `[Confirm: <label>] [Cancel]` buttons (`confirm:<id>` and `cancel:<id>`). The model is told "Waiting for the user to tap Confirm".
- Pending actions expire after 30 minutes and run at most once.

**Settings changes** return `undoId: null` because they're easy to change back.

### Onboarding and settings

`src/onboarding.ts` and `src/profile.ts`. Onboarding is a small state machine stored in the `onboarding_step` setting:

```mermaid
stateDiagram-v2
  [*] --> city: /start or first message
  city --> city: ambiguous city → buttons ob:p:0..2
  city --> time: place chosen (geocoded, sets tz) or IANA tz typed
  time --> done: ob:t:HH:mm, ob:t:off, or typed time
  done --> settings_city: /settings → City
  done --> settings_time: /settings → Briefing time
  settings_city --> done
  settings_time --> done
```

- City lookup uses Open-Meteo geocoding. The top 3 matches are stored in `onboarding_places` and offered as buttons.
- `setPlace`, `setTimezone` and `setCity` update `tz`, `city`, `lat` and `lon`. When the timezone changes they call `rescheduleAll`, then `armBriefing`.
- When onboarding finishes, `onboarded` is set to `1`, the briefing is armed, and a welcome message is sent.
- Pressing an onboarding button out of sequence gets "That setup step is over".

### Buttons

`src/buttons.ts`. Telegram limits callback data to 64 bytes, so buttons carry compact `action:arg:arg` strings:

| Data | Meaning |
|---|---|
| `done:<reminderId>` | Mark a fired reminder done |
| `snz:<reminderId>:<min>` | Snooze. Allowed minutes: 10, 15, 30, 60, 120, 1440 |
| `undo:<undoId>` | Undo a change |
| `confirm:<pendingId>` / `cancel:<pendingId>` | Bulk action confirmation |
| `rcancel:<reminderId>` | Cancel from the `/reminders` list |
| `tdone:<taskId>` | Complete from the `/tasks` list |
| `mforget:<memoryId>` | Forget from the `/memory` list |
| `ob:p:<i>` / `ob:t:<HH:mm or off>` | Onboarding: pick a place, pick a briefing time |
| `set:city` / `set:time` / `set:toggle` | `/settings` buttons |

`handleButton` always answers the callback query exactly once, even when the action fails, because otherwise Telegram shows a spinner. It then updates the original message: it appends an italic status line and removes the tapped button, its row, or all buttons. After list actions it adds a single Undo button.

### Slash commands

`src/commands.ts`. Commands are deterministic and never call the AI. `/remind` uses `parseRecurrencePhrase` or `splitWhen` to separate the time from the text. `/todo` parses an optional `list:` prefix. List commands (`/reminders`, `/tasks`, `/memory`) attach up to 10 action buttons. `/export` sends a JSON document with the `reminders`, `tasks`, `notes`, `memories`, `settings`, `messages` and `usage_daily` tables.

The Telegram command menu is defined in `src/telegram/commands-list.ts`, which has no imports so Node scripts can use it, and is registered by `scripts/set-webhook.ts`.

### Time handling

All times are stored as **UTC epoch milliseconds**. Local dates (`due_date`, `date_md`) are strings. The user's IANA timezone is in the `tz` setting, which defaults to `UTC` until onboarding.

- **`src/time/parse.ts`:** `resolveWhen({ whenText, date?, time? }, { now, tz })` uses `chrono-node`, with the reference instant and timezone offset set for the user. Defaults: morning 09:00, afternoon 14:00, evening 18:00, tonight 21:00, and 09:00 when there's a date but no time. Times in the past are rejected, with a 30-second grace period. `splitWhen` separates "tomorrow 9am call mom" into a time and text.
- **`src/time/recurrence.ts`:** `Recurrence = { freq: daily|weekly|monthly|yearly, interval, weekdays?, monthDay? (number or "last"), month?, time: "HH:mm", anchor? }`.
  - `nextOccurrence(rule, after, tz)` computes in local time with Luxon, so it follows DST.
  - Days past a month's end clamp to the last day.
  - `parseRecurrencePhrase` understands phrases like "every weekday at 9am", "every mon, thu at 18:00", "every 3 days at 8am", "every month on the last day at 10am" and "every year on 5 mar at 9am" (see `test/time.test.ts`).
  - `describeRecurrence` renders a rule for display.
- **`src/time/format.ts`:** local display helpers.

### AI budget

`src/agent/budget.ts`.

- `NEURONS_PER_M` lists per-model neuron prices per million input and output tokens, from the Workers AI pricing page. Unknown models get a deliberately pessimistic rate.
- `recordUsage` adds to the `usage_daily` row for the current **UTC** day. Workers AI resets at 00:00 UTC.
- `budgetState` returns:
  - `ok`;
  - `warn` at or above `NEURON_SOFT_LIMIT` (default 8000), with a one-time notice per day;
  - `off` at or above `NEURON_HARD_LIMIT` (default 9500), or while `ai_off_until` is in the future.
- `isQuotaError` recognises Workers AI's quota error anywhere in an error chain, and `markAiOff` then pauses chat until the reset.
- The meter ignores prompt-caching discounts. Gemma bills cached input at half price, so the meter overestimates, which is the safe direction.

### Telegram adapter

`src/telegram/`.

- **`client.ts`:** `TelegramClient` is a small `fetch` wrapper over the Bot API.
  - `sendMessage` uses HTML parse mode and splits text into 4096-character chunks; buttons go on the last chunk. If Telegram rejects the HTML with a 400, it retries as plain text.
  - A 429 is retried once if `retry_after` is 10 seconds or less.
  - Other methods: `editMessageText`, `setButtons`, `answerCallbackQuery`, `sendChatAction`, `sendDocument`, `setWebhook`, `setMyCommands` and `getWebhookInfo`.
- **`types.ts`:** Telegram types plus `toInboundEvent`, which normalises an update into `InboundEvent`. That includes `kind`, `text`, `command` and `args`, `callbackData`, `callbackQueryId`, the tapped message's `text` and `keyboard`, `isForwarded`, `chatType`, `userId`, `chatId` and `sentAt`.
- **`format.ts`:** `escapeHtml`, `modelTextToHtml` (converts the model's light markdown to Telegram HTML), `stripHtml` and `chunk`.

## Data model

All tables live in the user's Durable Object SQLite database (`src/db/schema.ts`). `Repo` (`src/db/repo.ts`) is a thin synchronous wrapper with `all`, `one`, `run` and `tx`, plus helpers for updates, messages and settings.

| Table | Purpose | Key columns |
|---|---|---|
| `updates` | Inbound Telegram updates: dedupe, retries, side-effect tracking | `update_id` PK, `payload`, `status` (pending/running/done/failed/skipped), `attempts`, `side_effects`, `effects_summary` |
| `messages` | Chat history for the model (last 200 kept) | `role`, `content`, `update_id` |
| `reminders` | Reminders and appointments | see [Reminders](#reminders-and-appointments) |
| `tasks` | To-dos and named lists | `text`, `list`, `due_date`, `status`, `completed_at` |
| `notes` + `notes_fts` | Notes with full-text search | `title`, `body`, `tags`, `status` |
| `memories` + `memories_fts` | Long-term memory | `kind`, `subject`, `content`, `date_md`, `date_year`, `pinned`, `status`. Unique on active (kind, subject) |
| `settings` | Key/value user settings and internal state | `chat_id`, `tz`, `city`, `lat`, `lon`, `briefing_time`, `briefing_enabled`, `briefing_schedule_id`, `briefing_last_slot`, `onboarding_step`, `onboarding_places`, `onboarded`, `ai_off_until`, `budget_warned_day` |
| `usage_daily` | Neurons and tokens per UTC day | `day` PK, `neurons`, `input_tokens`, `output_tokens`, `calls` |
| `undo_log` | Undo snapshots | `label`, `ops` (JSON), `undone` |
| `pending_actions` | Bulk actions waiting for Confirm | `kind`, `payload`, `status`, `expires_at` |
| `schema_version` | Applied migration version | single row |

The `agents` scheduler keeps its own tables in the same database.

**Migrations.** `MIGRATIONS` is an append-only array, with one entry per schema version. `migrate()` runs on every Durable Object start and applies only the missing versions, each in a transaction. Migrations may only **add** tables, columns, indexes or triggers, because rolling back code doesn't roll back data. Rows are soft-deleted (`status = 'deleted'`) so undo can restore them.

## Codebase structure

```
.
├── src/
│   ├── index.ts              Worker entry: /health, /telegram/webhook, exports Assistant
│   ├── auth.ts               Webhook secret check, user allowlist
│   ├── assistant.ts          Assistant Durable Object: App wiring, receiveUpdate, jobs, reliability
│   ├── app.ts                App / Turn / ActionResult / JobName types shared by handlers
│   ├── router.ts             InboundEvent → handler
│   ├── commands.ts           Slash commands (no AI)
│   ├── buttons.ts            Callback-query (button) handling
│   ├── onboarding.ts         /start flow and city/time pickers
│   ├── profile.ts            Settings changes: city, timezone, briefing
│   ├── reminders.ts          Reminder lifecycle: create, fire, snooze, edit, reschedule
│   ├── briefing.ts           Daily briefing scheduling and composition
│   ├── tasks.ts              Tasks and lists
│   ├── notes.ts              Notes with FTS search
│   ├── memory.ts             Long-term memory and secret filter
│   ├── undo.ts               Undo log
│   ├── pending.ts            Confirm-before-bulk-delete
│   ├── weather.ts            Open-Meteo geocoding and forecast
│   ├── timeout.ts            Clearable timeout helper (use instead of AbortSignal.timeout)
│   ├── agent/
│   │   ├── loop.ts           handleChat, composeReply, recordSteps
│   │   ├── prompt.ts         System instructions builder
│   │   ├── model.ts          Workers AI model factory (thinking off, fallback)
│   │   ├── budget.ts         Neuron pricing, daily usage, quota detection
│   │   └── tools/
│   │       ├── specs.ts      Tool names, descriptions, zod schemas (dependency-free)
│   │       ├── context.ts    ToolContext and report()
│   │       ├── index.ts      buildTools(ctx)
│   │       └── reminders.ts, tasks.ts, notes.ts, memory.ts, settings.ts, weather.ts
│   ├── db/
│   │   ├── schema.ts         Append-only migrations
│   │   ├── repo.ts           Typed SQLite helper and settings accessors
│   │   └── fts.ts            FTS5 query builder
│   ├── telegram/
│   │   ├── client.ts         Bot API client
│   │   ├── types.ts          Telegram types and toInboundEvent
│   │   ├── format.ts         HTML escaping, chunking
│   │   └── commands-list.ts  Bot command menu (import-free)
│   └── time/
│       ├── parse.ts          resolveWhen, splitWhen (chrono-node)
│       ├── recurrence.ts     Recurrence rules (Luxon, DST-safe)
│       └── format.ts         Local time formatting
├── test/                     Vitest suites running inside workerd, and helpers.ts
├── scripts/
│   ├── set-webhook.ts        Register webhook and command menu
│   ├── eval-model.ts         Model eval CLI
│   ├── eval-lib.ts           Eval runner, judge, scoring
│   └── eval-cases.json       24 eval conversations
├── docs/ARCHITECTURE.md      This document
├── wrangler.jsonc            Worker config: bindings, vars, migrations, env.dev
├── worker-configuration.d.ts Generated Env types (npm run types)
├── vitest.config.ts          Workers test pool config
└── AGENTS.md                 Rules for AI agents working in this repo
```

**Dependency direction.** `index.ts` → `assistant.ts` → `router.ts` → handlers (`commands`, `buttons`, `onboarding`, `agent/loop`) → domain modules (`reminders`, `tasks`, `notes`, `memory`, `profile`, `briefing`, `undo`, `pending`) → `db`, `time`, `telegram` and `weather`. Domain modules depend only on `App`, never on the Durable Object, the AI SDK or the tools. Tools depend on domain modules, not the other way round.

## Testing

`npm test` runs Vitest with `@cloudflare/vitest-plugin`, so tests run inside the real Workers runtime (workerd), with Durable Objects and SQLite.

- **No network, no AI.** `remoteBindings: false`. `mockTelegram()` intercepts `fetch` to `api.telegram.org` and records every call. Other hosts, such as Open-Meteo, can be stubbed through its second argument. The model is replaced with `MockLanguageModelV4` via `mockModel([...])`, using `textResult` and `toolCallResult`.
- **Test seams on `Assistant`:** `clock` (a fake time source; tests use dates in 2030 so real alarms never fire during a run), `modelFactory` and `telegram`.
- **Helpers** (`test/helpers.ts`): `postWebhook`, `textUpdate`, `buttonUpdate`, `inAssistant(fn)` (runs code inside the Durable Object), `assistantStub`, `keyboardOf`, `waitFor`.
- **Isolation.** Storage is isolated per test file but shared within a file, so each suite's setup helper clears the tables it uses at the start of every test (see `test/reminders.test.ts`).
- **Suites:**
  - `worker`: routes, auth and allowlist;
  - `telegram`: parsing, formatting and the client;
  - `assistant`: dedupe, retries, stale and interrupted updates;
  - `budget`;
  - `time`: parsing, recurrence and DST;
  - `reminders`: firing, snooze, undo and the briefing;
  - `tools`;
  - `commands`: commands, buttons and onboarding, including the AI-off path;
  - `eval`: the eval harness logic;
  - `timeout`.

## Model evaluation

`scripts/eval-model.ts` runs `scripts/eval-cases.json` against real models through the Workers AI REST API. It uses the production prompt (`renderInstructions`), tool schemas (`TOOL_SPECS`), model options (`CHAT_MODEL_OPTIONS`) and loop limits, with in-memory fake tools that record calls.

Each case states the tool calls it expects, using partial matching: `~text` matches a substring, `/re/` a regex, and `anyOf` lists alternatives. Cases can also forbid tools, require no tools, or match the reply. `recommend` picks the cheapest model by neurons per turn with a pass rate of at least 90%. Add a case whenever you change the prompt or a tool, and run the eval before changing `MODEL_ID`.

## Configuration and environments

`wrangler.jsonc` defines two environments with identical bindings:

| | Real (top level) | Dev (`env.dev`) |
|---|---|---|
| Worker name | `personal-assistant` | `personal-assistant-dev` |
| Deploy | `npm run deploy` | `npm run deploy:dev` |
| Webhook | `npm run set-webhook` (`.env`) | `npm run set-webhook -- --env-file .env.dev` |

- **Bindings:** `AI` (Workers AI, always remote) and `ASSISTANT` (the Durable Object, class `Assistant`, SQLite-backed via the `v1` migration).
- **Vars:** `ALLOWED_TELEGRAM_USER_IDS`, `MODEL_ID`, `FALLBACK_MODEL_ID`, `NEURON_SOFT_LIMIT` and `NEURON_HARD_LIMIT`.
- **Secrets:** `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET`.
- **Observability:** logs and traces are enabled. Useful log events are `ai_turn`, `processUpdate failed`, `briefing_weather_failed` and `button_edit_failed`.

## Invariants

Breaking any of these causes data loss, double-sends or silent misbehaviour:

1. **Never rename or delete the `Assistant` class, and never edit an existing Durable Object migration tag** in `wrangler.jsonc`. Either one wipes all user data.
2. **Schema migrations are append-only and additive.** Add a new entry to `MIGRATIONS`; never edit an old one.
3. **Every data change returns an `ActionResult`, calls `recordEffect`, and logs undo**, unless it's a settings change, which returns `undoId: null`.
4. **Jobs must be idempotent.** `fireReminder` checks `occurrence` and `last_fired_occurrence`, and `sendBriefing` checks `briefing_last_slot`. Any new job needs a similar guard, because jobs can be retried or left stale.
5. **`receiveUpdate` stays fast.** It only stores and schedules. Do the work in `processUpdate`.
6. **Times are UTC milliseconds; the model never computes dates.** Pass the user's words to `resolveWhen`.
7. **Don't use `AbortSignal.timeout`** inside the Worker or Durable Object. Use `withTimeout`.
8. **Answer every callback query once** (see `handleButton`).
9. **Callback data must fit in 64 bytes.**
10. **Slash commands and the briefing must not depend on AI.**

## How to extend

**Add a tool**

1. Add the schema and description to `TOOL_SPECS` in `src/agent/tools/specs.ts`.
2. Put the behaviour in a domain module as a function `(app, turn, input) => ActionResult`. It should call `recordEffect` and `logUndo` for changes.
3. Add the adapter in `src/agent/tools/<area>.ts`, returning `report(ctx, result)`, and register it in `buildTools`.
4. Add tests in `test/tools.test.ts`, add eval cases in `scripts/eval-cases.json` plus a canned result in `fakeResult` (`scripts/eval-lib.ts`), and run `npm run eval -- --only <new cases>`.

**Add a slash command**

Add a `case` in `handleCommand`, a line in `HELP_TEXT`, and an entry in `BOT_COMMANDS`. Re-run `npm run set-webhook` to update the menu, and add tests in `test/commands.test.ts`.

**Add a button**

Pick a short action prefix, add a `case` in `dispatch` (`src/buttons.ts`), validate its arguments, and return an `Outcome` describing the toast, the status line and which buttons to remove.

**Change the schema**

Append a new array to `MIGRATIONS` with `CREATE TABLE`, `ALTER TABLE ... ADD COLUMN` or `CREATE INDEX` statements. If the new data should be exported, update `EXPORT_TABLES`.

**Add a scheduled job**

Add the name to `JobName`, add a public method on `Assistant` that delegates to a domain function, schedule it through `app.schedule` (idempotent), and make the handler safe to run twice.

**Change the model**

Add its price to `NEURONS_PER_M`, run `npm run eval -- --models <id>`, and update `MODEL_ID` and `FALLBACK_MODEL_ID` in both environments.
