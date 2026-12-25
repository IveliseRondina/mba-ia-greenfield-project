---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-25
scope_description: "Backend architecture for Phase 03 (Upload e Processamento de Vídeos): message queue, 10GB direct upload strategy, S3/MinIO object storage layout, video worker & FFmpeg processing, unique video URL identifier, streaming & download delivery, and video status lifecycle & failure handling."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend API (`VideosModule`, `StorageModule`, queue producer), dedicated video processing worker (`video-worker` with FFmpeg/ffprobe), Docker Compose infrastructure (MinIO, queue broker, worker), database migration (`videos` table), and unit/integration/e2e tests.
- `next-frontend/` — Out of scope for Phase 03: frontend video UI is not part of this phase (backend-only delivery). Cross-layer contracts (upload handshake, unique URL format, streaming/download, status lifecycle) are defined here so future frontend phases consume them cleanly. No frontend-only decision in this document.

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** Video processing (metadata extraction and thumbnail generation via FFmpeg/ffprobe) is CPU/I/O-intensive and must run asynchronously outside the HTTP request cycle. The project architecture (`docs/diagrams/software-arch.mermaid`) explicitly leaves the message queue technology as `TBD`. The choice determines the broker service added to `compose.yaml`, the NestJS producer/consumer integration, retry/backoff semantics, and operational complexity.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq` + `bullmq` + `redis:7-alpine`)
- Redis-backed job queue with official first-party NestJS integration (`@nestjs/bullmq` v11.x, compatible with NestJS 11). Jobs are persisted in Redis lists/streams with built-in retries, exponential backoff, stalled-job detection, concurrency control, and job state tracking.
- **Pros:** Official `@nestjs/bullmq` NestJS 11 package; lightweight Docker footprint (`redis:7-alpine`, ~30MB RAM); built-in retries/backoff, job progress, and dead-letter (`failed` set); TypeScript-native; Redis can also back rate-limiting or caching in later phases.
- **Cons:** Adds Redis as a new infrastructure container in `compose.yaml`; requires Redis persistence (`appendonly yes`) if strict job durability across broker restarts is needed; not an AMQP multi-consumer pub/sub broker.

### Option B: RabbitMQ (`amqplib` / `@nestjs/microservices`)
- Full AMQP 0-9-1 message broker with exchanges, bindings, routing keys, manual acks/nacks, and dead-letter exchanges (DLX). Runs `rabbitmq:3-management-alpine` in Docker Compose.
- **Pros:** Mature enterprise broker with strong delivery guarantees, flexible routing topologies, and a built-in management UI; language-agnostic if future workers are written outside Node.js.
- **Cons:** Heavier Docker footprint (~150–250MB RAM, slower startup healthchecks); retry-with-backoff requires custom DLX + TTL queue topologies; `@nestjs/microservices` RMQ transport lacks first-class ack/retry ergonomics compared to BullMQ, often requiring custom `amqplib` wrappers.

### Option C: pg-boss (PostgreSQL-backed queue)
- Job queue library built on top of PostgreSQL using `SKIP LOCKED` tables. Uses the existing `db` service with zero new containers.
- **Pros:** Zero new infrastructure containers; transactional enqueueing alongside `videos` table writes in PostgreSQL.
- **Cons:** Adds polling load and vacuum/bloat pressure to the primary relational database; no official NestJS integration; diverges from the C4 architecture diagram (`ContainerQueue(queue, "Message Queue")`), which models the queue as a dedicated infrastructure container.

**Decision:** A (BullMQ + Redis)

**Libraries:** `@nestjs/bullmq@^11.x`, `bullmq@^5.x`, `ioredis@^5.x`

---

## TD-02: Large Video Upload Strategy (up to 10GB)

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload"

**Context:** Videos up to 10GB must be uploaded without blocking or exhausting memory/bandwidth on the NestJS API, while also allowing resumability on network drops and automatically pre-registering the video as a `draft` record when upload starts. Because the handshake protocol spans both the API endpoints and any client (frontend or E2E test client), this is a cross-layer contract.

**Options:**

### Option A: S3 Multipart Upload with Presigned URLs (Initiate → Presign Parts → Complete/Abort)
- `POST /videos/uploads/initiate` creates the video record in `draft` status, starts an S3/MinIO multipart upload (`CreateMultipartUploadCommand`), and returns `{ videoId, slug, uploadId, partSize, totalParts }` plus presigned `UploadPart` URLs (or on-demand part URL signing endpoint). The client uploads 5MB–100MB parts directly to S3/MinIO via HTTP `PUT`, collecting each part's `ETag`, then calls `POST /videos/:id/uploads/complete` (which completes the multipart upload and enqueues processing) or `POST /videos/:id/uploads/abort`.
- **Pros:** Zero video bytes pass through the NestJS API (no memory/event-loop/bandwidth pressure); supports files up to 5TB (10GB easily fits within S3's 10,000-part limit); native resumability and parallel part uploads; works directly with S3 and MinIO with no extra server daemon.
- **Cons:** Requires a 3-step client handshake (`initiate` → `PUT` parts → `complete`) and CORS configuration on MinIO/S3 exposing the `ETag` header; S3 requires every non-final part to be ≥5MB.

### Option B: tus Resumable Upload Protocol (`tusd` or `@tus/server`)
- Uses the open `tus` HTTP protocol for resumable chunked uploads, either running a dedicated `tusd` container backed by S3/MinIO or embedding `@tus/server` inside NestJS.
- **Pros:** Standardized resumable protocol with mature client libraries (`tus-js-client`); handles arbitrary chunk sizes without the 5MB S3 part minimum.
- **Cons:** Embedding `@tus/server` in NestJS still proxies all 10GB through the API process (defeating the non-blocking goal); running a standalone `tusd` container adds another infrastructure service + webhook synchronization to bridge auth/draft creation back to NestJS.

### Option C: Single Presigned PUT URL
- `POST /videos/uploads/initiate` creates the `draft` video and returns a single presigned `PutObjectCommand` URL. The client uploads the entire file in one HTTP `PUT` directly to S3/MinIO, then notifies the API to enqueue processing.
- **Pros:** Simplest possible client handshake (single `PUT` request); zero bytes through the API.
- **Cons:** Hard S3/MinIO single-PUT limit of **5GB** (cannot meet the 10GB requirement); no resumability — any connection drop at 80% forces restarting the entire upload from byte 0.

**Recommendation:** **Option A (S3 Multipart Upload with Presigned URLs)** — Only S3-native strategy that supports 10GB files (single PUT caps at 5GB), keeps 100% of binary traffic off the NestJS API, supports resumable/parallel part uploads, and requires no extra upload daemon beyond MinIO/S3.

**Decision:** A (S3 Multipart Upload with Presigned URLs)

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

---

## TD-03: Object Storage Client & Key/Bucket Organization (S3/MinIO)

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Object storage is fixed by the project architecture to S3-compatible storage (MinIO locally in Docker Compose, AWS S3 in production). What remains to be decided is the Node.js client library, bucket/key layout for videos and thumbnails, and how internal Docker endpoints (`http://minio:9000`) vs. client-reachable endpoints are handled for presigned URLs.

