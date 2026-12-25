import { execFile, execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { MediaProcessorService } from './media-processor.service';

const execFileAsync = promisify(execFile);

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const describeWithFfmpeg = hasFfmpeg() ? describe : describe.skip;

describeWithFfmpeg('MediaProcessorService (integration — real FFmpeg)', () => {
  let service: MediaProcessorService;
  const sampleVideoPath = join(tmpdir(), `streamtube-test-${Date.now()}.mp4`);
  const sampleThumbPath = join(tmpdir(), `streamtube-thumb-${Date.now()}.jpg`);

  beforeAll(async () => {
    service = new MediaProcessorService();
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=25',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      sampleVideoPath,
    ]);
  }, 30000);

  afterAll(async () => {
    await rm(sampleVideoPath, { force: true }).catch(() => undefined);
    await rm(sampleThumbPath, { force: true }).catch(() => undefined);
  });

  it('extracts duration and metadata from a real MP4 file via ffprobe', async () => {
    const result = await service.extractMetadata(sampleVideoPath);

    expect(result.duration).toBeGreaterThanOrEqual(1.8);
    expect(result.duration).toBeLessThanOrEqual(2.5);
    expect(result.metadata.width).toBe(320);
    expect(result.metadata.height).toBe(240);
    expect(result.metadata.videoCodec).toBe('h264');
    expect(result.metadata.fps).toBe(25);
  });

  it('generates a valid JPEG thumbnail from a video frame via ffmpeg', async () => {
    await service.generateThumbnail(sampleVideoPath, sampleThumbPath, 2);

    const buffer = await readFile(sampleThumbPath);
    expect(buffer.length).toBeGreaterThan(100);
    // JPEG magic bytes: FF D8 FF
    expect(buffer[0]).toBe(0xff);
    expect(buffer[1]).toBe(0xd8);
    expect(buffer[2]).toBe(0xff);
  });
});
