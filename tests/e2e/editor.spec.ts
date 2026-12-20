import fs from 'node:fs';
import { test, expect, type Page, type Locator, type BrowserContext } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {
  ensureMatrixFixtures,
  type MatrixFixturePaths,
  STANDARD_QUADRANTS,
} from './matrixFixtures.ts';

let fixtures: MatrixFixturePaths;

interface ParsedJpegInfo {
  codedWidth: number;
  codedHeight: number;
  hasApp1Exif: boolean;
  exifOrientation: number | null;
  hasGps: boolean;
}

interface SampledExport {
  width: number;
  height: number;
  samples: {
    tl: [number, number, number];
    tr: [number, number, number];
    bl: [number, number, number];
    br: [number, number, number];
    edgeTl: [number, number, number];
    edgeTr: [number, number, number];
    edgeBl: [number, number, number];
    edgeBr: [number, number, number];
    center: [number, number, number];
    topCenter: [number, number, number];
    bottomLeft: [number, number, number];
    bottomRight: [number, number, number];
  };
  topRowLeftToRightRedShare: number;
}

function parseJpegHeader(buf: Buffer): ParsedJpegInfo {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error(`Not a valid JPEG (len=${buf.length}, head=${buf.subarray(0, 4).toString('hex')})`);
  }

  let codedWidth = 0;
  let codedHeight = 0;
  let hasApp1Exif = false;
  let exifOrientation: number | null = null;
  let hasGps = false;

  let pos = 2;
  while (pos + 2 <= buf.length) {
    if (buf[pos] !== 0xff) break;
    while (pos < buf.length && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.length) break;
    const marker = buf[pos];
    pos += 1;

    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > buf.length) break;

    const segLen = buf.readUInt16BE(pos);
    const segStart = pos + 2;
    const segEnd = pos + segLen;
    if (segEnd > buf.length) break;

    if (marker >= 0xc0 && marker <= 0xc3 && segLen >= 7) {
      codedHeight = buf.readUInt16BE(segStart + 1);
      codedWidth = buf.readUInt16BE(segStart + 3);
    } else if (marker === 0xe1 && segLen >= 16) {
      if (buf.subarray(segStart, segStart + 6).toString('ascii') === 'Exif\0\0') {
        hasApp1Exif = true;
        const tiffStart = segStart + 6;
        const endian = buf.subarray(tiffStart, tiffStart + 2).toString('ascii');
        const le = endian === 'II';
        const readU16 = (off: number) => (le ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
        const readU32 = (off: number) => (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
        if (tiffStart + 8 <= segEnd) {
          const ifdOffset = readU32(tiffStart + 4);
          const ifd0 = tiffStart + ifdOffset;
          if (ifd0 + 2 <= segEnd) {
            const count = readU16(ifd0);
            for (let i = 0; i < count; i += 1) {
              const entry = ifd0 + 2 + i * 12;
              if (entry + 12 > segEnd) break;
              const tag = readU16(entry);
              if (tag === 0x0112) {
                exifOrientation = readU16(entry + 8);
              } else if (tag === 0x8825) {
                hasGps = true;
              }
            }
          }
        }
      }
    }
    pos = segEnd;
  }

  return { codedWidth, codedHeight, hasApp1Exif, exifOrientation, hasGps };
}

async function decodeAndSampleExportedJpeg(page: Page, jpegBuf: Buffer): Promise<SampledExport> {
  const bytes = Array.from(jpegBuf);
  return page.evaluate(async (rawBytes) => {
    const blob = new Blob([new Uint8Array(rawBytes)], { type: 'image/jpeg' });
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not create 2D canvas context');
    ctx.drawImage(bitmap, 0, 0);
    const img = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    const { data, width, height } = img;
    bitmap.close();

    const sampleRegion = (nx: number, ny: number): [number, number, number] => {
      const cx = Math.min(width - 1, Math.max(0, Math.round(nx * (width - 1))));
      const cy = Math.min(height - 1, Math.max(0, Math.round(ny * (height - 1))));
      const rad = Math.min(3, Math.floor(Math.min(width, height) / 20));
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let dy = -rad; dy <= rad; dy += 1) {
        const y = cy + dy;
        if (y < 0 || y >= height) continue;
        for (let dx = -rad; dx <= rad; dx += 1) {
          const x = cx + dx;
          if (x < 0 || x >= width) continue;
          const idx = (y * width + x) * 4;
          r += data[idx];
          g += data[idx + 1];
          b += data[idx + 2];
          count += 1;
        }
      }
      return [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
    };

    // Measure fraction of top-quarter pixels that are red-dominant vs green-dominant
    const rowY = Math.min(height - 1, Math.max(0, Math.floor(height * 0.2)));
    let redCount = 0;
    let totalCount = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = (rowY * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      if (r > g + 40) redCount += 1;
      totalCount += 1;
    }

    return {
      width,
      height,
      samples: {
        tl: sampleRegion(0.15, 0.15),
        tr: sampleRegion(0.85, 0.15),
        bl: sampleRegion(0.15, 0.85),
        br: sampleRegion(0.85, 0.85),
        edgeTl: sampleRegion(0.04, 0.06),
        edgeTr: sampleRegion(0.96, 0.06),
        edgeBl: sampleRegion(0.04, 0.94),
        edgeBr: sampleRegion(0.96, 0.94),
        center: sampleRegion(0.5, 0.5),
        topCenter: sampleRegion(0.5, 0.15),
        bottomLeft: sampleRegion(0.25, 0.8),
        bottomRight: sampleRegion(0.75, 0.8),
      },
      topRowLeftToRightRedShare: totalCount > 0 ? redCount / totalCount : 0,
    };
  }, bytes);
}

function expectNearColor(
  actual: [number, number, number],
  expected: [number, number, number],
  tolerance = 55,
  label = 'pixel',
): void {
  const dr = Math.abs(actual[0] - expected[0]);
  const dg = Math.abs(actual[1] - expected[1]);
  const db = Math.abs(actual[2] - expected[2]);
  expect(
    Math.max(dr, dg, db),
    `${label}: expected ~[${expected.join(',')}] got [${actual.join(',')}] (tol=${tolerance})`,
  ).toBeLessThanOrEqual(tolerance);
}

async function installTestObservers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const win = window as unknown as {
      __qaLiveLogs: string[];
      __qaJpegBlobs: Array<{ time: number; size: number; url: string }>;
    };
    win.__qaLiveLogs = [];
    win.__qaJpegBlobs = [];

    const recordLiveText = (text: string | null | undefined) => {
      const cleaned = (text ?? '').trim();
      if (cleaned && win.__qaLiveLogs[win.__qaLiveLogs.length - 1] !== cleaned) {
        win.__qaLiveLogs.push(cleaned);
      }
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const el =
          m.target instanceof Element
            ? m.target.closest('[aria-live], [role="status"], [role="alert"]')
            : m.target.parentElement?.closest('[aria-live], [role="status"], [role="alert"]');
        if (el) {
          recordLiveText(el.textContent);
        }
      }
      document.querySelectorAll('[aria-live], [role="status"], [role="alert"]').forEach((node) => {
        recordLiveText(node.textContent);
      });
    });

    const startObserving = () => {
      if (!document.body) return;
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      document.querySelectorAll('[aria-live], [role="status"], [role="alert"]').forEach((node) => {
        recordLiveText(node.textContent);
      });
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserving, { once: true });
    } else {
      startObserving();
    }

    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = ((obj: Blob | MediaSource) => {
      const url = origCreateObjectURL(obj);
      if (obj instanceof Blob && obj.type === 'image/jpeg') {
        win.__qaJpegBlobs.push({
          time: performance.now(),
          size: obj.size,
          url,
        });
      }
      return url;
    }) as typeof URL.createObjectURL;
  });
}

function attachErrorListeners(page: Page): { pageErrors: string[]; consoleErrors: string[] } {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  return { pageErrors, consoleErrors };
}

async function waitForDownloadReady(page: Page, timeout = 30_000): Promise<Locator> {
  const downloadLink = page.locator('a[download]').first();
  await expect(downloadLink).toBeVisible({ timeout });
  await expect(downloadLink).toHaveAttribute('href', /^blob:/, { timeout });
  await expect(page.getByText(/Calculating/i)).toHaveCount(0, { timeout });
  await expect(page.getByText(/Updating/i)).toHaveCount(0, { timeout });
  return downloadLink;
}

async function readBlobBytes(page: Page, blobUrl: string): Promise<Buffer> {
  const bytes = await page.evaluate(async (url) => {
    const resp = await fetch(url);
    const buf = await resp.arrayBuffer();
    return Array.from(new Uint8Array(buf));
  }, blobUrl);
  return Buffer.from(bytes);
}

