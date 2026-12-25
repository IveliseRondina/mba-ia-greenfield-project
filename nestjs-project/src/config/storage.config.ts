import { registerAs } from '@nestjs/config';

export default registerAs('storage', () => {
  const endpoint = process.env.S3_ENDPOINT || 'http://minio:9000';
  return {
    endpoint,
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT || endpoint,
    region: process.env.S3_REGION || 'us-east-1',
    bucket: process.env.S3_BUCKET || 'streamtube',
    accessKeyId: process.env.S3_ACCESS_KEY || 'minioadmin',
    secretAccessKey: process.env.S3_SECRET_KEY || 'minioadmin',
    forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
    presignedExpirationSeconds: parseInt(
      process.env.S3_PRESIGNED_EXPIRATION_SECONDS || '3600',
      10,
    ),
    maxUploadSizeBytes: parseInt(
      process.env.UPLOAD_MAX_SIZE_BYTES || '10737418240',
      10,
    ),
    uploadPartSizeBytes: parseInt(
      process.env.UPLOAD_PART_SIZE_BYTES || '10485760',
      10,
    ),
  };
});
