import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const FIXTURES_DIR = path.resolve(process.cwd(), 'tests/fixtures');

const decodeConsoleIssues = new WeakMap<
  Page,
  { csp: string[]; errors: string[]; warnings: string[]; pageErrors: string[] }
>();

test.beforeEach(async ({ page }) => {
  const bucket = {
    csp: [] as string[],
    errors: [] as string[],
    warnings: [] as string[],
    pageErrors: [] as string[],
  };
  decodeConsoleIssues.set(page, bucket);
  page.on('pageerror', (err) => bucket.pageErrors.push(err.message));
  page.on('console', (msg) => {
    const text = msg.text();
    if (/content[- ]security[- ]policy/i.test(text)) {
      bucket.csp.push(text);
    }
    if (msg.type() === 'error') {
      bucket.errors.push(text);
    } else if (msg.type() === 'warning') {
      bucket.warnings.push(text);
    }
  });
});

test.afterEach(async ({ page }) => {
  const bucket = decodeConsoleIssues.get(page);
  if (!bucket) return;
  expect(bucket.csp, 'No Content Security Policy console messages allowed').toEqual([]);
  expect(bucket.errors, 'No console errors allowed').toEqual([]);
  expect(bucket.warnings, 'No console warnings allowed').toEqual([]);
  expect(bucket.pageErrors, 'No uncaught page errors allowed').toEqual([]);
});

interface CornerSample {
  width: number;
  height: number;
  topLeft: [number, number, number, number];
  topRight: [number, number, number, number];
  bottomLeft: [number, number, number, number];
  bottomRight: [number, number, number, number];
  center: [number, number, number, number];
}

async function downloadAndSampleExport(
  page: Page,
  insetFraction = 0.05,
): Promise<{ bytes: number; mimeHint: string; sample: CornerSample }> {
  const downloadLink = page.locator('a.crop-editor__download');
  await expect(downloadLink).toBeVisible({ timeout: 45_000 });

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    downloadLink.click(),
  ]);

  const filePath = await download.path();
  if (!filePath) {
    throw new Error('Download path was null');
  }
  const buffer = fs.readFileSync(filePath);
  const filename = download.suggestedFilename();
  const mimeHint = filename.endsWith('.webp')
    ? 'image/webp'
    : filename.endsWith('.avif')
      ? 'image/avif'
      : 'image/jpeg';

  const base64 = buffer.toString('base64');

  const sample = await page.evaluate(
    async ({ b64, mime, inset }) => {
      const binStr = atob(b64);
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i += 1) {
        bytes[i] = binStr.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: mime });
      const bitmap = await createImageBitmap(blob, {
        imageOrientation: 'from-image',
      });

      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        throw new Error('2D context unavailable');
      }
      ctx.drawImage(bitmap, 0, 0);

      const readAt = (x: number, y: number): [number, number, number, number] => {
        const px = ctx.getImageData(x, y, 1, 1).data;
        return [px[0], px[1], px[2], px[3]];
      };

      const dx = Math.max(2, Math.floor(bitmap.width * inset));
      const dy = Math.max(2, Math.floor(bitmap.height * inset));

      const out: CornerSample = {
        width: bitmap.width,
        height: bitmap.height,
        topLeft: readAt(dx, dy),
        topRight: readAt(bitmap.width - 1 - dx, dy),
        bottomLeft: readAt(dx, bitmap.height - 1 - dy),
        bottomRight: readAt(bitmap.width - 1 - dx, bitmap.height - 1 - dy),
        center: readAt(
          Math.floor(bitmap.width / 2),
          Math.floor(bitmap.height / 2),
        ),
      };

      bitmap.close();
      canvas.width = 0;
      canvas.height = 0;
      return out;
    },
    { b64: base64, mime: mimeHint, inset: insetFraction },
  );

  return { bytes: buffer.length, mimeHint, sample };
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

