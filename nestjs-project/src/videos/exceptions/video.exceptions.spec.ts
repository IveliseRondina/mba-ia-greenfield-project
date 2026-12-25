import { DomainException } from '../../common/exceptions/domain.exception';
import {
  FileTooLargeException,
  InvalidFileTypeException,
  InvalidRangeException,
  VideoAccessDeniedException,
  VideoInvalidStateException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './video.exceptions';

describe('Video Domain Exceptions (unit)', () => {
  it.each([
    [new VideoNotFoundException(), 'VIDEO_NOT_FOUND', 404],
    [new VideoAccessDeniedException(), 'VIDEO_ACCESS_DENIED', 403],
    [new VideoInvalidStateException(), 'VIDEO_INVALID_STATE', 409],
    [new VideoNotReadyException(), 'VIDEO_NOT_READY', 409],
    [new InvalidFileTypeException('text/plain'), 'INVALID_FILE_TYPE', 400],
    [new FileTooLargeException(), 'FILE_TOO_LARGE', 400],
    [new InvalidRangeException(), 'INVALID_RANGE', 416],
  ])(
    'maps %p to errorCode=%s and httpStatus=%d',
    (exception, errorCode, httpStatus) => {
      expect(exception).toBeInstanceOf(DomainException);
      expect(exception.errorCode).toBe(errorCode);
      expect(exception.httpStatus).toBe(httpStatus);
      expect(exception.message.length).toBeGreaterThan(0);
    },
  );
});
