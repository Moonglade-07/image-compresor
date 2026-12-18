import { describe, expect, it, vi } from 'vitest';
import type {
  LibheifImageData,
  LibheifImageHandle,
  LibheifModule,
} from 'libheif-js/libheif-wasm/libheif-bundle.mjs';
import { SAFE_CANVAS_MAX_PIXELS } from '../../lib/decodeTypes';
import { handleHeicWorkerMessage } from '../heicWorkerHandler';

function makeMockHandle({
  width,
  height,
  isPrimary,
  pixels,
  displayFails = false,
}: {
  width: number;
  height: number;
  isPrimary: boolean;
  pixels?: Uint8ClampedArray;
  displayFails?: boolean;
}): LibheifImageHandle & { free: ReturnType<typeof vi.fn<() => void>> } {
  return {
    get_width: () => width,
    get_height: () => height,
    is_primary: () => isPrimary,
    has_alpha_channel: () => false,
    free: vi.fn<() => void>(),
    display: (
      imageData: LibheifImageData,
      cb: (result: LibheifImageData | null) => void,
    ) => {
      if (displayFails) {
        cb(null);
        return;
      }
      if (pixels) {
        imageData.data.set(pixels);
      }
      cb(imageData);
    },
  };
}

function makeMockBitmap(width: number, height: number) {
  return {
    width,
    height,
    close: vi.fn<() => void>(),
  } as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn<() => void>> };
}

describe('handleHeicWorkerMessage (worker contract)', () => {
  it('selects the primary image in multi-image/Live Photo HEICs and frees all handles', async () => {
    const secondary = makeMockHandle({
      width: 64,
      height: 64,
      isPrimary: false,
    });
    const primary = makeMockHandle({
      width: 120,
      height: 240,
      isPrimary: true,
    });
    const contextFree = vi.fn();
    const decoderObj = {
      decoder: { ptr: 1 },
      decode: () => [secondary, primary],
    };

    const libheifMock: LibheifModule = {
      HeifDecoder: vi.fn(function () {
        return decoderObj;
      }) as unknown as LibheifModule['HeifDecoder'],
      heif_context_free: contextFree,
    };

    const createBitmap = vi.fn(async (src: ImageBitmapSource) => {
      const data = src as { width: number; height: number };
      return makeMockBitmap(data.width, data.height);
    });

    const response = await handleHeicWorkerMessage(
      {
        type: 'decode-heic',
        id: 'req-1',
        buffer: new ArrayBuffer(16),
      },
      {
        loadLibheif: async () => libheifMock,
        createBitmap,
      },
    );

    expect(response).toMatchObject({
      type: 'heic-decoded',
      id: 'req-1',
      width: 120,
      height: 240,
      wasDownscaled: false,
      originalSize: { width: 120, height: 240 },
    });
    expect(secondary.free).toHaveBeenCalledTimes(1);
    expect(primary.free).toHaveBeenCalledTimes(1);
    expect(contextFree).toHaveBeenCalledTimes(1);
  });

  it('downscales HEIC images exceeding SAFE_CANVAS_MAX_PIXELS and closes intermediate bitmap', async () => {
    const primary = makeMockHandle({
      width: 4000,
      height: 5000, // 20M px > 16.7M
      isPrimary: true,
    });
    const libheifMock: LibheifModule = {
      HeifDecoder: vi.fn(function () {
        return { decoder: {}, decode: () => [primary] };
      }) as unknown as LibheifModule['HeifDecoder'],
    };

    const rawBitmap = makeMockBitmap(4000, 5000);
    const resizedBitmap = makeMockBitmap(3663, 4579);
    const createBitmap = vi
      .fn()
      .mockResolvedValueOnce(rawBitmap)
      .mockResolvedValueOnce(resizedBitmap);

    const response = await handleHeicWorkerMessage(
      {
        type: 'decode-heic',
        id: 'req-large',
        buffer: new ArrayBuffer(16),
      },
      {
        loadLibheif: async () => libheifMock,
        createBitmap,
      },
    );

    expect(response.type).toBe('heic-decoded');
    if (response.type === 'heic-decoded') {
      expect(response.wasDownscaled).toBe(true);
      expect(response.originalSize).toEqual({ width: 4000, height: 5000 });
      expect(response.width * response.height).toBeLessThanOrEqual(
        SAFE_CANVAS_MAX_PIXELS,
      );
      expect(rawBitmap.close).toHaveBeenCalledTimes(1);
    }
  });

  it('returns typed heic-error when decoder yields no images, fails display, or fails to load', async () => {
    const emptyLibheif: LibheifModule = {
      HeifDecoder: vi.fn(function () {
        return { decoder: {}, decode: () => [] };
      }) as unknown as LibheifModule['HeifDecoder'],
    };

    const r1 = await handleHeicWorkerMessage(
      { type: 'decode-heic', id: 'req-empty', buffer: new ArrayBuffer(8) },
      { loadLibheif: async () => emptyLibheif, createBitmap: vi.fn() },
    );
    expect(r1).toMatchObject({
      type: 'heic-error',
      id: 'req-empty',
      code: 'CORRUPT_OR_TRUNCATED',
    });

    const failingDisplayHandle = makeMockHandle({
      width: 10,
      height: 10,
      isPrimary: true,
      displayFails: true,
    });
    const failLibheif: LibheifModule = {
      HeifDecoder: vi.fn(function () {
        return { decoder: {}, decode: () => [failingDisplayHandle] };
      }) as unknown as LibheifModule['HeifDecoder'],
    };
    const r2 = await handleHeicWorkerMessage(
      { type: 'decode-heic', id: 'req-disp', buffer: new ArrayBuffer(8) },
      { loadLibheif: async () => failLibheif, createBitmap: vi.fn() },
    );
    expect(r2).toMatchObject({
      type: 'heic-error',
      id: 'req-disp',
      code: 'CORRUPT_OR_TRUNCATED',
    });
    expect(failingDisplayHandle.free).toHaveBeenCalledTimes(1);

    const r3 = await handleHeicWorkerMessage(
      { type: 'decode-heic', id: 'req-load', buffer: new ArrayBuffer(8) },
      {
        loadLibheif: async () => {
          throw new Error('chunk failed');
        },
        createBitmap: vi.fn(),
      },
    );
    expect(r3).toMatchObject({
      type: 'heic-error',
      id: 'req-load',
      code: 'CORRUPT_OR_TRUNCATED',
    });
  });

  it('returns error on unsupported worker request type', async () => {
    const res = await handleHeicWorkerMessage(
      { type: 'unknown' as 'decode-heic', id: 'req-bad', buffer: new ArrayBuffer(0) },
      { loadLibheif: vi.fn(), createBitmap: vi.fn() },
    );
    expect(res).toMatchObject({
      type: 'heic-error',
      id: 'req-bad',
      code: 'CORRUPT_OR_TRUNCATED',
    });
  });
});
