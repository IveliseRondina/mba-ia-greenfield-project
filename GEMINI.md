# GEMINI.md

> Ported from `CLAUDE.md` to Antigravity conventions (`.agents/rules/`, `.agents/skills/`, `.agents/agents/`, `.agents/mcp_config.json`).

## Project Overview

StreamTube — a video sharing platform (YouTube-like). Users can upload, manage, and publish videos. Anonymous users can watch freely; social features (comments, subscriptions, likes) require authentication.

More info in the project overview: [docs/project-plan.md](docs/project-plan.md)

## Repository Structure

This is a monorepo with two main areas:

- `nestjs-project/` — Backend API (NestJS 11, TypeScript, Express) and standalone video worker (`src/worker.ts`). Contains modules for `auth`, `users`, `channels`, `mail`, `storage`, `videos`, `worker`, `common`, `config`, `database`, and `swagger`.
- `docs/` — Project documentation, architecture diagrams, technical decisions, and phase planning.
- `next-frontend/` — Frontend (Next.js, Phases 01–02).
- `.agents/` — Antigravity AI foundation (ported from `.claude/`):
  - `.agents/rules/` — coding, architecture, TypeORM, and testing rules
  - `.agents/skills/` — pipeline skills (`research`, `plan-context`, `plan-validate`, `plan-resolve`, `plan-build`, `plan-test-specs`, `implement`, etc.)
  - `.agents/agents/` — read-only subagent specifications for planning/research
  - `.agents/mcp_config.json` — MCP server configuration

## Architecture (C4 Container Diagram)

See `docs/diagrams/software-arch.mermaid` for the full diagram. Key containers:

- **Frontend** (Next.js) → calls API via REST, streams from Object Storage
- **API** (Nest.js) → business rules, auth, reads/writes DB, uploads to storage, publishes jobs to queue, sends emails
- **Video Worker** (`video-worker`, NestJS standalone context `src/worker.ts` + FFmpeg/ffprobe via `child_process.execFile`) → consumes `video-processing` jobs from BullMQ, extracts duration/metadata, generates JPEG thumbnails, updates DB and MinIO/S3
- **Database** (PostgreSQL 17, service `db`) → `users`, `channels`, `refresh_tokens`, `verification_tokens`, `videos`
- **Object Storage** (S3-compatible / MinIO, service `minio` + `minio-init`, bucket `streamtube`) → video files (`videos/{videoId}/original.{ext}`) and thumbnails (`thumbnails/{videoId}/thumb.jpg`)
- **Message Queue** (Redis 7 + BullMQ, service `redis`, queue `video-processing`) → video processing job queue with 3 retries and exponential backoff
- **Email Service** (SMTP / Mailpit, service `mailpit`) → account confirmation and password recovery

## Videos Module (Phase 03)

- **Modules:** `StorageModule` (`src/storage/` — `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`), `VideosModule` (`src/videos/`), and `WorkerModule` (`src/worker/` + `src/worker.ts`).
- **Upload Strategy (up to 10GB):** S3 Multipart Upload with presigned URLs (`POST /videos/uploads/initiate` pre-registers `Video` as `draft` with a unique 11-char base64url `slug`, `POST /videos/:id/uploads/presign-parts` signs additional chunks, `POST /videos/:id/uploads/complete` completes multipart upload, transitions to `processing`, and enqueues `process-video` on BullMQ; `POST /videos/:id/uploads/abort` aborts and removes the draft). Zero video bytes pass through the NestJS API.
- **Public Playback & Delivery (`@Public()`):** `GET /videos/:slug` (metadata), `GET /videos/:slug/stream` (HTTP Range `206 Partial Content` streamed directly from S3/MinIO), `GET /videos/:slug/download` (`Content-Disposition: attachment`), and `GET /videos/:slug/thumbnail` (`image/jpeg`).
- **Status Lifecycle:** `draft` → `processing` → `ready` | `failed` (persisted in `videos.status` with `videos.processing_error` on permanent failure).

## Docker Networking

This project runs entirely in Docker containers. When configuring connections between services (database, cache, queue, etc.), **always use the Docker Compose service name** as the host — never `localhost` or `127.0.0.1`.

Inside a container, `localhost` refers to the container itself, not the host machine or other containers. Services communicate through the Docker Compose network using their service names (e.g., `db`, `nestjs-api`).

- **Correct:** `DB_HOST=db` (the Compose service name)
- **Wrong:** `DB_HOST=localhost`

This applies to all environment variables, configuration files, and code that references service hosts.

## Working Principles

- **Single Responsibility:** each module, service, and function should have a clear, focused responsibility. Re-evaluate adherence at every step — when a module starts owning logic or entities that are not its own (e.g., a service creating an entity from another domain), extract it immediately into the proper module instead of deferring to a later corrective task.
- **Type Safety:** Strict TypeScript usage across all layers.
- **Testing:** Strong emphasis on pyramid testing at all levels to ensure reliability and maintainability.
- **Code Quality:** Use ESLint and Prettier for consistent code style. Code reviews should focus on readability, maintainability, and adherence to best practices.
- **Documentation:** Comprehensive docs for architecture, setup, and troubleshooting in `docs/`.

## Definition of Done (Technical)

A change is only considered complete when **all** of the following pass:

1. The relevant test suite passes (unit + integration + e2e affected by the change).
2. The full test suite passes before finishing the task.
3. TypeScript compiles cleanly: `npx tsc --noEmit` exits with code 0. Compilation errors must never be left as debt for future tasks.
4. Lint passes: `npm run lint`.

If any of these fails, the task is not done — fix the underlying issue before declaring completion.

## Git Conventions

- **Main branch:** `main` — never commit directly to it
- Branches: `feature/*`, `bugfix/*`, `hotfix/*`, `docs/*`
- **Commits:** short, descriptive messages focused on the "why" of the change
- **Workflow:** Git Flow conventions. Two long-lived branches:
  - `main` — stable, production-ready code
  - `dev` — integration branch; all feature/bugfix/hotfix branches start from `dev` and merge back into `dev`
  - When `dev` is stable, it is merged into `main`

## Testing Policy

Every change must be tested. During development, run only the tests related to the modified code. Before finishing, always run the full test suite to ensure nothing is broken.

## Scope Limits

- Work on **one feature, fix, or refactoring at a time** — do not mix scopes
- Do not include cosmetic changes (formatting, renaming) alongside functional changes
- If something out of scope comes up during work, note it as a separate task instead of acting on it
- Focus on the defined scope for each task to ensure clarity and maintainability of the codebase.
- If you identify a necessary change that is out of scope, create a new issue or task for it instead of including it in the current work.

## Agent Skill Usage

When working on any task (planning, implementing, debugging, refactoring, reviewing, etc.), decompose the request into its underlying subtasks and concerns, then identify which available skills in `.agents/skills/` match any of them and activate those skills.

## Library Documentation Lookup

Before implementing any feature, you MUST use the **context7** MCP tool to look up the relevant library APIs and official documentation.

Always:

- Check the installed library version in the project manifest
- Retrieve the corresponding documentation using context7
- Cross-reference APIs to avoid deprecated or incompatible patterns
- Follow the official documentation over training data

Skip documentation lookup only for trivial operations such as:

- Variable declarations
- Basic control flow
- Simple CRUD using established project patterns

If a library is involved and there is uncertainty, documentation lookup is mandatory.
If the documentation returned does not match the installed version, flag the discrepancy before proceeding.
