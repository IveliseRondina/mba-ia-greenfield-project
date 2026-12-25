import { Queue } from 'bullmq';
import { Readable } from 'node:stream';
import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import {
  FileTooLargeException,
  InvalidFileTypeException,
  VideoAccessDeniedException,
  VideoInvalidStateException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './exceptions/video.exceptions';
import { VideosService } from './videos.service';
import { VIDEO_PROCESSING_JOB } from './videos.constants';
import { VideoProcessingJobData } from './videos.types';

describe('VideosService (unit)', () => {
  let service: VideosService;
  let videoRepo: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    delete: jest.Mock;
  };
  let channelsService: jest.Mocked<Pick<ChannelsService, 'findByUserId'>>;
  let storageService: jest.Mocked<
    Pick<
      StorageService,
      | 'createMultipartUpload'
      | 'getPresignedPartUrl'
      | 'completeMultipartUpload'
      | 'abortMultipartUpload'
      | 'headObject'
      | 'getObjectStream'
    >
  >;
  let videoQueue: jest.Mocked<Pick<Queue<VideoProcessingJobData>, 'add'>>;

  const storageCfg = {
    endpoint: 'http://minio:9000',
    publicEndpoint: 'http://minio:9000',
    region: 'us-east-1',
    bucket: 'streamtube',
    accessKeyId: 'minioadmin',
    secretAccessKey: 'minioadmin',
    forcePathStyle: true,
    presignedExpirationSeconds: 3600,
    maxUploadSizeBytes: 10 * 1024 * 1024 * 1024,
    uploadPartSizeBytes: 10 * 1024 * 1024,
  };

  beforeEach(() => {
    videoRepo = {
      create: jest.fn((data: Partial<Video>) => data as Video),
      save: jest.fn((entity: Video) => Promise.resolve(entity)),
      findOne: jest.fn(),
      delete: jest.fn(),
    };
    channelsService = {
      findByUserId: jest.fn(),
    };
    storageService = {
      createMultipartUpload: jest.fn(),
      getPresignedPartUrl: jest.fn(),
      completeMultipartUpload: jest.fn(),
      abortMultipartUpload: jest.fn(),
      headObject: jest.fn(),
      getObjectStream: jest.fn(),
    };
    videoQueue = {
      add: jest.fn(),
    };

    service = new VideosService(
      videoRepo as unknown as Repository<Video>,
      channelsService as unknown as ChannelsService,
      storageService as unknown as StorageService,
      videoQueue as unknown as Queue<VideoProcessingJobData>,
      storageCfg,
    );
  });

  describe('initiateUpload', () => {
    it('creates a draft video, initiates S3 multipart upload, and signs initial parts', async () => {
      channelsService.findByUserId.mockResolvedValue({
        id: 'channel-1',
        user_id: 'user-1',
      } as never);
      videoRepo.findOne.mockResolvedValue(null);
      storageService.createMultipartUpload.mockResolvedValue({
        uploadId: 'up-1',
      });
      storageService.getPresignedPartUrl.mockResolvedValue(
        'http://minio:9000/signed-part-1',
      );

      const result = await service.initiateUpload('user-1', {
        title: 'My Video',
        fileName: 'clip.mp4',
        mimeType: 'video/mp4',
        fileSize: 5 * 1024 * 1024,
      });

      expect(result.status).toBe(VideoStatus.DRAFT);
      expect(result.slug).toHaveLength(11);
      expect(result.uploadId).toBe('up-1');
      expect(result.totalParts).toBe(1);
      expect(result.presignedUrls).toHaveLength(1);
      expect(videoRepo.save).toHaveBeenCalledTimes(1);
    });

    it('accepts a 10GB file and caps initial presigned batch at 10 parts', async () => {
      channelsService.findByUserId.mockResolvedValue({
        id: 'channel-1',
        user_id: 'user-1',
      } as never);
      videoRepo.findOne.mockResolvedValue(null);
      storageService.createMultipartUpload.mockResolvedValue({
        uploadId: 'up-10gb',
      });
      storageService.getPresignedPartUrl.mockImplementation(
        async (_k, _u, part) => `http://minio:9000/part/${part}`,
      );

      const result = await service.initiateUpload('user-1', {
        title: 'Big 10GB Video',
        fileName: 'movie.mp4',
        mimeType: 'video/mp4',
        fileSize: 10 * 1024 * 1024 * 1024,
      });

      expect(result.totalParts).toBe(1024);
      expect(result.presignedUrls).toHaveLength(10);
    });

    it('rejects unsupported MIME type with InvalidFileTypeException', async () => {
      await expect(
        service.initiateUpload('user-1', {
          title: 'Bad File',
          fileName: 'doc.pdf',
          mimeType: 'application/pdf',
          fileSize: 1024,
        }),
      ).rejects.toThrow(InvalidFileTypeException);
    });

    it('rejects files larger than 10GB with FileTooLargeException', async () => {
      await expect(
        service.initiateUpload('user-1', {
          title: 'Too Big',
          fileName: 'huge.mp4',
          mimeType: 'video/mp4',
          fileSize: 10 * 1024 * 1024 * 1024 + 1,
        }),
      ).rejects.toThrow(FileTooLargeException);
    });
  });

  describe('completeUpload', () => {
    it('completes multipart upload, marks processing, and enqueues BullMQ job', async () => {
      const draftVideo = {
        id: 'vid-1',
        slug: 'slug1234567',
        title: 'Demo',
        status: VideoStatus.DRAFT,
        channel_id: 'ch-1',
        storage_key: 'videos/vid-1/original.mp4',
        thumbnail_key: null,
        upload_id: 'up-1',
        mime_type: 'video/mp4',
        file_size: 1000,
        duration: null,
        metadata: null,
        processing_error: null,
        created_at: new Date(),
        updated_at: new Date(),
        channel: { id: 'ch-1', user_id: 'user-1' },
      } as Video;

      videoRepo.findOne.mockResolvedValue(draftVideo);
      storageService.headObject.mockResolvedValue({ contentLength: 2048 });

      const result = await service.completeUpload('user-1', 'vid-1', {
        parts: [{ partNumber: 1, etag: '"e1"' }],
      });

      expect(storageService.completeMultipartUpload).toHaveBeenCalledWith(
        'videos/vid-1/original.mp4',
        'up-1',
        [{ partNumber: 1, etag: '"e1"' }],
      );
      expect(result.status).toBe(VideoStatus.PROCESSING);
      expect(result.fileSize).toBe(2048);
      expect(videoQueue.add).toHaveBeenCalledWith(
        VIDEO_PROCESSING_JOB,
        {
          videoId: 'vid-1',
          storageKey: 'videos/vid-1/original.mp4',
          mimeType: 'video/mp4',
        },
        expect.objectContaining({ jobId: 'video-vid-1', attempts: 3 }),
      );
    });

    it('denies access when another user tries to complete upload', async () => {
      videoRepo.findOne.mockResolvedValue({
        id: 'vid-1',
        status: VideoStatus.DRAFT,
        channel: { id: 'ch-1', user_id: 'owner-user' },
      } as Video);

      await expect(
        service.completeUpload('other-user', 'vid-1', {
          parts: [{ partNumber: 1, etag: '"e1"' }],
        }),
      ).rejects.toThrow(VideoAccessDeniedException);
    });

    it('rejects completing a video not in draft status', async () => {
      videoRepo.findOne.mockResolvedValue({
        id: 'vid-1',
        status: VideoStatus.READY,
        channel: { id: 'ch-1', user_id: 'user-1' },
      } as Video);

      await expect(
        service.completeUpload('user-1', 'vid-1', {
          parts: [{ partNumber: 1, etag: '"e1"' }],
        }),
      ).rejects.toThrow(VideoInvalidStateException);
    });
  });

  describe('streaming & download', () => {
    it('returns 206 Partial Content payload for valid Range header on ready video', async () => {
      const stream = Readable.from(Buffer.from('0123456789'));
      videoRepo.findOne.mockResolvedValue({
        id: 'vid-1',
        slug: 'abc12345678',
        title: 'Ready Video',
        status: VideoStatus.READY,
        storage_key: 'videos/vid-1/original.mp4',
        mime_type: 'video/mp4',
        file_size: 1000,
      } as Video);
      storageService.getObjectStream.mockResolvedValue({ stream });

      const result = await service.getStream('abc12345678', 'bytes=0-9');

      expect(result.statusCode).toBe(206);
      expect(result.contentRange).toBe('bytes 0-9/1000');
      expect(result.contentLength).toBe(10);
      expect(storageService.getObjectStream).toHaveBeenCalledWith(
        'videos/vid-1/original.mp4',
        'bytes=0-9',
      );
    });

    it('throws VideoNotReadyException when streaming a draft or processing video', async () => {
      videoRepo.findOne.mockResolvedValue({
        id: 'vid-1',
        slug: 'abc12345678',
        status: VideoStatus.PROCESSING,
      } as Video);

      await expect(service.getStream('abc12345678')).rejects.toThrow(
        VideoNotReadyException,
      );
    });

    it('throws VideoNotFoundException when slug does not exist', async () => {
      videoRepo.findOne.mockResolvedValue(null);

      await expect(service.findBySlug('missing1234')).rejects.toThrow(
        VideoNotFoundException,
      );
    });
  });
});
