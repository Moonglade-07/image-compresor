import { describe, expect, it } from 'vitest';
import { buildOutputFilename } from '../encode';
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
    expect(result.quality).toBe(0.65);
    // Next 1% step up exceeds 2 MB
    expect(500_000 + Math.pow(result.quality + 0.01, 2) * 3_500_000).toBeGreaterThanOrEqual(
      TARGET_MAX_BYTES,
    );
    expect(probedQualities.length).toBeLessThanOrEqual(10);
    expect(probedQualities.length).toBeGreaterThanOrEqual(6);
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

  it('preserves stepped-down fitDimensions in manual mode and never returns >= 2,000,000 bytes', async () => {
    const manualDims: Array<[number, number]> = [];
    const createSurface: CreateSurfaceFn = (w, h) => {
      manualDims.push([w, h]);
      return {
        encode: async (q) => {
          // Only stepped-down 2400x3600 (from 3000x4500) fits under 2 MB up to q=0.72
          const area = w * h;
          const size = Math.round(area * (0.1 + q * 0.17));
          return makeMockBlob(size);
        },
        dispose: () => undefined,
      };
    };

    const autoResult = await runEncodeSearch(
      {
        crop: { x: 0, y: 0, width: 3000, height: 4500 },
        format: 'image/jpeg',
        mode: 'auto',
        quality: 1,
      },
      createSurface,
      () => false,
    );

    expect(autoResult.wasResizedToFit).toBe(true);
    expect(autoResult.width).toBeLessThan(3000);
    expect(autoResult.blob.size).toBeLessThan(TARGET_MAX_BYTES);

    manualDims.length = 0;

    // Requesting quality above twoMbQuality is clamped to capQuality at the fitted dimensions
    const manualCapped = await runEncodeSearch(
      {
        crop: { x: 0, y: 0, width: 3000, height: 4500 },
        format: 'image/jpeg',
        mode: 'manual',
        quality: 1,
        fitDimensions: { width: autoResult.width, height: autoResult.height },
        maxAllowedQuality: autoResult.twoMbQuality,
      },
      createSurface,
      () => false,
    );

    expect(manualDims).toEqual([[autoResult.width, autoResult.height]]);
    expect(manualCapped.wasResizedToFit).toBe(true);
    expect(manualCapped.quality).toBe(autoResult.twoMbQuality);
    expect(manualCapped.blob.size).toBeLessThan(TARGET_MAX_BYTES);

    // Lowering quality keeps stepped-down dimensions instead of reverting to 3000x4500
    const manualSmaller = await runEncodeSearch(
      {
        crop: { x: 0, y: 0, width: 3000, height: 4500 },
        format: 'image/jpeg',
        mode: 'manual',
        quality: 0.45,
        fitDimensions: { width: autoResult.width, height: autoResult.height },
        maxAllowedQuality: autoResult.twoMbQuality,
      },
      createSurface,
      () => false,
    );

    expect(manualSmaller.width).toBe(autoResult.width);
    expect(manualSmaller.height).toBe(autoResult.height);
    expect(manualSmaller.quality).toBe(0.45);
    expect(manualSmaller.blob.size).toBeLessThan(TARGET_MAX_BYTES);
  });

  it('enforces hard < 2 MB safety invariant in manual mode even without precomputed fitDimensions or when a sample spikes', async () => {
    const createSurface: CreateSurfaceFn = (w, h) => ({
      encode: async (q) => {
        const size = Math.round(w * h * (0.05 + q * 0.35));
        return makeMockBlob(size);
      },
      dispose: () => undefined,
    });

    // Without fitDimensions, manual mode discovers cap first and caps quality < 2 MB
    const discovered = await runEncodeSearch(
      {
        crop: { x: 0, y: 0, width: 2400, height: 3600 },
        format: 'image/jpeg',
        mode: 'manual',
        quality: 0.99,
      },
      createSurface,
      () => false,
    );

    expect(discovered.blob.size).toBeLessThan(TARGET_MAX_BYTES);
    expect(discovered.quality).toBeLessThanOrEqual(discovered.twoMbQuality);

    // Even if maxAllowedQuality was passed optimistically high, manual mode steps quality down
    const spiked = await runEncodeSearch(
      {
        crop: { x: 0, y: 0, width: 2400, height: 3600 },
        format: 'image/jpeg',
        mode: 'manual',
        quality: 0.9,
        fitDimensions: { width: 2400, height: 3600 },
        maxAllowedQuality: 1,
      },
      createSurface,
      () => false,
    );

    expect(spiked.blob.size).toBeLessThan(TARGET_MAX_BYTES);
    expect(spiked.quality).toBeLessThan(0.9);
    expect(spiked.twoMbQuality).toBe(spiked.quality);
  });
});