**Options:**

### Option A: Official AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`) with Single Bucket + Structured Prefixes
- Uses AWS SDK v3 configured with `forcePathStyle: true` (required for MinIO) and a single bucket (`streamtube`) organized by prefixes: `videos/{videoId}/original.{ext}` and `thumbnails/{videoId}/thumb.jpg`. Separates `S3_ENDPOINT` (internal Docker URL, e.g., `http://minio:9000`, used by API/worker) from `S3_PUBLIC_ENDPOINT` (used when generating presigned URLs for external clients). Bucket initialization is ensured on startup/init container (`mc`).
- **Pros:** Official AWS SDK with first-class S3 compatibility (zero vendor lock-in when deploying to AWS S3); modular v3 tree-shaking; native support for Multipart Upload, `GetObject` with `Range`, and presigned URLs; single bucket simplifies IAM/CORS/lifecycle policies.
- **Cons:** Requires configuring two S3Client instances (or endpoint override) when `S3_PUBLIC_ENDPOINT` differs from `S3_ENDPOINT`, because AWS Signature v4 signs the `Host` header.

### Option B: MinIO Official JS SDK (`minio`) with Separate Buckets
- Uses the `minio` npm package with two buckets: `streamtube-videos` and `streamtube-thumbnails`.
- **Pros:** Simple MinIO-oriented API; clear bucket-level separation between public thumbnails and raw videos.
- **Cons:** Less idiomatic when targeting AWS S3 in production (misses AWS-specific features like IAM role credential chains out of the box); `minio` SDK has weaker multipart-presign ergonomics than `@aws-sdk/s3-request-presigner`; managing two buckets doubles CORS/init boilerplate.

