# Repository Guidelines

## Project Structure & Module Organization

This repository is a local-first Node.js question-bank service with a mobile-first workspace in `web/`. `src/server.js` wires the application and starts the HTTP server. Keep SQLite setup and repositories in `src/db/`, normalized domain records in `src/domain/`, request routing in `src/http/`, and import, upload, search, settings, or AI orchestration in `src/services/`. Reusable LLM and answer modules remain in `src/lib/`. Tests live in `tests/`; maintenance and UI smoke scripts live in `scripts/`. Runtime databases and uploaded images belong under ignored `data/`.

## Build, Test, and Development Commands

- `npm install` installs the locked runtime dependencies, including `sharp` for image preprocessing.
- `npm start` starts the API, loading `.env` when present.
- `npm run dev` restarts the server when source files change.
- `npm run check` runs `node --check` across source, scripts, and tests.
- `npm test` runs the SQLite repository, HTTP API, search, and import behavior tests.
- `npm run test:ui` checks desktop/mobile layouts with local Chrome and writes screenshots under `D:/tmp/`.

Use Node.js 24 or newer because the database layer uses `node:sqlite`.

## Coding Style & Naming Conventions

Follow the existing CommonJS style: tabs, semicolons, and single-quoted strings. Use `camelCase` for values and functions, `PascalCase` for classes, and kebab-case filenames such as `question-repository.js`. Keep HTTP handlers thin; validation and orchestration belong in services, while SQL stays in repositories. Do not expose provider API keys through responses or mobile-facing configuration.

## Testing Guidelines

Tests use `node:test` and `node:assert/strict`, with isolated temporary SQLite databases. Name files `*.test.js` and tests after observable behavior. Cover exact and fuzzy search, deduplication, persistence, invalid inputs, and import state transitions. Add regression coverage whenever changing normalization, scoring, schema, or API contracts.

## Commit & Pull Request Guidelines

Use concise Conventional Commit subjects, such as `feat: add import retry endpoint` or `fix: preserve corrected answers`. Pull requests should describe API or schema changes, list verification commands, and include example request/response payloads for contract changes. Never commit `.env`, `data/`, uploaded source images, database files, or logs.

## Security & Migration

The current server binds to localhost by default. Add authentication, rate limits, object-storage controls, and restricted CORS before exposing it remotely. Preserve repository boundaries so SQLite can later be replaced by PostgreSQL or MySQL without changing mobile API contracts.
