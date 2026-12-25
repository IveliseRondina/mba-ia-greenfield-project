import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import storageConfig from '../config/storage.config';
import { StorageService } from '../storage/storage.service';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PresignPartsDto } from './dto/presign-parts.dto';
import { VideoResponseDto } from './dto/video-response.dto';
import { Video, VideoStatus } from './entities/video.entity';
import {
  FileTooLargeException,
  InvalidFileTypeException,
  VideoAccessDeniedException,
  VideoInvalidStateException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './exceptions/video.exceptions';
import { parseByteRange } from './range.util';
import { generateVideoSlug } from './slug.util';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  INITIAL_PRESIGNED_PARTS_BATCH,
  MAX_S3_MULTIPART_PARTS,
  MAX_SLUG_RETRIES,
  MIME_TO_EXTENSION,
  VIDEO_PROCESSING_JOB,
  VIDEO_PROCESSING_QUEUE,
} from './videos.constants';
import {
  InitiateUploadResult,
  PresignedPartUrl,
  PresignPartsResult,
  VideoProcessingJobData,
} from './videos.types';

export interface VideoStreamPayload {
  stream: Readable;
  statusCode: 200 | 206;
  contentType: string;
  contentLength: number;
  contentRange?: string;
}

export interface VideoDownloadPayload {
  stream: Readable;
  contentType: string;
  contentLength: number;
  fileName: string;
}