async function downloadAndVerifyExactBlob(
  page: Page,
  timeout = 30_000,
): Promise<{
  filename: string;
  bytes: Buffer;
  blobBytes: Buffer;
  header: ParsedJpegInfo;
  sampled: SampledExport;
}> {
  const link = await waitForDownloadReady(page, timeout);
  const hrefBefore = await link.getAttribute('href');
  expect(hrefBefore).toBeTruthy();
  const blobBytes = await readBlobBytes(page, hrefBefore!);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    link.click(),
  ]);
  const filename = download.suggestedFilename();
  const downloadedPath = await download.path();
  expect(downloadedPath).toBeTruthy();
  const bytes = fs.readFileSync(downloadedPath!);

  // Download must use exact displayed Blob without re-encoding
  const hrefAfter = await link.getAttribute('href');
  expect(hrefAfter).toBe(hrefBefore);
  expect(Buffer.compare(bytes, blobBytes)).toBe(0);

  expect(bytes.length).toBeGreaterThan(0);
  expect(bytes.length).toBeLessThan(2_000_000);

  const header = parseJpegHeader(bytes);
  const sampled = await decodeAndSampleExportedJpeg(page, bytes);

  // Upright pixel dimensions & exact 2:3 integer portrait ratio
  expect(sampled.height).toBeGreaterThan(sampled.width);
  expect(sampled.width * 3).toBe(sampled.height * 2);
  expect(header.codedWidth).toBe(sampled.width);
  expect(header.codedHeight).toBe(sampled.height);
  expect(header.hasGps).toBe(false);
  if (header.exifOrientation !== null) {
    expect(header.exifOrientation).toBe(1);
  }

  return { filename, bytes, blobBytes, header, sampled };
}

async function findCropFrameInfo(page: Page): Promise<{
  x: number;
  y: number;
  width: number;
  height: number;
  touchAction: string;
  focusableIndex: number;
}> {
  const info = await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll<HTMLElement>('*'));
    let best: {
      el: HTMLElement;
      rect: DOMRect;
      touchAction: string;
      focusable: HTMLElement | null;
    } | null = null;

    for (const el of candidates) {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 120) continue;
      const ratio = rect.width / rect.height;
      if (Math.abs(ratio - 2 / 3) > 0.04) continue;
      if (style.touchAction !== 'none') continue;

      const focusable =
        el.tabIndex >= 0
          ? el
          : el.closest<HTMLElement>('[tabindex="0"]') ||
            el.querySelector<HTMLElement>('[tabindex="0"]');

      if (!best || (focusable && !best.focusable)) {
        best = { el, rect, touchAction: style.touchAction, focusable };
      }
    }

    if (!best) return null;

    const allTab0 = Array.from(document.querySelectorAll<HTMLElement>('[tabindex="0"]'));
    const focusableIndex = best.focusable ? allTab0.indexOf(best.focusable) : -1;

    return {
      x: best.rect.x,
      y: best.rect.y,
      width: best.rect.width,
      height: best.rect.height,
      touchAction: best.touchAction,
      focusableIndex,
    };
  });

  expect(info, 'Crop frame with touch-action: none and 2:3 aspect ratio must exist').not.toBeNull();
  return info!;
}

async function getQualitySlider(page: Page): Promise<Locator> {
  const byExact = page.getByRole('slider', { name: /smaller.*sharper/i });
  if ((await byExact.count()) > 0) return byExact.first();
  const byFallback = page.getByRole('slider', { name: /sharper|smaller|quality/i });
  expect(await byFallback.count(), 'Expected "Smaller to Sharper" slider').toBeGreaterThan(0);
  return byFallback.first();
}

async function getZoomSlider(page: Page): Promise<Locator> {
  const slider = page.getByRole('slider', { name: /zoom/i });
  expect(await slider.count(), 'Expected Zoom slider').toBeGreaterThan(0);
  return slider.first();
}

async function setRangeValue(slider: Locator, value: number): Promise<void> {
  await slider.evaluate((el, val) => {
    const input = el as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) {
      setter.call(input, String(val));
    } else {
      input.value = String(val);
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

async function dispatchDropFiles(
  page: Page,
  files: Array<{ name: string; mimeType: string; bytes: number[] }>,
): Promise<void> {
  // WebKit resolves `goto` on `load` before ES module hydration mounts the root heading/window listeners
  await page.getByRole('heading', { level: 1 }).waitFor({ state: 'visible' });
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  await page.evaluate((fileSpecs) => {
    const dt = new DataTransfer();
    for (const f of fileSpecs) {
      dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.mimeType }));
    }
    const target = document.body;
    // WebKit drops dataTransfer on synthetic DragEvent constructors unless defined explicitly
    for (const type of ['dragenter', 'dragover', 'drop'] as const) {
      const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
      if (!ev.dataTransfer || ev.dataTransfer.files.length !== dt.files.length) {
        Object.defineProperty(ev, 'dataTransfer', { value: dt, configurable: true });
      }
      target.dispatchEvent(ev);
    }
  }, files);
}

async function dispatchPasteFile(
  page: Page,
  file: { name: string; mimeType: string; bytes: number[] },
): Promise<void> {
  await page.evaluate((f) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.mimeType }));
    // Firefox ignores clipboardData in ClipboardEvent init dict unless defined on the event
    const ev = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    if (!ev.clipboardData || ev.clipboardData.files.length === 0) {
      Object.defineProperty(ev, 'clipboardData', { value: dt, configurable: true });
    }
    (document.activeElement || document.body).dispatchEvent(ev);
  }, file);
}

function formatMatchesBytes(text: string, byteLength: number): boolean {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(B|KB|MB)\b/i);
  if (!m) return false;
  const val = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === 'B') return Math.abs(val - byteLength) <= 1;
  if (unit === 'KB') {
    const kb1000 = byteLength / 1000;
    const kb1024 = byteLength / 1024;
    return Math.abs(val - kb1000) <= 1.5 || Math.abs(val - kb1024) <= 1.5;
  }
  const mb1000 = byteLength / 1_000_000;
  const mb1024 = byteLength / (1024 * 1024);
  return Math.abs(val - mb1000) <= 0.05 || Math.abs(val - mb1024) <= 0.05;
}

test.beforeAll(async () => {
  fixtures = await ensureMatrixFixtures();
});

const consoleViolations = new WeakMap<
  Page,
  { csp: string[]; errors: string[]; warnings: string[]; pageErrors: string[] }
>();

test.beforeEach(async ({ page }) => {
  const bucket = { csp: [] as string[], errors: [] as string[], warnings: [] as string[], pageErrors: [] as string[] };
  consoleViolations.set(page, bucket);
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
  const bucket = consoleViolations.get(page);
  if (!bucket) return;
  expect(bucket.csp, 'No Content Security Policy console messages allowed').toEqual([]);
  expect(bucket.errors, 'No console errors allowed').toEqual([]);
  expect(bucket.warnings, 'No console warnings allowed').toEqual([]);
  expect(bucket.pageErrors, 'No uncaught page errors allowed').toEqual([]);
});

test.describe('1. Empty state & Accessibility (@axe-core/playwright)', () => {
  test('renders exact empty-state copy, no capture attribute, and passes axe-core', async ({ page }) => {
    const { pageErrors, consoleErrors } = attachErrorListeners(page);
    await page.goto('/');

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Crop to 4×6. Keep it under 2 MB.');
    await expect(page.getByText('Choose a photo or drop one here')).toBeVisible();
    await expect(page.getByText('JPEG, PNG, WebP, HEIC and more.')).toBeVisible();
    await expect(page.getByText('Your photo never leaves your device.')).toBeVisible();
    await expect(page.locator('.dropzone__motif-frame')).toBeVisible();

    const fileInputs = page.locator('input[type="file"]');
    const count = await fileInputs.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i += 1) {
      expect(await fileInputs.nth(i).getAttribute('capture')).toBeNull();
    }

    const axeResults = await new AxeBuilder({ page }).analyze();
    const severe = axeResults.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(severe, `Axe empty-state violations: ${JSON.stringify(severe, null, 2)}`).toEqual([]);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('passes axe-core on error state, loaded editor, updating state, and 360px mobile viewport', async ({
    page,
  }) => {
    await installTestObservers(page);
    await page.goto('/');

    // 1) Error state axe check
    await page.locator('input[type="file"]').setInputFiles(fixtures.corruptJpg);
    const alertRegion = page.locator('[role="alert"], [role="status"], [aria-live]').filter({
      hasText: /\S/,
    });
    await expect(alertRegion.first()).toBeVisible({ timeout: 10_000 });
    const errAxe = await new AxeBuilder({ page }).analyze();
    expect(
      errAxe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);

    // 2) Loaded editor axe check
    await page.locator('input[type="file"]').setInputFiles(fixtures.portrait2x3Jpg);
    await waitForDownloadReady(page);
    const loadedAxe = await new AxeBuilder({ page }).analyze();
    expect(
      loadedAxe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);

    // 3) Stale / Updating state axe check (hold mouse down & move to enter Updating)
    const frame = await findCropFrameInfo(page);
    await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
    await page.mouse.down();
    await page.mouse.move(frame.x + frame.width / 2 + 20, frame.y + frame.height / 2);
    await expect(page.getByText(/Updating/i).first()).toBeVisible({ timeout: 3000 });
    await expect(page.getByRole('button', { name: /updating/i })).toBeDisabled();
    const updatingAxe = await new AxeBuilder({ page }).analyze();
    expect(
      updatingAxe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
    await page.mouse.up();
    await waitForDownloadReady(page);

    // 4) 360px mobile viewport axe check
    await page.setViewportSize({ width: 360, height: 740 });
    const mobileAxe = await new AxeBuilder({ page }).analyze();
    expect(
      mobileAxe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
  });

  test('respects prefers-reduced-motion', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(fixtures.portrait2x3Jpg);
    await waitForDownloadReady(page);

    const hasLongMotion = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll<HTMLElement>('*'));
      return els.some((el) => {
        const cs = window.getComputedStyle(el);
        const dur = parseFloat(cs.transitionDuration) || 0;
        const anim = parseFloat(cs.animationDuration) || 0;
        return dur > 0.05 || anim > 0.05;
      });
    });
    expect(hasLongMotion).toBe(false);
  });
});

