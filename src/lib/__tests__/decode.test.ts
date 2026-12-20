import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CorruptImageError,
  DecodeAbortedError,
  DecodeError,
  EmptyFileError,
  NotAnImageError,
  SAFE_CANVAS_MAX_PIXELS,
  SvgDimensionsError,
  decodeImage,
  detectImageFormatFromBytes,
} from '../decode';
import { isHeicChunkReady, resetHeicStateForTest } from '../heic';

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
  chunks.push(0xff, 0xd8);

  if (orientation !== undefined) {
    const app1Payload = [
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00,
      0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00,
      orientation & 0xff,
      (orientation >> 8) & 0xff,
      0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ];
    const len = app1Payload.length + 2;
    chunks.push(0xff, 0xe1, (len >> 8) & 0xff, len & 0xff, ...app1Payload);
  }

  chunks.push(0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array<number>(64).fill(1));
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
  chunks.push(0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00);

  if (!truncateBeforeEoi) {
    chunks.push(0xff, 0xd9);
  }

  return new Uint8Array(chunks);
}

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
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (marker === 0xe1 && offset + 12 < bytes.length) {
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
  const ihdr = [
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x14,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ];
  const idat = [
    0x00, 0x00, 0x00, 0x02, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c, 0x00, 0x00, 0x00, 0x00,
  ];
  const iend = [
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
  ];
  return truncate
    ? new Uint8Array([...sig, ...ihdr, ...idat])
    : new Uint8Array([...sig, ...ihdr, ...idat, ...iend]);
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
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    width & 0xff,
    (width >> 8) & 0xff,
    height & 0xff,
    (height >> 8) & 0xff,
    0x00, 0x00, 0x00,
  ];
  if (animated) {
    bytes.push(
      0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32,
      0x2e, 0x30, 0x00,
    );
  }
  if (!truncate) {
    bytes.push(0x3b);
  }
  return new Uint8Array(bytes);
}

function buildFtypBox(
  majorBrand: string,
  compatBrands: string[] = [],
): Uint8Array<ArrayBuffer> {
  const boxSize = 16 + compatBrands.length * 4;
  const bytes = new Uint8Array(boxSize);
  bytes[0] = (boxSize >> 24) & 0xff;
  bytes[1] = (boxSize >> 16) & 0xff;
  bytes[2] = (boxSize >> 8) & 0xff;
  bytes[3] = boxSize & 0xff;
  bytes.set([0x66, 0x74, 0x79, 0x70], 4);

  const writeBrand = (brand: string, offset: number) => {
    for (let i = 0; i < 4; i += 1) {
      bytes[offset + i] = brand.charCodeAt(i);
    }
  };

  writeBrand(majorBrand, 8);
  compatBrands.forEach((brand, index) => {
    writeBrand(brand, 16 + index * 4);
  });

  return bytes;
}

function buildMinimalHeicWithIspeIrot({
  codedWidth,
  codedHeight,
  irotCode,
  majorBrand = 'heic',
}: {
  codedWidth: number;
  codedHeight: number;
  irotCode: number;
  majorBrand?: string;
}): Uint8Array<ArrayBuffer> {
  const u32 = (n: number) => [
    (n >>> 24) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 8) & 0xff,
    n & 0xff,
  ];
  const u16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
  const ascii = (s: string) => Array.from(s, (ch) => ch.charCodeAt(0));
  const box = (type: string, payload: number[]) => [
    ...u32(8 + payload.length),
    ...ascii(type),
    ...payload,
  ];
  const fullbox = (type: string, ver: number, flags: number, payload: number[]) =>
    box(type, [ver, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff, ...payload]);

  const ftyp = box('ftyp', [...ascii(majorBrand), 0, 0, 0, 0, ...ascii(majorBrand)]);
  const pitm = fullbox('pitm', 0, 0, u16(1));
  const ispe = fullbox('ispe', 0, 0, [...u32(codedWidth), ...u32(codedHeight)]);
  const irot = box('irot', [irotCode & 0x03]);
  const ipco = box('ipco', [...ispe, ...irot]);
  const ipma = fullbox('ipma', 0, 0, [
    ...u32(1),
    ...u16(1),
    2,
    0x01,
    0x82,
  ]);
  const iprp = box('iprp', [...ipco, ...ipma]);
  const meta = fullbox('meta', 0, 0, [...pitm, ...iprp]);
  return new Uint8Array([...ftyp, ...meta]);
}

