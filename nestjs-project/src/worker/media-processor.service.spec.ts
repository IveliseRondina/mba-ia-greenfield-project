import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { MediaProcessorService } from './media-processor.service';

jest.mock('node:child_process', () => ({
  execFile: jest.fn(),
}));

jest.mock('node:fs/promises', () => ({
  stat: jest.fn(),
}));

describe('MediaProcessorService (unit)', () => {
  let service: MediaProcessorService;
  const mockedExecFile = execFile as unknown as jest.Mock;
  const mockedStat = stat as unknown as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new MediaProcessorService();
  });

  it('extracts normalized duration and technical metadata from ffprobe JSON', async () => {
    const ffprobeJson = JSON.stringify({
      format: {
        duration: '125.432',
        bit_rate: '2400000',
        format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
      },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 1920,
          height: 1080,
          r_frame_rate: '30000/1001',
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
        },
      ],
    });

    mockedExecFile.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (
          err: Error | null,
          res: { stdout: string; stderr: string },
        ) => void,
      ) => {
        cb(null, { stdout: ffprobeJson, stderr: '' });
      },
    );

    const result = await service.extractMetadata('/tmp/sample.mp4');

    expect(result.duration).toBe(125.43);
    expect(result.metadata).toEqual({
      width: 1920,
      height: 1080,
      videoCodec: 'h264',
      audioCodec: 'aac',
      bitrate: 2400000,
      fps: 29.97,
      formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    });
  });

  it('throws when ffprobe finds no video stream', async () => {
    mockedExecFile.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (
          err: Error | null,
          res: { stdout: string; stderr: string },
        ) => void,
      ) => {
        cb(null, {
          stdout: JSON.stringify({
            format: {},
            streams: [{ codec_type: 'audio' }],
          }),
          stderr: '',
        });
      },
    );

    await expect(service.extractMetadata('/tmp/audio.mp3')).rejects.toThrow(
      'No video stream found',
    );
  });

  it('generates thumbnail and verifies non-empty output file', async () => {
    mockedExecFile.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (
          err: Error | null,
          res: { stdout: string; stderr: string },
        ) => void,
      ) => {
        cb(null, { stdout: '', stderr: '' });
      },
    );
    mockedStat.mockResolvedValue({ size: 4096 });

    await expect(
      service.generateThumbnail('/tmp/in.mp4', '/tmp/thumb.jpg', 30),
    ).resolves.toBeUndefined();

    expect(mockedExecFile).toHaveBeenCalledWith(
      'ffmpeg',
      expect.arrayContaining(['-ss', '3', '-frames:v', '1', '/tmp/thumb.jpg']),
      expect.any(Object),
      expect.any(Function),
    );
  });
});
