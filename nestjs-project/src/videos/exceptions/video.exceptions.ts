import { DomainException } from '../../common/exceptions/domain.exception';

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class VideoAccessDeniedException extends DomainException {
  constructor() {
    super(
      'VIDEO_ACCESS_DENIED',
      403,
      'You do not have permission to modify this video',
    );
  }
}

export class VideoInvalidStateException extends DomainException {
  constructor(message = 'Video is not in a valid state for this operation') {
    super('VIDEO_INVALID_STATE', 409, message);
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super(
      'VIDEO_NOT_READY',
      409,
      'Video is not ready for playback or download',
    );
  }
}

export class InvalidFileTypeException extends DomainException {
  constructor(mimeType?: string) {
    super(
      'INVALID_FILE_TYPE',
      400,
      mimeType
        ? `Unsupported video file type: ${mimeType}`
        : 'Unsupported video file type',
    );
  }
}

export class FileTooLargeException extends DomainException {
  constructor() {
    super(
      'FILE_TOO_LARGE',
      400,
      'File size exceeds the maximum allowed limit of 10GB',
    );
  }
}

export class InvalidRangeException extends DomainException {
  constructor() {
    super('INVALID_RANGE', 416, 'Requested byte range is not satisfiable');
  }
}
