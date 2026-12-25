import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { createTestDataSource } from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from './video.entity';

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;
  let channel: Channel;

  beforeAll(async () => {
    dataSource = createTestDataSource([User, Channel, Video]);
    await dataSource.initialize();
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
  }, 30000);

  beforeEach(async () => {
    await dataSource.query(
      'TRUNCATE TABLE "videos", "channels", "users" CASCADE',
    );
    const user = await userRepo.save(
      userRepo.create({
        email: 'creator@example.com',
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );
    channel = await channelRepo.save(
      channelRepo.create({
        name: 'creator',
        nickname: 'creator',
        user_id: user.id,
      }),
    );
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it('persists a draft video with bigint 10GB file_size and JSONB metadata', async () => {
    const tenGb = 10 * 1024 * 1024 * 1024;
    const saved = await videoRepo.save(
      videoRepo.create({
        slug: 'aB3_xY9-kL2',
        title: '10GB Demo Video',
        channel_id: channel.id,
        storage_key: 'videos/demo/original.mp4',
        mime_type: 'video/mp4',
        file_size: tenGb,
        metadata: { width: 1920, height: 1080, videoCodec: 'h264', fps: 30 },
      }),
    );

    const found = await videoRepo.findOneByOrFail({ id: saved.id });
    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.file_size).toBe(tenGb);
    expect(found.metadata).toEqual({
      width: 1920,
      height: 1080,
      videoCodec: 'h264',
      fps: 30,
    });
    expect(found.thumbnail_key).toBeNull();
    expect(found.duration).toBeNull();
  });

  it('enforces unique slug constraint', async () => {
    await videoRepo.save(
      videoRepo.create({
        slug: 'UniqueSlug1',
        title: 'First',
        channel_id: channel.id,
        storage_key: 'videos/1/original.mp4',
        mime_type: 'video/mp4',
        file_size: 1024,
      }),
    );

    await expect(
      videoRepo.save(
        videoRepo.create({
          slug: 'UniqueSlug1',
          title: 'Second',
          channel_id: channel.id,
          storage_key: 'videos/2/original.mp4',
          mime_type: 'video/mp4',
          file_size: 2048,
        }),
      ),
    ).rejects.toThrow(QueryFailedError);
  });

  it('enforces foreign key constraint to channels', async () => {
    await expect(
      videoRepo.save(
        videoRepo.create({
          slug: 'OrphanSlug1',
          title: 'Orphan',
          channel_id: '00000000-0000-0000-0000-000000000000',
          storage_key: 'videos/orphan/original.mp4',
          mime_type: 'video/mp4',
          file_size: 1024,
        }),
      ),
    ).rejects.toThrow(QueryFailedError);
  });
});
