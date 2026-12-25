import { InvalidRangeException } from './exceptions/video.exceptions';
import { DEFAULT_STREAM_CHUNK_BYTES } from './videos.constants';

export interface ByteRange {
  start: number;
  end: number;
}

export function parseByteRange(
  rangeHeader: string,
  totalSize: number,
  maxOpenChunkBytes = DEFAULT_STREAM_CHUNK_BYTES,
): ByteRange {
  if (totalSize <= 0) {
    throw new InvalidRangeException();
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) {
    throw new InvalidRangeException();
  }

  const [, startStr, endStr] = match;

  if (startStr === '' && endStr === '') {
    throw new InvalidRangeException();
  }

  // Suffix range: bytes=-500 (last 500 bytes)
  if (startStr === '') {
    const suffixLength = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      throw new InvalidRangeException();
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) {
    throw new InvalidRangeException();
  }

  if (endStr === '') {
    const end = Math.min(start + maxOpenChunkBytes - 1, totalSize - 1);
    return { start, end };
  }

  const rawEnd = Number.parseInt(endStr, 10);
  if (!Number.isFinite(rawEnd) || rawEnd < start) {
    throw new InvalidRangeException();
  }

  const end = Math.min(rawEnd, totalSize - 1);
  return { start, end };
}
