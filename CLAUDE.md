# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A local-first question-bank service (`question-bank-service`). It receives question-bank
screenshots, extracts and answers questions with a vision LLM, deduplicates and persists them to
SQLite, and answers new queries by searching the local database first, falling back to an
OpenAI-compatible LLM only on a miss. A mobile-first web workspace lives in `web/` and is also
packaged as an Android app via Capacitor. All UI text, prompts, and error messages are in Chinese.

`AGENTS.md` holds contributor conventions (CommonJS style, tabs, kebab-case filenames, thin HTTP
handlers, Conventional Commits) — follow it alongside this file.

## Commands

Requires **Node.js 24+** — the persistence layer uses the built-in `node:sqlite` module.

- `npm start` — run the API (`src/server.js`), loading `.env` if present.
- `npm run dev` — same, restarting on source changes (`node --watch`).
- `npm run check` — `node --check` syntax pass over `src`, `scripts`, `tests`, `web`. Run this first; it is the cheapest gate.
- `npm test` — behavior tests (`node:test`) against isolated temp SQLite databases.
- `npm run test:ui` — Playwright desktop/mobile layout smoke test; drives local Chrome and writes screenshots under `D:/tmp/`.
- Run a single test by name: `node --test --test-name-pattern "<substring>" tests/question-bank.test.js`

Android: `npm run android:assets` (regenerate icons/splash from `assets/app-icon.png`), `npm run android:sync` (`cap sync`), `npm run android:build` (assemble debug APK).

## Architecture

Composition happens once in `src/server.js`: it opens the database, instantiates repositories and
services, wires them into the HTTP server, then starts listening and resumes any interrupted
import jobs. Config is read once at boot in `src/config.js` (frozen) from env vars with clamped
bounds; model settings there seed `ModelSettingsStore`, which then owns runtime model config.

Layering is strict and worth preserving — a remote migration is expected to swap only the `db/`
layer for Postgres/MySQL without touching HTTP or mobile contracts:

- **`src/http/api-server.js`** — a single `http.createServer` with hand-rolled routing (regex matches on method + path). Handlers stay thin: parse, delegate to a service, serialize. Also serves the `web/` static assets and Lucide icons, applies CORS/CSP headers, and enforces the API token. There is no router framework.
- **`src/services/`** — orchestration and validation. `QuestionService` (DB-first answer flow), `ImportProcessor` (the import state machine), `ImportResultService` (per-result review/confirm), `ModelSettingsStore` (encrypted settings), plus image preprocessing/analysis/upload.
- **`src/db/`** — SQLite only. `database.js` opens the DB and owns schema + migrations; repositories hold all SQL and return camelCase-mapped objects (never raw rows).
- **`src/domain/question-record.js`** — builds the normalized question record and the SHA-256 fingerprint used for dedup.
- **`src/lib/`** — pure, reusable modules with no DB dependency: `answer-normalizer.js` (payload/answer normalization + prompt building), `answer-guard.js` (answer-safety gate), `llm-provider.js` (LLM/vision HTTP client), `default-config.js`.

### Answer flow (`POST /api/answer`)

`QuestionService.answer` normalizes the payload, tries an exact fingerprint match, then a fuzzy
search. A fuzzy hit is only reused when its score clears `searchAnswerThreshold` **and**
`isSafeReusableMatch` passes — same type, identical options, and matching "critical facts"
(negation words like 不属于/不正确 and any numbers must be identical). This guards against
returning a stored answer for a subtly inverted question. Only on a miss does it call `askLLM`,
then run `evaluateAnswerGuard`; a blocked answer is returned unsaved with `guard` details rather
than persisted.

### Import pipeline (`ImportProcessor`)

The core state machine and the most intricate part of the codebase. An upload creates an import
job, then processing runs in the background (`setImmediate`). Each image is planned into one or
more **regions** (tall images are sliced with overlap); regions are the unit of work and
resumability. Region status transitions are persisted, so `resumePending()` on restart only
reprocesses unfinished regions, and each region carries an idempotency key to avoid double-billing
the relay on retries. Vision calls have **no application-side total timeout by default**
(`visionTimeoutMs: 0`); only DNS/TCP/TLS connect is bounded (`visionConnectTimeoutMs`). Relay
failures retry serially with exponential backoff honoring `Retry-After`. Jobs can be canceled
mid-flight (via `AbortController`) while keeping completed regions.

Extracted questions are classified into `saved`, `duplicate` (fingerprint already exists — the
existing answer is **never overwritten**), or `pending_review` (failed the answer guard). Jobs
with any pending-review results or empty regions end in `needs_review`; a human confirms those via
`ImportResultService.confirm` before they are written to the bank.

### Search & dedup

`normalizeSearchText` (in `question-record.js`) strips leading numbering/type labels and all
non-alphanumeric characters, then lowercases — this normalized form drives both the fingerprint
and search. `QuestionRepository.search` layers exact-match → FTS5 trigram (falls back to
`unicode61`, then to `LIKE`) → Dice-coefficient scoring. The `question_search` FTS5 table is kept
in sync by triggers defined in `database.js`.

### LLM provider (`src/lib/llm-provider.js`)

Speaks the OpenAI chat-completions API. Handles: text vs. vision routing (auto-detects image
questions and can fall back text→vision on connection failure), multiple endpoint candidates
(`/chat/completions` and `/v1/...`), retry-without-`response_format` when a model rejects JSON
mode, HTML-error-page detection (misconfigured base URLs), and remote image download→data-URL
conversion with an in-memory LRU cache. `image-analysis-service.js` is the separate vision client
used by the import pipeline (raw `http`/`https`, redirect/size guards, idempotency headers).

## Security model

- Binds to `127.0.0.1` by default. `src/server.js` **throws at startup** if `HOST` is non-loopback without `API_TOKEN` set — do not weaken this check. When exposed, mobile clients authenticate with `Authorization: Bearer <token>`.
- Provider API keys are encrypted at rest (AES-256-GCM, machine-local key at `data/model-settings.key`, mode `0600`) by `ModelSettingsStore`. API responses only ever return masked keys (`getMasked()`); never add an endpoint or log line that returns a raw key.
- Runtime data (`data/`: SQLite DB, uploads, settings, key) is git-ignored. Never commit it, `.env`, or source screenshots.
