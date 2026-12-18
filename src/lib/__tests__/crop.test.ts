import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FRAME_WIDTH_PX,
  clampCropState,
  createDefaultCropState,
  getBaseCoverCropSize,
  getCropRect,
  getMaxCropZoom,
  getNativeOutputDimensions,
  isDefaultCropState,
  isLowResolutionCrop,
  panCropByFraction,
  panCropByFrameDelta,
  zoomCropAroundPoint,
} from '../crop';

describe('crop geometry', () => {
  it('computes centered 2:3 cover-fit crop for landscape and tall images', () => {
    // 3000x2000 landscape -> base 2:3 crop is 1333.33 x 2000
    const landBase = getBaseCoverCropSize(3000, 2000);
    expect(landBase.height).toBe(2000);
    expect(landBase.width).toBeCloseTo(4000 / 3, 5);

    const defLand = createDefaultCropState(3000, 2000);
    expect(isDefaultCropState(defLand, 3000, 2000)).toBe(true);

    // 1000x2000 tall -> base 2:3 crop is 1000 x 1500
    const tallBase = getBaseCoverCropSize(1000, 2000);
    expect(tallBase.width).toBe(1000);
    expect(tallBase.height).toBe(1500);
  });

  it('computes native max zoom from frame pixel width and never upscales small images', () => {
    expect(getMaxCropZoom(100, 100, 360)).toBe(1);
    expect(getMaxCropZoom(360, 540, 360)).toBe(1);
    expect(getMaxCropZoom(4000, 6000, 400)).toBe(10);
    expect(getMaxCropZoom(6000, 4000, 400)).toBeCloseTo(
      (4000 * (2 / 3)) / 400,
      5,
    );
    expect(getMaxCropZoom(3000, 2000)).toBeCloseTo(
      (4000 / 3) / DEFAULT_FRAME_WIDTH_PX,
      5,
    );
  });

  it('clamps pan and zoom so the 2:3 frame never reveals empty space outside image bounds', () => {
    const expectedMaxZoom = getMaxCropZoom(3000, 2000, 360);
    const clamped = clampCropState(
      { zoom: 50, centerX: -500, centerY: 99999 },
      3000,
      2000,
      expectedMaxZoom,
    );
    expect(clamped.zoom).toBeCloseTo(expectedMaxZoom, 5);

    const rect = getCropRect(clamped, 3000, 2000, expectedMaxZoom);
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(3000 + 1e-6);
    expect(rect.y + rect.height).toBeLessThanOrEqual(2000 + 1e-6);
    expect(rect.width / rect.height).toBeCloseTo(2 / 3, 5);

    // Small image locked to zoom = 1
    const smallZoomed = zoomCropAroundPoint(
      createDefaultCropState(100, 100),
      2,
      0.5,
      0.5,
      100,
      100,
      getMaxCropZoom(100, 100, 360),
    );
    expect(smallZoomed.zoom).toBe(1);
  });

  it('produces exact integer 2:3 output dimensions without upscaling small sources', () => {
    const smallRect = getCropRect(createDefaultCropState(160, 240), 160, 240);
    const smallDims = getNativeOutputDimensions(smallRect);
    expect(smallDims).toEqual({ width: 160, height: 240 });
    expect(smallDims.width * 3).toBe(smallDims.height * 2);
    expect(isLowResolutionCrop(smallDims)).toBe(true);

    const oddRect = { x: 0, y: 0, width: 1333.3333, height: 2000 };
    const oddDims = getNativeOutputDimensions(oddRect);
    expect(oddDims).toEqual({ width: 1332, height: 1998 });
    expect(oddDims.width * 3).toBe(oddDims.height * 2);
    expect(isLowResolutionCrop(oddDims)).toBe(false);
  });

  it('supports frame delta panning, fractional arrow panning, and point-anchored zoom', () => {
    const start = createDefaultCropState(3000, 2000);
    const zoomed = zoomCropAroundPoint(start, 2, 0.25, 0.25, 3000, 2000);
    expect(zoomed.zoom).toBe(2);
    expect(isDefaultCropState(zoomed, 3000, 2000)).toBe(false);

    const panned = panCropByFrameDelta(zoomed, 40, -20, 400, 600, 3000, 2000);
    expect(panned.centerX).toBeLessThan(zoomed.centerX);
    expect(panned.centerY).toBeGreaterThan(zoomed.centerY);

    const keySmall = panCropByFraction(zoomed, 0.015, 0, 3000, 2000);
    const keyBig = panCropByFraction(zoomed, 0.08, 0, 3000, 2000);
    expect(keyBig.centerX - zoomed.centerX).toBeGreaterThan(
      keySmall.centerX - zoomed.centerX,
    );
  });
});
