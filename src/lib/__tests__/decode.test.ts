import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CorruptImageError,
  DecodeError,
  EmptyFileError,
  NotAnImageError,
  SAFE_CANVAS_MAX_PIXELS,
  SvgDimensionsError,
  UnsupportedYetError,
  decodeImage,
  detectImageFormatFromBytes,
} from '../decode';

type MockBitmap = ImageBitmap & {
  close: ReturnType<typeof vi.fn<() => void>>;
};

function makeMockBitmap(width: number, height: number): MockBitmap {
  return {
    width,
    height,
    close: vi.fn<() => void>(),
  } as unknown as MockBitmap;
}

/**
 * Builds a minimal valid baseline JPEG binary with optional APP1 EXIF Orientation.
 */
function buildJpegFixture({
  width,
  height,
  orientation,
  truncateBeforeEoi = false,
}: {
  width: number;
  height: number;
  orientation?: number;
  truncateBeforeEoi?: boolean;
}): Uint8Array<ArrayBuffer> {
  const chunks: number[] = [];

  // SOI
  chunks.push(0xff, 0xd8);

  // APP1 EXIF segment (little-endian TIFF)
  if (orientation !== undefined) {
    const app1Payload = [
      // "Exif\0\0"
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
      // TIFF header: "II", 0x002A, offset to IFD0 = 8
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      // IFD0 entry count = 1
      0x01, 0x00,
      // Tag 0x0112 (Orientation), Type 3 (SHORT), Count 1, Value
      0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00,
      orientation & 0xff,
      (orientation >> 8) & 0xff,
      0x00, 0x00,
      // Next IFD offset = 0
      0x00, 0x00, 0x00, 0x00,
    ];
    const len = app1Payload.length + 2;
    chunks.push(0xff, 0xe1, (len >> 8) & 0xff, len & 0xff, ...app1Payload);
  }

  // Minimal DQT
  chunks.push(0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array<number>(64).fill(1));

  // SOF0 (Baseline DCT): 1 component
  chunks.push(
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
  );

  // SOS + minimal entropy payload
  chunks.push(0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00);

  if (!truncateBeforeEoi) {
    chunks.push(0xff, 0xd9);
  }

  return new Uint8Array(chunks);
}

/**
 * Parses SOF0 dimensions and APP1 EXIF Orientation from JPEG bytes for test verification.
 */
function parseJpegInfoForTest(bytes: Uint8Array): {
  width: number;
  height: number;
  orientation: number;
} {
  let width = 0;
  let height = 0;
  let orientation = 1;
  let offset = 2;

  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      break;
    }
    const marker = bytes[offset + 1];
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (marker === 0xe1 && offset + 12 < bytes.length) {
      // Check Exif\0\0 + II
      if (
        bytes[offset + 2] === 0x45 &&
        bytes[offset + 3] === 0x78 &&
        bytes[offset + 8] === 0x49 &&
        bytes[offset + 9] === 0x49
      ) {
        const tiffStart = offset + 8;
        const ifdOffset =
          bytes[tiffStart + 4] |
          (bytes[tiffStart + 5] << 8) |
          (bytes[tiffStart + 6] << 16) |
          (bytes[tiffStart + 7] << 24);
        const ifdStart = tiffStart + ifdOffset;
        const count = bytes[ifdStart] | (bytes[ifdStart + 1] << 8);
        for (let i = 0; i < count; i += 1) {
          const entry = ifdStart + 2 + i * 12;
          const tag = bytes[entry] | (bytes[entry + 1] << 8);
          if (tag === 0x0112) {
            orientation = bytes[entry + 8] | (bytes[entry + 9] << 8);
          }
        }
      }
    }
    if (marker === 0xc0) {
      height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      width = (bytes[offset + 5] << 8) | bytes[offset + 6];
    }
    offset += segLen;
  }

  return { width, height, orientation };
}

