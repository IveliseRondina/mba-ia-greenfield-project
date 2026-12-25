export interface VideoProcessingJobData {
  videoId: string;
  storageKey: string;
  mimeType: string;
}

export interface PresignedPartUrl {
  partNumber: number;
  url: string;
}

export interface InitiateUploadResult {
  videoId: string;
  slug: string;
  status: string;
  uploadId: string;
  storageKey: string;
  partSize: number;
  totalParts: number;
  presignedUrls: PresignedPartUrl[];
}

export interface PresignPartsResult {
  videoId: string;
  uploadId: string;
  presignedUrls: PresignedPartUrl[];
}
