export const SAFE_CANVAS_MAX_PIXELS = 16_777_216;
const SENSIBLE_SVG_MIN_LONG_EDGE = 1024;
const MAGIC_HEADER_BYTES = 32;

const HEIC_FTYP_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'mif1',
  'msf1',
  'heif',
  'heim',
  'heis',
]);

const HEIC_EXPLICIT_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heif',
  'heim',
  'heis',
]);

const AVIF_FTYP_BRANDS = new Set(['avif', 'avis']);

export type DetectedImageFormat =
  | 'jpeg'
  | 'png'
  | 'gif'
  | 'webp'
  | 'avif'
  | 'bmp'
  | 'ico'
  | 'svg'
  | 'heic';

export type DecodeErrorCode =
  | 'EMPTY_FILE'
  | 'NOT_AN_IMAGE'
  | 'CORRUPT_OR_TRUNCATED'
  | 'UNSUPPORTED_YET'
  | 'SVG_NO_DIMENSIONS';

export class DecodeError extends Error {
  readonly code: DecodeErrorCode;

  constructor(code: DecodeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DecodeError';
    this.code = code;
  }
}

export class EmptyFileError extends DecodeError {
  constructor(
    message = 'This file is empty (0 bytes). Please choose a valid photo.',
  ) {
    super('EMPTY_FILE', message);
    this.name = 'EmptyFileError';
  }
}

export class NotAnImageError extends DecodeError {
  constructor(
    message = "This file doesn't look like an image. Please choose a photo file.",
  ) {
    super('NOT_AN_IMAGE', message);
    this.name = 'NotAnImageError';
  }
}

export class CorruptImageError extends DecodeError {
  constructor(
    message = "This photo appears to be damaged or incomplete and couldn't be opened.",
    options?: ErrorOptions,
  ) {
    super('CORRUPT_OR_TRUNCATED', message, options);
    this.name = 'CorruptImageError';
  }
}

export class UnsupportedYetError extends DecodeError {
  readonly format: 'heic';

  constructor(
    format: 'heic' = 'heic',
    message = "HEIC and HEIF photos aren't supported just yet — support is coming next.",
  ) {
    super('UNSUPPORTED_YET', message);
    this.name = 'UnsupportedYetError';
    this.format = format;
  }
}

export class SvgDimensionsError extends DecodeError {
  constructor(
    message = "This SVG doesn't specify a width, height, or viewBox, so it can't be sized.",
  ) {
    super('SVG_NO_DIMENSIONS', message);
    this.name = 'SvgDimensionsError';
  }
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface DecodedImage {
  bitmap: ImageBitmap;
  width: number;
  height: number;
  wasDownscaled: boolean;
  originalSize: ImageDimensions;
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  const end = Math.min(bytes.length, start + length);
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function detectFtypFormat(header: Uint8Array): 'avif' | 'heic' | null {
  if (header.length < 12) {
    return null;
  }
  if (readAscii(header, 4, 4) !== 'ftyp') {
    return null;
  }

  const boxSize = readUint32BE(header, 0);
  if (boxSize !== 0 && boxSize < 16) {
    return null;
  }

  const majorBrand = readAscii(header, 8, 4).toLowerCase();
  const limit =
    boxSize === 0 ? header.length : Math.min(header.length, boxSize);

  const brands: string[] = [majorBrand];
  for (let offset = 16; offset + 4 <= limit; offset += 4) {
    brands.push(readAscii(header, offset, 4).toLowerCase());
  }

  if (HEIC_EXPLICIT_BRANDS.has(majorBrand)) {
    return 'heic';
  }
  if (brands.some((brand) => AVIF_FTYP_BRANDS.has(brand))) {
    return 'avif';
  }
  if (brands.some((brand) => HEIC_FTYP_BRANDS.has(brand))) {
    return 'heic';
  }

  return null;
}

function isSvgMagicPrefix(header: Uint8Array): boolean {
  let offset = 0;

  if (
    header.length >= 3 &&
    header[0] === 0xef &&
    header[1] === 0xbb &&
    header[2] === 0xbf
  ) {
    offset = 3;
  }

  while (offset < header.length && header[offset] <= 0x20) {
    offset += 1;
  }

  if (offset >= header.length) {
    return false;
  }

  const prefix = readAscii(header, offset, header.length - offset).toLowerCase();
  return (
    /^<svg(?:[\s>/]|$)/.test(prefix) ||
    prefix.startsWith('<!doctype svg') ||
    prefix.startsWith('<?xml') ||
    prefix.startsWith('<!--')
  );
}

/**
 * Sniffs an image format strictly from the first 32 magic bytes.
 */
export function detectImageFormatFromBytes(
  header: Uint8Array,
): DetectedImageFormat | null {
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'jpeg';
  }

  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return 'png';
  }

