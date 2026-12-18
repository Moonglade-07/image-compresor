import { describe, expect, it } from 'vitest';
import {
  EncodeCancelledError,
  TARGET_MAX_BYTES,
  runEncodeSearch,
  type CreateSurfaceFn,
} from '../encodeCore';

function makeMockBlob(size: number, type = 'image/jpeg'): Blob {
  return {
    size,
    type,
  } as Blob;
}

describe('runEncodeSearch', () => {
  it('returns max quality immediately when full resolution fits under 2 MB', async () => {
    const createSurface: CreateSurfaceFn = () => ({
      encode: async () => makeMockBlob(850_000),
      dispose: () => undefined,
    });

    const result = await runEncodeSearch(
      {
        crop: { x: 0, y: 0, width: 2000, height: 3000 },
        format: 'image/jpeg',
        mode: 'auto',
        quality: 1,
      },
      createSurface,
      () => false,
    );

    expect(result.fitsAtMaxQuality).toBe(true);
    expect(result.wasResizedToFit).toBe(false);
    expect(result.quality).toBe(1);
    expect(result.width).toBe(2000);
    expect(result.height).toBe(3000);
    expect(result.blob.size).toBe(850_000);
  });

  it('binary-searches ~8 iterations for the highest quality under 2,000,000 bytes', async () => {
    const probedQualities: number[] = [];
    const createSurface: CreateSurfaceFn = () => ({
      encode: async (q) => {
        probedQualities.push(q);
        // Simulate 4,000,000 bytes at q=1.0, ~1,900,000 around q=0.72
        const size = Math.round(500_000 + q * q * 3_500_000);
        return makeMockBlob(size);
      },
      dispose: () => undefined,
    });

    const result = await runEncodeSearch(
      {
        crop: { x: 0, y: 0, width: 2400, height: 3600 },
        format: 'image/jpeg',
        mode: 'auto',
        quality: 1,
      },
      createSurface,
      () => false,
    );

    expect(result.fitsAtMaxQuality).toBe(false);
    expect(result.wasResizedToFit).toBe(false);
    expect(result.blob.size).toBeLessThan(TARGET_MAX_BYTES);
    expect(result.quality).toBeGreaterThanOrEqual(0.6);
    expect(result.quality).toBeLessThan(0.7);
    // 1.0 probe + 0.4 floor probe + 8 binary search probes = 10 probes
    expect(probedQualities.length).toBe(10);
  });

  it('steps dimensions down while maintaining exact 2:3 integer dimensions if quality floor 0.4 exceeds 2 MB', async () => {
    const seenDims: Array<[number, number]> = [];
    const createSurface: CreateSurfaceFn = (w, h) => {
      seenDims.push([w, h]);
      return {
        encode: async (q) => {
          const area = w * h;
          const size = Math.round((area / 3) * (0.3 + q));
          return makeMockBlob(size);
        },
        dispose: () => undefined,
      };
    };

    const result = await runEncodeSearch(
      {
        crop: { x: 0, y: 0, width: 3200, height: 4800 },
        format: 'image/jpeg',
        mode: 'auto',
        quality: 1,
      },
      createSurface,
      () => false,
    );

    expect(seenDims.length).toBeGreaterThan(1);
    expect(result.wasResizedToFit).toBe(true);
    expect(result.width).toBeLessThan(3200);
    expect(result.width * 3).toBe(result.height * 2);
    expect(result.blob.size).toBeLessThan(TARGET_MAX_BYTES);
  });

  it('throws EncodeCancelledError when cancelled mid-search', async () => {
    let cancelled = false;
    let calls = 0;

    const createSurface: CreateSurfaceFn = () => ({
      encode: async () => {
        calls += 1;
        if (calls === 2) cancelled = true;
        return makeMockBlob(3_500_000);
      },
      dispose: () => undefined,
    });

    await expect(
      runEncodeSearch(
        {
          crop: { x: 0, y: 0, width: 2000, height: 3000 },
          format: 'image/jpeg',
          mode: 'auto',
          quality: 1,
        },
        createSurface,
        () => cancelled,
      ),
    ).rejects.toBeInstanceOf(EncodeCancelledError);
  });
});
