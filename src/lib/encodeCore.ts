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

export interface EncodeParams {
  crop: CropRect;
  format: EncodableFormat;
  mode: 'auto' | 'manual';
  quality: number;
}

export interface EncodeOutput {
  blob: Blob;
  format: EncodableFormat;
  width: number;
  height: number;
  quality: number;
  twoMbQuality: number;
  fitsAtMaxQuality: boolean;
  wasResizedToFit: boolean;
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

async function binarySearchUnderLimit(
  surface: CanvasSurface,
  lowStart: number,
  lowBlob: Blob,
  highStart: number,
  isCancelled: () => boolean,
): Promise<{ blob: Blob; quality: number }> {
  let low = lowStart;
  let high = highStart;
  let bestBlob = lowBlob;
  let bestQuality = lowStart;

  for (let i = 0; i < BINARY_SEARCH_ITERATIONS; i += 1) {
    assertNotCancelled(isCancelled);
    const mid = (low + high) / 2;
    const candidate = await surface.encode(mid);
    assertNotCancelled(isCancelled);

    if (candidate.size < TARGET_MAX_BYTES) {
      bestBlob = candidate;
      bestQuality = mid;
      low = mid;
    } else {
      high = mid;
    }
  }

  return {
    blob: bestBlob,
    quality: Math.round(bestQuality * 100) / 100,
  };
}

/**
 * Finds the highest quality (and if needed, stepped-down 2:3 integer dimensions)
 * that fit under 2,000,000 bytes, or encodes at a specific manual slider quality.
 */
export async function runEncodeSearch(
  params: EncodeParams,
  createSurface: CreateSurfaceFn,
  isCancelled: () => boolean,
): Promise<EncodeOutput> {
  assertNotCancelled(isCancelled);

  const nativeDims = getNativeOutputDimensions(params.crop);
  const kNative = Math.max(1, Math.floor(nativeDims.width / 2));

  if (params.mode === 'manual') {
    const surface = createSurface(
      nativeDims.width,
      nativeDims.height,
      params.crop,
      params.format,
    );
    try {
      const clampedQ = Math.min(
        QUALITY_MAX,
        Math.max(QUALITY_SLIDER_MIN, params.quality),
      );
      const blob = await surface.encode(clampedQ);
      assertNotCancelled(isCancelled);

      // Estimate 2 MB threshold marker on this crop at native resolution
      let twoMbQuality = QUALITY_MAX;
      if (blob.size >= TARGET_MAX_BYTES) {
        const floorBlob = await surface.encode(QUALITY_FLOOR);
        assertNotCancelled(isCancelled);
        if (floorBlob.size >= TARGET_MAX_BYTES) {
          twoMbQuality = QUALITY_FLOOR;
        } else {
          const found = await binarySearchUnderLimit(
            surface,
            QUALITY_FLOOR,
            floorBlob,
            clampedQ,
            isCancelled,
          );
          twoMbQuality = found.quality;
        }
      } else {
        const maxBlob =
          clampedQ >= QUALITY_MAX ? blob : await surface.encode(QUALITY_MAX);
        assertNotCancelled(isCancelled);
        if (maxBlob.size >= TARGET_MAX_BYTES) {
          const found = await binarySearchUnderLimit(
            surface,
            clampedQ,
            blob,
            QUALITY_MAX,
            isCancelled,
          );
          twoMbQuality = found.quality;
        }
      }

      return {
        blob,
        format: params.format,
        width: nativeDims.width,
        height: nativeDims.height,
        quality: clampedQ,
        twoMbQuality,
        fitsAtMaxQuality: clampedQ >= QUALITY_MAX && blob.size < TARGET_MAX_BYTES,
        wasResizedToFit: false,
      };
    } finally {
      surface.dispose();
    }
  }

  let prevK = -1;

  for (let stepIndex = 0; stepIndex < DIMENSION_SCALE_STEPS.length; stepIndex += 1) {
    assertNotCancelled(isCancelled);
    const scale = DIMENSION_SCALE_STEPS[stepIndex];
    const k = Math.max(1, Math.floor(kNative * scale));
    if (k === prevK) {
      continue;
    }
    prevK = k;

    const outW = 2 * k;
    const outH = 3 * k;
    const wasResizedToFit = stepIndex > 0;

    const surface = createSurface(outW, outH, params.crop, params.format);
    try {
      const maxBlob = await surface.encode(QUALITY_MAX);
      assertNotCancelled(isCancelled);

      if (maxBlob.size < TARGET_MAX_BYTES) {
        return {
          blob: maxBlob,
          format: params.format,
          width: outW,
          height: outH,
          quality: QUALITY_MAX,
          twoMbQuality: QUALITY_MAX,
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
        // Even minimum 2x3 exceeded 2 MB (unreachable in practice)
        return {
          blob: floorBlob,
          format: params.format,
          width: outW,
          height: outH,
          quality: QUALITY_FLOOR,
          twoMbQuality: QUALITY_FLOOR,
          fitsAtMaxQuality: false,
          wasResizedToFit,
        };
      }

      const best = await binarySearchUnderLimit(
        surface,
        QUALITY_FLOOR,
        floorBlob,
        QUALITY_MAX,
        isCancelled,
      );

      return {
        blob: best.blob,
        format: params.format,
        width: outW,
        height: outH,
        quality: best.quality,
        twoMbQuality: best.quality,
        fitsAtMaxQuality: false,
        wasResizedToFit,
      };
    } finally {
      surface.dispose();
    }
  }

  throw new Error('Could not fit photo under 2 MB.');
}
