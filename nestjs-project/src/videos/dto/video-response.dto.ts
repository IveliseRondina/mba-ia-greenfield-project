import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Video, VideoMetadata, VideoStatus } from '../entities/video.entity';

export class VideoResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  slug: string;

  @ApiProperty()
  title: string;

  @ApiProperty({ enum: VideoStatus })
  status: VideoStatus;

  @ApiProperty()
  channelId: string;

  @ApiProperty()
  mimeType: string;

  @ApiProperty()
  fileSize: number;

  @ApiPropertyOptional({ nullable: true })
  duration: number | null;

  @ApiPropertyOptional({ nullable: true })
  metadata: VideoMetadata | null;

  @ApiPropertyOptional({ nullable: true })
  thumbnailUrl: string | null;

  @ApiProperty()
  streamUrl: string;

  @ApiProperty()
  downloadUrl: string;

  @ApiPropertyOptional({ nullable: true })
  processingError: string | null;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  static fromEntity(video: Video): VideoResponseDto {
    const dto = new VideoResponseDto();
    dto.id = video.id;
    dto.slug = video.slug;
    dto.title = video.title;
    dto.status = video.status;
    dto.channelId = video.channel_id;
    dto.mimeType = video.mime_type;
    dto.fileSize = video.file_size;
    dto.duration = video.duration;
    dto.metadata = video.metadata;
    dto.thumbnailUrl = video.thumbnail_key
      ? `/videos/${video.slug}/thumbnail`
      : null;
    dto.streamUrl = `/videos/${video.slug}/stream`;
    dto.downloadUrl = `/videos/${video.slug}/download`;
    dto.processingError = video.processing_error;
    dto.createdAt = video.created_at;
    dto.updatedAt = video.updated_at;
    return dto;
  }
}
