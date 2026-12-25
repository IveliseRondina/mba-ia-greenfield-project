import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { VideoStatus } from '../src/videos/entities/video.entity';

interface InitiateUploadResponse {
  videoId: string;
  slug: string;
  status: VideoStatus;
  uploadId: string;
  storageKey: string;
  partSize: number;
  totalParts: number;
  presignedUrls: { partNumber: number; url: string }[];
}

interface VideoPayload {
  id: string;
  slug: string;
  title: string;
  status: VideoStatus;
  duration: number | null;
  metadata: Record<string, unknown> | null;
  thumbnailUrl: string | null;
  streamUrl: string;
  downloadUrl: string;
  processingError: string | null;
}

async function waitForVideoStatus(
  app: INestApplication<App>,
  slug: string,
  expectedStatuses: VideoStatus[],
  timeoutMs = 25_000,
): Promise<VideoPayload> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(app.getHttpServer())
      .get(`/videos/${slug}`)
      .expect(200);
    const body = res.body as VideoPayload;
    if (expectedStatuses.includes(body.status)) {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(
    `Timed out waiting for video ${slug} to reach ${expectedStatuses.join('|')}`,
  );
}

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let throttlerStorage: ThrottlerStorageService;
  let storageService: StorageService;
  let sampleVideoBuffer: Buffer;

  beforeAll(async () => {
    sampleVideoBuffer = await readFile(
      join(__dirname, 'fixtures', 'sample.mp4'),
    );

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
    storageService = moduleFixture.get(StorageService);
    await storageService.ensureBucketExists();
  }, 30_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  async function createAuthenticatedUser(
    email: string,
    password = 'password123',
  ): Promise<{ accessToken: string }> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (
      authService as unknown as {
        mailService: {
          sendConfirmationEmail: (
            email: string,
            nickname: string,
            token: string,
          ) => Promise<void>;
        };
      }
    ).mailService;

    let capturedToken = '';
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementationOnce(async (_e, _n, token) => {
        capturedToken = token;
      });

    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);

    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: capturedToken })
      .expect(204);

    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);

    const body = loginRes.body as { access_token: string };
    return { accessToken: body.access_token };
  }

  it('rejects unauthenticated upload initiation with 401', async () => {
    await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .send({
        title: 'Unauthorized',
        fileName: 'clip.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      })
      .expect(401);
  });

  it('rejects files exceeding 10GB and unsupported MIME types', async () => {
    const { accessToken } = await createAuthenticatedUser('limits@example.com');

    const tooLargeRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        title: 'Too Large',
        fileName: 'huge.mp4',
        mimeType: 'video/mp4',
        fileSize: 10 * 1024 * 1024 * 1024 + 1,
      })
      .expect(400);
    expect((tooLargeRes.body as { error: string }).error).toBe(
      'FILE_TOO_LARGE',
    );

    const badMimeRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        title: 'Not A Video',
        fileName: 'notes.txt',
        mimeType: 'text/plain',
        fileSize: 1024,
      })
      .expect(400);
    expect((badMimeRes.body as { error: string }).error).toBe(
      'INVALID_FILE_TYPE',
    );
  });

  it('runs the full lifecycle: draft initiate -> direct MinIO upload -> worker processing -> 206 streaming, download & thumbnail', async () => {
    const { accessToken } = await createAuthenticatedUser(
      'creator@example.com',
    );

    // 1. Initiate upload -> pre-registered as draft with unique 11-char slug
    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        title: 'StreamTube E2E Video',
        fileName: 'sample.mp4',
        mimeType: 'video/mp4',
        fileSize: sampleVideoBuffer.length,
      })
      .expect(201);

    const initBody = initRes.body as InitiateUploadResponse;
    expect(initBody.status).toBe(VideoStatus.DRAFT);
    expect(initBody.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(initBody.presignedUrls).toHaveLength(1);

    // Streaming a draft video must fail with 409 VIDEO_NOT_READY
    const draftStreamRes = await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/stream`)
      .expect(409);
    expect((draftStreamRes.body as { error: string }).error).toBe(
      'VIDEO_NOT_READY',
    );

    // 2. Direct upload to MinIO using the presigned URL (zero bytes through API)
    const putResponse = await fetch(initBody.presignedUrls[0].url, {
      method: 'PUT',
      body: new Uint8Array(sampleVideoBuffer),
    });
    expect(putResponse.ok).toBe(true);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    // 3. Complete upload -> transitions to processing and enqueues BullMQ job
    const completeRes = await request(app.getHttpServer())
      .post(`/videos/${initBody.videoId}/uploads/complete`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        parts: [{ partNumber: 1, etag: etag! }],
      })
      .expect(200);

    expect((completeRes.body as VideoPayload).status).toBe(
      VideoStatus.PROCESSING,
    );

    // 4. Wait for real video-worker container (BullMQ + FFmpeg) to finish
    const readyVideo = await waitForVideoStatus(app, initBody.slug, [
      VideoStatus.READY,
      VideoStatus.FAILED,
    ]);
    expect(readyVideo.status).toBe(VideoStatus.READY);
    expect(readyVideo.duration).toBeGreaterThan(0);
    expect(readyVideo.metadata).toEqual(
      expect.objectContaining({
        width: 320,
        height: 240,
        videoCodec: 'h264',
      }),
    );
    expect(readyVideo.thumbnailUrl).toBe(`/videos/${initBody.slug}/thumbnail`);

    // 5. Public HTTP Range streaming (206 Partial Content)
    const streamRes = await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/stream`)
      .set('Range', 'bytes=0-1023')
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(206);

    expect(streamRes.headers['accept-ranges']).toBe('bytes');
    expect(streamRes.headers['content-range']).toBe(
      `bytes 0-1023/${sampleVideoBuffer.length}`,
    );
    expect((streamRes.body as Buffer).length).toBe(1024);
    expect(streamRes.body).toEqual(sampleVideoBuffer.subarray(0, 1024));

    // Invalid range -> 416
    await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/stream`)
      .set('Range', `bytes=${sampleVideoBuffer.length + 10}-`)
      .expect(416);

    // 6. Public Download (Content-Disposition: attachment)
    const downloadRes = await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/download`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(downloadRes.headers['content-disposition']).toContain('attachment;');
    expect(downloadRes.body).toEqual(sampleVideoBuffer);

    // 7. Public Thumbnail (valid JPEG magic bytes)
    const thumbRes = await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/thumbnail`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(thumbRes.headers['content-type']).toContain('image/jpeg');
    const thumbBuf = thumbRes.body as Buffer;
    expect(thumbBuf[0]).toBe(0xff);
    expect(thumbBuf[1]).toBe(0xd8);
    expect(thumbBuf[2]).toBe(0xff);
  }, 45_000);

  it('enforces ownership checks (403) and supports aborting a draft upload (204)', async () => {
    const owner = await createAuthenticatedUser('owner@example.com');
    const other = await createAuthenticatedUser('other@example.com');

    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        title: 'Owner Draft',
        fileName: 'draft.mp4',
        mimeType: 'video/mp4',
        fileSize: 2048,
      })
      .expect(201);

    const { videoId, slug } = initRes.body as InitiateUploadResponse;

    await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/abort`)
      .set('Authorization', `Bearer ${other.accessToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/abort`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(204);

    await request(app.getHttpServer()).get(`/videos/${slug}`).expect(404);
  });
});