  if (header.length >= 6) {
    const gifSig = readAscii(header, 0, 6);
    if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
      return 'gif';
    }
  }

  if (
    header.length >= 12 &&
    readAscii(header, 0, 4) === 'RIFF' &&
    readAscii(header, 8, 4) === 'WEBP'
  ) {
    return 'webp';
  }

  const ftypFormat = detectFtypFormat(header);
  if (ftypFormat) {
    return ftypFormat;
  }

  if (
    header.length >= 18 &&
    header[0] === 0x42 &&
    header[1] === 0x4d &&
    readUint32LE(header, 6) === 0
  ) {
    const dibSize = readUint32LE(header, 14);
    if (
      dibSize === 12 ||
      dibSize === 40 ||
      dibSize === 52 ||
      dibSize === 56 ||
      dibSize === 64 ||
      dibSize === 108 ||
      dibSize === 124
    ) {
      return 'bmp';
    }
  }

  if (
    header.length >= 6 &&
    header[0] === 0x00 &&
    header[1] === 0x00 &&
    (header[2] === 0x01 || header[2] === 0x02) &&
    header[3] === 0x00 &&
    readUint16LE(header, 4) > 0
  ) {
    return 'ico';
  }

  if (isSvgMagicPrefix(header)) {
    return 'svg';
  }

  return null;
}

function validateJpegStructure(bytes: Uint8Array): void {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new CorruptImageError();
  }

  let offset = 2;
  let sawSof = false;
  let sosOffset = -1;

  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new CorruptImageError();
    }

    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) {
      break;
    }

    const marker = bytes[offset];
    offset += 1;

    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (marker === 0xd9) {
      throw new CorruptImageError();
    }

    if (offset + 2 > bytes.length) {
      throw new CorruptImageError();
    }
    const segmentLength = readUint16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) {
      throw new CorruptImageError();
    }

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segmentLength < 7) {
        throw new CorruptImageError();
      }
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (width === 0 || height === 0) {
        throw new CorruptImageError();
      }
      sawSof = true;
    }

    offset += segmentLength;

    if (marker === 0xda) {
      sosOffset = offset;
      break;
    }
  }

  if (!sawSof || sosOffset === -1 || sosOffset >= bytes.length) {
    throw new CorruptImageError();
  }

  let hasEoi = false;
  for (let i = sosOffset; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
      hasEoi = true;
      break;
    }
  }

  if (!hasEoi) {
    throw new CorruptImageError();
  }
}

