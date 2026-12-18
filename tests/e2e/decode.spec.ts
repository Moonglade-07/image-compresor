import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const FIXTURES_DIR = path.resolve(process.cwd(), 'tests/fixtures');

interface CornerSample {
  width: number;
  height: number;
  wasDownscaled: boolean;
  originalSize: { width: number; height: number };
  topLeft: [number, number, number, number];
  topRight: [number, number, number, number];
  bottomLeft: [number, number, number, number];
  bottomRight: [number, number, number, number];
}

async function sampleDecodedCorners(
  page: Page,
  insetFraction = 0.05,
): Promise<CornerSample> {
  return page.evaluate((inset) => {
    const win = window as Window & {
      __lastDecodedImage?: {
        bitmap: ImageBitmap;
        width: number;
        height: number;
        wasDownscaled: boolean;
        originalSize: { width: number; height: number };
      };
    };
    const decoded = win.__lastDecodedImage;
    if (!decoded) {
      throw new Error('Expected __lastDecodedImage to be present');
    }

    const canvas = document.createElement('canvas');
    canvas.width = decoded.width;
    canvas.height = decoded.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('2D context unavailable');
    }
    ctx.drawImage(decoded.bitmap, 0, 0);

    const readAt = (x: number, y: number): [number, number, number, number] => {
      const px = ctx.getImageData(x, y, 1, 1).data;
      return [px[0], px[1], px[2], px[3]];
    };

    const dx = Math.max(2, Math.floor(decoded.width * inset));
    const dy = Math.max(2, Math.floor(decoded.height * inset));

    const result: CornerSample = {
      width: decoded.width,
      height: decoded.height,
      wasDownscaled: decoded.wasDownscaled,
      originalSize: decoded.originalSize,
      topLeft: readAt(dx, dy),
      topRight: readAt(decoded.width - 1 - dx, dy),
      bottomLeft: readAt(dx, decoded.height - 1 - dy),
      bottomRight: readAt(decoded.width - 1 - dx, decoded.height - 1 - dy),
    };

    canvas.width = 0;
    canvas.height = 0;
    return result;
  }, insetFraction);
}

function assertUprightQuadrants(sample: CornerSample): void {
  const [tlR, tlG, tlB] = sample.topLeft;
  const [trR, trG, trB] = sample.topRight;
  const [blR, blG, blB] = sample.bottomLeft;
  const [brR, brG, brB] = sample.bottomRight;

  // Top-Left: Red
  expect(tlR).toBeGreaterThan(180);
  expect(tlG).toBeLessThan(70);
  expect(tlB).toBeLessThan(70);

  // Top-Right: Green
  expect(trG).toBeGreaterThan(180);
  expect(trR).toBeLessThan(70);
  expect(trB).toBeLessThan(70);

  // Bottom-Left: Blue
  expect(blB).toBeGreaterThan(180);
  expect(blR).toBeLessThan(70);
  expect(blG).toBeLessThan(70);

  // Bottom-Right: Yellow
  expect(brR).toBeGreaterThan(180);
  expect(brG).toBeGreaterThan(180);
  expect(brB).toBeLessThan(70);
}

