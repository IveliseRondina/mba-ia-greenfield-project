import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { StorageService } from './storage.service';

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

describe('StorageService (unit)', () => {
  let service: StorageService;
  let sendSpy: jest.SpyInstance;

  const baseConfig = {
    endpoint: 'http://minio:9000',
    publicEndpoint: 'http://minio:9000',
    region: 'us-east-1',
    bucket: 'streamtube',
    accessKeyId: 'minioadmin',
    secretAccessKey: 'minioadmin',
    forcePathStyle: true,
    presignedExpirationSeconds: 3600,
    maxUploadSizeBytes: 10737418240,
    uploadPartSizeBytes: 10485760,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    sendSpy = jest.spyOn(S3Client.prototype, 'send');
    service = new StorageService(baseConfig);
  });

  afterEach(() => {
    sendSpy.mockRestore();
  });

  it('creates bucket when HeadBucket fails', async () => {
    sendSpy
      .mockRejectedValueOnce(new Error('NotFound'))
      .mockResolvedValueOnce({});

    await service.ensureBucketExists();

    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy.mock.calls[0][0]).toBeInstanceOf(HeadBucketCommand);
    expect(sendSpy.mock.calls[1][0]).toBeInstanceOf(CreateBucketCommand);
  });

  it('creates multipart upload and returns uploadId', async () => {
    sendSpy.mockResolvedValueOnce({ UploadId: 'upload-123' });

    const result = await service.createMultipartUpload(
      'videos/v1/original.mp4',
      'video/mp4',
    );

    expect(result).toEqual({ uploadId: 'upload-123' });
    const command = sendSpy.mock.calls[0][0] as CreateMultipartUploadCommand;
    expect(command).toBeInstanceOf(CreateMultipartUploadCommand);
    expect(command.input).toEqual({
      Bucket: 'streamtube',
      Key: 'videos/v1/original.mp4',
      ContentType: 'video/mp4',
    });
  });

  it('generates a presigned part URL with configured expiration', async () => {
    const mockedGetSignedUrl = getSignedUrl as jest.MockedFunction<
      typeof getSignedUrl
    >;
    mockedGetSignedUrl.mockResolvedValueOnce('http://minio:9000/signed-part');

    const url = await service.getPresignedPartUrl(
      'videos/v1/original.mp4',
      'upload-123',
      2,
    );

    expect(url).toBe('http://minio:9000/signed-part');
    expect(mockedGetSignedUrl).toHaveBeenCalledWith(
      expect.any(S3Client),
      expect.anything(),
      { expiresIn: 3600 },
    );
  });

  it('sorts parts ascending by partNumber on completeMultipartUpload', async () => {
    sendSpy.mockResolvedValueOnce({});

    await service.completeMultipartUpload('videos/v1/original.mp4', 'up-1', [
      { partNumber: 3, etag: '"e3"' },
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ]);

    const command = sendSpy.mock.calls[0][0] as CompleteMultipartUploadCommand;
    expect(command).toBeInstanceOf(CompleteMultipartUploadCommand);
    expect(command.input.MultipartUpload?.Parts).toEqual([
      { PartNumber: 1, ETag: '"e1"' },
      { PartNumber: 2, ETag: '"e2"' },
      { PartNumber: 3, ETag: '"e3"' },
    ]);
  });

  it('aborts multipart upload', async () => {
    sendSpy.mockResolvedValueOnce({});

    await service.abortMultipartUpload('videos/v1/original.mp4', 'up-1');

    expect(sendSpy.mock.calls[0][0]).toBeInstanceOf(
      AbortMultipartUploadCommand,
    );
  });

  it('returns object metadata from headObject', async () => {
    sendSpy.mockResolvedValueOnce({
      ContentLength: 2048,
      ContentType: 'video/mp4',
      ETag: '"abc"',
    });

    const head = await service.headObject('videos/v1/original.mp4');

    expect(sendSpy.mock.calls[0][0]).toBeInstanceOf(HeadObjectCommand);
    expect(head).toEqual({
      contentLength: 2048,
      contentType: 'video/mp4',
      etag: '"abc"',
    });
  });

  it('passes Range header to GetObjectCommand and returns readable stream', async () => {
    const body = Readable.from(Buffer.from('chunk'));
    sendSpy.mockResolvedValueOnce({
      Body: body,
      ContentLength: 5,
      ContentRange: 'bytes 0-4/100',
      ContentType: 'video/mp4',
    });

    const result = await service.getObjectStream(
      'videos/v1/original.mp4',
      'bytes=0-4',
    );

    const command = sendSpy.mock.calls[0][0] as GetObjectCommand;
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input.Range).toBe('bytes=0-4');
    expect(result.stream).toBe(body);
    expect(result.contentRange).toBe('bytes 0-4/100');
  });

  it('puts and deletes objects', async () => {
    sendSpy.mockResolvedValue({});

    await service.putObject(
      'thumbnails/v1/thumb.jpg',
      Buffer.from('jpg'),
      'image/jpeg',
    );
    await service.deleteObject('thumbnails/v1/thumb.jpg');

    expect(sendSpy.mock.calls[0][0]).toBeInstanceOf(PutObjectCommand);
    expect(sendSpy.mock.calls[1][0]).toBeInstanceOf(DeleteObjectCommand);
  });
});
