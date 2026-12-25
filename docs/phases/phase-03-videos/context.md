---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-25T14:33:22-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-25T15:30:55-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-25T15:30:55-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-12-25T14:33:22-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-12-25T14:33:22-03:00"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-12-25T14:33:22-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Interface web de vídeo no `next-frontend/`; edição de metadados editoriais/categorias/visibilidade (`public`/`unlisted`)/thumbnails customizadas (Fase 04); página de visualização com player/sugestões/contagem de views (Fase 05); likes, comentários e inscrições (Fase 06).

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/`

**Deferred / Out-of-scope subprojects:** `next-frontend/` — fora do escopo desta fase (entrega estritamente backend: API, worker, infra Docker e artefatos do processo).

**Sequencing notes:** Depends on Fase 01 — Configuração Base do Projeto and Fase 02 — Cadastro, Login e Gerenciamento de Conta (autenticação JWT e entidade `Channel` 1:1 com `User`).

**Neighbors (for boundary detection only):** Fase 02 — Cadastro, Login e Gerenciamento de Conta (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Message Queue Technology | decided | A (BullMQ + Redis) | @nestjs/bullmq@^11.x, bullmq@^5.x, ioredis@^5.x |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Cross-layer | Large Video Upload Strategy (up to 10GB) | decided | A (S3 Multipart Upload with Presigned URLs) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Backend | Object Storage Client & Key/Bucket Organization (S3/MinIO) | decided | A (@aws-sdk/client-s3 + single bucket with prefixes) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Video Worker Architecture & FFmpeg Integration | decided | A (Dedicated video-worker container + native child_process.execFile) | — |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Cross-layer | Unique Video URL Identifier Strategy | decided | A (11-char random base64url slug via crypto + UNIQUE) | — |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Cross-layer | Video Streaming and Download Delivery Strategy | decided | A (API-streamed HTTP Range 206 + Download Stream) | @aws-sdk/client-s3@^3.x |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Cross-layer | Video Status Lifecycle and Processing Failure Handling | decided | A (draft → processing → ready \| failed, 3 retries) | — |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-03 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-02, phase-03-videos/TD-07 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-04, phase-03-videos/TD-07 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-04, phase-03-videos/TD-07 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-05 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-06 |
| Download do vídeo pelo usuário | phase-03-videos/TD-06 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** BullMQ + Redis — Provides official NestJS 11 support (`@nestjs/bullmq`), built-in retry/backoff and stalled-job recovery out of the box, and a lightweight `redis:7-alpine` container that satisfies the architecture's dedicated queue component without RabbitMQ's topology overhead.

**Libraries:** `@nestjs/bullmq@^11.x`, `bullmq@^5.x`, `ioredis@^5.x`

### phase-03-videos/TD-02

**Recommendation:** S3 Multipart Upload with Presigned URLs — Only S3-native strategy that supports 10GB files (single PUT caps at 5GB), keeps 100% of binary traffic off the NestJS API, supports resumable/parallel part uploads, and requires no extra upload daemon beyond MinIO/S3.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-03

**Recommendation:** `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`, single bucket with structured prefixes — Standard AWS SDK v3 guarantees seamless parity between local MinIO (`forcePathStyle: true`) and production AWS S3, while structured prefixes (`videos/{videoId}/...`, `thumbnails/{videoId}/...`) keep provisioning and config minimal.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-04

**Recommendation:** Dedicated `video-worker` container sharing NestJS codebase + native `child_process.execFile` — Matches the C4 architecture, isolates FFmpeg resources in its own Compose service, reuses existing TypeORM/Config/Storage modules cleanly, and avoids the deprecated `fluent-ffmpeg` wrapper in favor of zero-dependency `child_process.execFile`.

**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** 11-character cryptographically random base64url slug via Node `crypto` + `UNIQUE` constraint — Produces short YouTube-style URLs, requires zero external dependencies (avoiding ESM/CJS conflicts), preserves UUID primary keys consistent with Phases 01–02, and guarantees conflict-free uniqueness via DB constraint + retry.

**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** API-streamed HTTP Range `206 Partial Content` + Download Stream — Delivers true progressive streaming (`206 Partial Content` with byte-range seeking) and `Content-Disposition: attachment` download without buffering files in memory, enforces video readiness/status rules cleanly, and works reliably in both browsers and Docker E2E tests.

**Libraries:** `@aws-sdk/client-s3@^3.x`

### phase-03-videos/TD-07

**Recommendation:** 4-state lifecycle (`draft` → `processing` → `ready` | `failed` with 3 retries and `processingError` persistence) — Aligns directly with Phase 03 requirements, keeps processing state orthogonal to future Phase 04 visibility/publication fields, and handles worker failures deterministically.

**Libraries:** —

## Inherited Conventions

- **Configuration (`phase-01-configuracao-base`):** `@nestjs/config` global module, Joi startup validation (`src/config/env.validation.ts`), namespaced `registerAs` config files (`src/config/*.config.ts`), shared `databaseConfig` factory between NestJS runtime and TypeORM CLI (`src/database/data-source.ts`).
- **Docker Networking:** All container-to-container hosts use Compose service names (`db`, `mailpit`, `minio`, `redis`), never `localhost` or `127.0.0.1`. All `npm`/`npx`/`tsc`/`jest` commands run inside the `nestjs-api` container.
- **Database & Migrations:** PostgreSQL 17, TypeORM 0.3.28, `synchronize: false`, `autoLoadEntities: true`, UUID primary keys (`@PrimaryGeneratedColumn('uuid')`), snake_case DB columns, versioned migrations under `src/database/migrations/`.
- **Authentication & Authorization (`phase-02-auth`):** Global `JwtAuthGuard` (`APP_GUARD`); routes are protected by default unless decorated with `@Public()`. Authenticated user payload extracted via `@CurrentUser()` (`{ sub: userId, email }`). Each user owns a 1:1 `Channel` (`channels.user_id` FK → `users.id`).
- **Validation & Errors (`phase-02-auth`):** Global `ValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`), `class-validator` + `class-transformer` DTOs, `DomainException` subclasses mapped by `DomainExceptionFilter` to `{ statusCode, error, message }`, `ValidationExceptionFilter` returning `VALIDATION_ERROR`.
- **Single Responsibility & Layer Separation:** Controllers handle HTTP routing/DTOs/status codes only; Services hold business logic and repository access; Entities live under `<module>/entities/`; Storage and Queue concerns isolated in dedicated modules.

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01..TD-04
- `@nestjs/config` + Joi validation + `registerAs` namespaces (`app`, `database`, `auth`, `mail`, `swagger`) + shared TypeORM CLI data-source factory.

### phase-02-auth/TD-02
- Custom `JwtAuthGuard` with `@nestjs/jwt` (`APP_GUARD`), `@Public()` opt-out, `@CurrentUser()` extractor.

### phase-02-auth/TD-06 & TD-07
- `class-validator` + `class-transformer` DTOs; `DomainExceptionFilter` standard `{ statusCode, error, message }` contract.

## Non-UI / Deferred Capabilities

_None — Phase 03 has no UI capabilities in scope._

## Testing Requirements

Follows `testing-guide-nestjs-project` and `.agents/rules/nestjs-testing.md`:

- **Unit (`*.spec.ts`):** Pure logic, all external I/O and collaborators mocked (DTOs, slug generator, range parser, domain exceptions, service orchestration, processor logic).
- **Integration (`*.integration-spec.ts`):** Real PostgreSQL (`db`), real MinIO (`minio`), real Redis/BullMQ (`redis`), and real FFmpeg/ffprobe execution in container. Always run with `--runInBand`.
- **End-to-End (`test/*.e2e-spec.ts`):** Full NestJS HTTP cycle via `supertest` exercising real DB, real MinIO multipart upload, real BullMQ enqueue + worker processing, HTTP Range `206` streaming, and `Content-Disposition: attachment` download.
