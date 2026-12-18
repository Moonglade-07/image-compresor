import {
  CorruptImageError,
  DecodeAbortedError,
  NotAnImageError,
  computeScaledDimensions,
  type DecodedImage,
} from './decodeTypes';
import { parseHeicMetadata, type HeicPrimaryMetadata } from './isobmff';
import type { HeicWorkerRequest, HeicWorkerResponse } from './workerTypes';

export interface DecodeHeicOptions {
  signal?: AbortSignal;
  spawnWorker?: () => Worker;
}

let workerRequestCounter = 0;

function isNativeBitmapUpright(
  bitmap: ImageBitmap,
  meta: HeicPrimaryMetadata,
): boolean {
  if (!meta.codedWidth || !meta.codedHeight) {
    return true;
  }
  const swaps = meta.rotationCCW === 90 || meta.rotationCCW === 270;
  const expectedWidth = swaps ? meta.codedHeight : meta.codedWidth;
  const expectedHeight = swaps ? meta.codedWidth : meta.codedHeight;
  return bitmap.width === expectedWidth && bitmap.height === expectedHeight;
}

async function tryDecodeHeicNatively(
  file: Blob,
  meta: HeicPrimaryMetadata,
  signal?: AbortSignal,
): Promise<DecodedImage | null> {
  if (typeof createImageBitmap !== 'function') {
    return null;
  }

  let nativeBitmap: ImageBitmap;
  try {
    nativeBitmap = await createImageBitmap(file, {
      imageOrientation: 'from-image',
    });
  } catch {
    return null;
  }

  if (signal?.aborted) {
    nativeBitmap.close?.();
    throw new DecodeAbortedError();
  }

  if (nativeBitmap.width <= 0 || nativeBitmap.height <= 0) {
    nativeBitmap.close?.();
    return null;
  }

  if (!isNativeBitmapUpright(nativeBitmap, meta)) {
    nativeBitmap.close?.();
    return null;
  }

  const originalSize = {
    width: nativeBitmap.width,
    height: nativeBitmap.height,
  };
  const scaled = computeScaledDimensions(
    nativeBitmap.width,
    nativeBitmap.height,
  );

  if (!scaled.wasDownscaled) {
    return {
      bitmap: nativeBitmap,
      width: nativeBitmap.width,
      height: nativeBitmap.height,
      wasDownscaled: false,
      originalSize,
    };
  }

  try {
    const downscaled = await createImageBitmap(nativeBitmap, {
      resizeWidth: scaled.width,
      resizeHeight: scaled.height,
      resizeQuality: 'high',
    });
    if (signal?.aborted) {
      downscaled.close?.();
      throw new DecodeAbortedError();
    }
    return {
      bitmap: downscaled,
      width: downscaled.width,
      height: downscaled.height,
      wasDownscaled: true,
      originalSize,
    };
  } catch (error) {
    if (error instanceof DecodeAbortedError) {
      throw error;
    }
    return null;
  } finally {
    nativeBitmap.close?.();
  }
}

function defaultSpawnHeicWorker(): Worker {
  return new Worker(new URL('../workers/heic.worker.ts', import.meta.url), {
    type: 'module',
  });
}

async function decodeHeicInWorker(
  file: Blob,
  signal?: AbortSignal,
  spawnWorker?: () => Worker,
): Promise<DecodedImage> {
  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }

  if (!spawnWorker && typeof Worker === 'undefined') {
    throw new CorruptImageError(
      'This browser does not support Web Workers needed to decode HEIC photos.',
    );
  }

  const buffer = await file.arrayBuffer();
  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }

  const worker = (spawnWorker ?? defaultSpawnHeicWorker)();
  const requestId = `heic-${++workerRequestCounter}`;

  return new Promise<DecodedImage>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', handleAbort);
      worker.removeEventListener('message', handleMessage);
      worker.removeEventListener('error', handleError);
      worker.removeEventListener('messageerror', handleMessageError);
      worker.terminate();
    };

    const handleAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DecodeAbortedError());
    };

    const handleMessage = (event: MessageEvent<HeicWorkerResponse>) => {
      const data = event.data;
      if (!data || data.id !== requestId) {
        return;
      }
      if (settled) {
        if (data.type === 'heic-decoded') {
          data.bitmap.close?.();
        }
        return;
      }
      settled = true;
      cleanup();

      if (data.type === 'heic-decoded') {
        resolve({
          bitmap: data.bitmap,
          width: data.width,
          height: data.height,
          wasDownscaled: data.wasDownscaled,
          originalSize: data.originalSize,
        });
      } else if (data.code === 'NOT_AN_IMAGE') {
        reject(new NotAnImageError(data.message));
      } else {
        reject(new CorruptImageError(data.message));
      }
    };

    const handleError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new CorruptImageError(
          "This HEIC photo couldn't be decoded. Please try again.",
        ),
      );
    };

    const handleMessageError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new CorruptImageError(
          "This HEIC photo couldn't be transferred from the decoder.",
        ),
      );
    };

    signal?.addEventListener('abort', handleAbort, { once: true });
    worker.addEventListener('message', handleMessage);
    worker.addEventListener('error', handleError);
    worker.addEventListener('messageerror', handleMessageError);

    const request: HeicWorkerRequest = {
      type: 'decode-heic',
      id: requestId,
      buffer,
    };
    worker.postMessage(request, [buffer]);
  });
}

/**
 * Decodes a HEIC/HEIF file: tries the browser's native createImageBitmap path first
 * (e.g. Safari) with upright verification, falling back to lazy-loaded libheif-js
 * inside a dedicated Web Worker.
 */
export async function decodeHeic(
  file: Blob,
  options: DecodeHeicOptions = {},
): Promise<DecodedImage> {
  const { signal, spawnWorker } = options;
  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }

  const metaSliceSize = Math.min(file.size, 262_144);
  const metaHeader = new Uint8Array(
    await file.slice(0, metaSliceSize).arrayBuffer(),
  );
  const metadata = parseHeicMetadata(metaHeader);

  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }

  const nativeResult = await tryDecodeHeicNatively(file, metadata, signal);
  if (nativeResult) {
    return nativeResult;
  }

  return decodeHeicInWorker(file, signal, spawnWorker);
}