function buildMinimalPng({ truncate = false }: { truncate?: boolean } = {}): Uint8Array<ArrayBuffer> {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  // IHDR: 10 x 20
  const ihdr = [
    0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x0a,
    0x00, 0x00, 0x00, 0x14,
    0x08, 0x02, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ];
  const idat = [
    0x00, 0x00, 0x00, 0x02,
    0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c,
    0x00, 0x00, 0x00, 0x00,
  ];
  const iend = [
    0x00, 0x00, 0x00, 0x00,
    0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
  ];

  if (truncate) {
    return new Uint8Array([...sig, ...ihdr, ...idat]);
  }
  return new Uint8Array([...sig, ...ihdr, ...idat, ...iend]);
}

function buildMinimalGif({
  width = 120,
  height = 90,
  animated = true,
  truncate = false,
}: {
  width?: number;
  height?: number;
  animated?: boolean;
  truncate?: boolean;
} = {}): Uint8Array<ArrayBuffer> {
  const bytes: number[] = [
    // GIF89a
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    // Logical screen width, height (LE)
    width & 0xff,
    (width >> 8) & 0xff,
    height & 0xff,
    (height >> 8) & 0xff,
    0x00, 0x00, 0x00,
  ];

  if (animated) {
    // NETSCAPE2.0 application extension block marker
    bytes.push(0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30, 0x00);
  }

  if (!truncate) {
    bytes.push(0x3b);
  }

  return new Uint8Array(bytes);
}

function buildFtypBox(majorBrand: string, compatBrands: string[] = []): Uint8Array<ArrayBuffer> {
  const totalBrands = [majorBrand, ...compatBrands];
  const boxSize = 12 + totalBrands.length * 4;
  const bytes = new Uint8Array(boxSize);
  bytes[0] = (boxSize >> 24) & 0xff;
  bytes[1] = (boxSize >> 16) & 0xff;
  bytes[2] = (boxSize >> 8) & 0xff;
  bytes[3] = boxSize & 0xff;
  bytes.set([0x66, 0x74, 0x79, 0x70], 4); // ftyp

  const writeBrand = (brand: string, offset: number) => {
    for (let i = 0; i < 4; i += 1) {
      bytes[offset + i] = brand.charCodeAt(i);
    }
  };

  writeBrand(majorBrand, 8);
  // 12..15 = minorVersion (0)
  compatBrands.forEach((brand, index) => {
    writeBrand(brand, 16 + index * 4);
  });

  return bytes;
}