describe('detectImageFormatFromBytes (sniffing rules)', () => {
  it.each([
    'heic',
    'heix',
    'hevc',
    'hevx',
    'heim',
    'heis',
    'mif1',
    'msf1',
    'heif',
  ])('classifies ISO-BMFF with %s brand (and non-avif major) as heic', (brand) => {
    const ftyp = buildFtypBox(brand, ['miaf']);
    expect(detectImageFormatFromBytes(ftyp)).toBe('heic');
  });

  it('scans compatible brands up to 256 bytes inside large ftyp boxes', () => {
    const paddingBrands = new Array<string>(24).fill('iso2'); // 16 + 24*4 = 112
    const ftyp = buildFtypBox('miaf', [...paddingBrands, 'heic']);
    expect(ftyp.length).toBeGreaterThan(100);
    expect(ftyp.length).toBeLessThanOrEqual(256);
    expect(detectImageFormatFromBytes(ftyp)).toBe('heic');
  });

  it('classifies mif1 major + avif compatible brand as heic, but avif/avis major as avif', () => {
    expect(detectImageFormatFromBytes(buildFtypBox('mif1', ['avif']))).toBe('heic');
    expect(detectImageFormatFromBytes(buildFtypBox('avif', ['mif1', 'heic']))).toBe(
      'avif',
    );
    expect(detectImageFormatFromBytes(buildFtypBox('avis', ['msf1']))).toBe('avif');
  });

  it('sniffs SVG across first 1 KB skipping BOM, whitespace, XML decl, comments, and DOCTYPE', () => {
    const longComment = `<!-- ${'pad '.repeat(90)}-->`;
    const svgProlog =
      '\uFEFF  \n' +
      '<?xml version="1.0" encoding="utf-8"?>\n' +
      `${longComment}\n` +
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' +
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>';
    const bytes = new TextEncoder().encode(svgProlog);
    expect(bytes.length).toBeLessThan(1024);
    expect(detectImageFormatFromBytes(bytes)).toBe('svg');
  });

  it('rejects HTML DOCTYPE even when followed by inline <svg>', () => {
    const html =
      '<!-- comment -->\n<!DOCTYPE html><html><body><svg width="10" height="10"/></body></html>';
    expect(detectImageFormatFromBytes(new TextEncoder().encode(html))).toBeNull();
  });
});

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
          const format = detectImageFormatFromBytes(bytes.subarray(0, 1024));
          if (format === 'jpeg') {
            const info = parseJpegInfoForTest(bytes);
            const shouldOrient = options?.imageOrientation === 'from-image';
            const swapsDimensions =
              shouldOrient && info.orientation >= 5 && info.orientation <= 8;
            const orientedW = swapsDimensions ? info.height : info.width;
            const orientedH = swapsDimensions ? info.width : info.height;
            return makeMockBitmap(
              options?.resizeWidth ?? orientedW,
              options?.resizeHeight ?? orientedH,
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
          if (format === 'heic') {
            throw new DOMException('Unsupported HEIC in Chromium', 'EncodingError');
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
    it('throws EmptyFileError for a zero-byte file', async () => {
      const file = new File([], 'photo.jpg', { type: 'image/jpeg' });
      const promise = decodeImage(file);
      await expect(promise).rejects.toBeInstanceOf(EmptyFileError);
      await expect(promise).rejects.toMatchObject({ code: 'EMPTY_FILE' });
    });

    it('throws NotAnImageError for non-image payloads even with image extension/MIME', async () => {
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

      const mp4File = new File([buildFtypBox('isom', ['iso2', 'mp41'])], 'clip.mp4');
      await expect(decodeImage(mp4File)).rejects.toBeInstanceOf(NotAnImageError);
    });

    it('throws CorruptImageError for truncated or corrupt raster images', async () => {
      const truncatedJpeg = new File(
        [buildJpegFixture({ width: 100, height: 100, truncateBeforeEoi: true })],
        'cut.jpg',
      );
      await expect(decodeImage(truncatedJpeg)).rejects.toBeInstanceOf(
        CorruptImageError,
      );

      const truncatedPng = new File([buildMinimalPng({ truncate: true })], 'cut.png');
      await expect(decodeImage(truncatedPng)).rejects.toMatchObject({
        code: 'CORRUPT_OR_TRUNCATED',
      });

      const truncatedGif = new File([buildMinimalGif({ truncate: true })], 'cut.gif');
      await expect(decodeImage(truncatedGif)).rejects.toBeInstanceOf(
        CorruptImageError,
      );

      const truncatedWebpBytes = new Uint8Array(24);
      truncatedWebpBytes.set([0x52, 0x49, 0x46, 0x46], 0);
      truncatedWebpBytes.set([0xe8, 0x03, 0x00, 0x00], 4);
      truncatedWebpBytes.set([0x57, 0x45, 0x42, 0x50], 8);
      truncatedWebpBytes.set([0x56, 0x50, 0x38, 0x20], 12);
      await expect(decodeImage(new File([truncatedWebpBytes], 'cut.webp'))).rejects.toBeInstanceOf(
        CorruptImageError,
      );
    });

    it('throws SvgDimensionsError for SVGs lacking intrinsic dimensions', async () => {
      const noDims = new File(
        ['<svg xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="8"/></svg>'],
        'nodims.svg',
      );
      await expect(decodeImage(noDims)).rejects.toBeInstanceOf(SvgDimensionsError);
    });
  });

  describe('EXIF orientation and >16.7M downscaling', () => {
    it('decodes an EXIF-rotated JPEG fixture by magic bytes with orientation applied once', async () => {
      const jpegBytes = buildJpegFixture({
        width: 16,
        height: 8,
        orientation: 6,
      });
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

    it('resizes during decode for a 6000x4000 EXIF-6 JPEG and returns post-rotation 4000x6000 originalSize', async () => {
      const largeRotatedJpeg = buildJpegFixture({
        width: 6000,
        height: 4000,
        orientation: 6,
      });
      const file = new File([largeRotatedJpeg], 'dslr-6000x4000.jpg');

      const decoded = await decodeImage(file);

      expect(decoded.wasDownscaled).toBe(true);
      expect(decoded.originalSize).toEqual({ width: 4000, height: 6000 });
      expect(decoded.width * decoded.height).toBeLessThanOrEqual(
        SAFE_CANVAS_MAX_PIXELS,
      );
      expect(decoded.height).toBeGreaterThan(decoded.width);

      // Single-pass decode + resize using post-rotation dimensions from header
      expect(createImageBitmapSpy).toHaveBeenCalledTimes(1);
      expect(createImageBitmapSpy.mock.calls[0][1]).toEqual({
        imageOrientation: 'from-image',
        resizeWidth: decoded.width,
        resizeHeight: decoded.height,
        resizeQuality: 'high',
      });
    });

    it('closes intermediate ImageBitmap if fallback two-step resize is triggered', async () => {
      const largeRotatedJpeg = buildJpegFixture({
        width: 6000,
        height: 4000,
        orientation: 6,
      });
      const wrongDirect = makeMockBitmap(5016, 3344);
      const rawFull = makeMockBitmap(4000, 6000);
      const finalScaled = makeMockBitmap(3344, 5016);
      createImageBitmapSpy
        .mockResolvedValueOnce(wrongDirect)
        .mockResolvedValueOnce(rawFull)
        .mockResolvedValueOnce(finalScaled);

      const decoded = await decodeImage(
        new File([largeRotatedJpeg], 'dslr-fallback.jpg'),
      );

      expect(wrongDirect.close).toHaveBeenCalledTimes(1);
      expect(rawFull.close).toHaveBeenCalledTimes(1);
      expect(decoded.width).toBe(3344);
      expect(decoded.height).toBe(5016);
    });
  });

  describe('HEIC native Safari path, worker fallback, and worker cancellation', () => {
    beforeEach(() => {
      resetHeicStateForTest();
    });

    it('uses native createImageBitmap directly when browser decodes HEIC upright once', async () => {
      const heicBytes = buildMinimalHeicWithIspeIrot({
        codedWidth: 400,
        codedHeight: 300,
        irotCode: 3, // 270 CCW -> 300x400 upright
      });
      createImageBitmapSpy.mockResolvedValueOnce(makeMockBitmap(300, 400));
      const spawnWorker = vi.fn();

      const decoded = await decodeImage(new File([heicBytes], 'IMG_01.heic'), {
        spawnWorker,
      });

      expect(spawnWorker).not.toHaveBeenCalled();
      expect(decoded.width).toBe(300);
      expect(decoded.height).toBe(400);
      expect(decoded.originalSize).toEqual({ width: 300, height: 400 });
    });

    it('falls back to worker if native createImageBitmap returns unrotated dimensions vs ispe+irot', async () => {
      const heicBytes = buildMinimalHeicWithIspeIrot({
        codedWidth: 400,
        codedHeight: 300,
        irotCode: 3,
      });
      const wrongNativeBitmap = makeMockBitmap(400, 300);
      createImageBitmapSpy.mockResolvedValueOnce(wrongNativeBitmap);

      const listeners = new Map<string, Set<(event: unknown) => void>>();
      const terminateSpy = vi.fn();
      const postMessageSpy = vi.fn((req: { id: string }) => {
        queueMicrotask(() => {
          listeners.get('message')?.forEach((fn) =>
            fn({
              data: {
                type: 'heic-decoded',
                id: req.id,
                bitmap: makeMockBitmap(300, 400),
                width: 300,
                height: 400,
                wasDownscaled: false,
                originalSize: { width: 300, height: 400 },
              },
            }),
          );
        });
      });

      const fakeWorker = {
        addEventListener: (type: string, fn: (e: unknown) => void) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: (e: unknown) => void) => {
          listeners.get(type)?.delete(fn);
        },
        postMessage: postMessageSpy,
        terminate: terminateSpy,
      } as unknown as Worker;

      const decoded = await decodeImage(new File([heicBytes], 'IMG_02.heic'), {
        spawnWorker: () => fakeWorker,
      });

      expect(wrongNativeBitmap.close).toHaveBeenCalledTimes(1);
      expect(postMessageSpy).toHaveBeenCalledTimes(1);
      expect(terminateSpy).toHaveBeenCalledTimes(1);
      expect(decoded.width).toBe(300);
      expect(decoded.height).toBe(400);
    });

    it('terminates the HEIC worker immediately when AbortSignal aborts', async () => {
      const heicBytes = buildFtypBox('heic', ['mif1']);
      const terminateSpy = vi.fn();
      const fakeWorker = {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        postMessage: vi.fn(),
        terminate: terminateSpy,
      } as unknown as Worker;

      const controller = new AbortController();
      const promise = decodeImage(new File([heicBytes], 'slow.heic'), {
        signal: controller.signal,
        spawnWorker: () => fakeWorker,
      });
      const assertion = expect(promise).rejects.toBeInstanceOf(DecodeAbortedError);

      await new Promise((r) => setTimeout(r, 10));
      controller.abort();

      await assertion;
      expect(terminateSpy).toHaveBeenCalledTimes(1);
    });

    it('terminates the HEIC worker and throws CorruptImageError when watchdog times out', async () => {
      const heicBytes = buildFtypBox('heic', ['mif1']);
      const terminateSpy = vi.fn();
      const fakeWorker = {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        postMessage: vi.fn(),
        terminate: terminateSpy,
      } as unknown as Worker;

      const promise = decodeImage(new File([heicBytes], 'hang.heic'), {
        spawnWorker: () => fakeWorker,
        timeoutMs: 25,
      });

      await expect(promise).rejects.toBeInstanceOf(CorruptImageError);
      await expect(promise).rejects.toMatchObject({
        code: 'CORRUPT_OR_TRUNCATED',
        message: expect.stringMatching(/timed out/i),
      });
      expect(terminateSpy).toHaveBeenCalledTimes(1);
    });

    it('emits preparing then decoding stages via onStage when worker downloads libheif', async () => {
      const heicBytes = buildMinimalHeicWithIspeIrot({
        codedWidth: 400,
        codedHeight: 300,
        irotCode: 3,
      });
      // Simulate browser lacking native HEIC support so worker path executes
      createImageBitmapSpy.mockRejectedValueOnce(new Error('Unsupported'));

      const listeners = new Map<string, Set<(event: unknown) => void>>();
      const terminateSpy = vi.fn();
      const postMessageSpy = vi.fn((req: { id: string }) => {
        queueMicrotask(() => {
          listeners.get('message')?.forEach((fn) =>
            fn({ data: { type: 'heic-stage', id: req.id, stage: 'preparing' } }),
          );
          listeners.get('message')?.forEach((fn) =>
            fn({ data: { type: 'heic-stage', id: req.id, stage: 'decoding' } }),
          );
          listeners.get('message')?.forEach((fn) =>
            fn({
              data: {
                type: 'heic-decoded',
                id: req.id,
                bitmap: makeMockBitmap(300, 400),
                width: 300,
                height: 400,
                wasDownscaled: false,
                originalSize: { width: 300, height: 400 },
              },
            }),
          );
        });
      });

      const fakeWorker = {
        addEventListener: (type: string, fn: (e: unknown) => void) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: (e: unknown) => void) => {
          listeners.get(type)?.delete(fn);
        },
        postMessage: postMessageSpy,
        terminate: terminateSpy,
      } as unknown as Worker;

      const stages: string[] = [];
      const decoded = await decodeImage(new File([heicBytes], 'IMG_STAGE.heic'), {
        spawnWorker: () => fakeWorker,
        onStage: (stage) => stages.push(stage),
      });

      expect(stages[0]).toBe('preparing');
      expect(stages).toContain('decoding');
      expect(isHeicChunkReady()).toBe(true);
      expect(decoded.width).toBe(300);
      expect(decoded.height).toBe(400);

      // Warm (second) HEIC decode in a fresh worker must not regress back to "preparing"
      createImageBitmapSpy.mockRejectedValueOnce(new Error('Unsupported'));
      const warmStages: string[] = [];
      const warmDecoded = await decodeImage(new File([heicBytes], 'IMG_WARM.heic'), {
        spawnWorker: () => fakeWorker,
        onStage: (stage) => warmStages.push(stage),
      });
      expect(warmStages).toEqual(['decoding']);
      expect(warmDecoded.width).toBe(300);
      expect(warmDecoded.height).toBe(400);
    });
  });

  describe('GIF & SVG', () => {
    it('decodes animated GIF first frame', async () => {
      const file = new File([buildMinimalGif({ width: 640, height: 480 })], 'anim.bin');
      const decoded = await decodeImage(file);
      expect(decoded.width).toBe(640);
      expect(decoded.height).toBe(480);
    });

    it('rasterizes small SVGs at sensible size', async () => {
      const drawImageSpy = vi.fn();
      const mockCanvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: drawImageSpy }),
      };
      vi.spyOn(document, 'createElement').mockImplementation((tagName: string) =>
        tagName === 'canvas'
          ? (mockCanvas as unknown as HTMLElement)
          : document.createElementNS('http://www.w3.org/1999/xhtml', tagName),
      );
      URL.createObjectURL = vi.fn(() => 'blob:mock-svg');
      URL.revokeObjectURL = vi.fn();

      class MockImage {
        onload: (() => void) | null = null;
        set src(_v: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      globalThis.Image = MockImage as unknown as typeof globalThis.Image;

      const svgFile = new File(
        ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100"/></svg>'],
        'vector.dat',
      );
      const decoded = await decodeImage(svgFile);
      expect(decoded.width).toBe(1024);
      expect(decoded.height).toBe(512);
    });
  });

  describe('DecodeError hierarchy', () => {
    it('inherits from DecodeError and Error', () => {
      for (const err of [
        new EmptyFileError(),
        new NotAnImageError(),
        new CorruptImageError(),
        new SvgDimensionsError(),
        new DecodeAbortedError(),
      ]) {
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(DecodeError);
      }
    });
  });
});