test.describe('2. Valid & Invalid Image Matrix', () => {
  interface ValidMatrixCase {
    label: string;
    file: () => string;
    expectedDimAnnounce?: RegExp;
    expectedNotice?: RegExp;
    edgeSample?: boolean;
    maxWidth?: number;
    maxHeight?: number;
    strictSmallerThanSource?: { width: number; height: number };
    expectColors: {
      tl: [number, number, number];
      tr: [number, number, number];
      bl: [number, number, number];
      br: [number, number, number];
    };
  }

  const validCases: ValidMatrixCase[] = [
    {
      label: 'sideways-10mb.heic',
      file: () => fixtures.sideways10mbHeic,
      expectedDimAnnounce: /Photo loaded,\s*2640\s*by\s*3520/i,
      edgeSample: true,
      expectColors: { tl: [255, 0, 0], tr: [0, 255, 0], bl: [0, 0, 255], br: [255, 255, 0] },
    },
    {
      label: 'large-60mp.jpg',
      file: () => fixtures.large60mpJpg,
      expectedNotice: /Large photo.*reduced to\s+[\d.]+\s*MP/i,
      expectColors: STANDARD_QUADRANTS,
    },
    {
      label: 'large-40mp-rotated.jpg',
      file: () => fixtures.large40mpRotatedJpg,
      expectedNotice: /Large photo.*reduced to\s+[\d.]+\s*MP/i,
      expectColors: { tl: [255, 0, 0], tr: [0, 255, 0], bl: [0, 0, 255], br: [255, 255, 0] },
    },
    {
      label: 'exif-rotated.jpg',
      file: () => fixtures.exifRotatedJpg,
      expectedDimAnnounce: /Photo loaded,\s*80\s*by\s*160/i,
      expectColors: { tl: [255, 0, 0], tr: [0, 255, 0], bl: [0, 0, 255], br: [255, 255, 0] },
    },
    {
      label: 'transparent.png',
      file: () => fixtures.transparentPng,
      expectedDimAnnounce: /Photo loaded,\s*120\s*by\s*180/i,
      expectColors: {
        tl: [255, 255, 255],
        tr: [255, 255, 255],
        bl: [220, 40, 40],
        br: [30, 90, 220],
      },
    },
    {
      label: 'animated.gif',
      file: () => fixtures.animatedGif,
      expectedDimAnnounce: /Photo loaded,\s*360\s*by\s*480/i,
      expectColors: STANDARD_QUADRANTS,
    },
    {
      label: 'vector.svg',
      file: () => fixtures.vectorSvg,
      expectedDimAnnounce: /Photo loaded,\s*\d+\s*by\s*\d+/i,
      expectColors: STANDARD_QUADRANTS,
    },
    {
      label: 'portrait-2x3.jpg',
      file: () => fixtures.portrait2x3Jpg,
      expectedDimAnnounce: /Photo loaded,\s*900\s*by\s*1350/i,
      expectColors: STANDARD_QUADRANTS,
    },
    {
      label: 'landscape-4x3.jpg',
      file: () => fixtures.landscape4x3Jpg,
      expectedDimAnnounce: /Photo loaded,\s*1200\s*by\s*900/i,
      expectColors: STANDARD_QUADRANTS,
    },
    {
      label: 'square-1x1.jpg',
      file: () => fixtures.square1x1Jpg,
      expectedDimAnnounce: /Photo loaded,\s*1000\s*by\s*1000/i,
      expectColors: STANDARD_QUADRANTS,
    },
    {
      label: 'tiny-100x100.png',
      file: () => fixtures.tiny100x100Png,
      expectedDimAnnounce: /Photo loaded,\s*100\s*by\s*100/i,
      expectedNotice: /low[- ]?res|small|upscal|pixelated|100\s*[×x]\s*100/i,
      maxWidth: 68,
      maxHeight: 100,
      expectColors: STANDARD_QUADRANTS,
    },
    {
      label: 'noise-incompressible.jpg',
      file: () => fixtures.noiseIncompressibleJpg,
      expectedDimAnnounce: /Photo loaded,\s*3000\s*by\s*4500/i,
      strictSmallerThanSource: { width: 3000, height: 4500 },
      expectColors: { tl: [0, 0, 0], tr: [0, 0, 0], bl: [0, 0, 0], br: [0, 0, 0] }, // unused for pure noise
    },
  ];

  for (const tc of validCases) {
    test(`matrix valid: ${tc.label}`, async ({ page }) => {
      test.setTimeout(90_000);
      const { pageErrors } = attachErrorListeners(page);
      await installTestObservers(page);
      await page.goto('/');

      await page.locator('input[type="file"]').setInputFiles(tc.file());

      const h1 = page.getByRole('heading', { level: 1 });
      await expect(h1).toBeVisible({ timeout: 45_000 });
      await expect(h1).not.toHaveText('Crop to 4×6. Keep it under 2 MB.', { timeout: 45_000 });
      await expect(h1).toBeFocused();

      if (tc.expectedNotice) {
        await expect(page.getByText(tc.expectedNotice).first()).toBeVisible({ timeout: 15_000 });
      }

      const { filename, sampled } = await downloadAndVerifyExactBlob(page, 60_000);
      expect(filename).toMatch(/-4x6\.jpg$/);

      const liveLogs = await page.evaluate(
        () => (window as unknown as { __qaLiveLogs: string[] }).__qaLiveLogs,
      );
      const joinedLogs = liveLogs.join('\n');
      if (tc.expectedDimAnnounce) {
        expect(joinedLogs, `Expected "${tc.expectedDimAnnounce}" in live logs: ${joinedLogs}`).toMatch(
          tc.expectedDimAnnounce,
        );
      } else {
        expect(joinedLogs).toMatch(/Photo loaded,\s*\d+\s*by\s*\d+/i);
      }
      if (tc.label === 'vector.svg') {
        const m = joinedLogs.match(/Photo loaded,\s*(\d+)\s*by\s*(\d+)/i);
        expect(m).not.toBeNull();
        const w = parseInt(m![1], 10);
        const h = parseInt(m![2], 10);
        expect(h).toBeGreaterThan(w);
        expect(Math.abs(w / h - 2 / 3)).toBeLessThan(0.02);
        await expect(page.getByText(`${w} × ${h}`).first()).toBeVisible();
      }

      if (tc.maxWidth !== undefined) {
        expect(sampled.width).toBeLessThanOrEqual(tc.maxWidth);
      }
      if (tc.maxHeight !== undefined) {
        expect(sampled.height).toBeLessThanOrEqual(tc.maxHeight);
      }
      if (tc.strictSmallerThanSource) {
        expect(sampled.width).toBeLessThan(tc.strictSmallerThanSource.width);
        expect(sampled.height).toBeLessThan(tc.strictSmallerThanSource.height);
      }

      if (tc.label === 'tiny-100x100.png') {
        const zoomSlider = await getZoomSlider(page);
        const disabled = await zoomSlider.isDisabled();
        if (!disabled) {
          const minAttr = parseFloat((await zoomSlider.getAttribute('min')) || '1');
          const maxAttr = parseFloat((await zoomSlider.getAttribute('max')) || '1');
          expect(maxAttr).toBeLessThanOrEqual(minAttr);
        }
      }

      if (tc.label !== 'noise-incompressible.jpg') {
        const s = sampled.samples;
        const tl = tc.edgeSample ? s.edgeTl : s.tl;
        const tr = tc.edgeSample ? s.edgeTr : s.tr;
        const bl = tc.edgeSample ? s.edgeBl : s.bl;
        const br = tc.edgeSample ? s.edgeBr : s.br;
        expectNearColor(tl, tc.expectColors.tl, 60, `${tc.label} TL`);
        expectNearColor(tr, tc.expectColors.tr, 60, `${tc.label} TR`);
        expectNearColor(bl, tc.expectColors.bl, 60, `${tc.label} BL`);
        expectNearColor(br, tc.expectColors.br, 60, `${tc.label} BR`);
      }

      expect(pageErrors).toEqual([]);
    });
  }

  for (const invalidCase of [
    { label: 'zero-byte.jpg', file: () => fixtures.zeroByteJpg },
    { label: 'corrupt.jpg', file: () => fixtures.corruptJpg },
    { label: 'not-an-image.jpg', file: () => fixtures.notAnImageJpg },
  ]) {
    test(`matrix invalid: ${invalidCase.label} shows friendly error and recovers`, async ({ page }) => {
      const { pageErrors } = attachErrorListeners(page);
      await page.goto('/');

      await page.locator('input[type="file"]').setInputFiles(invalidCase.file());

      const statusRegion = page.locator('[role="alert"], [role="status"], [aria-live]').filter({
        hasText: /\S/,
      });
      await expect(statusRegion.first()).toBeVisible({ timeout: 10_000 });
      const errText = (await statusRegion.first().innerText()).trim();
      expect(errText.length).toBeGreaterThan(8);
      expect(errText).not.toMatch(/TypeError|ReferenceError|SyntaxError|DOMException|undefined|at\s+\S+:\d+/i);

      // Must not stay stuck on a broken editor with an active download
      expect(await page.locator('a[download]').count()).toBe(0);

      // Recover cleanly by uploading a valid photo (or clicking retry/reset if shown)
      const retryBtn = page.getByRole('button', { name: /try again|retry|start over|choose/i });
      if ((await retryBtn.count()) > 0 && (await retryBtn.first().isVisible())) {
        // Check if file input is still present or becomes available
        if ((await page.locator('input[type="file"]').count()) === 0) {
          await retryBtn.first().click();
        }
      }
      await page.locator('input[type="file"]').setInputFiles(fixtures.portrait2x3Jpg);
      const result = await downloadAndVerifyExactBlob(page);
      expect(result.sampled.width).toBe(900);
      expect(result.sampled.height).toBe(1350);
      expect(pageErrors).toEqual([]);
    });
  }
});

