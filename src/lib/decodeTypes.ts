export const SAFE_CANVAS_MAX_PIXELS = 16_777_216;

export type DecodeErrorCode =
  | 'EMPTY_FILE'
  | 'NOT_AN_IMAGE'
  | 'CORRUPT_OR_TRUNCATED'
  | 'SVG_NO_DIMENSIONS'
  | 'ABORTED';

export class DecodeError extends Error {
  readonly code: DecodeErrorCode;

  constructor(code: DecodeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DecodeError';
    this.code = code;
  }
}

export class EmptyFileError extends DecodeError {
  constructor(
    message = 'This file is empty (0 bytes). Please choose a valid photo.',
  ) {
    super('EMPTY_FILE', message);
    this.name = 'EmptyFileError';
  }
}

export class NotAnImageError extends DecodeError {
  constructor(
    message = "This file doesn't look like an image. Please choose a photo file.",
  ) {
    super('NOT_AN_IMAGE', message);
    this.name = 'NotAnImageError';
  }
}

export class CorruptImageError extends DecodeError {
  constructor(
    message = "This photo appears to be damaged or incomplete and couldn't be opened.",
    options?: ErrorOptions,
  ) {
    super('CORRUPT_OR_TRUNCATED', message, options);
    this.name = 'CorruptImageError';
  }
}

export class SvgDimensionsError extends DecodeError {
  constructor(
    message = "This SVG doesn't specify a width, height, or viewBox, so it can't be sized.",
  ) {
    super('SVG_NO_DIMENSIONS', message);
    this.name = 'SvgDimensionsError';
  }
}

export class DecodeAbortedError extends DecodeError {
  constructor(message = 'Image decoding was cancelled.') {
    super('ABORTED', message);
    this.name = 'DecodeAbortedError';
  }
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface DecodedImage {
  bitmap: ImageBitmap;
  width: number;
  height: number;
  wasDownscaled: boolean;
  originalSize: ImageDimensions;
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxPixels: number = SAFE_CANVAS_MAX_PIXELS,
): {
  width: number;
  height: number;
  wasDownscaled: boolean;
} {
  const pixelCount = width * height;
  if (pixelCount <= maxPixels) {
    return { width, height, wasDownscaled: false };
  }
  const scale = Math.sqrt(maxPixels / pixelCount);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
    wasDownscaled: true,
  };
}
