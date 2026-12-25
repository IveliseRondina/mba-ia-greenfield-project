import { generateVideoSlug, VIDEO_SLUG_LENGTH } from './slug.util';

describe('generateVideoSlug (unit)', () => {
  it('generates an 11-character URL-safe base64url slug', () => {
    const slug = generateVideoSlug();
    expect(slug).toHaveLength(VIDEO_SLUG_LENGTH);
    expect(slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
  });

  it('produces unique slugs across 1,000 generated samples', () => {
    const generated = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      generated.add(generateVideoSlug());
    }
    expect(generated.size).toBe(1000);
  });
});