test.describe('Crop editor & encoder E2E with real fixtures', () => {
  test('does not fetch HEIC chunk on JPEG upload, exports exact 2:3 upright JPEG, and shows low-resolution notice', async ({
    page,
  }) => {
    const requestedUrls: string[] = [];
    page.on('request', (req) => requestedUrls.push(req.url()));

    await page.goto('/');
    await expect(
      page.getByRole('heading', { name: 'Crop to 4×6. Keep it under 2 MB.' }),
    ).toBeVisible();

    await page
      .locator('input[type="file"]')
      .setInputFiles(path.join(FIXTURES_DIR, 'exif-rotated.jpg'));

    await expect(
      page.getByRole('application', { name: '2 by 3 portrait crop frame' }),
    ).toBeVisible();
    await expect(page.getByText(/Low resolution/i)).toBeVisible();
    await expect(
      page.getByText('Fits under 2 MB at max quality — nothing is lost.'),
    ).toBeVisible({ timeout: 15_000 });

    expect(
      requestedUrls.some(
        (u) => u.includes('libheif') || u.includes('heic.worker'),
      ),
    ).toBe(false);

    const { bytes, sample } = await downloadAndSampleExport(page, 0.12);
    expect(bytes).toBeLessThan(2_000_000);
    expect(sample.width).toBe(80);
    expect(sample.height).toBe(120);
    expect(sample.width * 3).toBe(sample.height * 2);
    assertUprightQuadrants(sample);
  });

  test('prefetches HEIC worker on dragenter without blocking', async ({
    page,
  }) => {
    const requestedUrls: string[] = [];
    page.on('request', (req) => requestedUrls.push(req.url()));

    await page.goto('/');
    const dropzone = page.locator('.dropzone');
    await dropzone.dispatchEvent('dragenter');

    await expect
      .poll(() =>
        requestedUrls.some(
          (u) => u.includes('heic.worker') || u.includes('libheif'),
        ),
      )
      .toBe(true);
  });

  test('decodes & encodes a 40 MP EXIF-rotated JPEG under 2 MB at exact 2:3 upright dimensions', async ({
    page,
  }) => {
    await page.goto('/');

    const totalStartMs = performance.now();
    await page
      .locator('input[type="file"]')
      .setInputFiles(path.join(FIXTURES_DIR, 'large-40mp-rotated.jpg'));

    await expect(
      page.getByText(/Large photo, reduced to \d+\.\d+ MP/i),
    ).toBeVisible({ timeout: 30_000 });

    const encodeStartMs = performance.now();
    await expect(page.locator('a.crop-editor__download')).toBeVisible({
      timeout: 45_000,
    });
    const encodeMs = Math.round(performance.now() - encodeStartMs);
    const totalMs = Math.round(performance.now() - totalStartMs);
    console.log(
      `[40MP JPEG metric] encode_time_ms=${encodeMs} total_decode_and_encode_ms=${totalMs}`,
    );

    const { bytes, sample } = await downloadAndSampleExport(page, 0.12);
    expect(bytes).toBeLessThan(2_000_000);
    expect(sample.width * 3).toBe(sample.height * 2);
    expect(sample.height).toBeGreaterThan(sample.width);
    assertUprightQuadrants(sample);
  });

  test('lazy-loads HEIC worker for 10 MB sideways HEIC and exports upright 2:3 under 2 MB', async ({
    page,
  }) => {
    const requestedUrls: string[] = [];
    page.on('request', (req) => requestedUrls.push(req.url()));

    await page.goto('/');
    expect(requestedUrls.some((u) => u.includes('libheif'))).toBe(false);

    const decodeStartMs = performance.now();
    await page
      .locator('input[type="file"]')
      .setInputFiles(path.join(FIXTURES_DIR, 'sideways-10mb.heic'));

    const live = page.locator('[aria-live="polite"]');
    await expect(live.locator('[role="progressbar"]')).toBeVisible({
      timeout: 10_000,
    });

    await expect(
      page.getByRole('application', { name: '2 by 3 portrait crop frame' }),
    ).toBeVisible({ timeout: 45_000 });
    const decodeMs = Math.round(performance.now() - decodeStartMs);
    console.log(`[HEIC 10MB metric] decode_time_ms=${decodeMs}`);

    expect(requestedUrls.some((u) => u.includes('libheif'))).toBe(true);

    const { bytes, sample } = await downloadAndSampleExport(page, 0.03);
    expect(bytes).toBeLessThan(2_000_000);
    expect(sample.width * 3).toBe(sample.height * 2);
    expect(sample.height).toBeGreaterThan(sample.width);
    assertUprightQuadrants(sample);
  });

  test('fills white behind transparent PNG before JPEG export', async ({
    page,
  }) => {
    await page.goto('/');
    await page
      .locator('input[type="file"]')
      .setInputFiles(path.join(FIXTURES_DIR, 'transparent.png'));

    await expect(page.locator('a.crop-editor__download')).toBeVisible({
      timeout: 15_000,
    });

    const { bytes, sample } = await downloadAndSampleExport(page, 0.15);
    expect(bytes).toBeLessThan(2_000_000);
    expect(sample.width).toBe(120);
    expect(sample.height).toBe(180);
    expect(sample.width * 3).toBe(sample.height * 2);

    // Top half was transparent in PNG -> filled white before JPEG
    expect(sample.topLeft[0]).toBeGreaterThan(240);
    expect(sample.topLeft[1]).toBeGreaterThan(240);
    expect(sample.topLeft[2]).toBeGreaterThan(240);
    expect(sample.topRight[0]).toBeGreaterThan(240);
    expect(sample.topRight[1]).toBeGreaterThan(240);
    expect(sample.topRight[2]).toBeGreaterThan(240);

    // Bottom half retains red (left) and blue (right)
    expect(sample.bottomLeft[0]).toBeGreaterThan(180);
    expect(sample.bottomLeft[2]).toBeLessThan(80);
    expect(sample.bottomRight[2]).toBeGreaterThan(180);
    expect(sample.bottomRight[0]).toBeLessThan(80);
  });

  test('decodes Display P3 and 10-bit HDR HEIC within tight sRGB pixel tolerance', async ({
    page,
  }) => {
    await page.goto('/');
    await page
      .locator('input[type="file"]')
      .setInputFiles(path.join(FIXTURES_DIR, 'p3-sdr.heic'));

    await expect(page.locator('a.crop-editor__download')).toBeVisible({
      timeout: 30_000,
    });
    const p3Export = await downloadAndSampleExport(page, 0.15);
    // Display P3 (100, 200, 80) -> sRGB (~44, 203, 56)
    expect(Math.abs(p3Export.sample.center[0] - 44)).toBeLessThanOrEqual(15);
    expect(Math.abs(p3Export.sample.center[1] - 203)).toBeLessThanOrEqual(15);
    expect(Math.abs(p3Export.sample.center[2] - 56)).toBeLessThanOrEqual(15);

    await page.getByRole('button', { name: 'Start over' }).click();
    await page
      .locator('input[type="file"]')
      .setInputFiles(path.join(FIXTURES_DIR, 'hdr-10bit.heic'));

    await expect(page.locator('a.crop-editor__download')).toBeVisible({
      timeout: 30_000,
    });
    const hdrExport = await downloadAndSampleExport(page, 0.15);
    expect(hdrExport.sample.width * 3).toBe(hdrExport.sample.height * 2);
    assertUprightQuadrants(hdrExport.sample);
  });

  test('supports keyboard crop pan/zoom, quality slider, native zoom lock on small sources, and returning to empty state', async ({
    page,
  }) => {
    await page.goto('/');
    await page
      .locator('input[type="file"]')
      .setInputFiles(path.join(FIXTURES_DIR, 'multi-image.heic'));

    await expect(page.locator('a.crop-editor__download')).toBeVisible({
      timeout: 30_000,
    });

    // multi-image.heic primary is 80x160 (< frame CSS width), so Zoom is locked at 1x
    const zoomSlider = page.getByRole('slider', { name: 'Zoom' });
    await expect(zoomSlider).toBeDisabled();
    await expect(
      page.getByText('Zoom disabled — photo is already at native resolution.'),
    ).toBeVisible();

    const resetBtn = page.getByRole('button', { name: 'Reset' });
    await expect(resetBtn).toBeDisabled();

    const frame = page.getByRole('application', {
      name: '2 by 3 portrait crop frame',
    });
    await frame.focus();
    // multi-image.heic primary is 80x160 (taller than 2:3), so vertical pan has slack at zoom 1
    await page.keyboard.press('Shift+ArrowDown');
    await expect(resetBtn).toBeEnabled();

    await resetBtn.click();
    await expect(resetBtn).toBeDisabled();

    // Load a high-resolution photo to exercise keyboard zoom + pan + quality slider
    await page.getByRole('button', { name: 'Start over' }).click();
    await page
      .locator('input[type="file"]')
      .setInputFiles(path.join(FIXTURES_DIR, 'large-40mp-rotated.jpg'));

    await expect(page.locator('a.crop-editor__download')).toBeVisible({
      timeout: 45_000,
    });
    await expect(zoomSlider).toBeEnabled();

    await frame.focus();
    await page.keyboard.press('=');
    await expect(resetBtn).toBeEnabled();
    await page.keyboard.press('Shift+ArrowRight');
    await expect(resetBtn).toBeEnabled();

    await resetBtn.click();
    await expect(resetBtn).toBeDisabled();
    await expect(page.locator('a.crop-editor__download')).toBeVisible({
      timeout: 20_000,
    });

    const qualitySlider = page.getByRole('slider', {
      name: 'Smaller to Sharper',
    });
    await qualitySlider.fill('0.5');
    await expect(page.locator('a.crop-editor__download')).toBeVisible({
      timeout: 20_000,
    });

    await page.getByRole('button', { name: 'Start over' }).click();
    await expect(
      page.getByRole('heading', { name: 'Crop to 4×6. Keep it under 2 MB.' }),
    ).toBeVisible();
  });

  test('steps dimensions down on incompressible noise fixture to stay under 2 MB at exact 2:3', async ({
    page,
  }) => {
    await page.goto('/');
    await page
      .locator('input[type="file"]')
      .setInputFiles(path.join(FIXTURES_DIR, 'noise-incompressible.jpg'));

    await expect(page.locator('a.crop-editor__download')).toBeVisible({
      timeout: 45_000,
    });
    await expect(page.getByText(/Dimensions stepped down to/i)).toBeVisible();

    const { bytes, sample } = await downloadAndSampleExport(page, 0.1);
    expect(bytes).toBeLessThan(2_000_000);
    expect(sample.width).toBeLessThan(3000);
    expect(sample.width * 3).toBe(sample.height * 2);
  });
});