function validatePngStructure(bytes: Uint8Array): void {
  if (bytes.length < 33) {
    throw new CorruptImageError();
  }
  const ihdrLength = readUint32BE(bytes, 8);
  const ihdrType = readAscii(bytes, 12, 4);
  if (ihdrType !== 'IHDR' || ihdrLength !== 13) {
    throw new CorruptImageError();
  }
  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  if (width === 0 || height === 0) {
    throw new CorruptImageError();
  }

  let offset = 8;
  let sawIdat = false;
  let sawIend = false;

  while (offset + 12 <= bytes.length) {
    const chunkLen = readUint32BE(bytes, offset);
    const chunkType = readAscii(bytes, offset + 4, 4);
    const totalChunkBytes = 12 + chunkLen;
    if (offset + totalChunkBytes > bytes.length) {
      throw new CorruptImageError();
    }
    if (chunkType === 'IDAT') {
      sawIdat = true;
    }
    offset += totalChunkBytes;
    if (chunkType === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (!sawIdat || !sawIend) {
    throw new CorruptImageError();
  }
}

function validateGifStructure(bytes: Uint8Array): void {
  if (bytes.length < 14) {
    throw new CorruptImageError();
  }
  const width = readUint16LE(bytes, 6);
  const height = readUint16LE(bytes, 8);
  if (width === 0 || height === 0) {
    throw new CorruptImageError();
  }
  let end = bytes.length - 1;
  while (end >= 0 && bytes[end] === 0x00) {
    end -= 1;
  }
  if (end < 13 || bytes[end] !== 0x3b) {
    throw new CorruptImageError();
  }
}

function validateWebpStructure(bytes: Uint8Array): void {
  if (bytes.length < 20) {
    throw new CorruptImageError();
  }
  const riffSize = readUint32LE(bytes, 4);
  if (riffSize < 12 || bytes.length < riffSize + 8) {
    throw new CorruptImageError();
  }
  const chunkTag = readAscii(bytes, 12, 4);
  if (chunkTag !== 'VP8 ' && chunkTag !== 'VP8L' && chunkTag !== 'VP8X') {
    throw new CorruptImageError();
  }
}

function validateRasterContainer(
  format: Exclude<DetectedImageFormat, 'svg' | 'heic'>,
  bytes: Uint8Array,
): void {
  switch (format) {
    case 'jpeg':
      validateJpegStructure(bytes);
      break;
    case 'png':
      validatePngStructure(bytes);
      break;
    case 'gif':
      validateGifStructure(bytes);
      break;
    case 'webp':
      validateWebpStructure(bytes);
      break;
    case 'bmp':
      if (bytes.length < 26) {
        throw new CorruptImageError();
      }
      break;
    case 'ico':
      if (bytes.length < 22) {
        throw new CorruptImageError();
      }
      break;
    case 'avif':
      if (bytes.length < 24) {
        throw new CorruptImageError();
      }
      break;
  }
}

function parseCssLengthToPx(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|in|cm|mm|pt|pc|q)?$/.exec(
    trimmed,
  );
  if (!match) {
    return null;
  }

  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }

  const unit = match[2] ?? 'px';
  switch (unit) {
    case 'px':
      return num;
    case 'in':
      return num * 96;
    case 'cm':
      return (num * 96) / 2.54;
    case 'mm':
      return (num * 96) / 25.4;
    case 'pt':
      return (num * 96) / 72;
    case 'pc':
      return num * 16;
    case 'q':
      return (num * 96) / 101.6;
    default:
      return null;
  }
}

