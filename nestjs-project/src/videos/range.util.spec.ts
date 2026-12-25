import { InvalidRangeException } from './exceptions/video.exceptions';
import { parseByteRange } from './range.util';

describe('parseByteRange (unit)', () => {
  it('parses an explicit start-end range', () => {
    expect(parseByteRange('bytes=0-1023', 10000)).toEqual({
      start: 0,
      end: 1023,
    });
  });

  it('clamps end to totalSize - 1 when end exceeds file size', () => {
    expect(parseByteRange('bytes=500-99999', 1000)).toEqual({
      start: 500,
      end: 999,
    });
  });

  it('bounds open-ended range (bytes=start-) by maxOpenChunkBytes', () => {
    expect(parseByteRange('bytes=100-', 10000, 500)).toEqual({
      start: 100,
      end: 599,
    });
  });

  it('parses suffix ranges (bytes=-N)', () => {
    expect(parseByteRange('bytes=-250', 1000)).toEqual({
      start: 750,
      end: 999,
    });
  });

  it.each([
    'invalid',
    'bytes=-',
    'bytes=1000-2000',
    'bytes=500-400',
    'bytes=-0',
    'items=0-10',
  ])('throws InvalidRangeException for invalid header "%s"', (header) => {
    expect(() => parseByteRange(header, 1000)).toThrow(InvalidRangeException);
  });

  it('throws InvalidRangeException when totalSize is 0', () => {
    expect(() => parseByteRange('bytes=0-10', 0)).toThrow(
      InvalidRangeException,
    );
  });
});