test.describe('3. Slider Cap, Download Integrity, Debounce, Touch & Interactions', () => {
  test('slider fits at 1.0 notice, going smaller reduces bytes, and cap keeps < 2 MB', async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto('/');

    // Photo that easily fits < 2 MB at q=1.0
    await page.locator('input[type="file"]').setInputFiles(fixtures.portrait2x3Jpg);
    const maxResult = await downloadAndVerifyExactBlob(page);
    await expect(
      page.getByText(/fits under 2\s*MB|nothing.*lost|maximum quality|100%|best quality|quality 1/i).first(),
    ).toBeVisible();

    const qSlider = await getQualitySlider(page);
    const qMax = parseFloat((await qSlider.getAttribute('max')) || '1');
    const qMin = parseFloat((await qSlider.getAttribute('min')) || '0.1');
    expect(qMax).toBeLessThanOrEqual(1);

    // Move slider left -> smaller blob
    const lowerQ = Math.max(qMin, Number((qMax - 0.45).toFixed(2)));
    await setRangeValue(qSlider, lowerQ);
    const smallerResult = await downloadAndVerifyExactBlob(page);
    expect(smallerResult.bytes.length).toBeLessThan(maxResult.bytes.length);

    // Photo that needs compression cap (< 2 MB)
    await page.getByRole('button', { name: /start over/i }).click();
    await expect(page.getByText('Crop to 4×6. Keep it under 2 MB.')).toBeVisible();

    await page.locator('input[type="file"]').setInputFiles(fixtures.sideways10mbHeic);
    await waitForDownloadReady(page, 60_000);

    const cappedSlider = await getQualitySlider(page);
    const cappedMax = parseFloat((await cappedSlider.getAttribute('max')) || '1');
    expect(cappedMax).toBeLessThanOrEqual(1);
    await setRangeValue(cappedSlider, cappedMax);
    const cappedAtMax = await downloadAndVerifyExactBlob(page, 45_000);
    expect(cappedAtMax.bytes.length).toBeLessThan(2_000_000);

    // Verify displayed "After" size & Download link text match the downloaded Blob size
    const downloadLinkText = await page.locator('a[download]').first().innerText();
    expect(
      formatMatchesBytes(downloadLinkText, cappedAtMax.bytes.length),
      `Download link "${downloadLinkText}" should match ${cappedAtMax.bytes.length} bytes`,
    ).toBe(true);
    const afterStatusText = await page.evaluate(() => {
      const status = document.querySelector('[role="status"]');
      return status?.textContent || '';
    });
    if (/\d+(?:\.\d+)?\s*(?:B|KB|MB)\b/i.test(afterStatusText)) {
      expect(
        formatMatchesBytes(afterStatusText, cappedAtMax.bytes.length),
        `Status "${afterStatusText}" should match ${cappedAtMax.bytes.length} bytes`,
      ).toBe(true);
    }
  });

  test('disables Download during Calculating & Updating, preserves dimmed previous size, and debounces continuous drag', async ({
    page,
  }) => {
    await installTestObservers(page);
    await page.goto('/');

    // Upload large photo and verify disabled Download button during initial Calculating
    await page.locator('input[type="file"]').setInputFiles(fixtures.noiseIncompressibleJpg);
    const disabledBtnDuringCalc = page.getByRole('button', {
      name: /calculating|updating|download/i,
    });
    await expect(disabledBtnDuringCalc).toBeDisabled({ timeout: 25_000 });
    expect(await page.locator('a[download]').count()).toBe(0);

    await waitForDownloadReady(page, 45_000);

    // Switch to landscape 4:3 photo (has real horizontal pan slack at 1.0x zoom) to test drag debounce & dimmed prior size cleanly
    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles(fixtures.landscape4x3Jpg);
    await waitForDownloadReady(page);

    // Grab displayed size text before dragging
    const sizeRegex = /\b\d+(?:\.\d+)?\s*(?:B|KB|MB)\b/i;
    const beforeSizeInfo = await page.evaluate((reSource) => {
      const re = new RegExp(reSource, 'i');
      const candidates = Array.from(document.querySelectorAll<HTMLElement>('*')).filter((el) => {
        if (el.children.length > 2) return false;
        const t = (el.textContent || '').trim();
        return re.test(t) && t.length < 40 && !/2\s*MB/i.test(t);
      });
      // Prefer the last size badge ("After" size)
      const el = candidates[candidates.length - 1];
      return el ? { text: (el.textContent || '').trim(), opacity: window.getComputedStyle(el).opacity } : null;
    }, sizeRegex.source);
    expect(beforeSizeInfo).not.toBeNull();
    const priorSizeMatch = beforeSizeInfo!.text.match(sizeRegex)![0];

    const blobsBeforeDrag = await page.evaluate(
      () => (window as unknown as { __qaJpegBlobs: Array<{ time: number }> }).__qaJpegBlobs.length,
    );

    // Continuous active drag for ~450ms (steps every ~50ms without releasing pointer)
    const frame = await findCropFrameInfo(page);
    expect(frame.touchAction).toBe('none');
    expect(Math.abs(frame.width / frame.height - 2 / 3)).toBeLessThan(0.02);

    const cx = frame.x + frame.width / 2;
    const cy = frame.y + frame.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();

    for (let i = 1; i <= 9; i += 1) {
      await page.mouse.move(cx + i * 5, cy);
      await page.waitForTimeout(50);
    }

    // While actively dragging before pointerup: Updating must show, prior size stays visible & dimmed, Download disabled
    await expect(page.getByText(/Updating/i).first()).toBeVisible();
    expect(await page.locator('a[download]').count()).toBe(0);
    await expect(page.getByRole('button', { name: /updating|calculating|download/i })).toBeDisabled();

    const staleStateCheck = await page.evaluate((prior) => {
      const els = Array.from(document.querySelectorAll<HTMLElement>('*')).filter(
        (el) => (el.textContent || '').includes(prior) && el.children.length <= 2,
      );
      const dimmed = els.some((el) => {
        let cur: HTMLElement | null = el;
        while (cur) {
          if (parseFloat(window.getComputedStyle(cur).opacity) < 0.99) return true;
          cur = cur.parentElement;
        }
        return false;
      });
      return { foundPriorSize: els.length > 0, dimmed };
    }, priorSizeMatch);
    expect(staleStateCheck.foundPriorSize).toBe(true);
    expect(staleStateCheck.dimmed).toBe(true);

    const blobsMidDrag = await page.evaluate(
      () => (window as unknown as { __qaJpegBlobs: Array<{ time: number }> }).__qaJpegBlobs.length,
    );
    expect(blobsMidDrag).toBe(blobsBeforeDrag);

    // Release pointer -> single re-encode completes
    await page.mouse.up();
    await waitForDownloadReady(page);
    const blobsAfterRelease = await page.evaluate(
      () => (window as unknown as { __qaJpegBlobs: Array<{ time: number }> }).__qaJpegBlobs.length,
    );
    expect(blobsAfterRelease).toBe(blobsBeforeDrag + 1);

    // Rapid keyboard arrow steps settle once after ~250ms pause (no continuous mid-burst encodes)
    const frameLocator = page.locator('[tabindex="0"]').nth(frame.focusableIndex);
    await frameLocator.focus();
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(50);
    }
    await expect(page.getByText(/Updating/i).first()).toBeVisible();
    const blobsMidArrows = await page.evaluate(
      () => (window as unknown as { __qaJpegBlobs: Array<{ time: number }> }).__qaJpegBlobs.length,
    );
    expect(blobsMidArrows).toBe(blobsAfterRelease);

    await page.waitForTimeout(600);
    await waitForDownloadReady(page);
    const blobsAfterArrowPause = await page.evaluate(
      () => (window as unknown as { __qaJpegBlobs: Array<{ time: number }> }).__qaJpegBlobs.length,
    );
    expect(blobsAfterArrowPause).toBe(blobsAfterRelease + 1);
  });

  test('wheel over frame zooms without scrolling page; wheel outside scrolls page; arrow keys pan & Reset restores', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1000, height: 520 });
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(fixtures.landscapeHires4x3Jpg);
    await waitForDownloadReady(page);

    // Ensure page is vertically scrollable at 1000x520
    const canScroll = await page.evaluate(
      () => document.documentElement.scrollHeight > window.innerHeight,
    );
    expect(canScroll).toBe(true);

    const frame = await findCropFrameInfo(page);
    await page.evaluate(() => window.scrollTo(0, 0));

    const zoomSlider = await getZoomSlider(page);
    const zoomInitial = parseFloat(await zoomSlider.inputValue());

    // Wheel over frame zooms without scrolling page
    await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    const zoomAfterWheel = parseFloat(await zoomSlider.inputValue());
    expect(zoomAfterWheel).toBeGreaterThan(zoomInitial);

    // Reset back
    await page.getByRole('button', { name: /reset/i }).click();
    await waitForDownloadReady(page);
    expect(parseFloat(await zoomSlider.inputValue())).toBeCloseTo(zoomInitial, 2);

    // Wheel outside frame scrolls the page
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.mouse.move(10, 10);
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

    // Arrow keys + Shift pan without scrolling page, and Shift moves further
    const frameLocator = page.locator('[tabindex="0"]').nth(frame.focusableIndex);
    await frameLocator.focus();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    const afterSingleArrow = await downloadAndVerifyExactBlob(page);
    const singleDelta = Math.abs(afterSingleArrow.sampled.topRowLeftToRightRedShare - 0.5);

    await page.getByRole('button', { name: /reset/i }).click();
    await waitForDownloadReady(page);

    await frameLocator.focus();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    const afterShiftArrows = await downloadAndVerifyExactBlob(page);
    const shiftDelta = Math.abs(afterShiftArrows.sampled.topRowLeftToRightRedShare - 0.5);
    expect(shiftDelta).toBeGreaterThan(singleDelta);

    // Reset restores centered 50/50 split
    await page.getByRole('button', { name: /reset/i }).click();
    const afterReset = await downloadAndVerifyExactBlob(page);
    expect(Math.abs(afterReset.sampled.topRowLeftToRightRedShare - 0.5)).toBeLessThan(0.06);
  });

  test('enforces output-derived max zoom on 100x100, 900x1350, 2400x3600, and 40 MP sources without upscaling', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.goto('/');

    // 100x100 (< 1200x1800) -> maxZoom = 1, Zoom slider disabled
    await page.locator('input[type="file"]').setInputFiles(fixtures.tiny100x100Png);
    await waitForDownloadReady(page);
    await expect(await getZoomSlider(page)).toBeDisabled();

    // 900x1350 (< 1200x1800 output size) -> maxZoom = 1, Zoom slider disabled
    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles(fixtures.portrait2x3Jpg);
    await waitForDownloadReady(page);
    await expect(await getZoomSlider(page)).toBeDisabled();

    // 2400x3600 -> maxZoom = 2.0, zooms into center Cyan circle down to >= 1200x1800 output
    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles(fixtures.portraitHires2x3Jpg);
    const baseline = await downloadAndVerifyExactBlob(page);
    expect(baseline.sampled.width).toBe(2400);
    expect(baseline.sampled.height).toBe(3600);

    const zoomSlider = await getZoomSlider(page);
    await expect(zoomSlider).toBeEnabled();
    const zoomMax = parseFloat((await zoomSlider.getAttribute('max')) || '1');
    expect(zoomMax).toBeCloseTo(2, 1);
    await setRangeValue(zoomSlider, zoomMax);
    const zoomed = await downloadAndVerifyExactBlob(page);

    expect(zoomed.sampled.width).toBeGreaterThanOrEqual(1200);
    expect(zoomed.sampled.height).toBeGreaterThanOrEqual(1800);
    expect(zoomed.sampled.width).toBeLessThan(2400);
    expectNearColor(zoomed.sampled.samples.center, [20, 220, 230], 55, 'zoomed center cyan');

    // 40 MP source -> maxZoom stops at >= 1200x1800 output size (never upscales)
    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles(fixtures.large40mpRotatedJpg);
    await waitForDownloadReady(page, 45_000);
    const zoom40Slider = await getZoomSlider(page);
    const max40 = parseFloat((await zoom40Slider.getAttribute('max')) || '1');
    expect(max40).toBeGreaterThan(2);
    await setRangeValue(zoom40Slider, max40);
    const zoomed40 = await downloadAndVerifyExactBlob(page, 45_000);
    expect(zoomed40.sampled.width).toBeGreaterThanOrEqual(1198);
    expect(zoomed40.sampled.height).toBeGreaterThanOrEqual(1797);
  });

  test('touch drag and pinch on mobile touch context', async ({ browser }) => {
    const context: BrowserContext = await browser.newContext({
      hasTouch: true,
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const touchErrors: string[] = [];
    page.on('pageerror', (err) => touchErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning' || /content[- ]security[- ]policy/i.test(msg.text())) {
        touchErrors.push(`${msg.type()}: ${msg.text()}`);
      }
    });
    try {
      await page.goto('/');
      await page.locator('input[type="file"]').setInputFiles(fixtures.landscapeHires4x3Jpg);
      await waitForDownloadReady(page);

      const frame = await findCropFrameInfo(page);
      expect(frame.touchAction).toBe('none');

      const zoomSlider = await getZoomSlider(page);
      const initialZoom = parseFloat(await zoomSlider.inputValue());

      // 2-finger pinch-out via PointerEvents (WebKit forbids the legacy `new Touch()` constructor;
      // CropEditor handles touch & pinch via Pointer Events across all three browsers)
      await page.evaluate(
        ({ cx, cy }) => {
          const target = document.elementFromPoint(cx, cy) as HTMLElement | null;
          if (!target) throw new Error('No crop element at center');
          const firePtr = (type: string, id: number, x: number, y: number, primary: boolean) =>
            target.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                cancelable: true,
                pointerId: id,
                pointerType: 'touch',
                isPrimary: primary,
                clientX: x,
                clientY: y,
              }),
            );

          firePtr('pointerdown', 1, cx - 20, cy, true);
          firePtr('pointerdown', 2, cx + 20, cy, false);
          firePtr('pointermove', 1, cx - 70, cy, true);
          firePtr('pointermove', 2, cx + 70, cy, false);
          firePtr('pointerup', 1, cx - 70, cy, true);
          firePtr('pointerup', 2, cx + 70, cy, false);
        },
        { cx: frame.x + frame.width / 2, cy: frame.y + frame.height / 2 },
      );

      await waitForDownloadReady(page);
      const zoomAfterPinch = parseFloat(await zoomSlider.inputValue());
      expect(zoomAfterPinch).toBeGreaterThan(initialZoom);

      // Single-finger touchscreen tap/swipe pan
      await page.touchscreen.tap(frame.x + frame.width / 2, frame.y + frame.height / 2);
      const result = await downloadAndVerifyExactBlob(page);
      expect(result.bytes.length).toBeLessThan(2_000_000);
      expect(touchErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

test.describe('4. Filename Sanitization, Global Drop, Paste, Multi-file & URL Drop', () => {
  test('sanitizes illegal path chars, caps length, and falls back to photo for dotfiles', async ({
    page,
  }) => {
    await page.goto('/');
    const pngBytes = fs.readFileSync(fixtures.transparentPng);
    const jpgBytes = fs.readFileSync(fixtures.portrait2x3Jpg);

    // 1) Illegal path characters via DataTransfer File
    await dispatchDropFiles(page, [
      {
        name: '../../evil/bad:name*?"<>|.png',
        mimeType: 'image/png',
        bytes: Array.from(pngBytes),
      },
    ]);
    const resIllegal = await downloadAndVerifyExactBlob(page);
    expect(resIllegal.filename).toMatch(/-4x6\.jpg$/);
    expect(resIllegal.filename).not.toMatch(/[/\\:*?"<>|]/);
    expect(resIllegal.filename).not.toContain('..');

    // 2) Dotfile / empty stem -> fallback to "photo-4x6.jpg"
    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: '.jpg',
      mimeType: 'image/jpeg',
      buffer: jpgBytes,
    });
    const resDot = await downloadAndVerifyExactBlob(page);
    expect(resDot.filename).toBe('photo-4x6.jpg');

    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: '.hidden',
      mimeType: 'image/jpeg',
      buffer: jpgBytes,
    });
    const resExtlessDotfile = await downloadAndVerifyExactBlob(page);
    expect(resExtlessDotfile.filename).toBe('photo-4x6.jpg');

    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: '.hidden.jpg',
      mimeType: 'image/jpeg',
      buffer: jpgBytes,
    });
    const resHiddenStem = await downloadAndVerifyExactBlob(page);
    expect(resHiddenStem.filename).toBe('hidden-4x6.jpg');
    expect(resHiddenStem.filename.startsWith('.')).toBe(false);

    // 3) Very long Unicode filename + Windows reserved names + trailing dots/spaces
    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: `${'🌸'.repeat(50)}.jpg`,
      mimeType: 'image/jpeg',
      buffer: jpgBytes,
    });
    const resLong = await downloadAndVerifyExactBlob(page);
    expect(resLong.filename).toMatch(/-4x6\.jpg$/);
    expect(Buffer.byteLength(resLong.filename, 'utf8')).toBeLessThanOrEqual(100);
    expect(resLong.filename.includes('\uFFFD')).toBe(false);

    for (const reserved of ['CON.jpg', 'LPT1.png', 'aux . .jpg']) {
      await page.getByRole('button', { name: /start over/i }).click();
      await page.locator('input[type="file"]').setInputFiles({
        name: reserved,
        mimeType: 'image/jpeg',
        buffer: jpgBytes,
      });
      const resRes = await downloadAndVerifyExactBlob(page);
      expect(resRes.filename).toBe('photo-4x6.jpg');
    }
  });

  test('collapses consecutive dots in "my..bad name (v1).photo.png"', async ({ page }) => {
    await page.goto('/');
    const pngBytes = fs.readFileSync(fixtures.transparentPng);
    await page.locator('input[type="file"]').setInputFiles({
      name: 'my..bad name (v1).photo.png',
      mimeType: 'image/png',
      buffer: pngBytes,
    });
    const res = await downloadAndVerifyExactBlob(page);
    expect(res.filename).toMatch(/-4x6\.jpg$/);
    expect(res.filename).not.toContain('..');
    expect(res.filename).not.toMatch(/[/\\:*?"<>|]/);
    expect(res.filename.toLowerCase()).toContain('my');
    expect(res.filename.toLowerCase()).toContain('photo');
  });

  test('supports page-wide drag overlay, multi-file drop (picks first + notice), URL drop message, and paste', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('heading', { level: 1 }).waitFor({ state: 'visible' });
    const portraitBytes = Array.from(fs.readFileSync(fixtures.portrait2x3Jpg));
    const magentaBytes = Array.from(fs.readFileSync(fixtures.solidMagentaJpg));

    // 1) Non-file URL drop shows friendly "save the image first" message
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/uri-list', 'https://example.com/photo.jpg');
      dt.setData('text/plain', 'https://example.com/photo.jpg');
      for (const type of ['dragenter', 'dragover', 'drop'] as const) {
        const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
        if (!ev.dataTransfer || Array.from(ev.dataTransfer.types).length === 0) {
          Object.defineProperty(ev, 'dataTransfer', { value: dt, configurable: true });
        }
        document.body.dispatchEvent(ev);
      }
    });
    await expect(page.getByText(/save.*image|save.*first|download.*image|web/i).first()).toBeVisible({
      timeout: 5000,
    });

    // 2) Dragover overlay appears when dragging a file
    await page.evaluate((bytes) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(bytes)], 'drag.jpg', { type: 'image/jpeg' }));
      for (const type of ['dragenter', 'dragover'] as const) {
        const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
        if (!ev.dataTransfer || ev.dataTransfer.files.length === 0) {
          Object.defineProperty(ev, 'dataTransfer', { value: dt, configurable: true });
        }
        document.body.dispatchEvent(ev);
      }
    }, portraitBytes);
    await expect(page.getByText(/drop/i).first()).toBeVisible();

    // 3) Multi-file drop picks FIRST file and displays plain message
    await dispatchDropFiles(page, [
      { name: 'first-portrait.jpg', mimeType: 'image/jpeg', bytes: portraitBytes },
      { name: 'second-magenta.jpg', mimeType: 'image/jpeg', bytes: magentaBytes },
    ]);
    await expect(page.getByText(/first|multiple|one at a time|more than one/i).first()).toBeVisible({
      timeout: 5000,
    });
    const firstResult = await downloadAndVerifyExactBlob(page);
    expect(firstResult.filename).toBe('first-portrait-4x6.jpg');
    expectNearColor(firstResult.sampled.samples.tl, STANDARD_QUADRANTS.tl, 55, 'multi-file picked first');

    // 4) Paste on open editor replaces image with pasted solid magenta
    await dispatchPasteFile(page, {
      name: 'pasted-magenta.jpg',
      mimeType: 'image/jpeg',
      bytes: magentaBytes,
    });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('pasted-magenta.jpg');
    const pastedResult = await downloadAndVerifyExactBlob(page);
    expectNearColor(pastedResult.sampled.samples.tl, [230, 30, 210], 55, 'pasted magenta TL');
    expectNearColor(pastedResult.sampled.samples.br, [230, 30, 210], 55, 'pasted magenta BR');
  });
});

