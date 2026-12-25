import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('StorageService (integration — MinIO)', () => {
  let storageService: StorageService;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        StorageModule,
      ],
    }).compile();

    storageService = moduleRef.get(StorageService);
    await storageService.ensureBucketExists();
  }, 30000);

  afterAll(async () => {
    for (const key of createdKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
  });

  it('completes a real multipart upload via presigned URL and supports Range streaming', async () => {
    const key = `test-integration/${randomUUID()}/sample.mp4`;
    createdKeys.push(key);
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');

    const { uploadId } = await storageService.createMultipartUpload(
      key,
      'video/mp4',
    );
    expect(uploadId).toBeTruthy();

    const presignedUrl = await storageService.getPresignedPartUrl(
      key,
      uploadId,
      1,
    );
    expect(presignedUrl).toContain(key);

    const putResponse = await fetch(presignedUrl, {
      method: 'PUT',
      body: payload,
    });
    expect(putResponse.ok).toBe(true);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    await storageService.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, etag: etag! },
    ]);

    const head = await storageService.headObject(key);
    expect(head.contentLength).toBe(payload.length);

    const ranged = await storageService.getObjectStream(key, 'bytes=0-9');
    const rangedBuffer = await streamToBuffer(ranged.stream);
    expect(rangedBuffer.toString()).toBe('0123456789');
    expect(ranged.contentRange).toBe(`bytes 0-9/${payload.length}`);
  });

  it('puts and deletes a thumbnail object directly', async () => {
    const key = `test-integration/${randomUUID()}/thumb.jpg`;
    createdKeys.push(key);
    const content = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

    await storageService.putObject(key, content, 'image/jpeg');
    const { stream, contentType } = await storageService.getObjectStream(key);
    const downloaded = await streamToBuffer(stream);

    expect(contentType).toBe('image/jpeg');
    expect(downloaded).toEqual(content);
  });
});
