import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PresignPartsDto } from './dto/presign-parts.dto';
import { VideoResponseDto } from './dto/video-response.dto';
import { VideosService } from './videos.service';
import type { InitiateUploadResult, PresignPartsResult } from './videos.types';

@ApiTags('Videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post('uploads/initiate')
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Initiate a multipart video upload (up to 10GB) and pre-register the video as draft',
  })
  async initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResult> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':id/uploads/presign-parts')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Generate presigned S3/MinIO URLs for specific multipart chunks',
  })
  async presignParts(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: PresignPartsDto,
  ): Promise<PresignPartsResult> {
    return this.videosService.presignParts(user.sub, id, dto);
  }

  @Post(':id/uploads/complete')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Complete multipart upload and enqueue background processing',
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<VideoResponseDto> {
    return this.videosService.completeUpload(user.sub, id, dto);
  }

  @Post(':id/uploads/abort')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Abort an active multipart upload and remove the draft video',
  })
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    return this.videosService.abortUpload(user.sub, id);
  }

  @Public()
  @Get(':slug')
  @ApiOperation({ summary: 'Retrieve video metadata by unique slug' })
  async findBySlug(@Param('slug') slug: string): Promise<VideoResponseDto> {
    return this.videosService.findBySlug(slug);
  }

  @Public()
  @Get(':slug/stream')
  @ApiOperation({
    summary: 'Stream a ready video using HTTP Range (206 Partial Content)',
  })
  async streamVideo(
    @Param('slug') slug: string,
    @Headers('range') rangeHeader: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const payload = await this.videosService.getStream(slug, rangeHeader);

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', payload.contentType);
    res.setHeader('Content-Length', String(payload.contentLength));
    if (payload.contentRange) {
      res.setHeader('Content-Range', payload.contentRange);
    }

    res.status(payload.statusCode);

    req.on('close', () => {
      if (!payload.stream.destroyed) {
        payload.stream.destroy();
      }
    });

    payload.stream.pipe(res);
  }

  @Public()
  @Get(':slug/download')
  @ApiOperation({ summary: 'Download a ready video file' })
  async downloadVideo(
    @Param('slug') slug: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const payload = await this.videosService.getDownload(slug);

    res.setHeader('Content-Type', payload.contentType);
    res.setHeader('Content-Length', String(payload.contentLength));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${payload.fileName}"`,
    );
    res.status(HttpStatus.OK);

    req.on('close', () => {
      if (!payload.stream.destroyed) {
        payload.stream.destroy();
      }
    });

    payload.stream.pipe(res);
  }

  @Public()
  @Get(':slug/thumbnail')
  @ApiOperation({ summary: 'Retrieve generated video thumbnail (JPEG)' })
  async getThumbnail(
    @Param('slug') slug: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const payload = await this.videosService.getThumbnail(slug);

    res.setHeader('Content-Type', payload.contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    if (payload.contentLength !== undefined) {
      res.setHeader('Content-Length', String(payload.contentLength));
    }
    res.status(HttpStatus.OK);

    req.on('close', () => {
      if (!payload.stream.destroyed) {
        payload.stream.destroy();
      }
    });

    payload.stream.pipe(res);
  }
}
