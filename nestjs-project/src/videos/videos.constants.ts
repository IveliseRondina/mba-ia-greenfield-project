export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const VIDEO_PROCESSING_JOB = 'process-video';

export const ALLOWED_VIDEO_MIME_TYPES = new Set<string>([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/x-msvideo',
]);

export const MIME_TO_EXTENSION: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
};

export const MAX_SLUG_RETRIES = 5;
export const INITIAL_PRESIGNED_PARTS_BATCH = 10;
export const MAX_S3_MULTIPART_PARTS = 10000;
export const DEFAULT_STREAM_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB
