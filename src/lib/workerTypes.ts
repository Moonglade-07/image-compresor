import type { CropRect } from './crop';
import type { FitTargetDimensions } from './encodeCore';

export type EncodableFormat = 'image/jpeg' | 'image/webp' | 'image/avif';

export interface HeicDecodeRequest {
  type: 'decode-heic';
  id: string;
  buffer: ArrayBuffer;
}

export interface HeicPreloadRequest {
  type: 'preload-heic';
}

export type HeicWorkerRequest = HeicDecodeRequest | HeicPreloadRequest;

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

export interface HeicPreloadedResponse {
  type: 'heic-preloaded';
}

export interface HeicStageResponse {
  type: 'heic-stage';
  id: string;
  stage: 'preparing' | 'decoding';
}

export type HeicWorkerResponse =
  | HeicDecodeSuccessResponse
  | HeicDecodeErrorResponse
  | HeicPreloadedResponse
  | HeicStageResponse;

export interface EncodeSetSourceRequest {
  type: 'set-source';
  sourceId: string;
  bitmap: ImageBitmap;
}

export interface EncodeJobRequest {
  type: 'encode';
  id: string;
  sourceId: string;
  crop: CropRect;
  format: EncodableFormat;
  mode: 'auto' | 'manual';
  quality: number;
  fitDimensions?: FitTargetDimensions;
  maxAllowedQuality?: number;
}

export interface EncodeCancelRequest {
  type: 'cancel';
  id: string;
}

export type EncodeWorkerRequest =
  | EncodeSetSourceRequest
  | EncodeJobRequest
  | EncodeCancelRequest;

export interface EncodeSuccessResponse {
  type: 'encode-result';
  id: string;
  blob: Blob;
  format: EncodableFormat;
  width: number;
  height: number;
  quality: number;
  twoMbQuality: number;
  maxAllowedQuality: number;
  fitsAtMaxQuality: boolean;
  wasResizedToFit: boolean;
}

export interface EncodeCancelledResponse {
  type: 'encode-cancelled';
  id: string;
}

export interface EncodeErrorResponse {
  type: 'encode-error';
  id: string;
  message: string;
}

export type EncodeWorkerResponse =
  | EncodeSuccessResponse
  | EncodeCancelledResponse
  | EncodeErrorResponse;