describe('buildOutputFilename', () => {
  it('sanitizes paths, forbidden characters, multiple dots, dotfiles, trailing punctuation, and length', () => {
    expect(buildOutputFilename('vacation.jpg', 'image/jpeg')).toBe(
      'vacation-4x6.jpg',
    );
    expect(buildOutputFilename('a.b.c.jpg', 'image/webp')).toBe(
      'a.b.c-4x6.webp',
    );
    expect(buildOutputFilename('photofile', 'image/avif')).toBe(
      'photofile-4x6.avif',
    );
    expect(buildOutputFilename('.hidden', 'image/jpeg')).toBe('photo-4x6.jpg');
    expect(buildOutputFilename('.jpg', 'image/jpeg')).toBe('photo-4x6.jpg');
    expect(buildOutputFilename('.gitignore', 'image/jpeg')).toBe('photo-4x6.jpg');
    expect(buildOutputFilename('.hidden.jpg', 'image/jpeg')).toBe('hidden-4x6.jpg');
    expect(
      buildOutputFilename('my..bad name (v1).photo.png', 'image/jpeg'),
    ).toBe('my.bad name (v1).photo-4x6.jpg');
    expect(buildOutputFilename('...', 'image/jpeg')).toBe('photo-4x6.jpg');
    expect(buildOutputFilename('///', 'image/jpeg')).toBe('photo-4x6.jpg');
    expect(
      buildOutputFilename('C:\\Users\\Alice\\summer:trip?.png', 'image/jpeg'),
    ).toBe('summertrip-4x6.jpg');
    expect(
      buildOutputFilename('/tmp/dir/\x00bad*name|<1>.heic', 'image/webp'),
    ).toBe('badname1-4x6.webp');
    expect(buildOutputFilename('my-photo--- .jpg', 'image/jpeg')).toBe(
      'my-photo-4x6.jpg',
    );

    const longStem = 'a'.repeat(80);
    const longOut = buildOutputFilename(`${longStem}.jpg`, 'image/jpeg');
    expect(longOut).toBe(`${'a'.repeat(64)}-4x6.jpg`);

    // Windows reserved names (bare or before dots, case-insensitive)
    for (const reserved of [
      'CON',
      'con.jpg',
      'PRN.png',
      'aux.webp',
      'nul.heic',
      'COM1.jpg',
      'com9.backup.jpg',
      'LPT1.JPG',
      'lpt9',
      '  con . .jpg',
    ]) {
      expect(buildOutputFilename(reserved, 'image/jpeg')).toBe('photo-4x6.jpg');
    }

    // Trailing dots & spaces stripped even after length cap
    expect(buildOutputFilename('vacation photo . . . .jpg', 'image/jpeg')).toBe(
      'vacation photo-4x6.jpg',
    );

    // Long Unicode names capped safely by UTF-8 bytes without splitting surrogate pairs
    const utf8Len = (value: string) => new TextEncoder().encode(value).length;
    const emojiName = `${'🌸'.repeat(50)}.jpg`;
    const emojiOut = buildOutputFilename(emojiName, 'image/jpeg');
    expect(emojiOut).toMatch(/-4x6\.jpg$/);
    expect(utf8Len(emojiOut)).toBeLessThanOrEqual(89);
    expect(emojiOut.includes('\uFFFD')).toBe(false);
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        emojiOut,
      ),
    ).toBe(false);

    const cjkName = `${'写真テスト'.repeat(20)}.png`;
    const cjkOut = buildOutputFilename(cjkName, 'image/jpeg');
    expect(utf8Len(cjkOut)).toBeLessThanOrEqual(89);
    expect(cjkOut).toMatch(/-4x6\.jpg$/);
  });
});
