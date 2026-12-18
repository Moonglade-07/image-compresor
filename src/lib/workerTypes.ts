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
