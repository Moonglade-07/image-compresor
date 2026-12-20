import { getNativeOutputDimensions, type CropRect } from './crop';
import type { EncodableFormat } from './workerTypes';

export const TARGET_MAX_BYTES = 2_000_000;
export const QUALITY_MAX = 1.0;
export const QUALITY_FLOOR = 0.4;
export const QUALITY_SLIDER_MIN = 0.2;
export const BINARY_SEARCH_ITERATIONS = 8;

const DIMENSION_SCALE_STEPS = [
  1, 0.85, 0.72, 0.6, 0.5, 0.4, 0.32, 0.25, 0.18, 0.12,
] as const;

export class EncodeCancelledError extends Error {
  constructor() {
    super('Encode job cancelled');
    this.name = 'EncodeCancelledError';
  }
}

export interface FitTargetDimensions {
  width: number;
  height: number;
}

export interface EncodeParams {
  crop: CropRect;
  format: EncodableFormat;
  mode: 'auto' | 'manual';
  quality: number;
  fitDimensions?: FitTargetDimensions;
  maxAllowedQuality?: number;
}

export interface EncodeOutput {
  blob: Blob;
  format: EncodableFormat;
  width: number;
  height: number;
  quality: number;
  twoMbQuality: number;
  maxAllowedQuality: number;
  fitsAtMaxQuality: boolean;
  wasResizedToFit: boolean;
}