test.describe('5. Race Conditions & Full Keyboard-Only Flow', () => {
  test('race 1: rapid slider dragging settles cleanly to final slider position', async ({ page }) => {
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(fixtures.portrait2x3Jpg);
    await waitForDownloadReady(page);

    const qSlider = await getQualitySlider(page);
    const values = [0.9, 0.35, 0.85, 0.25, 0.95, 0.4, 0.8, 0.3, 0.72, 0.2, 0.55];
    for (const v of values) {
      await setRangeValue(qSlider, v);
      await page.waitForTimeout(20);
    }

    const finalRes = await downloadAndVerifyExactBlob(page);
    expect(parseFloat(await qSlider.inputValue())).toBeCloseTo(0.55, 2);

    // Compare against clean fresh run at 0.55 -> bytes must match close to target quality
    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles(fixtures.portrait2x3Jpg);
    await waitForDownloadReady(page);
    const qSlider2 = await getQualitySlider(page);
    await setRangeValue(qSlider2, 0.55);
    const cleanRes = await downloadAndVerifyExactBlob(page);
    expect(finalRes.bytes.length).toBe(cleanRes.bytes.length);
  });

  test('race 2: Replace photo mid-encode cancels old encode and exports new photo pixels', async ({ page }) => {
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(fixtures.noiseIncompressibleJpg);

    // Replace mid-encode while Calculating (or right after heading appears)
    const replaceBtn = page.getByRole('button', { name: /replace photo/i });
    await expect(replaceBtn).toBeVisible({ timeout: 10_000 });
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      replaceBtn.click(),
    ]);
    await chooser.setFiles(fixtures.solidMagentaJpg);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('solid-magenta.jpg');

    const result = await downloadAndVerifyExactBlob(page);
    expect(result.filename).toBe('solid-magenta-4x6.jpg');
    expect(result.sampled.width).toBe(600);
    expect(result.sampled.height).toBe(900);
    expectNearColor(result.sampled.samples.tl, [230, 30, 210], 55, 'replace mid-encode TL');
    expectNearColor(result.sampled.samples.br, [230, 30, 210], 55, 'replace mid-encode BR');
  });

  test('race 3: 10 MB HEIC decode cancelled/replaced with JPEG is never overwritten by delayed HEIC worker', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await installTestObservers(page);
    await page.goto('/');

    // Start 10 MB HEIC decode
    await page.locator('input[type="file"]').setInputFiles(fixtures.sideways10mbHeic);
    await page.waitForTimeout(50);

    // Immediately replace via global drop (even before editor or Replace button finishes mounting)
    const magentaBytes = Array.from(fs.readFileSync(fixtures.solidMagentaJpg));
    await dispatchDropFiles(page, [
      { name: 'override-magenta.jpg', mimeType: 'image/jpeg', bytes: magentaBytes },
    ]);

    const firstSettle = await downloadAndVerifyExactBlob(page);
    expect(firstSettle.filename).toBe('override-magenta-4x6.jpg');
    expect(firstSettle.sampled.width).toBe(600);
    expect(firstSettle.sampled.height).toBe(900);

    // Wait long enough for any leaked HEIC worker to finish if not properly cancelled
    await page.waitForTimeout(5000);

    const secondCheck = await downloadAndVerifyExactBlob(page);
    expect(secondCheck.filename).toBe('override-magenta-4x6.jpg');
    expect(secondCheck.sampled.width).toBe(600);
    expect(secondCheck.sampled.height).toBe(900);
    expectNearColor(secondCheck.sampled.samples.tl, [230, 30, 210], 55, 'HEIC cancelled TL');
    expectNearColor(secondCheck.sampled.samples.br, [230, 30, 210], 55, 'HEIC cancelled BR');
  });

  test('race 4: full keyboard-only flow with visible focus rings', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Crop to 4×6. Keep it under 2 MB.');

    // Tab until we reach the upload trigger (not sample button), verifying visible focus ring on each step
    let opened = false;
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press('Tab');
      const focusState = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        const cs = window.getComputedStyle(el);
        return {
          hasRing:
            (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) ||
            cs.boxShadow !== 'none',
          isUploadTrigger: el.classList.contains('dropzone__trigger'),
        };
      });
      if (focusState?.isUploadTrigger) {
        expect(focusState.hasRing, 'Upload trigger must show visible focus ring').toBe(true);
        const chooserPromise = page.waitForEvent('filechooser', { timeout: 15_000 });
        await page.waitForTimeout(50);
        await page.keyboard.press('Enter');
        const chooser = await chooserPromise;
        await chooser.setFiles(fixtures.landscape4x3Jpg);
        opened = true;
        break;
      }
    }
    expect(opened, 'Keyboard Enter on focused upload trigger must open file chooser').toBe(true);

    // Focus moves to editor h1
    const h1 = page.getByRole('heading', { level: 1 });
    await expect(h1).toBeVisible({ timeout: 15_000 });
    await expect(h1).toBeFocused();
    await waitForDownloadReady(page);

    // Tab through interactive controls checking visible focus rings and exercising keyboard pan/sliders/download
    let pannedWithArrows = false;
    let adjustedSlider = false;
    let downloadedPath: string | null = null;

    for (let step = 0; step < 20; step += 1) {
      await page.keyboard.press('Tab');
      const activeInfo = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        const cs = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const hasFocusRing =
          (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) ||
          cs.boxShadow !== 'none';
        return {
          tag: el.tagName,
          type: (el as HTMLInputElement).type || '',
          role: el.getAttribute('role') || '',
          hasDownload: el.hasAttribute('download'),
          touchAction: cs.touchAction,
          ratio: rect.height > 0 ? rect.width / rect.height : 0,
          hasFocusRing,
        };
      });

      if (!activeInfo) break;
      expect(activeInfo.hasFocusRing, `Element ${activeInfo.tag} must have visible focus ring`).toBe(
        true,
      );

      if (activeInfo.touchAction === 'none' && Math.abs(activeInfo.ratio - 2 / 3) < 0.04) {
        await page.keyboard.press('Shift+ArrowRight');
        pannedWithArrows = true;
      } else if (activeInfo.tag === 'INPUT' && activeInfo.type === 'range') {
        const rangeDirection = await page.evaluate(() => {
          const el = document.activeElement as HTMLInputElement;
          const val = parseFloat(el.value || '0');
          const min = parseFloat(el.min || '0');
          return val <= min ? 'ArrowRight' : 'ArrowLeft';
        });
        await page.keyboard.press(rangeDirection);
        adjustedSlider = true;
        // Wait for export to finish updating so Download anchor is tabbable again
        await waitForDownloadReady(page);
      } else if (activeInfo.tag === 'A' && activeInfo.hasDownload) {
        await waitForDownloadReady(page);
        const [dl] = await Promise.all([
          page.waitForEvent('download'),
          page.keyboard.press('Enter'),
        ]);
        downloadedPath = await dl.path();
        break;
      }
    }

    expect(pannedWithArrows).toBe(true);
    expect(adjustedSlider).toBe(true);
    expect(downloadedPath).toBeTruthy();
  });
});