test.describe('Real image decoding & orientation in Chromium', () => {
  test('does not load HEIC worker/libheif on startup or JPEG upload, and decodes EXIF-rotated JPEG upright', async ({
    page,
  }) => {
    const requestedUrls: string[] = [];
    page.on('request', (req) => requestedUrls.push(req.url()));

    await page.goto('/');
    await expect(
      page.getByRole('heading', { name: 'Crop to 4×6. Keep it under 2 MB.' }),
    ).toBeVisible();

    const input = page.locator('input[type="file"]');
    await input.setInputFiles(path.join(FIXTURES_DIR, 'exif-rotated.jpg'));

    const live = page.locator('[aria-live="polite"]');
    await expect(live).toContainText('exif-rotated.jpg — 80 × 160');

    expect(
      requestedUrls.some(
        (u) => u.includes('libheif') || u.includes('heic.worker'),
      ),
    ).toBe(false);

    const sample = await sampleDecodedCorners(page, 0.15);
    expect(sample.width).toBe(80);
    expect(sample.height).toBe(160);
    expect(sample.wasDownscaled).toBe(false);
    assertUprightQuadrants(sample);
  });

  test('decodes a 40 MP EXIF-rotated JPEG upright and downscales under 16.7M pixels', async ({
    page,
  }) => {
    await page.goto('/');

    const input = page.locator('input[type="file"]');
    await input.setInputFiles(
      path.join(FIXTURES_DIR, 'large-40mp-rotated.jpg'),
    );

    const live = page.locator('[aria-live="polite"]');
    await expect(live).toContainText('large-40mp-rotated.jpg', {
      timeout: 30_000,
    });
    await expect(live).toContainText('scaled from 5000 × 8000', {
      timeout: 30_000,
    });

    const sample = await sampleDecodedCorners(page, 0.15);
    expect(sample.wasDownscaled).toBe(true);
    expect(sample.originalSize).toEqual({ width: 5000, height: 8000 });
    expect(sample.height).toBeGreaterThan(sample.width);
    expect(sample.width * sample.height).toBeLessThanOrEqual(16_777_216);
    assertUprightQuadrants(sample);
  });

  test('lazy-loads libheif worker chunk and decodes 10 MB sideways HEIC upright once', async ({
    page,
  }) => {
    const requestedUrls: string[] = [];
    page.on('request', (req) => requestedUrls.push(req.url()));

    await page.goto('/');
    expect(
      requestedUrls.some((u) => u.includes('libheif')),
    ).toBe(false);

    const input = page.locator('input[type="file"]');
    const startMs = performance.now();
    await input.setInputFiles(path.join(FIXTURES_DIR, 'sideways-10mb.heic'));

    const live = page.locator('[aria-live="polite"]');
    await expect(live.locator('[role="progressbar"]')).toBeVisible({
      timeout: 10_000,
    });
    await expect(live).toContainText('sideways-10mb.heic');

    await expect(live).toContainText('sideways-10mb.heic — 2640 × 3520', {
      timeout: 45_000,
    });
    const elapsedMs = Math.round(performance.now() - startMs);
    console.log(`[HEIC 10MB metric] decode_time_ms=${elapsedMs}`);

    expect(
      requestedUrls.some((u) => u.includes('libheif')),
    ).toBe(true);

    const sample = await sampleDecodedCorners(page, 0.04);
    expect(sample.width).toBe(2640);
    expect(sample.height).toBe(3520);
    expect(sample.wasDownscaled).toBe(false);
    assertUprightQuadrants(sample);
  });

  test('selects primary image in multi-image HEIC and converts 10-bit HDR HEIC to sRGB 8-bit', async ({
    page,
  }) => {
    await page.goto('/');
    const input = page.locator('input[type="file"]');
    const live = page.locator('[aria-live="polite"]');

    await input.setInputFiles(path.join(FIXTURES_DIR, 'multi-image.heic'));
    await expect(live).toContainText('multi-image.heic — 80 × 160', {
      timeout: 30_000,
    });
    const multiSample = await sampleDecodedCorners(page, 0.15);
    assertUprightQuadrants(multiSample);

    await input.setInputFiles(path.join(FIXTURES_DIR, 'hdr-10bit.heic'));
    await expect(live).toContainText('hdr-10bit.heic — 64 × 128', {
      timeout: 30_000,
    });
    const hdrSample = await sampleDecodedCorners(page, 0.15);
    assertUprightQuadrants(hdrSample);
  });

  test('cancels and replaces in-flight HEIC worker cleanly', async ({ page }) => {
    await page.goto('/');
    const input = page.locator('input[type="file"]');
    const live = page.locator('[aria-live="polite"]');

    await input.setInputFiles(path.join(FIXTURES_DIR, 'sideways-10mb.heic'));
    await expect(live.locator('[role="progressbar"]')).toBeVisible({
      timeout: 10_000,
    });

    await input.setInputFiles(path.join(FIXTURES_DIR, 'exif-rotated.jpg'));
    await expect(live).toContainText('exif-rotated.jpg — 80 × 160', {
      timeout: 15_000,
    });

    // Wait briefly to confirm aborted 10MB worker never overwrites result
    await page.waitForTimeout(500);
    await expect(live).toContainText('exif-rotated.jpg — 80 × 160');
  });
});
