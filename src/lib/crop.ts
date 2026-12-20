import type { ImageDimensions } from './decodeTypes';

export const TARGET_ASPECT = 2 / 3;
export const LOW_RES_REFERENCE_WIDTH = 1200;
export const LOW_RES_REFERENCE_HEIGHT = 1800;

export interface CropState {
  zoom: number;
  centerX: number;
  centerY: number;
}

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  if (min > max) {
    return (min + max) / 2;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * Returns the maximum 2:3 crop dimensions (in source pixels) that cover-fit inside
 * a source image of (srcW, srcH) at zoom = 1.
 */
export function getBaseCoverCropSize(
  srcW: number,
  srcH: number,
): { width: number; height: number } {
  if (srcW <= 0 || srcH <= 0) {
    return { width: 2, height: 3 };
  }
  if (srcW / srcH >= TARGET_ASPECT) {
    return {
      width: srcH * TARGET_ASPECT,
      height: srcH,
    };
  }
  return {
    width: srcW,
    height: srcW / TARGET_ASPECT,
  };
}

/**
 * Computes the maximum zoom allowed so the 2:3 crop region stays at least as large
 * as the target output pixel dimensions (never upscaling).
 */
export function getMaxCropZoom(
  srcW: number,
  srcH: number,
  outputWidth: number = LOW_RES_REFERENCE_WIDTH,
  outputHeight: number = LOW_RES_REFERENCE_HEIGHT,
): number {
  const base = getBaseCoverCropSize(srcW, srcH);
  const maxByWidth = base.width / Math.max(1, outputWidth);
  const maxByHeight = base.height / Math.max(1, outputHeight);
  return Math.max(1, Math.min(maxByWidth, maxByHeight));
}

export function createDefaultCropState(srcW: number, srcH: number): CropState {
  return {
    zoom: 1,
    centerX: srcW / 2,
    centerY: srcH / 2,
  };
}

/**
 * Clamps zoom and center so the 2:3 crop frame stays strictly inside [0, srcW] x [0, srcH].
 */
export function clampCropState(
  state: CropState,
  srcW: number,
  srcH: number,
  maxZoom: number = getMaxCropZoom(srcW, srcH),
): CropState {
  const effectiveMaxZoom = Math.max(1, maxZoom);
  const zoom = clamp(state.zoom, 1, effectiveMaxZoom);
  const base = getBaseCoverCropSize(srcW, srcH);
  const cropW = base.width / zoom;
  const cropH = base.height / zoom;

  const halfW = cropW / 2;
  const halfH = cropH / 2;

  return {
    zoom,
    centerX: clamp(state.centerX, halfW, srcW - halfW),
    centerY: clamp(state.centerY, halfH, srcH - halfH),
  };
}

export function getCropRect(
  state: CropState,
  srcW: number,
  srcH: number,
  maxZoom: number = getMaxCropZoom(srcW, srcH),
): CropRect {
  const clamped = clampCropState(state, srcW, srcH, maxZoom);
  const base = getBaseCoverCropSize(srcW, srcH);
  const width = base.width / clamped.zoom;
  const height = base.height / clamped.zoom;

  return {
    x: clamp(clamped.centerX - width / 2, 0, Math.max(0, srcW - width)),
    y: clamp(clamped.centerY - height / 2, 0, Math.max(0, srcH - height)),
    width,
    height,
  };
}

/**
 * Computes the largest exact 2:3 integer dimensions (2k x 3k) that fit inside
 * the crop rectangle without upscaling.
 */
export function getNativeOutputDimensions(cropRect: CropRect): ImageDimensions {
  const k = Math.max(
    1,
    Math.floor(Math.min(cropRect.width / 2, cropRect.height / 3)),
  );
  return {
    width: 2 * k,
    height: 3 * k,
  };
}

export function isLowResolutionCrop(outputDims: ImageDimensions): boolean {
  return (
    outputDims.width < LOW_RES_REFERENCE_WIDTH ||
    outputDims.height < LOW_RES_REFERENCE_HEIGHT
  );
}

export function panCropByFrameDelta(
  state: CropState,
  deltaFramePxX: number,
  deltaFramePxY: number,
  frameWidthPx: number,
  frameHeightPx: number,
  srcW: number,
  srcH: number,
  maxZoom: number = getMaxCropZoom(srcW, srcH),
): CropState {
  if (frameWidthPx <= 0 || frameHeightPx <= 0) {
    return clampCropState(state, srcW, srcH, maxZoom);
  }
  const rect = getCropRect(state, srcW, srcH, maxZoom);
  const dx = -(deltaFramePxX * (rect.width / frameWidthPx));
  const dy = -(deltaFramePxY * (rect.height / frameHeightPx));

  return clampCropState(
    {
      zoom: state.zoom,
      centerX: state.centerX + dx,
      centerY: state.centerY + dy,
    },
    srcW,
    srcH,
    maxZoom,
  );
}

export function panCropByFraction(
  state: CropState,
  fractionX: number,
  fractionY: number,
  srcW: number,
  srcH: number,
  maxZoom: number = getMaxCropZoom(srcW, srcH),
): CropState {
  const rect = getCropRect(state, srcW, srcH, maxZoom);
  return clampCropState(
    {
      zoom: state.zoom,
      centerX: state.centerX + fractionX * rect.width,
      centerY: state.centerY + fractionY * rect.height,
    },
    srcW,
    srcH,
    maxZoom,
  );
}

/**
 * Zooms while keeping the source pixel under normalized frame point (normX, normY)
 * stationary whenever clamping permits.
 */
export function zoomCropAroundPoint(
  state: CropState,
  nextZoom: number,
  normX: number,
  normY: number,
  srcW: number,
  srcH: number,
  maxZoom: number = getMaxCropZoom(srcW, srcH),
): CropState {
  const effectiveMaxZoom = Math.max(1, maxZoom);
  const clampedZoom = clamp(nextZoom, 1, effectiveMaxZoom);
  const curRect = getCropRect(state, srcW, srcH, effectiveMaxZoom);
  const nx = clamp(normX, 0, 1);
  const ny = clamp(normY, 0, 1);

  const anchorSrcX = curRect.x + nx * curRect.width;
  const anchorSrcY = curRect.y + ny * curRect.height;

  const base = getBaseCoverCropSize(srcW, srcH);
  const nextW = base.width / clampedZoom;
  const nextH = base.height / clampedZoom;

  const nextLeft = anchorSrcX - nx * nextW;
  const nextTop = anchorSrcY - ny * nextH;

  return clampCropState(
    {
      zoom: clampedZoom,
      centerX: nextLeft + nextW / 2,
      centerY: nextTop + nextH / 2,
    },
    srcW,
    srcH,
    effectiveMaxZoom,
  );
}

export function isDefaultCropState(
  state: CropState,
  srcW: number,
  srcH: number,
): boolean {
  return (
    Math.abs(state.zoom - 1) < 1e-3 &&
    Math.abs(state.centerX - srcW / 2) < 0.5 &&
    Math.abs(state.centerY - srcH / 2) < 0.5
  );
}