test.describe('6. Responsive 360px Mobile & 200% Text Size Checks', () => {
  test('360px mobile layout has zero overflow and all essential controls visible', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto('/');

    const emptyOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(emptyOverflow).toBe(false);

    await page.locator('input[type="file"]').setInputFiles(fixtures.portrait2x3Jpg);
    await waitForDownloadReady(page);

    const frame = await findCropFrameInfo(page);
    const zoomSlider = await getZoomSlider(page);
    const qSlider = await getQualitySlider(page);
    const downloadLink = page.locator('a[download]').first();

    await expect(zoomSlider).toBeVisible();
    await expect(qSlider).toBeVisible();
    await expect(downloadLink).toBeVisible();

    const layoutCheck = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(layoutCheck.scrollWidth).toBeLessThanOrEqual(layoutCheck.clientWidth);

    expect(frame.x).toBeGreaterThanOrEqual(0);
    expect(frame.x + frame.width).toBeLessThanOrEqual(360);

    for (const loc of [zoomSlider, qSlider, downloadLink]) {
      const box = await loc.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(360);
    }
  });

  test('200% text size has zero horizontal overflow and no clipped or overlapping controls', async ({
    page,
  }) => {
    for (const vp of [
      { width: 1280, height: 800 },
      { width: 360, height: 740 },
    ]) {
      await page.setViewportSize(vp);
      await page.goto('/');
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await page.locator('input[type="file"]').setInputFiles(fixtures.portrait2x3Jpg);
      await waitForDownloadReady(page);

      const audit = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;

        const interactive = Array.from(
          document.querySelectorAll<HTMLElement>('button, a[download], input[type="range"]'),
        ).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });

        const overlaps: string[] = [];
        for (let i = 0; i < interactive.length; i += 1) {
          for (let j = i + 1; j < interactive.length; j += 1) {
            const a = interactive[i].getBoundingClientRect();
            const b = interactive[j].getBoundingClientRect();
            const interX = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
            const interY = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
            if (interX > 2 && interY > 2) {
              overlaps.push(
                `${interactive[i].tagName}:${interactive[i].textContent?.trim()} overlaps ${interactive[j].tagName}:${interactive[j].textContent?.trim()}`,
              );
            }
          }
        }

        const clipped = Array.from(
          document.querySelectorAll<HTMLElement>('button, label, a[download], h1, p, span'),
        )
          .filter((el) => {
            const cs = window.getComputedStyle(el);
            return (
              (cs.overflowX === 'hidden' || cs.overflowX === 'clip') &&
              el.clientWidth > 0 &&
              el.scrollWidth > el.clientWidth + 2
            );
          })
          .map((el) => el.textContent?.trim() || el.tagName);

        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          overflow,
          overlaps,
          clipped,
        };
      });

      expect(
        audit.overflow,
        `Horizontal overflow at ${vp.width}px with 200% font size: ${audit.scrollWidth} > ${audit.clientWidth}`,
      ).toBe(false);
      expect(audit.overlaps, `Overlapping controls at ${vp.width}px`).toEqual([]);
      expect(audit.clipped, `Clipped labels at ${vp.width}px`).toEqual([]);
    }
  });
});