export interface Canvas2DContextLike {
  fillStyle: string | CanvasGradient | CanvasPattern;
  fillRect(x: number, y: number, w: number, h: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality: ImageSmoothingQuality;
  drawImage(
    image: CanvasImageSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
}

/**
 * Renders the 2:3 crop region onto a 2D canvas context, filling white behind
 * transparent pixels when encoding to JPEG.
 */
export function drawCropToCanvasContext(
  ctx: Canvas2DContextLike,
  bitmap: ImageBitmap,
  width: number,
  height: number,
  crop: CropRect,
  format: EncodableFormat,
): void {
  if (format === 'image/jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  } else {
    ctx.clearRect(0, 0, width, height);
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(
    bitmap,
    crop.x,
    crop.y,
    crop.width,
    crop.height,
    0,
    0,
    width,
    height,
  );
}

export interface CanvasSurface {
  encode(quality: number): Promise<Blob>;
  dispose(): void;
}

export type CreateSurfaceFn = (
  width: number,
  height: number,
  crop: CropRect,
  format: EncodableFormat,
) => CanvasSurface;

function assertNotCancelled(isCancelled: () => boolean): void {
  if (isCancelled()) {
    throw new EncodeCancelledError();
  }
}

function clampQuality(value: number, min: number, max: number): number {
  if (min > max) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function toPercentStep(quality: number): number {
  return Math.round(quality * 100);
}

function isValidFitDimensions(
  dims: FitTargetDimensions | undefined,
  nativeDims: { width: number; height: number },
): dims is FitTargetDimensions {
  return (
    dims !== undefined &&
    Number.isInteger(dims.width) &&
    Number.isInteger(dims.height) &&
    dims.width >= 2 &&
    dims.height >= 3 &&
    dims.width <= nativeDims.width &&
    dims.height <= nativeDims.height &&
    dims.width * 3 === dims.height * 2
  );
}

/**
 * Binary-searches whole 1% slider steps inside [lowStart, highStart] so the
 * returned Blob is encoded at the exact returned quality and quality + 0.01
 * exceeds TARGET_MAX_BYTES.
 */
async function binarySearchUnderLimit(
  surface: CanvasSurface,
  lowStart: number,
  lowBlob: Blob,
  highStart: number,
  isCancelled: () => boolean,
): Promise<{ blob: Blob; quality: number }> {
  let lowPct = toPercentStep(lowStart);
  let highPct = Math.min(99, Math.max(lowPct, toPercentStep(highStart)));
  let bestBlob = lowBlob;
  let bestPct = lowPct;

  for (let i = 0; i < BINARY_SEARCH_ITERATIONS && lowPct < highPct; i += 1) {
    assertNotCancelled(isCancelled);
    const midPct = Math.ceil((lowPct + highPct) / 2);
    const candidate = await surface.encode(midPct / 100);
    assertNotCancelled(isCancelled);

    if (candidate.size < TARGET_MAX_BYTES) {
      bestBlob = candidate;
      bestPct = midPct;
      lowPct = midPct;
    } else {
      highPct = midPct - 1;
    }
  }

  return {
    blob: bestBlob,
    quality: bestPct / 100,
  };
}

async function runAutoFitSearch(
  crop: CropRect,
  format: EncodableFormat,
  createSurface: CreateSurfaceFn,
  isCancelled: () => boolean,
  maxAllowedK?: number,
): Promise<EncodeOutput> {
  const nativeDims = getNativeOutputDimensions(crop);
  const kNative = Math.max(1, Math.floor(nativeDims.width / 2));
  let prevK = -1;

  for (let stepIndex = 0; stepIndex < DIMENSION_SCALE_STEPS.length; stepIndex += 1) {
    assertNotCancelled(isCancelled);
    const scale = DIMENSION_SCALE_STEPS[stepIndex];
    const k = Math.max(1, Math.floor(kNative * scale));
    if (k === prevK) {
      continue;
    }
    if (maxAllowedK !== undefined && k > maxAllowedK) {
      continue;
    }
    prevK = k;

    const outW = 2 * k;
    const outH = 3 * k;
    const wasResizedToFit = outW < nativeDims.width;

    const surface = createSurface(outW, outH, crop, format);
    try {
      const maxBlob = await surface.encode(QUALITY_MAX);
      assertNotCancelled(isCancelled);

      if (maxBlob.size < TARGET_MAX_BYTES) {
        return {
          blob: maxBlob,
          format,
          width: outW,
          height: outH,
          quality: QUALITY_MAX,
          twoMbQuality: QUALITY_MAX,
          maxAllowedQuality: QUALITY_MAX,
          fitsAtMaxQuality: !wasResizedToFit,
          wasResizedToFit,
        };
      }

      const floorBlob = await surface.encode(QUALITY_FLOOR);
      assertNotCancelled(isCancelled);

      if (floorBlob.size >= TARGET_MAX_BYTES && k > 1) {
        // Quality floor 0.4 still exceeds 2 MB; step dimensions down and retry
        continue;
      }

      if (floorBlob.size >= TARGET_MAX_BYTES) {
        const minBlob = await surface.encode(QUALITY_SLIDER_MIN);
        assertNotCancelled(isCancelled);
        if (minBlob.size < TARGET_MAX_BYTES) {
          const best = await binarySearchUnderLimit(
            surface,
            QUALITY_SLIDER_MIN,
            minBlob,
            QUALITY_FLOOR,
            isCancelled,
          );
          return {
            blob: best.blob,
            format,
            width: outW,
            height: outH,
            quality: best.quality,
            twoMbQuality: best.quality,
            maxAllowedQuality: best.quality,
            fitsAtMaxQuality: false,
            wasResizedToFit,
          };
        }
        return {
          blob: minBlob,
          format,
          width: outW,
          height: outH,
          quality: QUALITY_SLIDER_MIN,
          twoMbQuality: QUALITY_SLIDER_MIN,
          maxAllowedQuality: QUALITY_SLIDER_MIN,
          fitsAtMaxQuality: false,
          wasResizedToFit,
        };
      }

      const best = await binarySearchUnderLimit(
        surface,
        QUALITY_FLOOR,
        floorBlob,
        0.99,
        isCancelled,
      );

      return {
        blob: best.blob,
        format,
        width: outW,
        height: outH,
        quality: best.quality,
        twoMbQuality: best.quality,
        maxAllowedQuality: best.quality,
        fitsAtMaxQuality: false,
        wasResizedToFit,
      };
    } finally {
      surface.dispose();
    }
  }

  throw new Error('Could not fit photo under 2 MB.');
}

async function encodeManualAtDimensions(
  crop: CropRect,
  format: EncodableFormat,
  fitDims: FitTargetDimensions,
  nativeDims: { width: number; height: number },
  targetQuality: number,
  capQuality: number,
  createSurface: CreateSurfaceFn,
  isCancelled: () => boolean,
): Promise<EncodeOutput> {
  const outW = fitDims.width;
  const outH = fitDims.height;
  const wasResizedToFit = outW < nativeDims.width;

  const surface = createSurface(outW, outH, crop, format);
  let needDimensionStepDown = false;

  try {
    const blob = await surface.encode(targetQuality);
    assertNotCancelled(isCancelled);

    if (blob.size < TARGET_MAX_BYTES) {
      return {
        blob,
        format,
        width: outW,
        height: outH,
        quality: targetQuality,
        twoMbQuality: capQuality,
        maxAllowedQuality: capQuality,
        fitsAtMaxQuality: !wasResizedToFit && targetQuality >= QUALITY_MAX,
        wasResizedToFit,
      };
    }

    // Hard safety invariant: manual quality never returns >= 2,000,000 bytes
    if (targetQuality > QUALITY_SLIDER_MIN) {
      const minBlob = await surface.encode(QUALITY_SLIDER_MIN);
      assertNotCancelled(isCancelled);

      if (minBlob.size < TARGET_MAX_BYTES) {
        const best = await binarySearchUnderLimit(
          surface,
          QUALITY_SLIDER_MIN,
          minBlob,
          targetQuality,
          isCancelled,
        );
        const safeCap = Math.min(capQuality, best.quality);
        return {
          blob: best.blob,
          format,
          width: outW,
          height: outH,
          quality: best.quality,
          twoMbQuality: safeCap,
          maxAllowedQuality: safeCap,
          fitsAtMaxQuality: false,
          wasResizedToFit,
        };
      }
    }

    needDimensionStepDown = true;
  } finally {
    surface.dispose();
  }

  if (needDimensionStepDown) {
    const fallbackMaxK = Math.max(1, Math.floor(outW / 2) - 1);
    return runAutoFitSearch(
      crop,
      format,
      createSurface,
      isCancelled,
      fallbackMaxK,
    );
  }

  throw new Error('Could not fit photo under 2 MB.');
}

/**
 * Finds the highest quality (and if needed, stepped-down 2:3 integer dimensions)
 * that fit under 2,000,000 bytes, or encodes at a specific manual slider quality
 * strictly capped under 2,000,000 bytes at the fitted dimensions.
 */
export async function runEncodeSearch(
  params: EncodeParams,
  createSurface: CreateSurfaceFn,
  isCancelled: () => boolean,
): Promise<EncodeOutput> {
  assertNotCancelled(isCancelled);

  if (params.mode === 'auto') {
    return runAutoFitSearch(
      params.crop,
      params.format,
      createSurface,
      isCancelled,
    );
  }

  const nativeDims = getNativeOutputDimensions(params.crop);

  if (!isValidFitDimensions(params.fitDimensions, nativeDims)) {
    const autoFit = await runAutoFitSearch(
      params.crop,
      params.format,
      createSurface,
      isCancelled,
    );
    const capQ = autoFit.twoMbQuality;
    const requestedQ = clampQuality(params.quality, QUALITY_SLIDER_MIN, capQ);
    if (requestedQ >= capQ - 1e-6) {
      return autoFit;
    }
    return encodeManualAtDimensions(
      params.crop,
      params.format,
      { width: autoFit.width, height: autoFit.height },
      nativeDims,
      requestedQ,
      capQ,
      createSurface,
      isCancelled,
    );
  }

  const capQ =
    params.maxAllowedQuality !== undefined
      ? clampQuality(params.maxAllowedQuality, QUALITY_SLIDER_MIN, QUALITY_MAX)
      : QUALITY_MAX;
  const requestedQ = clampQuality(params.quality, QUALITY_SLIDER_MIN, capQ);

  return encodeManualAtDimensions(
    params.crop,
    params.format,
    params.fitDimensions,
    nativeDims,
    requestedQ,
    capQ,
    createSurface,
    isCancelled,
  );
}
