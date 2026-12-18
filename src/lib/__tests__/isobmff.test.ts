import { describe, expect, it } from 'vitest';
import { convertHdrOrWideGamutRgbaToSrgb8 } from '../isobmff';

describe('convertHdrOrWideGamutRgbaToSrgb8', () => {
  it('converts Display P3 colors to accurate sRGB values within small tolerance', () => {
    // Display P3 (100, 200, 80) -> linear P3 (0.1274, 0.5776, 0.0802)
    // -> linear sRGB (0.0262, 0.5965, 0.0405) -> sRGB (~44, 203, 56)
    const rgba = new Uint8ClampedArray([100, 200, 80, 255]);
    convertHdrOrWideGamutRgbaToSrgb8(rgba, {
      colorPrimaries: 12,
      transferCharacteristics: 13,
      matrixCoefficients: 1,
      fullRange: true,
    });

    expect(Math.abs(rgba[0] - 44)).toBeLessThanOrEqual(2);
    expect(Math.abs(rgba[1] - 203)).toBeLessThanOrEqual(2);
    expect(Math.abs(rgba[2] - 56)).toBeLessThanOrEqual(2);
    expect(rgba[3]).toBe(255);
  });

  it('converts 10-bit PQ BT.2020 HDR mid-tone and saturated colors to sRGB 8-bit', () => {
    // PQ code 128 (~0.502) corresponds to ~94 nits (~0.463 of 203-nit SDR white),
    // which maps to ~182 in sRGB (rather than remaining dark at 128).
    const rgba = new Uint8ClampedArray([
      128, 128, 128, 255,
      255, 10, 0, 255,
    ]);
    convertHdrOrWideGamutRgbaToSrgb8(rgba, {
      colorPrimaries: 9,
      transferCharacteristics: 16,
      matrixCoefficients: 9,
      fullRange: false,
    });

    expect(Math.abs(rgba[0] - 182)).toBeLessThanOrEqual(3);
    expect(Math.abs(rgba[1] - 182)).toBeLessThanOrEqual(3);
    expect(Math.abs(rgba[2] - 182)).toBeLessThanOrEqual(3);

    // Saturated HDR BT.2020 red maps to saturated sRGB red
    expect(rgba[4]).toBeGreaterThanOrEqual(250);
    expect(rgba[5]).toBeLessThanOrEqual(5);
    expect(rgba[6]).toBeLessThanOrEqual(5);
  });
});