test.describe('7. Pre-deploy checks: HEIC loading stage & sample photo', () => {
  test('shows "Preparing HEIC support" while HEIC chunk downloads under throttling, then switches to "Decoding <file>"', async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);
    await installTestObservers(page);

    const landingRequests: string[] = [];
    page.on('request', (req) => landingRequests.push(req.url()));

    await context.route('**/*libheif*', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      await route.continue();
    });

    try {
      await page.goto('/');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Crop to 4×6. Keep it under 2 MB.');
      expect(landingRequests.some((url) => /libheif/i.test(url))).toBe(false);

      await page.locator('input[type="file"]').setInputFiles(fixtures.sideways10mbHeic);

      const statusRegion = page.getByRole('status');
      await expect(statusRegion).toContainText(/Preparing HEIC support/i, { timeout: 10_000 });
      await expect(statusRegion).toContainText(/Decoding sideways-10mb\.heic/i, { timeout: 30_000 });

      const result = await downloadAndVerifyExactBlob(page, 60_000);
      expect(result.filename).toBe('sideways-10mb-4x6.jpg');
      expect(result.bytes.length).toBeLessThan(2_000_000);

      const liveLogs = await page.evaluate(
        () => (window as unknown as { __qaLiveLogs: string[] }).__qaLiveLogs,
      );
      const preparingIdx = liveLogs.findIndex((entry) => /Preparing HEIC support/i.test(entry));
      const decodingIdx = liveLogs.findIndex((entry) => /Decoding sideways-10mb\.heic/i.test(entry));
      expect(preparingIdx).toBeGreaterThanOrEqual(0);
      expect(decodingIdx).toBeGreaterThan(preparingIdx);
    } finally {
      await context.unroute('**/*libheif*');
    }
  });

  test('sample photo loads only on click, is keyboard accessible, and produces upright 2:3 output under 2 MB', async ({
    page,
  }) => {
    const requestsBeforeClick: string[] = [];
    let trackInitial = true;
    page.on('request', (req) => {
      if (trackInitial) {
        requestsBeforeClick.push(req.url());
      }
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Crop to 4×6. Keep it under 2 MB.');

    const sampleBtn = page.getByRole('button', { name: 'Try with a sample photo' });
    await expect(sampleBtn).toBeVisible();

    // Ensure sample photo and HEIC decoder are not fetched on initial landing load
    expect(requestsBeforeClick.some((url) => url.includes('sample.jpg'))).toBe(false);
    expect(requestsBeforeClick.some((url) => /libheif/i.test(url))).toBe(false);

    // Keyboard reachability from the dropzone trigger immediately above the sample link
    await page.locator('.dropzone__trigger').focus();
    await page.keyboard.press('Tab');
    await expect(sampleBtn).toBeFocused();
    const hasSampleRing = await sampleBtn.evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== 'none';
    });
    expect(hasSampleRing).toBe(true);

    trackInitial = false;
    await sampleBtn.click();

    const result = await downloadAndVerifyExactBlob(page);
    expect(result.filename).toBe('sample-4x6.jpg');
    expect(result.bytes.length).toBeLessThan(2_000_000);
    expect(result.sampled.width).toBe(800);
    expect(result.sampled.height).toBe(1200);
    // Upright landscape architectural photo cropped to portrait:
    // blue sky at top, warm colonnade in center, dimmer slate reflection at bottom
    expect(result.sampled.samples.topCenter[2]).toBeGreaterThan(
      result.sampled.samples.topCenter[0] + 20,
    );
    expect(result.sampled.samples.center[0]).toBeGreaterThan(
      result.sampled.samples.center[2] + 15,
    );
    expect(result.sampled.samples.topCenter[2]).toBeGreaterThan(
      result.sampled.samples.bottomLeft[2],
    );
  });
});

