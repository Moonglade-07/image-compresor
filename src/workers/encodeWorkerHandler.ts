import type { CropRect } from '../lib/crop';
import {
  EncodeCancelledError,
  runEncodeSearch,
  type CreateSurfaceFn,
} from '../lib/encodeCore';
import type {
  EncodableFormat,
  EncodeWorkerRequest,
  EncodeWorkerResponse,
} from '../lib/workerTypes';

export interface EncodeWorkerState {
  sourceId: string | null;
  sourceBitmap: ImageBitmap | null;
  latestJobId: string | null;
  cancelledIds: Set<string>;
}

export function createEncodeWorkerState(): EncodeWorkerState {
  return {
    sourceId: null,
    sourceBitmap: null,
    latestJobId: null,
    cancelledIds: new Set(),
  };
}

export function createOffscreenSurfaceFactory(
  bitmap: ImageBitmap,
): CreateSurfaceFn {
  return (
    width: number,
    height: number,
    crop: CropRect,
    format: EncodableFormat,
  ) => {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D OffscreenCanvas context.');
    }

    if (format === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
    } else {
      ctx.clearRect(0, 0, width, height);
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      bitmap,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      width,
      height,
    );

    return {
      encode: (quality: number) =>
        canvas.convertToBlob({ type: format, quality }),
      dispose: () => {
        canvas.width = 0;
        canvas.height = 0;
      },
    };
  };
}

export async function processEncodeWorkerMessage(
  request: EncodeWorkerRequest,
  state: EncodeWorkerState,
  surfaceFactoryForBitmap: (bitmap: ImageBitmap) => CreateSurfaceFn = createOffscreenSurfaceFactory,
): Promise<EncodeWorkerResponse | null> {
  if (request.type === 'set-source') {
    state.sourceBitmap?.close?.();
    state.sourceId = request.sourceId;
    state.sourceBitmap = request.bitmap;
    return null;
  }

  if (request.type === 'cancel') {
    state.cancelledIds.add(request.id);
    return null;
  }

  state.latestJobId = request.id;

  if (!state.sourceBitmap || state.sourceId !== request.sourceId) {
    return {
      type: 'encode-error',
      id: request.id,
      message: 'Source image is unavailable for encoding.',
    };
  }

  const isCancelled = () =>
    state.cancelledIds.has(request.id) || state.latestJobId !== request.id;

  try {
    const result = await runEncodeSearch(
      {
        crop: request.crop,
        format: request.format,
        mode: request.mode,
        quality: request.quality,
      },
      surfaceFactoryForBitmap(state.sourceBitmap),
      isCancelled,
    );

    if (isCancelled()) {
      return { type: 'encode-cancelled', id: request.id };
    }

    return {
      type: 'encode-result',
      id: request.id,
      blob: result.blob,
      format: result.format,
      width: result.width,
      height: result.height,
      quality: result.quality,
      twoMbQuality: result.twoMbQuality,
      fitsAtMaxQuality: result.fitsAtMaxQuality,
      wasResizedToFit: result.wasResizedToFit,
    };
  } catch (error) {
    if (error instanceof EncodeCancelledError || isCancelled()) {
      return { type: 'encode-cancelled', id: request.id };
    }
    return {
      type: 'encode-error',
      id: request.id,
      message:
        error instanceof Error
          ? error.message
          : 'Failed to encode the cropped photo.',
    };
  } finally {
    state.cancelledIds.delete(request.id);
  }
}
