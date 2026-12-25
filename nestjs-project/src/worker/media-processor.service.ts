import { Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { VideoMetadata } from '../videos/entities/video.entity';

const execFileAsync = promisify(execFile);

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
}

interface FfprobeOutput {
  format?: {
    duration?: string;
    size?: string;
    bit_rate?: string;
    format_name?: string;
  };
  streams?: FfprobeStream[];
}

export interface ExtractedMediaInfo {
  duration: number;
  metadata: VideoMetadata;
}

function parseFrameRate(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number.parseFloat(parts[0]);
    const den = Number.parseFloat(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
    return undefined;
  }
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : undefined;
}

@Injectable()
export class MediaProcessorService {
  async extractMetadata(filePath: string): Promise<ExtractedMediaInfo> {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
    );

    const parsed = JSON.parse(stdout) as FfprobeOutput;
    const streams = parsed.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');

    if (!videoStream) {
      throw new Error('No video stream found in media file');
    }

    const durationRaw = parsed.format?.duration
      ? Number.parseFloat(parsed.format.duration)
      : 0;
    const duration =
      Number.isFinite(durationRaw) && durationRaw >= 0
        ? Math.round(durationRaw * 100) / 100
        : 0;

    const bitrateRaw = parsed.format?.bit_rate
      ? Number.parseInt(parsed.format.bit_rate, 10)
      : undefined;

    const metadata: VideoMetadata = {
      width: videoStream.width,
      height: videoStream.height,
      videoCodec: videoStream.codec_name,
      audioCodec: audioStream?.codec_name ?? null,
      bitrate:
        bitrateRaw !== undefined && Number.isFinite(bitrateRaw)
          ? bitrateRaw
          : undefined,
      fps: parseFrameRate(videoStream.r_frame_rate),
      formatName: parsed.format?.format_name,
    };

    return { duration, metadata };
  }

  async generateThumbnail(
    filePath: string,
    outputPath: string,
    durationSeconds: number,
  ): Promise<void> {
    const seekSeconds =
      durationSeconds > 1 ? Math.min(Math.floor(durationSeconds * 0.1), 5) : 0;

    await this.runFfmpegThumbnail(filePath, outputPath, seekSeconds);

    const fileStats = await stat(outputPath).catch(() => null);
    if (!fileStats || fileStats.size === 0) {
      if (seekSeconds > 0) {
        await this.runFfmpegThumbnail(filePath, outputPath, 0);
        const retryStats = await stat(outputPath).catch(() => null);
        if (retryStats && retryStats.size > 0) {
          return;
        }
      }
      throw new Error('FFmpeg failed to generate a non-empty thumbnail');
    }
  }

  private async runFfmpegThumbnail(
    filePath: string,
    outputPath: string,
    seekSeconds: number,
  ): Promise<void> {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-ss',
        String(seekSeconds),
        '-i',
        filePath,
        '-frames:v',
        '1',
        '-vf',
        'scale=640:-2',
        '-q:v',
        '2',
        outputPath,
      ],
      { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
    );
  }
}
