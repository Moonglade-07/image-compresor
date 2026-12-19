import type { CropRect } from './crop';
import {
  EncodeCancelledError,
  drawCropToCanvasContext,
  runEncodeSearch,
  type CreateSurfaceFn,
  type EncodeOutput,
  type EncodeParams,
} from './encodeCore';
import type {
  EncodableFormat,
  EncodeWorkerRequest,
  EncodeWorkerResponse,
} from './workerTypes';

export type { EncodeOutput, EncodeParams };
export { EncodeCancelledError };

const CANDIDATE_FORMATS: readonly EncodableFormat[] = [
  'image/jpeg',
  'image/webp',
  'image/avif',
];

let cachedSupportedFormats: EncodableFormat[] | null = null;

async function testCanvasFormatSupport(
  format: EncodableFormat,
): Promise<boolean> {
  try {
    if (
      typeof OffscreenCanvas !== 'undefined' &&
      typeof OffscreenCanvas.prototype.convertToBlob === 'function'
    ) {
      const canvas = new OffscreenCanvas(2, 2);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, 2, 2);
        const blob = await canvas.convertToBlob({ type: format, quality: 0.8 });
        canvas.width = 0;
        canvas.height = 0;
        return blob.type === format && blob.size > 0;
      }
    }

    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        return false;
      }
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, 2, 2);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((result) => resolve(result), format, 0.8),
      );
      canvas.width = 0;
      canvas.height = 0;
      return blob !== null && blob.type === format && blob.size > 0;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Feature-detects JPEG, WebP, and AVIF canvas encoding support, returning only
 * formats that genuinely encode without falling back to PNG.
 */
export async function detectSupportedOutputFormats(): Promise<EncodableFormat[]> {
  if (cachedSupportedFormats) {
    return cachedSupportedFormats;
  }

  const results = await Promise.all(
    CANDIDATE_FORMATS.map(async (fmt) => ({
      fmt,
      supported: await testCanvasFormatSupport(fmt),
    })),
  );

  const supported = results.filter((r) => r.supported).map((r) => r.fmt);
  cachedSupportedFormats =
    supported.length > 0 ? supported : ['image/jpeg'];
  return cachedSupportedFormats;
}

function createHtmlCanvasSurfaceFactory(bitmap: ImageBitmap): CreateSurfaceFn {
  return (
    width: number,
    height: number,
    crop: CropRect,
    format: EncodableFormat,
  ) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D canvas context.');
    }

    drawCropToCanvasContext(ctx, bitmap, width, height, crop, format);

    return {
      encode: (quality: number) =>
        new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (blob) => {
              if (!blob || blob.size === 0) {
                reject(new Error('Failed to encode image on canvas.'));
                return;
              }
              resolve(blob);
            },
            format,
            quality,
          );
        }),
      dispose: () => {
        canvas.width = 0;
        canvas.height = 0;
      },
    };
  };
}

function supportsWorkerOffscreenEncode(): boolean {
  return (
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof OffscreenCanvas.prototype.convertToBlob === 'function'
  );
}

/**
 * Manages crop encoding in a dedicated OffscreenCanvas Web Worker (with transparent
 * fallback to main-thread HTMLCanvasElement when OffscreenCanvas/Worker isn't available).
 */
export class EncodeSession {
  private worker: Worker | null = null;
  private sourceBitmap: ImageBitmap | null = null;
  private sourceId = 0;
  private jobCounter = 0;
  private latestJobId: string | null = null;
  private pending = new Map<
    string,
    {
      resolve: (value: EncodeOutput) => void;
      reject: (reason?: unknown) => void;
    }
  >();
  private disposed = false;

  constructor(private readonly spawnWorker?: () => Worker) {
    if (spawnWorker || supportsWorkerOffscreenEncode()) {
      this.initWorker();
    }
  }

  private initWorker(): void {
    try {
      const worker = this.spawnWorker
        ? this.spawnWorker()
        : new Worker(new URL('../workers/encode.worker.ts', import.meta.url), {
            type: 'module',
          });
      worker.addEventListener('message', this.handleWorkerMessage);
      worker.addEventListener('error', this.handleWorkerError);
      this.worker = worker;
    } catch {
      this.worker = null;
    }
  }

  private handleWorkerMessage = (
    event: MessageEvent<EncodeWorkerResponse>,
  ): void => {
    const res = event.data;
    if (!res || !('id' in res)) {
      return;
    }
    const entry = this.pending.get(res.id);
    if (!entry) {
      return;
    }
    this.pending.delete(res.id);

    if (res.type === 'encode-result') {
      entry.resolve({
        blob: res.blob,
        format: res.format,
        width: res.width,
        height: res.height,
        quality: res.quality,
        twoMbQuality: res.twoMbQuality,
        maxAllowedQuality: res.maxAllowedQuality ?? res.twoMbQuality,
        fitsAtMaxQuality: res.fitsAtMaxQuality,
        wasResizedToFit: res.wasResizedToFit,
      });
    } else if (res.type === 'encode-cancelled') {
      entry.reject(new EncodeCancelledError());
    } else {
      entry.reject(new Error(res.message));
    }
  };