function parseViewBox(
  value: string | null,
): { width: number; height: number } | null {
  if (!value) {
    return null;
  }
  const parts = value
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return null;
  }
  const [, , width, height] = parts;
  if (width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

function parseSvgAttributesFallback(svgText: string): {
  isSvg: boolean;
  isMalformed: boolean;
  widthAttr: string | null;
  heightAttr: string | null;
  viewBoxAttr: string | null;
} {
  const withoutComments = svgText
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();

  if (/^<!doctype\s+html/i.test(withoutComments)) {
    return {
      isSvg: false,
      isMalformed: false,
      widthAttr: null,
      heightAttr: null,
      viewBoxAttr: null,
    };
  }

  const openMatch = /<svg\b([^>]*)>/i.exec(withoutComments);
  if (!openMatch) {
    return {
      isSvg: false,
      isMalformed: false,
      widthAttr: null,
      heightAttr: null,
      viewBoxAttr: null,
    };
  }

  const attrs = openMatch[1];
  const isSelfClosing = /\/\s*$/.test(attrs);
  const hasClosingTag = /<\/svg\s*>/i.test(withoutComments);
  if (!isSelfClosing && !hasClosingTag) {
    return {
      isSvg: true,
      isMalformed: true,
      widthAttr: null,
      heightAttr: null,
      viewBoxAttr: null,
    };
  }

  const readAttr = (name: string): string | null => {
    const regex = new RegExp(
      `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
      'i',
    );
    const match = regex.exec(attrs);
    return match ? (match[1] ?? match[2] ?? null) : null;
  };

  return {
    isSvg: true,
    isMalformed: false,
    widthAttr: readAttr('width'),
    heightAttr: readAttr('height'),
    viewBoxAttr: readAttr('viewBox'),
  };
}

export function extractSvgIntrinsicDimensions(svgText: string): {
  width: number;
  height: number;
  normalizedSvgText: string;
} {
  let widthAttr: string | null = null;
  let heightAttr: string | null = null;
  let viewBoxAttr: string | null = null;
  let serializedSvg = svgText;

  if (typeof DOMParser !== 'undefined') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgText, 'image/svg+xml');
    const parseError = doc.getElementsByTagName('parsererror');
    const root = doc.documentElement;

    if (parseError.length > 0) {
      const cleaned = svgText
        .replace(/^\uFEFF/, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .trim();
      if (/^<!doctype\s+html/i.test(cleaned)) {
        throw new NotAnImageError();
      }
      if (root?.localName?.toLowerCase() === 'svg' || /<svg\b/i.test(cleaned)) {
        throw new CorruptImageError();
      }
      throw new NotAnImageError();
    }

    if (!root || root.localName.toLowerCase() !== 'svg') {
      throw new NotAnImageError();
    }

    widthAttr = root.getAttribute('width');
    heightAttr = root.getAttribute('height');
    viewBoxAttr = root.getAttribute('viewBox');
  } else {
    const parsed = parseSvgAttributesFallback(svgText);
    if (!parsed.isSvg) {
      throw new NotAnImageError();
    }
    if (parsed.isMalformed) {
      throw new CorruptImageError();
    }
    widthAttr = parsed.widthAttr;
    heightAttr = parsed.heightAttr;
    viewBoxAttr = parsed.viewBoxAttr;
  }

  const parsedW = parseCssLengthToPx(widthAttr);
  const parsedH = parseCssLengthToPx(heightAttr);
  const viewBox = parseViewBox(viewBoxAttr);

  let width: number;
  let height: number;

  if (parsedW !== null && parsedH !== null) {
    width = parsedW;
    height = parsedH;
  } else if (parsedW !== null && viewBox) {
    width = parsedW;
    height = parsedW * (viewBox.height / viewBox.width);
  } else if (parsedH !== null && viewBox) {
    width = parsedH * (viewBox.width / viewBox.height);
    height = parsedH;
  } else if (parsedW === null && parsedH === null && viewBox) {
    width = viewBox.width;
    height = viewBox.height;
  } else {
    throw new SvgDimensionsError();
  }

  return { width, height, normalizedSvgText: serializedSvg };
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxPixels: number = SAFE_CANVAS_MAX_PIXELS,
): {
  width: number;
  height: number;
  wasDownscaled: boolean;
} {
  const pixelCount = width * height;
  if (pixelCount <= maxPixels) {
    return { width, height, wasDownscaled: false };
  }
  const scale = Math.sqrt(maxPixels / pixelCount);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
    wasDownscaled: true,
  };
}

function injectSvgRasterSize(
  svgText: string,
  targetWidth: number,
  targetHeight: number,
  intrinsicWidth: number,
  intrinsicHeight: number,
): string {
  if (typeof DOMParser !== 'undefined' && typeof XMLSerializer !== 'undefined') {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const root = doc.documentElement;
    if (root && root.localName.toLowerCase() === 'svg') {
      if (!root.getAttribute('viewBox')) {
        root.setAttribute(
          'viewBox',
          `0 0 ${intrinsicWidth} ${intrinsicHeight}`,
        );
      }
      root.setAttribute('width', String(targetWidth));
      root.setAttribute('height', String(targetHeight));
      return new XMLSerializer().serializeToString(doc);
    }
  }

  return svgText.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    const isSelfClosing = /\/\s*$/.test(attrs);
    const withoutSlash = isSelfClosing ? attrs.replace(/\/\s*$/, '') : attrs;
    const cleaned = withoutSlash
      .replace(/\s+(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .trimEnd();
    const hasViewBox = /\sviewBox\s*=/i.test(cleaned);
    const viewBoxAttr = hasViewBox
      ? ''
      : ` viewBox="0 0 ${intrinsicWidth} ${intrinsicHeight}"`;
    const suffix = isSelfClosing ? ' />' : '>';
    return `<svg${cleaned}${viewBoxAttr} width="${targetWidth}" height="${targetHeight}"${suffix}`;
  });
}

async function decodeSvg(file: Blob): Promise<DecodedImage> {
  const svgText = await file.text();
  const { width: intrinsicW, height: intrinsicH } =
    extractSvgIntrinsicDimensions(svgText);

  const originalSize: ImageDimensions = {
    width: Math.max(1, Math.round(intrinsicW)),
    height: Math.max(1, Math.round(intrinsicH)),
  };

  let targetW = intrinsicW;
  let targetH = intrinsicH;
  const longEdge = Math.max(targetW, targetH);

  if (longEdge < SENSIBLE_SVG_MIN_LONG_EDGE) {
    const upscale = SENSIBLE_SVG_MIN_LONG_EDGE / longEdge;
    targetW *= upscale;
    targetH *= upscale;
  }

  const scaled = computeScaledDimensions(
    Math.max(1, Math.round(targetW)),
    Math.max(1, Math.round(targetH)),
  );
  const wasDownscaled = originalSize.width * originalSize.height > SAFE_CANVAS_MAX_PIXELS;

  const sizedSvg = injectSvgRasterSize(
    svgText,
    scaled.width,
    scaled.height,
    intrinsicW,
    intrinsicH,
  );
  const svgBlob = new Blob([sizedSvg], { type: 'image/svg+xml;charset=utf-8' });
  const objectUrl = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.decoding = 'async';
      element.onload = () => resolve(element);
      element.onerror = () => reject(new CorruptImageError());
      element.src = objectUrl;
    });

    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(scaled.width, scaled.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new CorruptImageError();
      }
      ctx.drawImage(img, 0, 0, scaled.width, scaled.height);
      const bitmap = await createImageBitmap(canvas);
      return {
        bitmap,
        width: bitmap.width,
        height: bitmap.height,
        wasDownscaled,
        originalSize: wasDownscaled
          ? originalSize
          : { width: bitmap.width, height: bitmap.height },
      };
    }

    const canvas = document.createElement('canvas');
    canvas.width = scaled.width;
    canvas.height = scaled.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new CorruptImageError();
    }
    ctx.drawImage(img, 0, 0, scaled.width, scaled.height);
    try {
      const bitmap = await createImageBitmap(canvas);
      return {
        bitmap,
        width: bitmap.width,
        height: bitmap.height,
        wasDownscaled,
        originalSize: wasDownscaled
          ? originalSize
          : { width: bitmap.width, height: bitmap.height },
      };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } catch (error) {
    if (error instanceof DecodeError) {
      throw error;
    }
    throw new CorruptImageError(undefined, { cause: error });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function decodeRaster(
  file: Blob,
  format: Exclude<DetectedImageFormat, 'svg' | 'heic'>,
): Promise<DecodedImage> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  validateRasterContainer(format, bytes);

  let rawBitmap: ImageBitmap;
  try {
    rawBitmap = await createImageBitmap(file, {
      imageOrientation: 'from-image',
    });
  } catch (error) {
    throw new CorruptImageError(undefined, { cause: error });
  }

  if (rawBitmap.width === 0 || rawBitmap.height === 0) {
    rawBitmap.close?.();
    throw new CorruptImageError();
  }

  const originalSize: ImageDimensions = {
    width: rawBitmap.width,
    height: rawBitmap.height,
  };

  const scaled = computeScaledDimensions(rawBitmap.width, rawBitmap.height);
  if (!scaled.wasDownscaled) {
    return {
      bitmap: rawBitmap,
      width: rawBitmap.width,
      height: rawBitmap.height,
      wasDownscaled: false,
      originalSize,
    };
  }

  try {
    const downscaledBitmap = await createImageBitmap(rawBitmap, {
      resizeWidth: scaled.width,
      resizeHeight: scaled.height,
      resizeQuality: 'high',
      imageOrientation: 'none',
    });
    return {
      bitmap: downscaledBitmap,
      width: downscaledBitmap.width,
      height: downscaledBitmap.height,
      wasDownscaled: true,
      originalSize,
    };
  } catch (error) {
    throw new CorruptImageError(undefined, { cause: error });
  } finally {
    rawBitmap.close?.();
  }
}

/**
 * Decodes a photo from magic bytes with EXIF orientation applied exactly once
 * and safe downscaling for iOS Safari's ~16.7M pixel canvas limit.
 */
export async function decodeImage(file: Blob): Promise<DecodedImage> {
  if (file.size === 0) {
    throw new EmptyFileError();
  }

  const headerSlice = file.slice(0, MAGIC_HEADER_BYTES);
  const headerBytes = new Uint8Array(await headerSlice.arrayBuffer());
  const format = detectImageFormatFromBytes(headerBytes);

  if (!format) {
    throw new NotAnImageError();
  }

  if (format === 'heic') {
    throw new UnsupportedYetError('heic');
  }

  if (format === 'svg') {
    return decodeSvg(file);
  }

  return decodeRaster(file, format);
}
