import type {
  LibheifImageHandle,
  LibheifModule,
} from 'libheif-js/libheif-wasm/libheif-bundle.mjs';
import { computeScaledDimensions } from '../lib/decodeTypes';
import {
  convertHdrOrWideGamutRgbaToSrgb8,
  parseHeicMetadata,
} from '../lib/isobmff';
import type { HeicWorkerRequest, HeicWorkerResponse } from '../lib/workerTypes';

export interface HeicWorkerDeps {
  loadLibheif: () => Promise<LibheifModule>;
  createBitmap: (
    source: ImageBitmapSource,
    options?: ImageBitmapOptions,
  ) => Promise<ImageBitmap>;
}

/**
 * Handles HEIC decode requests inside the worker so all logic and message contracts
 * can also be verified directly in unit tests.
 */
export async function handleHeicWorkerMessage(
  request: HeicWorkerRequest,
  deps: HeicWorkerDeps,
): Promise<HeicWorkerResponse> {
  if (request.type !== 'decode-heic') {
    return {
      type: 'heic-error',
      id: (request as { id?: string }).id ?? 'unknown',
      code: 'CORRUPT_OR_TRUNCATED',
      message: 'Unsupported HEIC worker request.',
    };
  }

  const bytes = new Uint8Array(request.buffer);
  const metadata = parseHeicMetadata(bytes);

  let libheif: LibheifModule;
  try {
    libheif = await deps.loadLibheif();
  } catch {
    return {
      type: 'heic-error',
      id: request.id,
      code: 'CORRUPT_OR_TRUNCATED',
      message: "Couldn't load the HEIC decoder. Please try again.",
    };
  }

  const decoder = new libheif.HeifDecoder();
  let images: LibheifImageHandle[] = [];

  try {
    images = decoder.decode(bytes);
    if (!images || images.length === 0) {
      return {
        type: 'heic-error',
        id: request.id,
        code: 'CORRUPT_OR_TRUNCATED',
        message:
          "This HEIC photo appears to be damaged or unsupported and couldn't be opened.",
      };
    }

    const primary = images.find((img) => img.is_primary()) ?? images[0];
    const width = primary.get_width();
    const height = primary.get_height();

    if (width <= 0 || height <= 0) {
      return {
        type: 'heic-error',
        id: request.id,
        code: 'CORRUPT_OR_TRUNCATED',
        message:
          "This HEIC photo has invalid dimensions and couldn't be decoded.",
      };
    }

    const rgba = new Uint8ClampedArray(width * height * 4);
    const displayed = await new Promise<boolean>((resolve) => {
      primary.display({ data: rgba, width, height }, (result) => {
        resolve(result !== null);
      });
    });

    if (!displayed) {
      return {
        type: 'heic-error',
        id: request.id,
        code: 'CORRUPT_OR_TRUNCATED',
        message:
          "This HEIC photo couldn't be decoded. It may be damaged or use an unsupported profile.",
      };
    }

    convertHdrOrWideGamutRgbaToSrgb8(rgba, metadata.nclx);

    const imageSource: ImageBitmapSource =
      typeof ImageData !== 'undefined'
        ? new ImageData(rgba, width, height)
        : ({ data: rgba, width, height } as unknown as ImageBitmapSource);

    const rawBitmap = await deps.createBitmap(imageSource);
    const originalSize = { width: rawBitmap.width, height: rawBitmap.height };
    const scaled = computeScaledDimensions(rawBitmap.width, rawBitmap.height);

    if (!scaled.wasDownscaled) {
      return {
        type: 'heic-decoded',
        id: request.id,
        bitmap: rawBitmap,
        width: rawBitmap.width,
        height: rawBitmap.height,
        wasDownscaled: false,
        originalSize,
      };
    }

    try {
      const resized = await deps.createBitmap(rawBitmap, {
        resizeWidth: scaled.width,
        resizeHeight: scaled.height,
        resizeQuality: 'high',
      });
      return {
        type: 'heic-decoded',
        id: request.id,
        bitmap: resized,
        width: resized.width,
        height: resized.height,
        wasDownscaled: true,
        originalSize,
      };
    } finally {
      rawBitmap.close?.();
    }
  } catch {
    return {
      type: 'heic-error',
      id: request.id,
      code: 'CORRUPT_OR_TRUNCATED',
      message:
        "This HEIC photo couldn't be opened. Please retry or try another file.",
    };
  } finally {
    for (const img of images) {
      try {
        img.free();
      } catch {
        // Ignore cleanup errors for partially decoded handles
      }
    }
    if (decoder.decoder && typeof libheif.heif_context_free === 'function') {
      try {
        libheif.heif_context_free(decoder.decoder);
      } catch {
        // Ignore context cleanup errors
      }
      decoder.decoder = null;
    }
  }
}