test.describe('8. Design Review Polish Pass (4076x2717 max-fit, slider contrast/copy, unified layout, 4x6 motif)', () => {
  test('4076x2717 high-detail photo defaults to max-fit quality under 2 MB at full crop resolution and cleans up slider copy', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles(fixtures.highDetail4076Jpg);

    const result = await downloadAndVerifyExactBlob(page, 45_000);
    expect(result.bytes.length).toBeLessThan(2_000_000);
    expect(result.sampled.width).toBe(1810);
    expect(result.sampled.height).toBe(2715);

    const qSlider = await getQualitySlider(page);
    const initialQ = parseFloat(await qSlider.inputValue());
    const capQ = parseFloat((await qSlider.getAttribute('max')) || '1');
    expect(initialQ).toBeCloseTo(capQ, 2);
    expect(initialQ).toBeGreaterThanOrEqual(0.7);
    expect(initialQ).toBeLessThan(1.0);

    // Slider copy & absence of old floating / duplicate labels
    await expect(page.getByTestId('quality-readout')).toHaveText(
      `Quality ${Math.round(initialQ * 100)}%`,
    );
    await expect(page.getByText('Highest quality that stays under 2 MB.')).toBeVisible();
    await expect(page.getByText(/2 MB cap|2 MB max|Sharper end capped/i)).toHaveCount(0);

    // Verify empirically that initialQ is within one 1% search step of the browser's 2 MB threshold
    const rawFileBytes = Array.from(fs.readFileSync(fixtures.highDetail4076Jpg));
    const probe = await page.evaluate(
      async ({ bytes, qCurrent }) => {
        const srcBlob = new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' });
        const bmp = await createImageBitmap(srcBlob);
        const targetH = bmp.height;
        const cropW = (targetH * 2) / 3;
        const sx = (bmp.width - cropW) / 2;
        const k = Math.floor(cropW / 2);
        const outW = 2 * k;
        const outH = 3 * k;

        const encodeAt = async (q: number): Promise<number> => {
          if (typeof OffscreenCanvas !== 'undefined' && typeof OffscreenCanvas.prototype.convertToBlob === 'function') {
            const oc = new OffscreenCanvas(outW, outH);
            const ctx = oc.getContext('2d')!;
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, outW, outH);
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(bmp, sx, 0, cropW, targetH, 0, 0, outW, outH);
            const b = await oc.convertToBlob({ type: 'image/jpeg', quality: q });
            return b.size;
          }
          const c = document.createElement('canvas');
          c.width = outW;
          c.height = outH;
          const ctx = c.getContext('2d')!;
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, outW, outH);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(bmp, sx, 0, cropW, targetH, 0, 0, outW, outH);
          const b = await new Promise<Blob>((res) => c.toBlob((out) => res(out!), 'image/jpeg', q));
          return b.size;
        };

        const qPlusOne = Math.min(1, Math.round((qCurrent + 0.01) * 100) / 100);
        const atCurrent = await encodeAt(qCurrent);
        const atNextStep = await encodeAt(qPlusOne);
        bmp.close();
        return { outW, outH, atCurrent, atNextStep, qPlusOne };
      },
      { bytes: rawFileBytes, qCurrent: initialQ },
    );

    expect(probe.outW).toBe(1810);
    expect(probe.outH).toBe(2715);
    expect(probe.atCurrent).toBeLessThan(2_000_000);
    expect(probe.atNextStep).toBeGreaterThanOrEqual(2_000_000);
  });

  test('slider tracks meet 3:1 contrast with accent fill, layout aligns across 1024px+ and 1440px, and 4x6 motif renders with zero axe issues', async ({
    page,
  }) => {
    // Compare container max-width between landing and editor at 1440px
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.locator('.dropzone__motif-frame').waitFor({ state: 'visible' });
    const landingGeo = await page.evaluate(() => {
      const container = document.querySelector('.empty-state__container')!;
      const header = document.querySelector('.empty-state__header')!;
      const dropzone = document.querySelector('.dropzone')!;
      const motif = document.querySelector('.dropzone__motif-frame')!;
      const motifRect = motif.getBoundingClientRect();
      return {
        containerWidth: container.getBoundingClientRect().width,
        headerLeft: header.getBoundingClientRect().left,
        headerRight: header.getBoundingClientRect().right,
        dropzoneLeft: dropzone.getBoundingClientRect().left,
        dropzoneRight: dropzone.getBoundingClientRect().right,
        motifRatio: motifRect.width / motifRect.height,
      };
    });
    expect(Math.abs(landingGeo.headerLeft - landingGeo.dropzoneLeft)).toBeLessThanOrEqual(2);
    expect(Math.abs(landingGeo.headerRight - landingGeo.dropzoneRight)).toBeLessThanOrEqual(2);
    expect(landingGeo.motifRatio).toBeCloseTo(2 / 3, 2);

    const landingAxe = await new AxeBuilder({ page }).analyze();
    expect(landingAxe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // Load sample photo into editor at 1440px and check layout, corner marks, slider tracks, and contrast
    await page.getByRole('button', { name: 'Try with a sample photo' }).click();
    await waitForDownloadReady(page);

    const editorAudit = await page.evaluate(() => {
      const parseRgb = (css: string): [number, number, number] => {
        const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
        if (!m) throw new Error(`Cannot parse color: ${css}`);
        return [Number(m[1]), Number(m[2]), Number(m[3])];
      };
      const luminance = ([r, g, b]: [number, number, number]) => {
        const lin = [r, g, b].map((v) => {
          const c = v / 255;
          return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      };
      const contrast = (c1: string, c2: string) => {
        const l1 = luminance(parseRgb(c1));
        const l2 = luminance(parseRgb(c2));
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      const shell = document.querySelector('.crop-editor__shell')!;
      const topbar = document.querySelector('.crop-editor__topbar')!;
      const frame = document.querySelector('.crop-editor__frame')!;
      const panel = document.querySelector('.crop-editor__panel')!;
      const corners = document.querySelectorAll('.crop-editor__corner').length;
      const tracks = Array.from(document.querySelectorAll<HTMLElement>('.crop-editor__slider-track'));
      const fills = Array.from(document.querySelectorAll<HTMLElement>('.crop-editor__slider-fill'));
      const bodyBg = window.getComputedStyle(document.body).backgroundColor;
      const panelBg = window.getComputedStyle(panel).backgroundColor;

      const shellRect = shell.getBoundingClientRect();
      const topbarRect = topbar.getBoundingClientRect();
      const frameRect = frame.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();

      return {
        shellWidth: shellRect.width,
        shellCenteredDelta: Math.abs(
          shellRect.left - (window.innerWidth - shellRect.right),
        ),
        headerLeftDelta: Math.abs(topbarRect.left - frameRect.left),
        headerRightDelta: Math.abs(topbarRect.right - panelRect.right),
        frameToPanelGap: panelRect.left - frameRect.right,
        corners,
        trackCount: tracks.length,
        fillCount: fills.length,
        trackContrastsVsBg: tracks.map((t) =>
          contrast(window.getComputedStyle(t).backgroundColor, bodyBg),
        ),
        trackContrastsVsPanel: tracks.map((t) =>
          contrast(window.getComputedStyle(t).backgroundColor, panelBg),
        ),
        fillColors: fills.map((f) => window.getComputedStyle(f).backgroundColor),
        fillWidths: fills.map((f) => f.style.width),
      };
    });

    expect(Math.abs(editorAudit.shellWidth - landingGeo.containerWidth)).toBeLessThanOrEqual(2);
    expect(editorAudit.shellCenteredDelta).toBeLessThanOrEqual(4);
    expect(editorAudit.headerLeftDelta).toBeLessThanOrEqual(2);
    expect(editorAudit.headerRightDelta).toBeLessThanOrEqual(2);
    expect(editorAudit.frameToPanelGap).toBeLessThanOrEqual(48);
    expect(editorAudit.corners).toBe(4);
    expect(editorAudit.trackCount).toBe(2);
    expect(editorAudit.fillCount).toBe(2);
    for (const c of [...editorAudit.trackContrastsVsBg, ...editorAudit.trackContrastsVsPanel]) {
      expect(c).toBeGreaterThanOrEqual(3);
    }
    // Zoom slider is disabled on low-res sample.jpg (0% muted fill); Quality slider uses terracotta accent
    expect(editorAudit.fillColors[0]).toBe('rgb(107, 102, 94)');
    expect(editorAudit.fillWidths[0]).toBe('0%');
    expect(editorAudit.fillColors[1]).toBe('rgb(148, 74, 52)');

    const editorAxe = await new AxeBuilder({ page }).analyze();
    expect(editorAxe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // Now load a high-res photo where Zoom slider is enabled and verify both sliders share identical accent fill
    await page.getByRole('button', { name: /start over/i }).click();
    await page.locator('input[type="file"]').setInputFiles(fixtures.landscapeHires4x3Jpg);
    await waitForDownloadReady(page);
    const zoomSlider = await getZoomSlider(page);
    await expect(zoomSlider).toBeEnabled();
    await setRangeValue(zoomSlider, 1.25);

    const enabledFills = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('.crop-editor__slider-fill')).map((f) => ({
        color: window.getComputedStyle(f).backgroundColor,
        widthPct: parseFloat(f.style.width || '0'),
      })),
    );
    expect(enabledFills).toHaveLength(2);
    expect(enabledFills[0].color).toBe('rgb(148, 74, 52)');
    expect(enabledFills[1].color).toBe('rgb(148, 74, 52)');
    expect(enabledFills[0].widthPct).toBeGreaterThan(0);
    expect(enabledFills[1].widthPct).toBeGreaterThan(0);
  });
});