  private handleWorkerError = (): void => {
    const pendingEntries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of pendingEntries) {
      entry.reject(new Error('Image encoder worker failed.'));
    }
  };

  async setSource(bitmap: ImageBitmap): Promise<void> {
    if (this.disposed) {
      return;
    }
    const nextSourceId = `src-${++this.sourceId}`;
    this.cancelActiveJob();

    if (this.worker) {
      const cloned = await createImageBitmap(bitmap);
      if (this.disposed) {
        cloned.close?.();
        return;
      }
      const msg: EncodeWorkerRequest = {
        type: 'set-source',
        sourceId: nextSourceId,
        bitmap: cloned,
      };
      this.worker.postMessage(msg, [cloned]);
    } else {
      this.sourceBitmap = bitmap;
    }
  }

  cancelActiveJob(): void {
    const prevId = this.latestJobId;
    if (!prevId) {
      return;
    }
    this.latestJobId = null;

    if (this.worker) {
      const msg: EncodeWorkerRequest = { type: 'cancel', id: prevId };
      this.worker.postMessage(msg);
    }

    const entry = this.pending.get(prevId);
    if (entry) {
      this.pending.delete(prevId);
      entry.reject(new EncodeCancelledError());
    }
  }

  async encode(params: EncodeParams): Promise<EncodeOutput> {
    if (this.disposed) {
      throw new EncodeCancelledError();
    }

    this.cancelActiveJob();
    const jobId = `job-${++this.jobCounter}`;
    this.latestJobId = jobId;
    const currentSourceId = `src-${this.sourceId}`;

    if (this.worker) {
      return new Promise<EncodeOutput>((resolve, reject) => {
        this.pending.set(jobId, { resolve, reject });
        const msg: EncodeWorkerRequest = {
          type: 'encode',
          id: jobId,
          sourceId: currentSourceId,
          crop: params.crop,
          format: params.format,
          mode: params.mode,
          quality: params.quality,
          fitDimensions: params.fitDimensions,
          maxAllowedQuality: params.maxAllowedQuality,
        };
        this.worker!.postMessage(msg);
      });
    }

    if (!this.sourceBitmap) {
      throw new Error('No source bitmap set for main-thread encoding.');
    }

    return runEncodeSearch(
      params,
      createHtmlCanvasSurfaceFactory(this.sourceBitmap),
      () => this.disposed || this.latestJobId !== jobId,
    );
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.cancelActiveJob();
    if (this.worker) {
      this.worker.removeEventListener('message', this.handleWorkerMessage);
      this.worker.removeEventListener('error', this.handleWorkerError);
      this.worker.terminate();
      this.worker = null;
    }
    this.sourceBitmap = null;
  }
}

export function formatExtensionForMime(format: EncodableFormat): string {
  switch (format) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/avif':
      return 'avif';
  }
}

export function formatLabelForMime(format: EncodableFormat): string {
  switch (format) {
    case 'image/jpeg':
      return 'JPEG';
    case 'image/webp':
      return 'WebP';
    case 'image/avif':
      return 'AVIF';
  }
}

const MAX_OUTPUT_STEM_CHARS = 64;
const MAX_OUTPUT_STEM_BYTES = 80;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const UTF8_ENCODER = new TextEncoder();

function truncateUtf8Safe(input: string, maxChars: number, maxBytes: number): string {
  let out = '';
  let chars = 0;
  let bytes = 0;
  for (const ch of input) {
    const chBytes = UTF8_ENCODER.encode(ch).length;
    if (chars + 1 > maxChars || bytes + chBytes > maxBytes) {
      break;
    }
    out += ch;
    chars += 1;
    bytes += chBytes;
  }
  return out;
}

function isWindowsReservedStem(stem: string): boolean {
  if (!stem) {
    return false;
  }
  if (WINDOWS_RESERVED_NAME_RE.test(stem)) {
    return true;
  }
  const firstSegment = stem.split('.')[0] ?? '';
  return WINDOWS_RESERVED_NAME_RE.test(firstSegment);
}

/**
 * Sanitizes an arbitrary input filename into `{stem}-4x6.{ext}` by stripping
 * path prefixes, forbidden/control characters, collapsing consecutive dots,
 * trimming leading dots and trailing dots/spaces, escaping Windows reserved names,
 * and capping Unicode length cleanly by both code points and UTF-8 bytes.
 */
export function buildOutputFilename(
  inputName: string,
  format: EncodableFormat,
): string {
  const ext = formatExtensionForMime(format);
  const basename = inputName.split(/[/\\]/).pop() ?? '';
  const cleaned = basename.replace(/[\u0000-\u001f\u007f/\\?%*:|"<>]/g, '');
  const dotIndex = cleaned.lastIndexOf('.');
  const rawStem =
    dotIndex === 0
      ? ''
      : dotIndex > 0
        ? cleaned.slice(0, dotIndex)
        : cleaned;

  let stem = rawStem
    .trim()
    .replace(/\.{2,}/g, '.')
    .replace(/^[\s.]+/, '')
    .replace(/[.\-\s]+$/, '');

  stem = truncateUtf8Safe(stem, MAX_OUTPUT_STEM_CHARS, MAX_OUTPUT_STEM_BYTES)
    .replace(/[.\-\s]+$/, '');

  if (!stem || isWindowsReservedStem(stem)) {
    stem = 'photo';
  }

  return `${stem}-4x6.${ext}`;
}
