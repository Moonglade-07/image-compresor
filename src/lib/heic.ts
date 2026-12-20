import {
  CorruptImageError,
  DecodeAbortedError,
  NotAnImageError,
  SAFE_CANVAS_MAX_PIXELS,
  computeScaledDimensions,
  type DecodedImage,
  type ImageDimensions,
} from './decodeTypes';
import { parseHeicMetadata, type HeicPrimaryMetadata } from './isobmff';
import type { HeicWorkerRequest, HeicWorkerResponse } from './workerTypes';

export const HEIC_WORKER_TIMEOUT_MS = 60_000;

export function isHeicChunkReady(): boolean {
  return heicChunkReady;
}

export function resetHeicStateForTest(): void {
  heicChunkReady = false;
  prefetchAttempted = false;
  prewarmedWorker?.terminate();
  prewarmedWorker = null;
}

export type HeicDecodeStage = 'preparing' | 'decoding';

export interface DecodeHeicOptions {
  signal?: AbortSignal;
  spawnWorker?: () => Worker;
  timeoutMs?: number;
  onStage?: (stage: HeicDecodeStage) => void;
}

let workerRequestCounter = 0;
let prefetchAttempted = false;
let prewarmedWorker: Worker | null = null;
let heicChunkReady = false;

function defaultSpawnHeicWorker(): Worker {
  return new Worker(new URL('../workers/heic.worker.ts', import.meta.url), {
    type: 'module',
  });
}

/**
 * Starts fetching the lazy HEIC worker & libheif chunk in the background without
 * blocking UI interaction. Safe to call repeatedly.
 */
export function prefetchHeicDecoder(): void {
  if (prefetchAttempted || typeof Worker === 'undefined') {
    return;
  }
  prefetchAttempted = true;
  try {
    const worker = defaultSpawnHeicWorker();
    prewarmedWorker = worker;
    const handlePreloaded = (event: MessageEvent<HeicWorkerResponse>) => {
      if (event.data?.type === 'heic-preloaded') {
        heicChunkReady = true;
        worker.removeEventListener('message', handlePreloaded);
        if (prewarmedWorker === worker) {
          prewarmedWorker = null;
          worker.terminate();
        }
      }
    };
    const handleError = () => {
      worker.removeEventListener('message', handlePreloaded);
      if (prewarmedWorker === worker) {
        prewarmedWorker = null;
      }
      worker.terminate();
    };
    worker.addEventListener('message', handlePreloaded);
    worker.addEventListener('error', handleError, { once: true });
    worker.postMessage({ type: 'preload-heic' } satisfies HeicWorkerRequest);
  } catch {
    // Non-fatal prefetch error
  }
}

function takeHeicWorker(spawnWorker?: () => Worker): Worker {
  if (spawnWorker) {
    return spawnWorker();
  }
  if (prewarmedWorker) {
    const w = prewarmedWorker;
    prewarmedWorker = null;
    return w;
  }
  return defaultSpawnHeicWorker();
}

function getExpectedUprightDimensions(
  meta: HeicPrimaryMetadata,
): ImageDimensions | null {
  if (!meta.codedWidth || !meta.codedHeight) {
    return null;
  }
  const swaps = meta.rotationCCW === 90 || meta.rotationCCW === 270;
  return {
    width: swaps ? meta.codedHeight : meta.codedWidth,
    height: swaps ? meta.codedWidth : meta.codedHeight,
  };
}

function isNativeBitmapUpright(
  bitmap: ImageBitmap,
  expected: ImageDimensions | null,
  expectedTarget?: ImageDimensions,
): boolean {
  if (expectedTarget) {
    return (
      bitmap.width === expectedTarget.width &&
      bitmap.height === expectedTarget.height
    );
  }
  if (!expected) {
    return true;
  }
  return bitmap.width === expected.width && bitmap.height === expected.height;
}

async function tryDecodeHeicNatively(
  file: Blob,
  meta: HeicPrimaryMetadata,
  signal?: AbortSignal,
): Promise<DecodedImage | null> {
  if (typeof createImageBitmap !== 'function') {
    return null;
  }

  const expectedOriginal = getExpectedUprightDimensions(meta);
  const preScaled = expectedOriginal
    ? computeScaledDimensions(expectedOriginal.width, expectedOriginal.height)
    : null;

  // Resize directly during decode when header already exceeds SAFE_CANVAS_MAX_PIXELS
  if (preScaled && preScaled.wasDownscaled && expectedOriginal) {
    let directBitmap: ImageBitmap | null = null;
    try {
      directBitmap = await createImageBitmap(file, {
        imageOrientation: 'from-image',
        resizeWidth: preScaled.width,
        resizeHeight: preScaled.height,
        resizeQuality: 'high',
      });
    } catch {
      directBitmap = null;
    }

    if (signal?.aborted) {
      directBitmap?.close?.();
      throw new DecodeAbortedError();
    }

    if (directBitmap) {
      if (isNativeBitmapUpright(directBitmap, expectedOriginal, preScaled)) {
        return {
          bitmap: directBitmap,
          width: directBitmap.width,
          height: directBitmap.height,
          wasDownscaled: true,
          originalSize: expectedOriginal,
        };
      }
      directBitmap.close?.();
    }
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

  if (!isNativeBitmapUpright(nativeBitmap, expectedOriginal)) {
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

async function decodeHeicInWorker(
  file: Blob,
  signal?: AbortSignal,
  spawnWorker?: () => Worker,
  timeoutMs: number = HEIC_WORKER_TIMEOUT_MS,
  onStage?: (stage: HeicDecodeStage) => void,
): Promise<DecodedImage> {
  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }

  if (!spawnWorker && typeof Worker === 'undefined') {
    throw new CorruptImageError(
      'This browser does not support Web Workers needed to decode HEIC photos.',
    );
  }

  if (!heicChunkReady) {
    onStage?.('preparing');
  }

  const buffer = await file.arrayBuffer();
  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }

  const worker = takeHeicWorker(spawnWorker);
  const requestId = `heic-${++workerRequestCounter}`;

  return new Promise<DecodedImage>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', handleAbort);
      worker.removeEventListener('message', handleMessage);
      worker.removeEventListener('error', handleError);
      worker.removeEventListener('messageerror', handleMessageError);
      worker.terminate();
    };

    const timeoutId = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new CorruptImageError(
          'Decoding this HEIC photo took too long and timed out. Please retry.',
        ),
      );
    }, timeoutMs);

    const handleAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DecodeAbortedError());
    };

    const handleMessage = (event: MessageEvent<HeicWorkerResponse>) => {
      const data = event.data;
      if (!data) {
        return;
      }
      if (data.type === 'heic-preloaded') {
        heicChunkReady = true;
        return;
      }
      if (data.id !== requestId) {
        return;
      }
      if (data.type === 'heic-stage') {
        if (data.stage === 'decoding') {
          heicChunkReady = true;
        }
        if (!settled && (data.stage !== 'preparing' || !heicChunkReady)) {
          onStage?.(data.stage);
        }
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
        heicChunkReady = true;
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
 * inside a dedicated Web Worker with a 60s watchdog timeout.
 */
export async function decodeHeic(
  file: Blob,
  options: DecodeHeicOptions = {},
): Promise<DecodedImage> {
  const { signal, spawnWorker, timeoutMs, onStage } = options;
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

  return decodeHeicInWorker(file, signal, spawnWorker, timeoutMs, onStage);
}

export { SAFE_CANVAS_MAX_PIXELS };