export interface VideoThumbnailPayload {
  stream: Readable;
  contentType: string;
  contentLength?: number;
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoQueue: Queue<VideoProcessingJobData>,
    @Inject(storageConfig.KEY)
    private readonly storageCfg: ConfigType<typeof storageConfig>,
  ) {}

  async initiateUpload(
    userId: string,
    dto: InitiateUploadDto,
  ): Promise<InitiateUploadResult> {
    if (!ALLOWED_VIDEO_MIME_TYPES.has(dto.mimeType)) {
      throw new InvalidFileTypeException(dto.mimeType);
    }

    if (dto.fileSize > this.storageCfg.maxUploadSizeBytes) {
      throw new FileTooLargeException();
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new VideoAccessDeniedException();
    }

    const slug = await this.generateUniqueSlug();
    const videoId = randomUUID();
    const extension = this.resolveExtension(dto.fileName, dto.mimeType);
    const storageKey = `videos/${videoId}/original.${extension}`;

    const partSize = this.storageCfg.uploadPartSizeBytes;
    const totalParts = Math.max(1, Math.ceil(dto.fileSize / partSize));
    if (totalParts > MAX_S3_MULTIPART_PARTS) {
      throw new FileTooLargeException();
    }

    const { uploadId } = await this.storageService.createMultipartUpload(
      storageKey,
      dto.mimeType,
    );

    const video = this.videoRepository.create({
      id: videoId,
      slug,
      title: dto.title.trim(),
      status: VideoStatus.DRAFT,
      channel_id: channel.id,
      storage_key: storageKey,
      upload_id: uploadId,
      mime_type: dto.mimeType,
      file_size: dto.fileSize,
    });

    await this.videoRepository.save(video);

    const initialBatchCount = Math.min(
      totalParts,
      INITIAL_PRESIGNED_PARTS_BATCH,
    );
    const initialPartNumbers = Array.from(
      { length: initialBatchCount },
      (_, idx) => idx + 1,
    );
    const presignedUrls = await this.signPartNumbers(
      storageKey,
      uploadId,
      initialPartNumbers,
    );

    return {
      videoId: video.id,
      slug: video.slug,
      status: video.status,
      uploadId,
      storageKey,
      partSize,
      totalParts,
      presignedUrls,
    };
  }

  async presignParts(
    userId: string,
    videoId: string,
    dto: PresignPartsDto,
  ): Promise<PresignPartsResult> {
    const video = await this.findOwnedDraftVideo(userId, videoId);
    if (!video.upload_id) {
      throw new VideoInvalidStateException(
        'Upload session is no longer active',
      );
    }

    const presignedUrls = await this.signPartNumbers(
      video.storage_key,
      video.upload_id,
      dto.partNumbers,
    );

    return {
      videoId: video.id,
      uploadId: video.upload_id,
      presignedUrls,
    };
  }

  async completeUpload(
    userId: string,
    videoId: string,
    dto: CompleteUploadDto,
  ): Promise<VideoResponseDto> {
    const video = await this.findOwnedDraftVideo(userId, videoId);
    if (!video.upload_id) {
      throw new VideoInvalidStateException(
        'Upload session is no longer active',
      );
    }

    await this.storageService.completeMultipartUpload(
      video.storage_key,
      video.upload_id,
      dto.parts,
    );

    const head = await this.storageService.headObject(video.storage_key);

    video.status = VideoStatus.PROCESSING;
    video.upload_id = null;
    video.file_size =
      head.contentLength > 0 ? head.contentLength : video.file_size;
    video.processing_error = null;

    const saved = await this.videoRepository.save(video);

    await this.videoQueue.add(
      VIDEO_PROCESSING_JOB,
      {
        videoId: saved.id,
        storageKey: saved.storage_key,
        mimeType: saved.mime_type,
      },
      {
        jobId: `video-${saved.id}`,
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
      },
    );

    return VideoResponseDto.fromEntity(saved);
  }

  async abortUpload(userId: string, videoId: string): Promise<void> {
    const video = await this.findOwnedDraftVideo(userId, videoId);

    if (video.upload_id) {
      await this.storageService.abortMultipartUpload(
        video.storage_key,
        video.upload_id,
      );
    }

    await this.videoRepository.delete({ id: video.id });
  }

  async findBySlug(slug: string): Promise<VideoResponseDto> {
    const video = await this.videoRepository.findOne({ where: { slug } });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return VideoResponseDto.fromEntity(video);
  }

  async getStream(
    slug: string,
    rangeHeader?: string,
  ): Promise<VideoStreamPayload> {
    const video = await this.findReadyVideoBySlug(slug);
    const totalSize = video.file_size;

    if (rangeHeader) {
      const { start, end } = parseByteRange(rangeHeader, totalSize);
      const s3Range = `bytes=${start}-${end}`;
      const result = await this.storageService.getObjectStream(
        video.storage_key,
        s3Range,
      );

      return {
        stream: result.stream,
        statusCode: 206,
        contentType: video.mime_type,
        contentLength: end - start + 1,
        contentRange: `bytes ${start}-${end}/${totalSize}`,
      };
    }

    const result = await this.storageService.getObjectStream(video.storage_key);
    return {
      stream: result.stream,
      statusCode: 200,
      contentType: video.mime_type,
      contentLength: result.contentLength ?? totalSize,
    };
  }

  async getDownload(slug: string): Promise<VideoDownloadPayload> {
    const video = await this.findReadyVideoBySlug(slug);
    const result = await this.storageService.getObjectStream(video.storage_key);
    const ext = MIME_TO_EXTENSION[video.mime_type] || 'mp4';
    const safeTitle =
      video.title
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 100) || video.slug;

    return {
      stream: result.stream,
      contentType: video.mime_type,
      contentLength: result.contentLength ?? video.file_size,
      fileName: `${safeTitle}.${ext}`,
    };
  }

  async getThumbnail(slug: string): Promise<VideoThumbnailPayload> {
    const video = await this.findReadyVideoBySlug(slug);
    if (!video.thumbnail_key) {
      throw new VideoNotFoundException();
    }

    const result = await this.storageService.getObjectStream(
      video.thumbnail_key,
    );

    return {
      stream: result.stream,
      contentType: result.contentType || 'image/jpeg',
      contentLength: result.contentLength,
    };
  }

  private async findReadyVideoBySlug(slug: string): Promise<Video> {
    const video = await this.videoRepository.findOne({ where: { slug } });
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
    return video;
  }

  private async findOwnedDraftVideo(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
      relations: ['channel'],
    });

    if (!video) {
      throw new VideoNotFoundException();
    }

    if (!video.channel || video.channel.user_id !== userId) {
      throw new VideoAccessDeniedException();
    }

    if (video.status !== VideoStatus.DRAFT) {
      throw new VideoInvalidStateException();
    }

    return video;
  }

  private async generateUniqueSlug(): Promise<string> {
    for (let attempt = 0; attempt < MAX_SLUG_RETRIES; attempt++) {
      const candidate = generateVideoSlug();
      const existing = await this.videoRepository.findOne({
        where: { slug: candidate },
        select: ['id'],
      });
      if (!existing) {
        return candidate;
      }
    }
    throw new Error('Could not generate a unique video slug after max retries');
  }

  private async signPartNumbers(
    storageKey: string,
    uploadId: string,
    partNumbers: number[],
  ): Promise<PresignedPartUrl[]> {
    return Promise.all(
      partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await this.storageService.getPresignedPartUrl(
          storageKey,
          uploadId,
          partNumber,
        ),
      })),
    );
  }

  private resolveExtension(fileName: string, mimeType: string): string {
    const rawExt = extname(fileName).replace('.', '').toLowerCase();
    if (/^[a-z0-9]{2,5}$/.test(rawExt)) {
      return rawExt;
    }
    return MIME_TO_EXTENSION[mimeType] || 'mp4';
  }
}