### Option C: AWS SDK v3 (`@aws-sdk/client-s3`) with Separate Buckets (`videos`, `thumbnails`)
- Same AWS SDK v3 stack as Option A, but splits videos and thumbnails into two distinct buckets.
- **Pros:** Allows independent bucket-level ACLs (e.g., public-read thumbnails bucket, private videos bucket) and lifecycle rules.
- **Cons:** Doubles bucket provisioning, CORS setup, and environment variables (`S3_VIDEOS_BUCKET`, `S3_THUMBNAILS_BUCKET`) with minimal benefit when access is mediated via API/prefixes.

**Recommendation:** **Option A (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`, single bucket with structured prefixes)** — Standard AWS SDK v3 guarantees seamless parity between local MinIO (`forcePathStyle: true`) and production AWS S3, while structured prefixes (`videos/{videoId}/...`, `thumbnails/{videoId}/...`) keep provisioning and config minimal.

**Decision:** A (`@aws-sdk/client-s3` + single bucket with prefixes)

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

---

## TD-04: Video Worker Architecture & FFmpeg Integration

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** After an upload completes, a background worker must download/read the video from S3/MinIO, extract duration and technical metadata (codec, resolution, bitrate, fps, file size) via `ffprobe`, generate a JPEG thumbnail from a video frame via `ffmpeg`, upload the thumbnail to S3/MinIO, and update the video record in PostgreSQL. We must decide both the worker runtime topology and how Node.js invokes FFmpeg/ffprobe.

**Options:**

### Option A: Dedicated Docker Container (`video-worker`) Sharing the NestJS Codebase + Native `child_process.execFile`
- A separate Compose service (`video-worker`) built from a dedicated Dockerfile (`Dockerfile.worker`) that installs the `ffmpeg` Debian package (includes `ffprobe`). Runs a standalone NestJS application context (`src/worker.ts` via `NestFactory.createApplicationContext(WorkerModule)`) that consumes the queue without opening an HTTP server. Invokes `ffprobe` (`-v quiet -print_format json -show_format -show_streams`) and `ffmpeg` (`-ss ... -vframes 1`) directly via Node's built-in `child_process.execFile` with explicit timeouts and temp-file cleanup.
- **Pros:** Isolates CPU/memory-heavy FFmpeg work in its own container (matches the C4 architecture diagram); reuses TypeORM entities, config, and `StorageService` with zero code duplication; avoids `fluent-ffmpeg` (which was officially archived/deprecated on GitHub/npm); `execFile` avoids shell injection (`shell: false`).
- **Cons:** Requires a second container build/command in `compose.yaml` (`Dockerfile.worker`) and careful temp-file cleanup in `/tmp` for large files (or streaming/presigned input to `ffprobe`/`ffmpeg`).

### Option B: In-Process Worker Inside `nestjs-api` Container
- Installs `ffmpeg` in `Dockerfile.dev` and runs the queue processor inside the same NestJS HTTP process.
- **Pros:** Single container to build and manage; minimal Docker Compose changes.
- **Cons:** Violates the C4 architecture diagram (`Container(worker, "Video Worker", "FFmpeg")`) and acceptance criteria (requires a real separate worker service in Compose); FFmpeg CPU/memory spikes degrade HTTP API latency and stability.

### Option C: Separate Standalone Repository/Service Using `fluent-ffmpeg`
- Builds a completely separate Node.js project in a new directory (e.g., `video-worker/`) using the `fluent-ffmpeg` wrapper library and raw `pg` queries.
- **Pros:** Full codebase decoupling from NestJS.
- **Cons:** `fluent-ffmpeg` is officially archived and deprecated; duplicates DB schema/entity types, S3 client config, and env validation; increases maintenance overhead in a monorepo.

**Recommendation:** **Option A (Dedicated `video-worker` container sharing NestJS codebase + native `child_process.execFile`)** — Matches the C4 architecture, isolates FFmpeg resources in its own Compose service, reuses existing TypeORM/Config/Storage modules cleanly, and avoids the deprecated `fluent-ffmpeg` wrapper in favor of zero-dependency `child_process.execFile`.

**Decision:** A (Dedicated `video-worker` container + native `child_process.execFile`)

**Libraries:** — (Node built-in `node:child_process` + system `ffmpeg`/`ffprobe` binaries in `Dockerfile.worker`)

---

## TD-05: Unique Video URL Identifier Strategy

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video needs a short, unique, URL-safe identifier that never collides with another video (e.g., `/videos/{slug}/stream`, `/videos/{slug}`). The identifier is part of the public URL contract consumed by clients and future frontend phases.

**Options:**

### Option A: 11-Character Cryptographically Random URL-Safe Slug (`crypto.randomBytes`) + DB `UNIQUE` Constraint
- Generates an 11-character base64url string (`[A-Za-z0-9_-]`, matching YouTube's ID format, ~66 bits of entropy) using Node's built-in `crypto.randomBytes(9).toString('base64url').slice(0, 11)`. Stored in a `UNIQUE` indexed `slug` column (`varchar(16)`) alongside the UUID primary key `id`. On the vanishingly rare unique constraint violation, retries generation up to a bounded number of attempts (matching the existing `ChannelsService` collision-retry pattern).
- **Pros:** Short, human-friendly URLs (YouTube-style); zero external dependencies (avoids `nanoid` v5 ESM-only friction in CommonJS/NestJS builds); cryptographically unpredictable (no sequential enumeration); uniqueness enforced at the database level.
- **Cons:** Requires a secondary `slug` column in addition to the internal UUID `id` (minimal overhead, clean separation between internal FK and public URL).

### Option B: UUID v4 Directly in the URL
- Exposes the video's primary key (`uuid`, 36 characters) directly as the URL identifier.
- **Pros:** Zero extra column or generation logic; universally unique.
- **Cons:** Long, verbose URLs (36 chars with hyphens); violates the project plan's explicit note ("cada vídeo precisa de uma URL curta e única que nunca conflite com outro vídeo").

### Option C: Sqids / Hashids Encoding of an Auto-Increment Integer ID
- Uses an auto-increment `BIGSERIAL` column and encodes it to a short alphanumeric string via `sqids`.
- **Pros:** Guaranteed zero collisions without retry; very short IDs.
- **Cons:** Breaks the project's established UUID primary-key convention (`User`, `Channel`, `RefreshToken`, `VerificationToken` all use UUID PKs); adds an extra library and requires keeping an extra sequence column; reversible if the alphabet is known.

**Recommendation:** **Option A (11-character cryptographically random base64url slug via Node `crypto` + `UNIQUE` constraint)** — Produces short YouTube-style URLs, requires zero external dependencies (avoiding ESM/CJS conflicts), preserves UUID primary keys consistent with Phases 01–02, and guarantees conflict-free uniqueness via DB constraint + retry.

**Decision:** A (11-char random base64url slug via `crypto` + `UNIQUE`)

**Libraries:** — (Node built-in `node:crypto`)

---

## TD-06: Video Streaming and Download Delivery Strategy

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Users (including anonymous viewers for ready videos) must be able to stream a video progressively without downloading the entire file first, and also download the video file. The strategy must work reliably inside Docker/E2E tests and scale cleanly for large files without buffering the video into API memory.

**Options:**

### Option A: API-Streamed HTTP Range (`206 Partial Content`) + Dedicated Download Stream Endpoint
- `GET /videos/:slug/stream` reads the HTTP `Range: bytes=start-end` header, validates that the video is `ready`, fetches only the requested byte range from S3/MinIO via `GetObjectCommand({ Range })`, and pipes the `Readable` stream directly to the Express response with `206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`, and `Content-Type`. Without a `Range` header, streams a bounded initial chunk or full stream (`200 OK` with `Accept-Ranges: bytes`). `GET /videos/:slug/download` streams the object with `Content-Disposition: attachment; filename="..."` and `Content-Length`. Both endpoints are `@Public()` for `ready` videos.
- **Pros:** Zero full-file buffering in memory (Node streams pipe directly from MinIO/S3); works seamlessly in browsers (`<video>` seeking/scrubbing), `curl`, and Supertest E2E tests without exposing internal MinIO hostnames; enforces domain rules (blocks streaming `draft`/`processing`/`failed` videos) and enables future Phase 05 view counting and `unlisted` visibility checks.
- **Cons:** Video egress bandwidth passes through the API server (acceptable for MVP/course scope; can later be fronted by CDN or switched to signed redirects when needed).

### Option B: Presigned S3/MinIO URL Redirect (`302 Found`) or JSON Payload
- `GET /videos/:slug/stream` returns a short-lived presigned `GetObject` URL (or `302` redirect to MinIO/S3), relying on MinIO/S3 to handle HTTP `Range` requests directly; `GET /videos/:slug/download` generates a presigned URL with `ResponseContentDisposition: attachment`.
- **Pros:** Offloads all egress bandwidth directly to Object Storage/CDN (matches the C4 diagram arrow `frontend -> storage`).
- **Cons:** Introduces Docker host-networking friction in local dev/E2E tests (`minio:9000` is unreachable from host browsers, while `localhost:9000` is unreachable from inside the `nestjs-api` test container); cannot inspect or meter actual byte delivery in the API.

### Option C: HLS Adaptive Transcoding (`.m3u8` Playlist + `.ts` Segments via FFmpeg)
- The worker transcodes every uploaded video into multiple HLS resolutions/bitrates and uploads `.m3u8` + `.ts` chunks to S3/MinIO.
- **Pros:** Adaptive bitrate streaming (ABR) like production YouTube.
- **Cons:** Massive CPU/time overhead for 10GB files (hours of transcoding in a local Docker container); requires an HLS player (`hls.js`) on the frontend; significantly exceeds Phase 03 scope (project plan specifies metadata extraction + thumbnail generation, not full transcoding).

**Recommendation:** **Option A (API-streamed HTTP Range `206 Partial Content` + Download Stream)** — Delivers true progressive streaming (`206 Partial Content` with byte-range seeking) and `Content-Disposition: attachment` download without buffering files in memory, enforces video readiness/status rules cleanly, and works reliably in both browsers and Docker E2E tests (while keeping a clean path to CDN/presigned redirects in production).

**Decision:** A (API-streamed HTTP Range `206` + Download Stream)

**Libraries:** `@aws-sdk/client-s3@^3.x`

---

## TD-07: Video Status Lifecycle and Processing Failure Handling

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** A video transitions through multiple asynchronous stages from upload initiation to playback availability. Both the backend state machine (API + worker) and future clients need a clear, deterministic status lifecycle and failure/retry policy.

**Options:**

### Option A: 4-State Lifecycle (`draft` → `processing` → `ready` | `failed`) with Bounded Retries & Error Persistence
- Video is created as `draft` when multipart upload is initiated. Completing the upload transitions status to `processing` and enqueues the processing job. The worker processes the video idempotently: on success, saves `duration`, `metadata` (JSONB), `thumbnailKey`, and sets status to `ready`; on transient failure, BullMQ retries up to 3 times with exponential backoff; on permanent/exhausted failure, sets status to `failed` and stores `processingError` (text). Aborting a `draft` upload marks or cleans up the S3 multipart upload and removes/fails the draft.
- **Pros:** Matches the project specification verbatim (`rascunho → processando → pronto/erro`); prevents premature playback while processing; gives clear observability into why a video failed; idempotent transitions protect against duplicate job delivery.
- **Cons:** Abandoned uploads left in `draft` (if the client never calls `complete` or `abort`) remain in the DB until cleaned up (can be addressed via S3 lifecycle rule / future cleanup job).

### Option B: 3-State Lifecycle (`draft` → `ready` | `failed`)
- Keeps the video in `draft` while processing runs, flipping directly to `ready` or `failed` when the worker finishes.
- **Pros:** One fewer enum value.
- **Cons:** Cannot distinguish an in-progress upload from a completed upload currently being processed by the worker; prevents idempotency guards against duplicate `complete` calls.

### Option C: 5-State Lifecycle (`uploading` → `draft` → `processing` → `ready` | `failed`)
- Introduces a separate `uploading` state before `draft`, reserving `draft` exclusively for processed-but-unpublished videos (Phase 04).
- **Pros:** Separates upload-in-progress from editorial draft.
- **Cons:** Diverges from Phase 03's explicit requirement ("Pré-cadastro automático do vídeo como rascunho ao iniciar o upload"); Phase 04's editorial publication (`visibility` / `publishedAt`) is better modeled as a separate column rather than overloading processing status.

**Recommendation:** **Option A (4-state lifecycle: `draft` → `processing` → `ready` | `failed` with 3 retries and `processingError` persistence)** — Aligns directly with Phase 03 requirements, keeps processing state orthogonal to future Phase 04 visibility/publication fields, and handles worker failures deterministically.

**Decision:** A (`draft` → `processing` → `ready` | `failed`, 3 retries)

**Libraries:** —

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|----------------|--------|
| TD-01 | Backend | Message Queue Technology | Option A (BullMQ + Redis) | A (BullMQ + Redis) |
| TD-02 | Cross-layer | Large Video Upload Strategy (up to 10GB) | Option A (S3 Multipart Upload with Presigned URLs) | A (S3 Multipart Upload with Presigned URLs) |
| TD-03 | Backend | Object Storage Client & Key/Bucket Organization (S3/MinIO) | Option A (`@aws-sdk/client-s3` + single bucket with prefixes) | A (`@aws-sdk/client-s3` + single bucket with prefixes) |
| TD-04 | Backend | Video Worker Architecture & FFmpeg Integration | Option A (Dedicated `video-worker` container + `child_process.execFile`) | A (Dedicated `video-worker` container + `child_process.execFile`) |
| TD-05 | Cross-layer | Unique Video URL Identifier Strategy | Option A (11-char random base64url slug via `crypto` + `UNIQUE`) | A (11-char random base64url slug via `crypto` + `UNIQUE`) |
| TD-06 | Cross-layer | Video Streaming and Download Delivery Strategy | Option A (API-streamed HTTP Range `206` + Download Stream) | A (API-streamed HTTP Range `206` + Download Stream) |
| TD-07 | Cross-layer | Video Status Lifecycle and Processing Failure Handling | Option A (`draft` → `processing` → `ready` \| `failed`, 3 retries) | A (`draft` → `processing` → `ready` \| `failed`, 3 retries) |