describe('decodeImage', () => {
  let createImageBitmapSpy: ReturnType<typeof vi.fn>;
  let originalCreateImageBitmap: typeof globalThis.createImageBitmap | undefined;
  let originalImage: typeof globalThis.Image | undefined;
  let originalCreateObjectURL: typeof URL.createObjectURL | undefined;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL | undefined;

  beforeEach(() => {
    originalCreateImageBitmap = globalThis.createImageBitmap;
    originalImage = globalThis.Image;
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;

    createImageBitmapSpy = vi.fn(
      async (source: ImageBitmapSource, options?: ImageBitmapOptions) => {
        if (source instanceof Blob) {
          const bytes = new Uint8Array(await source.arrayBuffer());
          const format = detectImageFormatFromBytes(bytes.slice(0, 32));
          if (format === 'jpeg') {
            const info = parseJpegInfoForTest(bytes);
            const shouldOrient = options?.imageOrientation === 'from-image';
            const swapsDimensions = shouldOrient && info.orientation >= 5 && info.orientation <= 8;
            return makeMockBitmap(
              swapsDimensions ? info.height : info.width,
              swapsDimensions ? info.width : info.height,
            );
          }
          if (format === 'png') {
            const w =
              ((bytes[16] << 24) |
                (bytes[17] << 16) |
                (bytes[18] << 8) |
                bytes[19]) >>>
              0;
            const h =
              ((bytes[20] << 24) |
                (bytes[21] << 16) |
                (bytes[22] << 8) |
                bytes[23]) >>>
              0;
            return makeMockBitmap(w, h);
          }
          if (format === 'gif') {
            const w = bytes[6] | (bytes[7] << 8);
            const h = bytes[8] | (bytes[9] << 8);
            return makeMockBitmap(w, h);
          }
          if (format === 'avif') {
            return makeMockBitmap(800, 600);
          }
        }

        if (
          source &&
          typeof source === 'object' &&
          'width' in source &&
          'height' in source
        ) {
          const w = options?.resizeWidth ?? (source as { width: number }).width;
          const h =
            options?.resizeHeight ?? (source as { height: number }).height;
          return makeMockBitmap(w, h);
        }

        return makeMockBitmap(100, 100);
      },
    );

    globalThis.createImageBitmap =
      createImageBitmapSpy as unknown as typeof globalThis.createImageBitmap;
  });

  afterEach(() => {
    if (originalCreateImageBitmap) {
      globalThis.createImageBitmap = originalCreateImageBitmap;
    }
    if (originalImage) {
      globalThis.Image = originalImage;
    }
    if (originalCreateObjectURL) {
      URL.createObjectURL = originalCreateObjectURL;
    }
    if (originalRevokeObjectURL) {
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
    vi.restoreAllMocks();
  });

  describe('error paths', () => {
    it('throws EmptyFileError for a zero-byte file regardless of name or MIME', async () => {
      const file = new File([], 'photo.jpg', { type: 'image/jpeg' });
      const promise = decodeImage(file);
      await expect(promise).rejects.toBeInstanceOf(EmptyFileError);
      await expect(promise).rejects.toMatchObject({
        code: 'EMPTY_FILE',
        message: expect.stringMatching(/empty/i),
      });
    });

    it('throws NotAnImageError for non-image payloads even with .jpg extension and image MIME', async () => {
      const textFile = new File(['hello world'], 'spoofed.jpg', {
        type: 'image/jpeg',
      });
      await expect(decodeImage(textFile)).rejects.toBeInstanceOf(NotAnImageError);

      const pdfFile = new File(['%PDF-1.7\n...'], 'document.pdf', {
        type: 'application/pdf',
      });
      await expect(decodeImage(pdfFile)).rejects.toMatchObject({
        code: 'NOT_AN_IMAGE',
      });

      const xmlFile = new File(
        ['<?xml version="1.0"?><note><body>hi</body></note>'],
        'note.svg',
        { type: 'image/svg+xml' },
      );
      await expect(decodeImage(xmlFile)).rejects.toBeInstanceOf(NotAnImageError);

      const htmlWithInlineSvg = new File(
        ['<!-- comment -->\n<!DOCTYPE html><html><body><svg width="10" height="10"/></body></html>'],
        'page.svg',
        { type: 'image/svg+xml' },
      );
      await expect(decodeImage(htmlWithInlineSvg)).rejects.toBeInstanceOf(
        NotAnImageError,
      );

      const mp4File = new File([buildFtypBox('isom', ['iso2', 'mp41'])], 'clip.mp4', {
        type: 'video/mp4',
      });
      await expect(decodeImage(mp4File)).rejects.toBeInstanceOf(NotAnImageError);
    });

    it('throws CorruptImageError for truncated or corrupt raster images', async () => {
      const truncatedJpeg = new File(
        [buildJpegFixture({ width: 100, height: 100, truncateBeforeEoi: true })],
        'cut.jpg',
        { type: 'image/jpeg' },
      );
      await expect(decodeImage(truncatedJpeg)).rejects.toBeInstanceOf(
        CorruptImageError,
      );

      const truncatedPng = new File([buildMinimalPng({ truncate: true })], 'cut.png', {
        type: 'image/png',
      });
      await expect(decodeImage(truncatedPng)).rejects.toMatchObject({
        code: 'CORRUPT_OR_TRUNCATED',
      });

      const truncatedGif = new File([buildMinimalGif({ truncate: true })], 'cut.gif', {
        type: 'image/gif',
      });
      await expect(decodeImage(truncatedGif)).rejects.toBeInstanceOf(
        CorruptImageError,
      );

      const truncatedWebpBytes = new Uint8Array(24);
      truncatedWebpBytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
      truncatedWebpBytes.set([0xe8, 0x03, 0x00, 0x00], 4); // size = 1000
      truncatedWebpBytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
      truncatedWebpBytes.set([0x56, 0x50, 0x38, 0x20], 12); // VP8
      const truncatedWebp = new File([truncatedWebpBytes], 'cut.webp');
      await expect(decodeImage(truncatedWebp)).rejects.toBeInstanceOf(
        CorruptImageError,
      );

      const validHeaderCorruptDecode = new File(
        [buildJpegFixture({ width: 20, height: 20 })],
        'corrupt-scan.jpg',
      );
      createImageBitmapSpy.mockRejectedValueOnce(new DOMException('Decode failed'));
      await expect(decodeImage(validHeaderCorruptDecode)).rejects.toBeInstanceOf(
        CorruptImageError,
      );
    });

    it.each(['heic', 'heix', 'hevc', 'mif1', 'msf1', 'heif'])(
      'detects %s ftyp brand and throws UnsupportedYetError',
      async (brand) => {
        const heicBytes = buildFtypBox(brand, ['mif1']);
        const file = new File([heicBytes], 'IMG_001.bin', {
          type: 'application/octet-stream',
        });
        const promise = decodeImage(file);
        await expect(promise).rejects.toBeInstanceOf(UnsupportedYetError);
        await expect(promise).rejects.toMatchObject({
          code: 'UNSUPPORTED_YET',
          format: 'heic',
        });
        expect(createImageBitmapSpy).not.toHaveBeenCalled();
      },
    );

    it('treats AVIF with mif1 compatible brand as AVIF rather than HEIC', async () => {
      const avifBytes = buildFtypBox('mif1', ['avif', 'miaf']);
      const file = new File([avifBytes], 'photo.unknown', { type: '' });
      const result = await decodeImage(file);
      expect(result.width).toBe(800);
      expect(result.height).toBe(600);
    });

    it('throws SvgDimensionsError for SVGs lacking intrinsic dimensions', async () => {
      const noDims = new File(
        ['<svg xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="8"/></svg>'],
        'nodims.svg',
      );
      await expect(decodeImage(noDims)).rejects.toBeInstanceOf(SvgDimensionsError);

      const percentOnly = new File(
        ['<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"><rect width="10" height="10"/></svg>'],
        'percent.svg',
      );
      await expect(decodeImage(percentOnly)).rejects.toMatchObject({
        code: 'SVG_NO_DIMENSIONS',
      });
    });

    it('throws CorruptImageError for malformed SVG markup', async () => {
      const malformed = new File(
        ['<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><g></svg>'],
        'bad.svg',
      );
      await expect(decodeImage(malformed)).rejects.toBeInstanceOf(
        CorruptImageError,
      );
    });
  });

  describe('EXIF orientation, safe canvas limits, GIF, and SVG', () => {
    it('decodes an EXIF-rotated JPEG fixture by magic bytes with orientation applied once', async () => {
      // Raw SOF0 is 16x8 landscape; EXIF Orientation 6 (90 deg CW) => 8x16 portrait.
      const jpegBytes = buildJpegFixture({
        width: 16,
        height: 8,
        orientation: 6,
      });
      // Deliberately give misleading name and MIME to prove magic-byte detection
      const file = new File([jpegBytes], 'camera-upload.bin', {
        type: 'application/octet-stream',
      });

      const decoded = await decodeImage(file);

      expect(createImageBitmapSpy).toHaveBeenCalledTimes(1);
      expect(createImageBitmapSpy).toHaveBeenCalledWith(file, {
        imageOrientation: 'from-image',
      });
      expect(decoded.width).toBe(8);
      expect(decoded.height).toBe(16);
      expect(decoded.wasDownscaled).toBe(false);
      expect(decoded.originalSize).toEqual({ width: 8, height: 16 });
    });

    it('downscales images exceeding the 16.7M safe canvas limit while preserving orientation once', async () => {
      // Raw SOF0 5000x4000 with EXIF Orientation 6 => oriented 4000x5000 (20M px > 16,777,216)
      const largeRotatedJpeg = buildJpegFixture({
        width: 5000,
        height: 4000,
        orientation: 6,
      });
      const file = new File([largeRotatedJpeg], 'dslr-portrait.jpg');

      const decoded = await decodeImage(file);

      expect(decoded.wasDownscaled).toBe(true);
      expect(decoded.originalSize).toEqual({ width: 4000, height: 5000 });
      expect(decoded.width * decoded.height).toBeLessThanOrEqual(
        SAFE_CANVAS_MAX_PIXELS,
      );
      expect(decoded.height).toBeGreaterThan(decoded.width);

      // First call decodes original with from-image; second call resizes with imageOrientation: 'none'
      expect(createImageBitmapSpy).toHaveBeenCalledTimes(2);
      expect(createImageBitmapSpy.mock.calls[0][1]).toEqual({
        imageOrientation: 'from-image',
      });
      expect(createImageBitmapSpy.mock.calls[1][1]).toMatchObject({
        resizeQuality: 'high',
        imageOrientation: 'none',
      });

      const initialBitmap = await createImageBitmapSpy.mock.results[0].value;
      expect(initialBitmap.close).toHaveBeenCalledTimes(1);
    });

    it('decodes animated GIF first frame via createImageBitmap', async () => {
      const gifBytes = buildMinimalGif({ width: 640, height: 480, animated: true });
      const file = new File([gifBytes], 'anim.unknown');

      const decoded = await decodeImage(file);
      expect(decoded.width).toBe(640);
      expect(decoded.height).toBe(480);
      expect(decoded.wasDownscaled).toBe(false);
      expect(createImageBitmapSpy).toHaveBeenCalledWith(file, {
        imageOrientation: 'from-image',
      });
    });

    it('rasterizes small SVGs at a sensible size without relying on extension or MIME', async () => {
      let createdCanvasWidth = 0;
      let createdCanvasHeight = 0;
      const drawImageSpy = vi.fn();

      const mockCanvas = {
        get width() {
          return createdCanvasWidth;
        },
        set width(val: number) {
          createdCanvasWidth = val;
        },
        get height() {
          return createdCanvasHeight;
        },
        set height(val: number) {
          createdCanvasHeight = val;
        },
        getContext: () => ({ drawImage: drawImageSpy }),
      };

      vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
        if (tagName === 'canvas') {
          return mockCanvas as unknown as HTMLElement;
        }
        return document.createElementNS('http://www.w3.org/1999/xhtml', tagName);
      });

      URL.createObjectURL = vi.fn(() => 'blob:mock-svg');
      URL.revokeObjectURL = vi.fn();

      class MockImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        decoding = '';
        set src(_value: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      globalThis.Image = MockImage as unknown as typeof globalThis.Image;

      const svgFile = new File(
        ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100"/></svg>'],
        'vector.dat',
        { type: 'application/octet-stream' },
      );

      const decoded = await decodeImage(svgFile);

      expect(drawImageSpy).toHaveBeenCalledWith(expect.anything(), 0, 0, 1024, 512);
      expect(decoded.width).toBe(1024);
      expect(decoded.height).toBe(512);
      expect(decoded.wasDownscaled).toBe(false);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-svg');
    });
  });

  describe('DecodeError hierarchy', () => {
    it('inherits from DecodeError and Error across all error types', () => {
      const errors = [
        new EmptyFileError(),
        new NotAnImageError(),
        new CorruptImageError(),
        new UnsupportedYetError('heic'),
        new SvgDimensionsError(),
      ];
      for (const err of errors) {
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(DecodeError);
        expect(err.message.length).toBeGreaterThan(10);
      }
    });
  });
});
