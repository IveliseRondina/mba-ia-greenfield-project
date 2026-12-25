import { Job } from 'bullmq';
import { writeFile } from 'node:fs/promises';
import { Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VideoProcessingJobData } from '../videos/videos.types';
import { MediaProcessorService } from './media-processor.service';
import { VideoProcessingProcessor } from './video-processing.processor';

describe('VideoProcessingProcessor (unit)', () => {
  let processor: VideoProcessingProcessor;
  let videoRepo: {
    findOne: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  let storageService: jest.Mocked<
    Pick<StorageService, 'downloadToFile' | 'putObject'>
  >;
  let mediaProcessor: jest.Mocked<
    Pick<MediaProcessorService, 'extractMetadata' | 'generateThumbnail'>
  >;

  beforeEach(() => {
    videoRepo = {
      findOne: jest.fn(),
      save: jest.fn((v: Video) => Promise.resolve(v)),
      update: jest.fn(),
    };
    storageService = {
      downloadToFile: jest.fn(),
      putObject: jest.fn(),
    };
    mediaProcessor = {
      extractMetadata: jest.fn(),
      generateThumbnail: jest.fn(),
    };

    processor = new VideoProcessingProcessor(
      videoRepo as unknown as Repository<Video>,
      storageService as unknown as StorageService,
      mediaProcessor as unknown as MediaProcessorService,
    );
  });

  it('processes a video, uploads thumbnail, and marks it ready', async () => {
    const video = {
      id: 'vid-1',
      status: VideoStatus.PROCESSING,
      storage_key: 'videos/vid-1/original.mp4',
    } as Video;

    videoRepo.findOne.mockResolvedValue(video);
    storageService.downloadToFile.mockResolvedValue(undefined);
    mediaProcessor.extractMetadata.mockResolvedValue({
      duration: 12.5,
      metadata: { width: 1280, height: 720, videoCodec: 'h264' },
    });
    mediaProcessor.generateThumbnail.mockImplementation(
      async (_in, outPath) => {
        await writeFile(outPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
      },
    );

    const job = {
      id: 'job-1',
      data: {
        videoId: 'vid-1',
        storageKey: 'videos/vid-1/original.mp4',
        mimeType: 'video/mp4',
      },
    } as Job<VideoProcessingJobData>;

    await processor.process(job);

    expect(storageService.putObject).toHaveBeenCalledWith(
      'thumbnails/vid-1/thumb.jpg',
      expect.any(Buffer),
      'image/jpeg',
    );
    expect(videoRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'vid-1',
        status: VideoStatus.READY,
        duration: 12.5,
        thumbnail_key: 'thumbnails/vid-1/thumb.jpg',
        processing_error: null,
      }),
    );
  });

  it('skips idempotently when video is already ready', async () => {
    videoRepo.findOne.mockResolvedValue({
      id: 'vid-1',
      status: VideoStatus.READY,
    } as Video);

    await processor.process({
      id: 'job-2',
      data: {
        videoId: 'vid-1',
        storageKey: 'videos/vid-1/original.mp4',
        mimeType: 'video/mp4',
      },
    } as Job<VideoProcessingJobData>);

    expect(storageService.downloadToFile).not.toHaveBeenCalled();
  });

  it('marks video as failed only on final retry exhaustion', async () => {
    const intermediateJob = {
      data: { videoId: 'vid-1', storageKey: 'k', mimeType: 'video/mp4' },
      attemptsMade: 1,
      opts: { attempts: 3 },
    } as Job<VideoProcessingJobData>;

    await processor.onFailed(intermediateJob, new Error('transient error'));
    expect(videoRepo.update).not.toHaveBeenCalled();

    const finalJob = {
      data: { videoId: 'vid-1', storageKey: 'k', mimeType: 'video/mp4' },
      attemptsMade: 3,
      opts: { attempts: 3 },
    } as Job<VideoProcessingJobData>;

    await processor.onFailed(finalJob, new Error('corrupted stream'));
    expect(videoRepo.update).toHaveBeenCalledWith(
      { id: 'vid-1' },
      {
        status: VideoStatus.FAILED,
        processing_error: 'corrupted stream',
      },
    );
  });
});
