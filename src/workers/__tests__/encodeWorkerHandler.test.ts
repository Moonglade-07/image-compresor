import { describe, expect, it, vi } from 'vitest';
import type { CreateSurfaceFn } from '../../lib/encodeCore';
import {
  createEncodeWorkerState,
  processEncodeWorkerMessage,
} from '../encodeWorkerHandler';

describe('processEncodeWorkerMessage (worker contract)', () => {
  it('stores source bitmap, closes superseded source, and returns exact 2:3 encode-result', async () => {
    const state = createEncodeWorkerState();
    const firstBitmap = {
      width: 100,
      height: 150,
      close: vi.fn(),
    } as unknown as ImageBitmap;
    const secondBitmap = {
      width: 800,
      height: 1200,
      close: vi.fn(),
    } as unknown as ImageBitmap;

    await processEncodeWorkerMessage(
      { type: 'set-source', sourceId: 's1', bitmap: firstBitmap },
      state,
    );
    await processEncodeWorkerMessage(
      { type: 'set-source', sourceId: 's2', bitmap: secondBitmap },
      state,
    );

    expect(firstBitmap.close).toHaveBeenCalledTimes(1);

    const mockSurfaceFactory = (): CreateSurfaceFn => () => ({
      encode: async () => new Blob([new Uint8Array(1234)], { type: 'image/jpeg' }),
      dispose: () => undefined,
    });

    const response = await processEncodeWorkerMessage(
      {
        type: 'encode',
        id: 'job-1',
        sourceId: 's2',
        crop: { x: 0, y: 0, width: 800, height: 1200 },
        format: 'image/jpeg',
        mode: 'auto',
        quality: 1,
      },
      state,
      mockSurfaceFactory,
    );

    expect(response).toMatchObject({
      type: 'encode-result',
      id: 'job-1',
      format: 'image/jpeg',
      width: 800,
      height: 1200,
      fitsAtMaxQuality: true,
    });
  });

  it('cancels stale encode job by id when a newer job or cancel arrives', async () => {
    const state = createEncodeWorkerState();
    const bitmap = { width: 800, height: 1200, close: vi.fn() } as unknown as ImageBitmap;
    await processEncodeWorkerMessage(
      { type: 'set-source', sourceId: 's1', bitmap },
      state,
    );

    const surfaceFactory = (): CreateSurfaceFn => () => ({
      encode: async () => {
        // Simulate newer job arriving while job-old is mid-encode
        state.latestJobId = 'job-new';
        return new Blob([new Uint8Array(5_000_000)], { type: 'image/jpeg' });
      },
      dispose: () => undefined,
    });

    const res = await processEncodeWorkerMessage(
      {
        type: 'encode',
        id: 'job-old',
        sourceId: 's1',
        crop: { x: 0, y: 0, width: 800, height: 1200 },
        format: 'image/jpeg',
        mode: 'auto',
        quality: 1,
      },
      state,
      surfaceFactory,
    );

    expect(res).toEqual({
      type: 'encode-cancelled',
      id: 'job-old',
    });
  });

  it('returns encode-error when sourceId mismatches or is missing', async () => {
    const state = createEncodeWorkerState();
    const res = await processEncodeWorkerMessage(
      {
        type: 'encode',
        id: 'job-missing',
        sourceId: 'nonexistent',
        crop: { x: 0, y: 0, width: 200, height: 300 },
        format: 'image/jpeg',
        mode: 'auto',
        quality: 1,
      },
      state,
    );
    expect(res).toMatchObject({
      type: 'encode-error',
      id: 'job-missing',
    });
  });

  it('forwards fitDimensions and maxAllowedQuality for manual encodes', async () => {
    const state = createEncodeWorkerState();
    const bitmap = { width: 2400, height: 3600, close: vi.fn() } as unknown as ImageBitmap;
    await processEncodeWorkerMessage(
      { type: 'set-source', sourceId: 's1', bitmap },
      state,
    );

    const seenDims: Array<[number, number, number]> = [];
    const surfaceFactory = (): CreateSurfaceFn => (w, h) => ({
      encode: async (q) => {
        seenDims.push([w, h, q]);
        return new Blob([new Uint8Array(500_000)], { type: 'image/jpeg' });
      },
      dispose: () => undefined,
    });

    const res = await processEncodeWorkerMessage(
      {
        type: 'encode',
        id: 'job-manual',
        sourceId: 's1',
        crop: { x: 0, y: 0, width: 2400, height: 3600 },
        format: 'image/jpeg',
        mode: 'manual',
        quality: 0.95,
        fitDimensions: { width: 1600, height: 2400 },
        maxAllowedQuality: 0.72,
      },
      state,
      surfaceFactory,
    );

    expect(seenDims).toEqual([[1600, 2400, 0.72]]);
    expect(res).toMatchObject({
      type: 'encode-result',
      id: 'job-manual',
      width: 1600,
      height: 2400,
      quality: 0.72,
      twoMbQuality: 0.72,
      maxAllowedQuality: 0.72,
      wasResizedToFit: true,
    });
  });
});
