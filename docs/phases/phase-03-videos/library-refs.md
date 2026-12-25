---
kind: phase
name: phase-03-videos
date: 2026-12-25
---

# phase-03-videos — Library References

Verified API patterns and version constraints for the libraries introduced in Phase 03 (`nestjs-project/` running NestJS `^11.0.1`, TypeScript `5.7.3`, Node `25.6.0-slim`).

---

## 1. `@nestjs/bullmq` (`^11.x`) + `bullmq` (`^5.x`) + `ioredis` (`^5.x`)

- **Used by:** `TD-01` (Message Queue Technology), `TD-04` (Video Worker), `TD-07` (Retry/Backoff Policy)
- **Compatibility:** `@nestjs/bullmq` v11.x targets NestJS 11 (`@nestjs/common ^11.0.0`, `@nestjs/core ^11.0.0`). Core engine is `bullmq` v5.x.

### Key API Patterns

- **Root configuration (`BullModule.forRootAsync`):**
  ```ts
  BullModule.forRootAsync({
    inject: [queueConfig.KEY],
    useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
      connection: {
        host: cfg.host,
        port: cfg.port,
        maxRetriesPerRequest: null, // required by BullMQ workers
      },
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    }),
  });
  ```
- **Queue registration & producer injection:**
  ```ts
  BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE });
  // In service:
  @InjectQueue(VIDEO_PROCESSING_QUEUE) private readonly videoQueue: Queue<VideoProcessingJobData>
  await this.videoQueue.add(VIDEO_PROCESSING_JOB_NAME, payload, { jobId: `video-${video.id}` });
  ```
- **Worker processor (`WorkerHost` — BullMQ v5 / `@nestjs/bullmq` v11):**
  ```ts
  @Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 2 })
  export class VideoProcessingProcessor extends WorkerHost {
    async process(job: Job<VideoProcessingJobData>): Promise<void> { ... }

    @OnWorkerEvent('failed')
    async onFailed(job: Job<VideoProcessingJobData> | undefined, error: Error): Promise<void> { ... }
  }
  ```
- **Gotchas:**
  - Always set `maxRetriesPerRequest: null` on the Redis connection options for BullMQ workers.
  - Use `jobId` (e.g., `video-${videoId}`) for natural deduplication; if re-processing is needed, remove or use unique job IDs.
  - In `onFailed`, check `job.attemptsMade >= (job.opts.attempts ?? 1)` before transitioning the DB record to `failed` so intermediate retries stay in `processing`.
  - Close `Queue` / `Worker` cleanly in tests (`app.close()` / `module.close()`) to prevent Jest open handles.

---

## 2. `@aws-sdk/client-s3` (`^3.x`) + `@aws-sdk/s3-request-presigner` (`^3.x`)

- **Used by:** `TD-02` (10GB Multipart Upload), `TD-03` (S3/MinIO Storage Client), `TD-06` (Range Streaming & Download)
- **Compatibility:** AWS SDK for JavaScript v3 — native TypeScript types, CommonJS and ESM builds, Node 18+.

### Key API Patterns

- **MinIO-compatible `S3Client` initialization:**
  ```ts
  const client = new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint, // e.g., http://minio:9000
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
    forcePathStyle: cfg.forcePathStyle, // true for MinIO
  });
  ```
- **Multipart Upload Commands:**
  - `CreateMultipartUploadCommand({ Bucket, Key, ContentType })` → returns `{ UploadId }`
  - `UploadPartCommand({ Bucket, Key, UploadId, PartNumber })` → signed with `getSignedUrl(presignClient, cmd, { expiresIn })`
  - `CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts: [{ PartNumber, ETag }] } })` (Parts MUST be sorted ascending by `PartNumber`)
  - `AbortMultipartUploadCommand({ Bucket, Key, UploadId })`
- **Object Operations & Range Streaming:**
  - `HeadObjectCommand({ Bucket, Key })` → returns `{ ContentLength, ContentType, ETag }`
  - `GetObjectCommand({ Bucket, Key, Range: 'bytes=0-1048575' })` → `response.Body` is a Node `Readable` stream (when running in Node.js) with `response.ContentLength`, `response.ContentRange`, `response.ContentType`
  - `PutObjectCommand({ Bucket, Key, Body, ContentType })` → used by worker to save generated JPEG thumbnail
  - `DeleteObjectCommand({ Bucket, Key })` → cleanup
  - `HeadBucketCommand` / `CreateBucketCommand` → idempotent bucket bootstrap
- **Gotchas:**
  - **MinIO `forcePathStyle: true`** is mandatory so URLs resolve as `http://minio:9000/<bucket>/<key>` instead of `<bucket>.minio:9000`.
  - **Dual S3Client for presigning:** AWS SigV4 signs the `Host` header. If `S3_PUBLIC_ENDPOINT` (e.g., `http://localhost:9000` for host clients) differs from `S3_ENDPOINT` (`http://minio:9000` inside Docker), instantiate a dedicated `presignClient` configured with `endpoint: cfg.publicEndpoint` so signatures match the host used by the uploader. Inside Docker E2E tests, both can point to `http://minio:9000`.
  - **S3 Multipart part size:** Every part except the last must be **at least 5 MiB (`5 * 1024 * 1024` bytes)**; max parts = `10,000`. With default part size `10 MiB` (`10 * 1024 * 1024`), a 10 GiB file uses 1,024 parts (well within the 10,000 limit).
  - **Stream cleanup:** Always destroy the S3 `Readable` stream on client `req.on('close')` to avoid socket leaks during Range streaming.

---

## 3. System `ffmpeg` & `ffprobe` via Node `node:child_process` (`execFile`)

- **Used by:** `TD-04` (Video Worker Processing & Thumbnail Generation)
- **Why not `fluent-ffmpeg`:** `fluent-ffmpeg` is officially archived and deprecated on GitHub/npm.

### Key Invocation Patterns

- **Metadata extraction (`ffprobe`):**
  ```ts
  execFile('ffprobe', [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    inputFilePath,
  ], { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 });
  ```
  Returns JSON with `format.duration`, `format.size`, `format.bit_rate`, `format.format_name`, and `streams[]` (`codec_type === 'video'` → `codec_name`, `width`, `height`, `r_frame_rate`; `codec_type === 'audio'` → `codec_name`).
- **Thumbnail generation (`ffmpeg`):**
  ```ts
  execFile('ffmpeg', [
    '-y',
    '-ss', String(seekSeconds), // e.g., min(1, duration * 0.1) or 0 for very short videos
    '-i', inputFilePath,
    '-frames:v', '1',
    '-vf', 'scale=640:-2',
    '-q:v', '2',
    outputThumbPath,
  ], { timeout: 60_000 });
  ```
- **Gotchas:**
  - Always use `execFile` (not `exec`) so arguments are never interpolated by a shell (`shell: false`).
  - For very short test videos (< 1s), seeking past the end produces no output frame — compute `seekSeconds = duration > 1 ? Math.min(Math.floor(duration * 0.1), 5) : 0` and fall back to `-ss 0` if needed.
  - Always delete temporary video/thumbnail files in a `finally` block.
