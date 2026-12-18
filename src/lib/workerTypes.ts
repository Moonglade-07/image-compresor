export type OutputFormat = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/avif';

export interface CompressRequest {
  type: 'compress';
  id: string;
  file: File;
  format: OutputFormat;
  quality: number;
}

export type WorkerRequest = CompressRequest;

export interface CompressSuccessResponse {
  type: 'result';
  id: string;
  blob: Blob;
  width: number;
  height: number;
}

export interface CompressErrorResponse {
  type: 'error';
  id: string;
  message: string;
}

export type WorkerResponse = CompressSuccessResponse | CompressErrorResponse;

export interface HeicDecodeRequest {
  type: 'decode-heic';
  id: string;
  buffer: ArrayBuffer;
}

export type HeicWorkerRequest = HeicDecodeRequest;

export interface HeicDecodeSuccessResponse {
  type: 'heic-decoded';
  id: string;
  bitmap: ImageBitmap;
  width: number;
  height: number;
  wasDownscaled: boolean;
  originalSize: { width: number; height: number };
}

export interface HeicDecodeErrorResponse {
  type: 'heic-error';
  id: string;
  code: 'CORRUPT_OR_TRUNCATED' | 'NOT_AN_IMAGE';
  message: string;
}

export type HeicWorkerResponse =
  | HeicDecodeSuccessResponse
  | HeicDecodeErrorResponse;
