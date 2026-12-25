import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from '../videos/videos.constants';
import { VideoProcessingJobData } from '../videos/videos.types';
import { MediaProcessorService } from './media-processor.service';

@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 2 })
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly mediaProcessor: MediaProcessorService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessingJobData>): Promise<void> {
    const { videoId, storageKey } = job.data;
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });

    if (!video) {
      this.logger.warn(`Video ${videoId} not found — skipping job ${job.id}`);
      return;
    }

    if (video.status === VideoStatus.READY) {
      this.logger.log(
        `Video ${videoId} already ready — skipping job ${job.id}`,
      );
      return;
    }

    const tempVideoPath = join(tmpdir(), `streamtube-video-${videoId}`);
    const tempThumbPath = join(tmpdir(), `streamtube-thumb-${videoId}.jpg`);

    try {
      await this.storageService.downloadToFile(storageKey, tempVideoPath);

      const { duration, metadata } =
        await this.mediaProcessor.extractMetadata(tempVideoPath);

      await this.mediaProcessor.generateThumbnail(
        tempVideoPath,
        tempThumbPath,
        duration,
      );

      const thumbBuffer = await readFile(tempThumbPath);
      const thumbnailKey = `thumbnails/${videoId}/thumb.jpg`;

      await this.storageService.putObject(
        thumbnailKey,
        thumbBuffer,
        'image/jpeg',
      );

      video.duration = duration;
      video.metadata = metadata;
      video.thumbnail_key = thumbnailKey;
      video.status = VideoStatus.READY;
      video.processing_error = null;

      await this.videoRepository.save(video);
      this.logger.log(
        `Video ${videoId} processed successfully (duration=${duration}s)`,
      );
    } finally {
      await rm(tempVideoPath, { force: true }).catch(() => undefined);
      await rm(tempThumbPath, { force: true }).catch(() => undefined);
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<VideoProcessingJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;

    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) {
      this.logger.warn(
        `Video ${job.data.videoId} attempt ${job.attemptsMade}/${maxAttempts} failed: ${error.message}`,
      );
      return;
    }

    await this.videoRepository.update(
      { id: job.data.videoId },
      {
        status: VideoStatus.FAILED,
        processing_error: error.message.slice(0, 1000),
      },
    );

    this.logger.error(
      `Video ${job.data.videoId} permanently failed after ${job.attemptsMade} attempts: ${error.message}`,
    );
  }
}
