---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-25T14:33:22-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-25T15:30:55-03:00"
  docs/phases/phase-03-videos/context.md: "2026-12-25T15:31:00-03:00"
  docs/phases/phase-03-videos/validation.md: "2026-12-25T15:31:00-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-25T15:30:55-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the complete backend video upload, asynchronous processing, streaming, and download pipeline — adding S3-compatible object storage (MinIO), Redis/BullMQ job queuing, a dedicated FFmpeg/ffprobe worker container, S3 multipart presigned uploads supporting files up to 10GB without blocking the API, unique 11-character URL slugs, HTTP `206 Partial Content` range streaming, and video downloads.

---

## Step Implementations

### SI-03.1 — Dependencies, Storage & Queue Config Namespaces, and Docker Compose Infrastructure

**Description:** Install Phase 03 production dependencies (`@nestjs/bullmq`, `bullmq`, `ioredis`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`), create `storage` and `queue` config namespaces following Phase 01's `registerAs` + Joi validation conventions, create `Dockerfile.worker` with FFmpeg, and add `minio`, `minio-init`, `redis`, and `video-worker` services to `nestjs-project/compose.yaml`.

**Technical actions:**

- Install production dependencies in `nestjs-project/` (inside container): `@nestjs/bullmq`, `bullmq`, `ioredis`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `S3_ENDPOINT` (`http://minio:9000`), `S3_PUBLIC_ENDPOINT` (defaults to `S3_ENDPOINT`), `S3_REGION` (`us-east-1`), `S3_BUCKET` (`streamtube`), `S3_ACCESS_KEY` (`minioadmin`), `S3_SECRET_KEY` (`minioadmin`), `S3_FORCE_PATH_STYLE` (`true`), `S3_PRESIGNED_EXPIRATION_SECONDS` (`3600`), `UPLOAD_MAX_SIZE_BYTES` (`10737418240` = 10 GiB), `UPLOAD_PART_SIZE_BYTES` (`10485760` = 10 MiB)
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST` (`redis`), `REDIS_PORT` (`6379`)
- Update `src/config/env.validation.ts`, `src/app.module.ts`, `nestjs-project/.env.example`, and `nestjs-project/.env` with all new environment variables (using Compose service names `minio` and `redis`, never `localhost`)
- Create `nestjs-project/Dockerfile.worker` based on `node:25.6.0-slim` installing `ffmpeg` (includes `ffprobe`), `procps`, `curl`
- Update `nestjs-project/compose.yaml` to add:
  - `minio` (`minio/minio`, ports `9000:9000` and `9001:9001`, healthcheck)
  - `minio-init` (`minio/mc`, creates bucket `streamtube` idempotently)
  - `redis` (`redis:7-alpine`, port `6379:6379`, `--appendonly yes`, healthcheck `redis-cli ping`)
  - `video-worker` (builds `Dockerfile.worker`, depends on healthy `db`, `redis`, `minio`, runs worker process)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/env.validation.integration-spec.ts` | Integration | Validates new storage and queue env vars and defaults |

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d` starts `db`, `mailpit`, `minio`, `redis`, `nestjs-api`, and `video-worker` cleanly, with `minio` and `redis` healthy
- `minio-init` provisions the `streamtube` bucket automatically
- `ffmpeg -version` and `ffprobe -version` succeed inside `video-worker`
- `nestjs-api` boots without config validation errors

---

### SI-03.2 — StorageModule (S3/MinIO Client, Multipart Upload & Streaming Primitives)

**Description:** Create an isolated `StorageModule` and `StorageService` encapsulating `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` with dual-client support (`internalClient` for Docker network operations and `presignClient` for `S3_PUBLIC_ENDPOINT` SigV4 signing).

**Technical actions:**

- Create `src/storage/storage.service.ts` providing:
  - `ensureBucketExists(): Promise<void>`
  - `createMultipartUpload(key: string, contentType: string): Promise<{ uploadId: string }>`
  - `getPresignedPartUrl(key: string, uploadId: string, partNumber: number): Promise<string>`
  - `completeMultipartUpload(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void>`
  - `abortMultipartUpload(key: string, uploadId: string): Promise<void>`
  - `headObject(key: string): Promise<{ contentLength: number; contentType?: string; etag?: string }>`
  - `getObjectStream(key: string, range?: string): Promise<{ stream: Readable; contentLength?: number; contentRange?: string; contentType?: string }>`
  - `putObject(key: string, body: Buffer | Readable, contentType: string): Promise<void>`
  - `downloadToFile(key: string, destinationPath: string): Promise<void>`
  - `deleteObject(key: string): Promise<void>`
- Create `src/storage/storage.module.ts` exporting `StorageService`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.spec.ts` | Unit | Correct AWS SDK commands, sorted multipart parts, `forcePathStyle`, presign URL delegation |
| `src/storage/storage.service.integration-spec.ts` | Integration | Real MinIO bucket check, multipart create → presigned PUT → complete, Range `GetObject`, `PutObject`, `DeleteObject` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Real multipart upload (initiate → HTTP `PUT` to presigned URL → complete → `HeadObject` + ranged `GetObject`) succeeds against the Compose `minio` service
- No S3 SDK imports leak into controllers or domain services outside `StorageModule`

---

### SI-03.3 — Video Entity, Status Enum, Slug Generator & Database Migration

**Description:** Create the `Video` TypeORM entity linked to `Channel`, the 11-character base64url unique slug generator, and the versioned migration creating `videos_status_enum` and the `videos` table.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')` matching the Data Model specification (`id`, `slug`, `title`, `status`, `channel_id`, `storage_key`, `thumbnail_key`, `upload_id`, `mime_type`, `file_size`, `duration`, `metadata` JSONB, `processing_error`, `created_at`, `updated_at`)
- Create `src/videos/slug.util.ts` — `generateVideoSlug(): string` producing an 11-char URL-safe base64url string (`[A-Za-z0-9_-]{11}`) via `node:crypto`
- Create versioned migration `src/database/migrations/<timestamp>-CreateVideos.ts` with `up()` and `down()` (including `DROP TYPE "public"."videos_status_enum"`)
- Register `Video` in `src/database/data-source.ts` and update `src/database/migrations.integration-spec.ts` to also test `CreateVideos` and drop existing enum types in `beforeAll`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/slug.util.spec.ts` | Unit | Length 11, URL-safe base64url alphabet, uniqueness across 1,000 samples |
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Default `draft` status, unique `slug` constraint, `channel_id` FK constraint, JSONB `metadata` persistence, `bigint` `file_size` up to 10GB |
| `src/database/migrations.integration-spec.ts` | Integration | Full migration apply/revert including `videos` table and enum |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates `videos` table with all columns, FK to `channels`, and indexes
- Inserting a `Video` with `fileSize = 10737418240` (10 GiB) succeeds without integer overflow
- Duplicate `slug` raises a PostgreSQL unique constraint violation

---

### SI-03.4 — Video Domain Exceptions & Upload DTOs

**Description:** Define Phase 03 domain exceptions extending `DomainException` (reusing the global `DomainExceptionFilter`) and request/response DTOs with `class-validator` and Swagger `@ApiProperty` decorators.

**Technical actions:**

- Create `src/videos/exceptions/video.exceptions.ts` extending `DomainException`: `VideoNotFoundException` (404), `VideoAccessDeniedException` (403), `VideoInvalidStateException` (409), `VideoNotReadyException` (409), `InvalidFileTypeException` (400), `FileTooLargeException` (400), `InvalidRangeException` (416)
- Create DTOs under `src/videos/dto/`:
  - `initiate-upload.dto.ts` (`title`, `fileName`, `mimeType`, `fileSize`)
  - `presign-parts.dto.ts` (`partNumbers: number[]`)
  - `complete-upload.dto.ts` (`parts: { partNumber: number; etag: string }[]`)
  - `video-response.dto.ts` (serialized video representation)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/exceptions/video.exceptions.spec.ts` | Unit | Each exception sets the exact `errorCode`, `httpStatus`, and message from Error Catalog |

**Dependencies:** SI-03.3

**Acceptance criteria:**

- All video domain errors serialize through `DomainExceptionFilter` into `{ statusCode, error, message }`
- DTO validation rejects missing/invalid fields, negative/zero `fileSize`, and empty `parts` arrays with `400 VALIDATION_ERROR`

---

### SI-03.5 — Queue Producer & Video Upload Lifecycle (Initiate, Presign Parts, Complete, Abort, Get)

**Description:** Wire `BullModule` (Redis) in `AppModule` and `VideosModule`, and implement the authenticated multipart upload workflow with automatic `draft` pre-registration, on-demand part presigning (for 10GB files), completion + BullMQ job enqueueing, abort cleanup, and public video metadata lookup by `slug`.

**Technical actions:**

- Create `src/videos/videos.constants.ts` (`VIDEO_PROCESSING_QUEUE = 'video-processing'`, `VIDEO_PROCESSING_JOB = 'process-video'`, allowed video MIME types, max slug retries) and `src/videos/videos.types.ts` (`VideoProcessingJobData`)
- Register `BullModule.forRootAsync(...)` in `AppModule` using `queueConfig`
- Export `ChannelsService` (with `findByUserId(userId: string)`) from `ChannelsModule` so `VideosService` resolves the authenticated user's channel cleanly without duplicating `Channel` repository queries
- Implement `VideosService` upload and lookup methods:
  - `initiateUpload(userId, dto)` — validates MIME type & `fileSize <= maxUploadSizeBytes`, resolves user's channel, generates unique 11-char `slug` (pre-check + retry), creates `Video` (`status = 'draft'`), initiates S3 multipart upload, persists `uploadId` and `storageKey`, returns `{ videoId, slug, status, uploadId, storageKey, partSize, totalParts, presignedUrls }` (first batch of up to 10 parts pre-signed immediately)
  - `presignParts(userId, videoId, dto)` — verifies ownership & `draft` status, validates `1 <= partNumber <= 10000`, returns presigned URLs for requested part numbers
  - `completeUpload(userId, videoId, dto)` — verifies ownership & `draft` status, completes S3 multipart upload, verifies object via `headObject`, updates `status = 'processing'`, `uploadId = null`, `fileSize = actualSize`, and enqueues `process-video` job to BullMQ with 3 retries & exponential backoff
  - `abortUpload(userId, videoId)` — verifies ownership & `draft` status, aborts S3 multipart upload, removes `draft` video record
  - `findBySlug(slug)` — returns video metadata + computed `streamUrl`, `downloadUrl`, `thumbnailUrl`
- Create `VideosController` and `VideosModule`, register `VideosModule` in `AppModule`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Initiate/presign/complete/abort state transitions, 10GB limit, MIME validation, ownership checks, slug collision retry, BullMQ job enqueue |
| `src/videos/videos.service.integration-spec.ts` | Integration | Real DB + real MinIO + real Redis/BullMQ: initiate → direct PUT → complete → job present in Redis queue & video in `processing` |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**

- `POST /videos/uploads/initiate` creates a `draft` row in `videos` with a unique 11-char `slug` and returns a valid MinIO presigned part URL
- `fileSize` up to `10737418240` (10 GiB) is accepted; `fileSize > 10737418240` is rejected with `400 FILE_TOO_LARGE`
- `POST /videos/:id/uploads/complete` transitions `draft → processing` and enqueues a job in Redis
- Another user attempting `presign-parts`, `complete`, or `abort` receives `403 VIDEO_ACCESS_DENIED`

---

### SI-03.6 — FFmpeg Media Processor Service (Metadata Extraction & Thumbnail Generation)

**Description:** Implement `MediaProcessorService` invoking system `ffprobe` and `ffmpeg` binaries via `node:child_process` `execFile` to extract duration and technical metadata and generate a JPEG thumbnail from a video frame.

**Technical actions:**

- Create `src/worker/media-processor.service.ts`:
  - `extractMetadata(filePath: string): Promise<ExtractedMediaMetadata>` — runs `ffprobe -v quiet -print_format json -show_format -show_streams <filePath>`, parses duration (seconds, rounded/float), width, height, videoCodec, audioCodec, bitrate, fps, formatName, fileSize
  - `generateThumbnail(filePath: string, outputPath: string, durationSeconds: number): Promise<void>` — runs `ffmpeg -y -ss <seek> -i <filePath> -frames:v 1 -vf scale=640:-2 -q:v 2 <outputPath>`, with safe seek calculation (`duration > 1 ? Math.min(Math.floor(duration * 0.1), 5) : 0`) and fallback to `-ss 0` if output is empty

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker/media-processor.service.spec.ts` | Unit | Parses `ffprobe` JSON into normalized metadata; calculates seek timestamp; throws on non-zero exit |
| `src/worker/media-processor.service.integration-spec.ts` | Integration | Runs real `ffprobe`/`ffmpeg` on a generated synthetic MP4 inside `video-worker` container; verifies duration, dimensions, codec, and valid JPEG magic bytes (`FF D8 FF`) |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Extracts accurate duration, width, height, video codec, bitrate, and format from a real MP4 file
- Generates a non-empty valid JPEG thumbnail file from a frame of the video
- Rejects corrupted/non-video files with a descriptive error

---

### SI-03.7 — Video Processing Worker (`WorkerModule`, `VideoProcessingProcessor`, `src/worker.ts`)

**Description:** Create the dedicated NestJS standalone worker application (`src/worker.ts` + `WorkerModule` + `VideoProcessingProcessor`) that consumes `process-video` jobs from BullMQ, downloads the video from MinIO, runs `MediaProcessorService`, uploads the thumbnail, and updates PostgreSQL (`processing → ready` or `failed`).

**Technical actions:**

- Create `src/worker/video-processing.processor.ts` (`@Processor(VIDEO_PROCESSING_QUEUE)` extending `WorkerHost`):
  - `process(job)` — fetches `Video` by `videoId` (idempotent skip if already `ready` or not found); downloads object to `/tmp/streamtube-${videoId}`; runs `extractMetadata` + `generateThumbnail`; uploads thumbnail to `thumbnails/${videoId}/thumb.jpg`; updates `Video` (`duration`, `metadata`, `thumbnailKey`, `status = VideoStatus.READY`, `processingError = null`); cleans up temp files in `finally`
  - `@OnWorkerEvent('failed') onFailed(job, error)` — when `job.attemptsMade >= (job.opts.attempts ?? 1)`, updates `Video` (`status = VideoStatus.FAILED`, `processingError = error.message`)
- Create `src/worker/worker.module.ts` importing `ConfigModule`, `TypeOrmModule`, `BullModule`, `StorageModule`, `TypeOrmModule.forFeature([Video])` and providing `MediaProcessorService` and `VideoProcessingProcessor`
- Create `src/worker.ts` bootstrapping `NestFactory.createApplicationContext(WorkerModule)` with graceful shutdown hooks (`SIGINT`/`SIGTERM`)
- Add npm scripts `"start:worker"` and `"start:worker:dev"` in `package.json` and wire `video-worker` command in `compose.yaml`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker/video-processing.processor.spec.ts` | Unit | Happy path (`processing → ready`), idempotent skip when already `ready`, final failure (`processing → failed` + `processingError`), temp file cleanup |
| `src/worker/video-processing.processor.integration-spec.ts` | Integration | End-to-end processor execution against real PostgreSQL, MinIO, and FFmpeg (valid MP4 → `ready` + thumbnail in MinIO; corrupted file → `failed` + `processingError`) |

**Dependencies:** SI-03.2, SI-03.3, SI-03.5, SI-03.6

**Acceptance criteria:**

- `video-worker` container starts automatically with `docker compose up -d` and connects to `redis`, `db`, and `minio`
- Processing a real uploaded video populates `duration`, `metadata`, `thumbnail_key` (persisted in MinIO), and sets `status = 'ready'`
- Processing a corrupted file after retries sets `status = 'failed'` and records `processing_error`

---

### SI-03.8 — Video Streaming (`206 Partial Content`), Download & Thumbnail Endpoints

**Description:** Implement byte-range parsing and public streaming (`GET /videos/:slug/stream`), download (`GET /videos/:slug/download`), and thumbnail (`GET /videos/:slug/thumbnail`) endpoints piping directly from S3/MinIO without buffering files in memory.

**Technical actions:**

- Create `src/videos/range.util.ts` — `parseByteRange(rangeHeader: string, totalSize: number): { start: number; end: number }` supporting `bytes=start-end`, `bytes=start-` (clamped to a default chunk size e.g. 2 MiB or EOF), and `bytes=-suffix`; throws `InvalidRangeException` (416) on unsatisfiable/malformed ranges
- Add public methods to `VideosService` and `@Public()` routes to `VideosController`:
  - `GET /videos/:slug/stream` — validates video exists & `status === 'ready'`; handles `Range` header returning `206 Partial Content` with `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`, `Content-Type`; without `Range` returns `200 OK` with `Accept-Ranges: bytes`; pipes S3 `Readable` stream to `res` and destroys stream on `req.on('close')`
  - `GET /videos/:slug/download` — validates video exists & `status === 'ready'`; returns `200 OK` with `Content-Disposition: attachment; filename="..."`, `Content-Type`, `Content-Length`; pipes S3 `Readable` stream to `res`
  - `GET /videos/:slug/thumbnail` — validates video exists, `status === 'ready'`, and `thumbnailKey` exists; pipes JPEG stream with `Content-Type: image/jpeg` and `Cache-Control: public, max-age=3600`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/range.util.spec.ts` | Unit | Valid ranges (`bytes=0-1023`, `bytes=100-`, `bytes=-500`), clamping, invalid/out-of-bounds ranges throw `InvalidRangeException` (416) |
| `src/videos/videos.controller.spec.ts` | Unit | Stream 206/200 headers, download `Content-Disposition`, thumbnail `image/jpeg`, stream cleanup on close |

**Dependencies:** SI-03.2, SI-03.4, SI-03.5

**Acceptance criteria:**

- `GET /videos/:slug/stream` with `Range: bytes=0-1023` returns `206 Partial Content`, `Content-Range: bytes 0-1023/<total>`, `Accept-Ranges: bytes`, and exactly 1024 bytes
- `GET /videos/:slug/stream` on a `draft`/`processing`/`failed` video returns `409 VIDEO_NOT_READY`
- `GET /videos/:slug/download` returns `200 OK` with `Content-Disposition: attachment` and exact file bytes
- `GET /videos/:slug/thumbnail` returns `200 OK` with `Content-Type: image/jpeg`

---

### SI-03.9 — Full End-to-End Video Lifecycle Suite (`test/videos.e2e-spec.ts`)

**Description:** Create comprehensive E2E tests verifying the full HTTP + MinIO + Redis/BullMQ + PostgreSQL + Worker flow end to end via `supertest`.

**Technical actions:**

- Create `nestjs-project/test/videos.e2e-spec.ts` exercising:
  - Auth guard enforcement (`401` without JWT on upload endpoints; `@Public()` access on `GET /videos/:slug`, `/stream`, `/download`, `/thumbnail`)
  - Full happy path: `initiate` (`draft` + unique 11-char `slug`) → direct HTTP `PUT` to MinIO presigned URL → `complete` (`processing` + BullMQ job) → worker processes video → DB reaches `ready` with `duration`, `metadata`, and `thumbnailKey` → `GET /videos/:slug` → `GET /videos/:slug/stream` (`206 Partial Content` + `416` on invalid range) → `GET /videos/:slug/download` (`Content-Disposition: attachment`) → `GET /videos/:slug/thumbnail` (`image/jpeg`)
  - Validation & authorization edge cases: `fileSize > 10GB` (`400 FILE_TOO_LARGE`), invalid MIME (`400 INVALID_FILE_TYPE`), cross-user ownership denial (`403 VIDEO_ACCESS_DENIED`), `abort` upload (`204` + draft removed), streaming a `draft` video (`409 VIDEO_NOT_READY`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/videos.e2e-spec.ts` | E2E | Full Phase 03 contract end-to-end against real Postgres, MinIO, Redis, and Worker |

**Dependencies:** SI-03.5, SI-03.7, SI-03.8

**Acceptance criteria:**

- `docker compose exec nestjs-api npm run test:e2e` passes completely (both `auth.e2e-spec.ts` and `videos.e2e-spec.ts`)

---

### SI-03.10 — Documentation, Progress Tracking, and Definition of Done Verification

**Description:** Update AI documentation (`CLAUDE.md`, `GEMINI.md`, `nestjs-project/CLAUDE.md`, `nestjs-project/GEMINI.md`) to reflect the exact implemented Phase 03 architecture, finalize `progress.md`, and pass the full Definition of Done.

**Technical actions:**

- Update root `CLAUDE.md` and `GEMINI.md` (Architecture containers: Redis/BullMQ queue, MinIO object storage, `video-worker`, `videos/` module)
- Update `nestjs-project/CLAUDE.md` and `nestjs-project/GEMINI.md` (Compose services, health checks, worker commands, video endpoints)
- Finalize `docs/phases/phase-03-videos/progress.md`
- Run full Definition of Done inside container: `npm test -- --runInBand`, `npm run test:e2e`, `npx tsc --noEmit`, `npm run lint`, `npm run build`

**Dependencies:** SI-03.9

**Acceptance criteria:**

- All Definition of Done checks exit with code 0
- `CLAUDE.md` / `GEMINI.md` accurately reflect every module, endpoint, and Compose service in code

---

## Technical Specifications

### Data Model

#### Table: `videos` (`Video` entity)

Enum: `videos_status_enum` = `'draft' | 'processing' | 'ready' | 'failed'`

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | `uuid` | PK, `DEFAULT uuid_generate_v4()` | Internal primary key |
| `slug` | `varchar(16)` | `NOT NULL`, `UNIQUE` | 11-char cryptographically random base64url unique URL ID |
| `title` | `varchar(255)` | `NOT NULL` | Initial title (from request or filename stem) |
| `status` | `videos_status_enum` | `NOT NULL`, `DEFAULT 'draft'` | Lifecycle: `draft` → `processing` → `ready` \| `failed` |
| `channel_id` | `uuid` | `NOT NULL`, FK → `channels(id)` | Owner channel (`@ManyToOne(() => Channel)`) |
| `storage_key` | `varchar(512)` | `NOT NULL` | Object storage key (`videos/{videoId}/original.{ext}`) |
| `thumbnail_key` | `varchar(512)` | `NULL` | Object storage key (`thumbnails/{videoId}/thumb.jpg`), set by worker |
| `upload_id` | `varchar(512)` | `NULL` | Active S3/MinIO multipart UploadId while in `draft`, cleared on complete/abort |
| `mime_type` | `varchar(100)` | `NOT NULL` | Validated video MIME type (e.g., `video/mp4`) |
| `file_size` | `bigint` | `NOT NULL` | Size in bytes (supports up to 10 GiB = `10737418240`) |
| `duration` | `double precision` | `NULL` | Duration in seconds extracted by `ffprobe` |
| `metadata` | `jsonb` | `NULL` | Extracted technical metadata (`width`, `height`, `videoCodec`, `audioCodec`, `bitrate`, `fps`, `formatName`) |
| `processing_error` | `text` | `NULL` | Last error message when `status = 'failed'` |
| `created_at` | `timestamp` | `NOT NULL`, `DEFAULT now()` | Auto-managed |
| `updated_at` | `timestamp` | `NOT NULL`, `DEFAULT now()` | Auto-managed |

**Indexes:**
- `UQ_videos_slug` — unique index on `(slug)`
- `IDX_videos_channel_id` — index on `(channel_id)`
- `IDX_videos_status` — index on `(status)`

---

### API Contracts

#### `POST /videos/uploads/initiate` (SI-03.5)

**Request headers:**
- `Authorization: Bearer <access_token>`
- `Content-Type: application/json`

**Request body:**
- `title`: `string`, required, 1–255 chars
- `fileName`: `string`, required, 1–255 chars
- `mimeType`: `string`, required, allowed video MIME (`video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`, `video/x-msvideo`)
- `fileSize`: `number` (integer), required, `>= 1` and `<= 10737418240` (10 GiB)

**Response `201 Created`:**
```json
{
  "videoId": "uuid",
  "slug": "aB3_xY9-kL2",
  "status": "draft",
  "uploadId": "minio-multipart-upload-id",
  "storageKey": "videos/<videoId>/original.mp4",
  "partSize": 10485760,
  "totalParts": 1,
  "presignedUrls": [
    { "partNumber": 1, "url": "http://..." }
  ]
}
```

**Error responses:** `400 VALIDATION_ERROR`, `400 INVALID_FILE_TYPE`, `400 FILE_TOO_LARGE`, `401 Unauthorized`

---

#### `POST /videos/:id/uploads/presign-parts` (SI-03.5)

**Request headers:**
- `Authorization: Bearer <access_token>`

**Request body:**
- `partNumbers`: `number[]`, required, 1–100 unique integers each in `[1, 10000]`

**Response `200 OK`:**
```json
{
  "videoId": "uuid",
  "uploadId": "minio-multipart-upload-id",
  "presignedUrls": [
    { "partNumber": 1, "url": "http://..." }
  ]
}
```

**Error responses:** `400 VALIDATION_ERROR`, `401 Unauthorized`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_INVALID_STATE`

---

#### `POST /videos/:id/uploads/complete` (SI-03.5)

**Request headers:**
- `Authorization: Bearer <access_token>`

**Request body:**
- `parts`: `Array<{ partNumber: number; etag: string }>`, required, min 1 element

**Response `200 OK`:**
```json
{
  "id": "uuid",
  "slug": "aB3_xY9-kL2",
  "title": "My Video",
  "status": "processing",
  "channelId": "uuid",
  "mimeType": "video/mp4",
  "fileSize": 1048576,
  "duration": null,
  "metadata": null,
  "thumbnailUrl": null,
  "streamUrl": "/videos/aB3_xY9-kL2/stream",
  "downloadUrl": "/videos/aB3_xY9-kL2/download",
  "processingError": null,
  "createdAt": "2026-12-25T15:00:00.000Z",
  "updatedAt": "2026-12-25T15:00:01.000Z"
}
```

**Error responses:** `400 VALIDATION_ERROR`, `401 Unauthorized`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_INVALID_STATE`

---

#### `POST /videos/:id/uploads/abort` (SI-03.5)

**Request headers:**
- `Authorization: Bearer <access_token>`

**Response `204 No Content`**

**Error responses:** `401 Unauthorized`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_INVALID_STATE`

---

#### `GET /videos/:slug` (SI-03.5)

**Response `200 OK`:** Video metadata DTO (same shape as `complete` response; `duration`, `metadata`, and `thumbnailUrl: "/videos/<slug>/thumbnail"` populated once `status === "ready"`).

**Error responses:** `404 VIDEO_NOT_FOUND`

---

#### `GET /videos/:slug/stream` (SI-03.8)

**Request headers:**
- `Range`: optional (e.g., `bytes=0-1048575`)

**Response `206 Partial Content` (with `Range`) / `200 OK` (without `Range`):**
- Headers: `Accept-Ranges: bytes`, `Content-Type: <video.mimeType>`, `Content-Length: <chunkLen>`, `Content-Range: bytes <start>-<end>/<totalSize>` (for 206)
- Body: binary video stream piped directly from S3/MinIO

**Error responses:** `404 VIDEO_NOT_FOUND`, `409 VIDEO_NOT_READY`, `416 INVALID_RANGE`

---

#### `GET /videos/:slug/download` (SI-03.8)

**Response `200 OK`:**
- Headers: `Content-Type: <video.mimeType>`, `Content-Length: <fileSize>`, `Content-Disposition: attachment; filename="<sanitizedTitle>.<ext>"`
- Body: binary video stream piped directly from S3/MinIO

**Error responses:** `404 VIDEO_NOT_FOUND`, `409 VIDEO_NOT_READY`

---

#### `GET /videos/:slug/thumbnail` (SI-03.8)

**Response `200 OK`:**
- Headers: `Content-Type: image/jpeg`, `Cache-Control: public, max-age=3600`
- Body: JPEG stream piped from S3/MinIO

**Error responses:** `404 VIDEO_NOT_FOUND`, `409 VIDEO_NOT_READY`

---

### Authorization Matrix

| Endpoint | Public | Authenticated | Ownership Check | Notes |
|----------|--------|---------------|-----------------|-------|
| `POST /videos/uploads/initiate` | | ✓ | Resolves user's own channel | Pre-registers video as `draft` |
| `POST /videos/:id/uploads/presign-parts` | | ✓ | `video.channel.userId === req.user.sub` | Only allowed while `status === 'draft'` |
| `POST /videos/:id/uploads/complete` | | ✓ | `video.channel.userId === req.user.sub` | Only allowed while `status === 'draft'` |
| `POST /videos/:id/uploads/abort` | | ✓ | `video.channel.userId === req.user.sub` | Only allowed while `status === 'draft'` |
| `GET /videos/:slug` | ✓ | | — | `@Public()` |
| `GET /videos/:slug/stream` | ✓ | | — | `@Public()`, requires `status === 'ready'` |
| `GET /videos/:slug/download` | ✓ | | — | `@Public()`, requires `status === 'ready'` |
| `GET /videos/:slug/thumbnail` | ✓ | | — | `@Public()`, requires `status === 'ready'` and `thumbnailKey` |

---

### Error Catalog

Inherits the global `{ statusCode: number, error: string, message: string | string[] }` envelope from Phase 02 (`DomainExceptionFilter` + `ValidationExceptionFilter`).

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| `VIDEO_NOT_FOUND` | 404 | Video not found | Lookup by `:id` or `:slug` matches no row (or thumbnail missing) |
| `VIDEO_ACCESS_DENIED` | 403 | You do not have permission to modify this video | Authenticated user does not own the video's channel |
| `VIDEO_INVALID_STATE` | 409 | Video is not in a valid state for this operation | Calling `presign-parts`, `complete`, or `abort` when `status !== 'draft'` |
| `VIDEO_NOT_READY` | 409 | Video is not ready for playback or download | Calling `/stream`, `/download`, or `/thumbnail` when `status !== 'ready'` |
| `INVALID_FILE_TYPE` | 400 | Unsupported video file type | `mimeType` not in allowed video MIME list |
| `FILE_TOO_LARGE` | 400 | File size exceeds the maximum allowed limit of 10GB | `fileSize > UPLOAD_MAX_SIZE_BYTES` |
| `INVALID_RANGE` | 416 | Requested byte range is not satisfiable | Malformed or out-of-bounds `Range` header on `/stream` |

---

### Events / Messages (BullMQ Queue Contract)

| Queue Name | Job Name | Producer | Consumer | Retry Policy |
|------------|----------|----------|----------|--------------|
| `video-processing` | `process-video` | `VideosService.completeUpload` (`nestjs-api`) | `VideoProcessingProcessor` (`video-worker`) | `attempts: 3`, exponential backoff (`delay: 2000ms`), `jobId: video-${videoId}` |

**Payload schema (`VideoProcessingJobData`):**
```ts
export interface VideoProcessingJobData {
  videoId: string;
  storageKey: string;
  mimeType: string;
}
```

**State transitions triggered by consumer:**
1. On start: verify `Video` exists and is not already `ready` (idempotent guard).
2. On success: update `videos` (`duration`, `metadata`, `thumbnail_key`, `status = 'ready'`, `processing_error = null`).
3. On transient failure (`attemptsMade < attempts`): throw error so BullMQ retries with exponential backoff; video remains `processing`.
4. On final failure (`attemptsMade >= attempts`): `@OnWorkerEvent('failed')` updates `videos` (`status = 'failed'`, `processing_error = error.message`).

---

## Dependency Map

```
SI-03.1 (no deps — deps, config, Compose: MinIO + Redis + video-worker)
├── SI-03.2 (StorageModule — S3/MinIO)
├── SI-03.3 (Video entity, slug util, migration)
└── SI-03.6 (MediaProcessorService — ffprobe/ffmpeg)

SI-03.3
└── SI-03.4 (Video domain exceptions & DTOs)

SI-03.2 + SI-03.3 + SI-03.4
└── SI-03.5 (Queue producer & upload endpoints: initiate, presign-parts, complete, abort, get)
    ├── SI-03.7 (+ SI-03.6: WorkerModule, VideoProcessingProcessor, src/worker.ts)
    └── SI-03.8 (Streaming 206, Download, Thumbnail endpoints)

SI-03.5 + SI-03.7 + SI-03.8
└── SI-03.9 (Full E2E suite: test/videos.e2e-spec.ts)
    └── SI-03.10 (Docs update, progress.md, full DoD)
```

Linearized implementation order: `SI-03.1` → `SI-03.2`, `SI-03.3`, `SI-03.6` → `SI-03.4` → `SI-03.5` → `SI-03.7`, `SI-03.8` → `SI-03.9` → `SI-03.10`.

---

## Deliverables

- [ ] Object storage (`minio` + `minio-init`), message queue (`redis`), and dedicated FFmpeg worker (`video-worker`) running via `nestjs-project/compose.yaml`
- [ ] Versioned migration creating `videos` table linked to `channels` (`channel_id` FK) with `slug` unique index and `videos_status_enum`
- [ ] S3 Multipart Upload with presigned URLs supporting files up to 10GB without passing video bytes through the NestJS API
- [ ] Automatic pre-registration of video as `draft` on upload initiation
- [ ] Automatic background processing by `video-worker`: `ffprobe` duration + metadata extraction and `ffmpeg` thumbnail generation saved to MinIO
- [ ] Unique 11-character URL-safe `slug` per video with DB uniqueness constraint and collision retry
- [ ] Progressive video streaming via HTTP Range (`206 Partial Content`) and download (`Content-Disposition: attachment`)
- [ ] Complete video status lifecycle (`draft` → `processing` → `ready` | `failed`) persisted in PostgreSQL
- [ ] Unit, integration (real DB, MinIO, Redis, FFmpeg), and E2E test suites green (`npm test -- --runInBand`, `npm run test:e2e`)
- [ ] `npx tsc --noEmit`, `npm run lint`, and `npm run build` exit with code 0
- [ ] `CLAUDE.md` and `GEMINI.md` (root and `nestjs-project/`) updated to match implemented code
- [ ] `docs/phases/phase-03-videos/progress.md` complete with status and test results per SI
