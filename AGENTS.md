# AGENTS.md

A single-user personal assistant: a Telegram bot running on Cloudflare's free tier, using a Worker, one SQLite-backed Durable Object per user (`Assistant`, built on the `agents` package), and Workers AI through the AI SDK. Read `docs/ARCHITECTURE.md` before non-trivial changes. Read `README.md` for setup.

## Commands

```bash
npm test            # Vitest inside workerd; mocked Telegram and AI, no network
npm run typecheck   # tsc --noEmit
npm run types       # regenerate worker-configuration.d.ts after editing wrangler.jsonc
npm run eval -- --dry   # validate eval cases (free)
npm run eval        # REAL Workers AI calls: costs ~100 neurons per case per model; only run when asked
npm run deploy:dev  # dev bot; `npm run deploy` is production, only deploy when the user asks
```

Before finishing any code change, `npm run typecheck` and `npm test` must both pass.

## Where things are

- `src/index.ts`: Worker entry (webhook auth and allowlist), forwards to the Durable Object.
- `src/assistant.ts`: the `Assistant` Durable Object. It builds the `App` object passed to every handler, and holds the jobs (`processUpdate`, `fireReminder`, `sendBriefing`) and the retry, stale and side-effect logic.
- `src/router.ts` routes to `commands.ts` (no AI), `buttons.ts`, `onboarding.ts` and `agent/loop.ts` (AI chat).
- Domain modules: `reminders.ts`, `tasks.ts`, `notes.ts`, `memory.ts`, `profile.ts`, `briefing.ts`, `undo.ts`, `pending.ts`.
- AI: `agent/loop.ts`, `agent/prompt.ts`, `agent/model.ts`, `agent/budget.ts`, `agent/tools/` (`specs.ts` holds the schemas; the other files are thin adapters).
- `db/schema.ts` (migrations), `db/repo.ts` (SQL helper), `time/` (parsing, recurrence), `telegram/` (client, types, formatting).
- `test/helpers.ts`: `mockTelegram`, `mockModel`, `textResult`, `toolCallResult`, `postWebhook`, `inAssistant`, `waitFor`.

## Hard rules

These protect user data and correctness. Don't break them.

- Never rename or delete the `Assistant` class, and never edit existing migration tags in `wrangler.jsonc`. Either one wipes all data.
- `MIGRATIONS` in `src/db/schema.ts` is append-only and additive. Add a new entry with new tables, columns or indexes. Never edit or reorder old entries, and never drop anything.
- Every data change goes through a domain function that returns `ActionResult` and calls `repo.recordEffect` and `logUndo`. Settings changes return `undoId: null`. Rows are soft-deleted (`status = 'deleted'`).
- Scheduled jobs must be idempotent: they can be retried or left stale. Follow `fireReminder` (the `occurrence` and `last_fired_occurrence` checks) and `sendBriefing` (`briefing_last_slot`). Schedule only through `app.schedule`.
- `receiveUpdate` only stores and schedules. Real work belongs in `processUpdate` and the handlers.
- Store times as UTC epoch milliseconds. The model passes the user's own words (`when`), and `resolveWhen` or `parseRecurrencePhrase` computes the date in the user's timezone. Don't make the model do date arithmetic.
- Don't use `AbortSignal.timeout` in Worker or Durable Object code. Use `withTimeout` from `src/timeout.ts`, because a pending timer keeps the Durable Object awake.
- Slash commands and the briefing must work without AI. They must never call the model.
- `handleButton` answers every callback query exactly once. Callback data has a 64-byte limit; use the `action:id:arg` form.
- Workers have a 10 ms CPU limit and Workers AI a 10,000 neurons/day budget. Keep the Worker thin, and don't add AI calls outside the chat loop.
- Handlers take `App`, never the Durable Object instance. Domain modules must not import from `agent/`.

## Conventions

- TypeScript strict, ES modules. Use the existing libraries: Luxon for dates, chrono-node for parsing, zod for tool schemas, and AI SDK v7 with `createAI` from `agents/models/ai-sdk`. Don't add dependencies unless clearly needed, and pin exact versions.
- Match the surrounding code's style and comment density. Write a comment only for a constraint the code can't show; don't narrate the code.
- User-facing text is short, plain and friendly. Telegram messages are HTML, so escape user and model text with `escapeHtml`.
- Tool results the model sees come from `report(ctx, result)`; confirmations are shown to the user by code, not by the model.
- **New tool:** add it to `TOOL_SPECS`, put the behaviour in a domain function, add the adapter and register it in `buildTools`, then add tests in `test/tools.test.ts`, eval cases in `scripts/eval-cases.json`, and a canned result in `fakeResult` (`scripts/eval-lib.ts`).
- **New command:** add it to `handleCommand`, `HELP_TEXT` and `BOT_COMMANDS`, plus tests in `test/commands.test.ts`.
- **Changed `wrangler.jsonc`:** run `npm run types`, and keep the top-level and `env.dev` blocks in sync.
- **Changed model:** add its price to `NEURONS_PER_M` and run the eval (with the user's approval) before changing `MODEL_ID` or `FALLBACK_MODEL_ID`.

## Testing

- Tests run in workerd with `remoteBindings: false`. Never call real Workers AI or Telegram from tests: use `mockModel(...)` and `mockTelegram()`.
- Storage is shared within a test file, so clear the tables a test uses at its start.
- Use the `Assistant` seams: `clock` (use a fake time in 2030 so real alarms don't fire), `modelFactory` and `telegram`.
- Bug fixes come with a regression test.

## Secrets and environment

- Never read, print or commit `.env`, `.env.*`, `.dev.vars` or Wrangler's credential files. Secrets live in `wrangler secret put` and in the gitignored env files. Checking whether a variable is set without printing it is fine.
- Wrangler auto-loads `.env` and `.env.<env>`. A placeholder `CLOUDFLARE_API_TOKEN` there breaks every Wrangler command with "Invalid format for Authorization header". To make Wrangler ignore those files, pass `--env-file <empty file>`.
- The production environment is selected with `--env ''`, and dev with `--env dev`.
- Deploy to dev first. Deploy to production only when the user asks.
