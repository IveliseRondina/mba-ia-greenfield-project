import { randomBytes } from 'node:crypto';

export const VIDEO_SLUG_LENGTH = 11;

export function generateVideoSlug(): string {
  return randomBytes(9).toString('base64url').slice(0, VIDEO_SLUG_LENGTH);
}
