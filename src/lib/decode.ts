import {
  CorruptImageError,
  DecodeAbortedError,
  DecodeError,
  EmptyFileError,
  NotAnImageError,
  SAFE_CANVAS_MAX_PIXELS,
  SvgDimensionsError,
  computeScaledDimensions,
  type DecodeErrorCode,
  type DecodedImage,
  type ImageDimensions,
} from './decodeTypes';
import { decodeHeic, type DecodeHeicOptions } from './heic';
import { parseHeicMetadata } from './isobmff';

export {
  CorruptImageError,
  DecodeAbortedError,
  DecodeError,
  EmptyFileError,
  NotAnImageError,
  SAFE_CANVAS_MAX_PIXELS,
  SvgDimensionsError,
  computeScaledDimensions,
  type DecodeErrorCode,
  type DecodedImage,
  type ImageDimensions,
};

const SENSIBLE_SVG_MIN_LONG_EDGE = 1024;
const SNIFF_HEADER_BYTES = 1024;
const FTYP_SCAN_MAX_BYTES = 256;

const HEIC_FTYP_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'mif1',
  'msf1',
  'heif',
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

export interface DecodeImageOptions extends DecodeHeicOptions {}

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

  const limit =
    boxSize === 0
      ? Math.min(header.length, FTYP_SCAN_MAX_BYTES)
      : Math.min(header.length, boxSize, FTYP_SCAN_MAX_BYTES);

  const majorBrand = readAscii(header, 8, 4).toLowerCase();
  const brands: string[] = [majorBrand];

  for (let offset = 16; offset + 4 <= limit; offset += 4) {
    brands.push(readAscii(header, offset, 4).toLowerCase());
  }

  const isAvifMajor = AVIF_FTYP_BRANDS.has(majorBrand);
  const hasHeicBrand = brands.some((brand) => HEIC_FTYP_BRANDS.has(brand));

  if (hasHeicBrand && !isAvifMajor) {
    return 'heic';
  }
  if (isAvifMajor || brands.some((brand) => AVIF_FTYP_BRANDS.has(brand))) {
    return 'avif';
  }

  return null;
}

function isSvgMagicPrefix(header: Uint8Array): boolean {
  const sample = header.subarray(0, Math.min(header.length, SNIFF_HEADER_BYTES));
  let text = new TextDecoder('utf-8', { fatal: false }).decode(sample);

  if (text.startsWith('\uFEFF')) {
    text = text.slice(1);
  }

  let progressed = true;
  while (progressed && text.length > 0) {
    progressed = false;

    const wsMatch = /^\s+/.exec(text);
    if (wsMatch) {
      text = text.slice(wsMatch[0].length);
      progressed = true;
      continue;
    }

    const piMatch = /^<\?[\s\S]*?\?>/.exec(text);
    if (piMatch) {
      text = text.slice(piMatch[0].length);
      progressed = true;
      continue;
    }

    const commentMatch = /^<!--[\s\S]*?-->/.exec(text);
    if (commentMatch) {
      text = text.slice(commentMatch[0].length);
      progressed = true;
      continue;
    }

    const doctypeMatch = /^<!doctype\b(?:\[[\s\S]*?\]|[^>])*>/i.exec(text);
    if (doctypeMatch) {
      if (/^<!doctype\s+html\b/i.test(doctypeMatch[0])) {
        return false;
      }
      text = text.slice(doctypeMatch[0].length);
      progressed = true;
    }
  }

  return /^<svg(?:\s|>|\/|$)/i.test(text);
}

/**
 * Sniffs an image format strictly from magic bytes (up to 256 bytes for ISO-BMFF
 * ftyp brands and 1 KB for SVG text prologs).
 */
export function detectImageFormatFromBytes(
  header: Uint8Array,
): DetectedImageFormat | null {
  if (
    header.length >= 3 &&
    header[0] === 0xff &&
    header[1] === 0xd8 &&
    header[2] === 0xff
  ) {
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

    if (
      marker === 0x00 ||
      (marker >= 0xd0 && marker <= 0xd7) ||
      marker === 0x01
    ) {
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

  return { width, height, normalizedSvgText: svgText };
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

async function decodeSvg(
  file: Blob,
  signal?: AbortSignal,
): Promise<DecodedImage> {
  const svgText = await file.text();
  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }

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
  const wasDownscaled =
    originalSize.width * originalSize.height > SAFE_CANVAS_MAX_PIXELS;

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

    if (signal?.aborted) {
      throw new DecodeAbortedError();
    }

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

function parseTiffOrientation(
  bytes: Uint8Array,
  tiffStart: number,
  tiffEnd: number,
): number {
  if (tiffStart + 8 > tiffEnd) {
    return 1;
  }
  const byteOrder = readAscii(bytes, tiffStart, 2);
  const littleEndian = byteOrder === 'II';
  if (!littleEndian && byteOrder !== 'MM') {
    return 1;
  }
  const readU16 = (off: number) =>
    littleEndian ? readUint16LE(bytes, off) : readUint16BE(bytes, off);
  const readU32 = (off: number) =>
    littleEndian ? readUint32LE(bytes, off) : readUint32BE(bytes, off);

  if (readU16(tiffStart + 2) !== 42) {
    return 1;
  }
  const ifd0Offset = readU32(tiffStart + 4);
  const ifd0Start = tiffStart + ifd0Offset;
  if (ifd0Start + 2 > tiffEnd) {
    return 1;
  }
  const entryCount = readU16(ifd0Start);
  for (let i = 0; i < entryCount; i += 1) {
    const entry = ifd0Start + 2 + i * 12;
    if (entry + 12 > tiffEnd) {
      break;
    }
    if (readU16(entry) === 0x0112 && readU16(entry + 2) === 3) {
      const value = readU16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function readJpegPostRotationDimensions(
  bytes: Uint8Array,
): ImageDimensions | null {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  let orientation = 1;
  let rawWidth = 0;
  let rawHeight = 0;

  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) break;
    const marker = bytes[offset];
    offset += 1;

    if (
      marker === 0x00 ||
      (marker >= 0xd0 && marker <= 0xd7) ||
      marker === 0x01
    ) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (offset + 2 > bytes.length) {
      break;
    }
    const segLen = readUint16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.length) {
      break;
    }

    if (
      marker === 0xe1 &&
      segLen >= 16 &&
      readAscii(bytes, offset + 2, 6) === 'Exif\0\0'
    ) {
      orientation = parseTiffOrientation(
        bytes,
        offset + 8,
        offset + segLen,
      );
    }

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      rawHeight = readUint16BE(bytes, offset + 3);
      rawWidth = readUint16BE(bytes, offset + 5);
      if (rawWidth > 0 && rawHeight > 0) {
        break;
      }
    }

    offset += segLen;
  }

  if (rawWidth <= 0 || rawHeight <= 0) {
    return null;
  }
  const swaps = orientation >= 5 && orientation <= 8;
  return {
    width: swaps ? rawHeight : rawWidth,
    height: swaps ? rawWidth : rawHeight,
  };
}

function readWebpPostRotationDimensions(
  bytes: Uint8Array,
): ImageDimensions | null {
  if (bytes.length < 24) {
    return null;
  }
  let rawWidth = 0;
  let rawHeight = 0;
  let orientation = 1;
  let pos = 12;

  while (pos + 8 <= bytes.length) {
    const tag = readAscii(bytes, pos, 4);
    const chunkSize = readUint32LE(bytes, pos + 4);
    const dataStart = pos + 8;
    const chunkEnd = Math.min(bytes.length, dataStart + chunkSize);

    if (tag === 'VP8X' && dataStart + 10 <= chunkEnd) {
      rawWidth =
        1 +
        (bytes[dataStart + 4] |
          (bytes[dataStart + 5] << 8) |
          (bytes[dataStart + 6] << 16));
      rawHeight =
        1 +
        (bytes[dataStart + 7] |
          (bytes[dataStart + 8] << 8) |
          (bytes[dataStart + 9] << 16));
    } else if (tag === 'VP8L' && dataStart + 5 <= chunkEnd && rawWidth === 0) {
      const b0 = bytes[dataStart + 1];
      const b1 = bytes[dataStart + 2];
      const b2 = bytes[dataStart + 3];
      const b3 = bytes[dataStart + 4];
      rawWidth = 1 + (b0 | ((b1 & 0x3f) << 8));
      rawHeight =
        1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    } else if (tag === 'VP8 ' && dataStart + 10 <= chunkEnd && rawWidth === 0) {
      if (
        bytes[dataStart + 3] === 0x9d &&
        bytes[dataStart + 4] === 0x01 &&
        bytes[dataStart + 5] === 0x2a
      ) {
        rawWidth = readUint16LE(bytes, dataStart + 6) & 0x3fff;
        rawHeight = readUint16LE(bytes, dataStart + 8) & 0x3fff;
      }
    } else if (tag === 'EXIF' && dataStart + 8 <= chunkEnd) {
      const hasExifPrefix = readAscii(bytes, dataStart, 6) === 'Exif\0\0';
      orientation = parseTiffOrientation(
        bytes,
        hasExifPrefix ? dataStart + 6 : dataStart,
        chunkEnd,
      );
    }

    pos = dataStart + chunkSize + (chunkSize & 1);
  }

  if (rawWidth <= 0 || rawHeight <= 0) {
    return null;
  }
  const swaps = orientation >= 5 && orientation <= 8;
  return {
    width: swaps ? rawHeight : rawWidth,
    height: swaps ? rawWidth : rawHeight,
  };
}

/**
 * Reads post-orientation dimensions from container headers before bitmap decoding.
 */
export function readRasterHeaderDimensions(
  format: Exclude<DetectedImageFormat, 'svg' | 'heic'>,
  bytes: Uint8Array,
): ImageDimensions | null {
  switch (format) {
    case 'jpeg':
      return readJpegPostRotationDimensions(bytes);
    case 'png': {
      if (bytes.length < 24) return null;
      const w = readUint32BE(bytes, 16);
      const h = readUint32BE(bytes, 20);
      if (w <= 0 || h <= 0) return null;
      let orientation = 1;
      let offset = 8;
      while (offset + 12 <= bytes.length) {
        const len = readUint32BE(bytes, offset);
        const type = readAscii(bytes, offset + 4, 4);
        if (offset + 12 + len > bytes.length) break;
        if (type === 'eXIf') {
          orientation = parseTiffOrientation(
            bytes,
            offset + 8,
            offset + 8 + len,
          );
          break;
        }
        offset += 12 + len;
        if (type === 'IEND') break;
      }
      const swaps = orientation >= 5 && orientation <= 8;
      return { width: swaps ? h : w, height: swaps ? w : h };
    }
    case 'gif': {
      if (bytes.length < 10) return null;
      const w = readUint16LE(bytes, 6);
      const h = readUint16LE(bytes, 8);
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    case 'webp':
      return readWebpPostRotationDimensions(bytes);
    case 'bmp': {
      if (bytes.length < 26) return null;
      const w = readUint32LE(bytes, 18) | 0;
      const h = Math.abs(readUint32LE(bytes, 22) | 0);
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    case 'avif': {
      const meta = parseHeicMetadata(bytes);
      if (!meta.codedWidth || !meta.codedHeight) return null;
      const swaps = meta.rotationCCW === 90 || meta.rotationCCW === 270;
      return {
        width: swaps ? meta.codedHeight : meta.codedWidth,
        height: swaps ? meta.codedWidth : meta.codedHeight,
      };
    }
    case 'ico':
      return null;
  }
}

async function decodeRaster(
  file: Blob,
  format: Exclude<DetectedImageFormat, 'svg' | 'heic'>,
  signal?: AbortSignal,
): Promise<DecodedImage> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }
  validateRasterContainer(format, bytes);

  const headerDims = readRasterHeaderDimensions(format, bytes);

  // Resize during decode when header dimensions exceed SAFE_CANVAS_MAX_PIXELS so
  // oversized full-size bitmaps are never allocated on constrained devices.
  if (headerDims && headerDims.width * headerDims.height > SAFE_CANVAS_MAX_PIXELS) {
    const scaled = computeScaledDimensions(headerDims.width, headerDims.height);
    let directBitmap: ImageBitmap | null = null;
    try {
      directBitmap = await createImageBitmap(file, {
        imageOrientation: 'from-image',
        resizeWidth: scaled.width,
        resizeHeight: scaled.height,
        resizeQuality: 'high',
      });
    } catch (error) {
      throw new CorruptImageError(undefined, { cause: error });
    }

    if (signal?.aborted) {
      directBitmap.close?.();
      throw new DecodeAbortedError();
    }

    if (
      directBitmap.width === scaled.width &&
      directBitmap.height === scaled.height
    ) {
      return {
        bitmap: directBitmap,
        width: directBitmap.width,
        height: directBitmap.height,
        wasDownscaled: true,
        originalSize: headerDims,
      };
    }

    // Fallback if a browser applied orientation after resize
    directBitmap.close?.();
  }

  let rawBitmap: ImageBitmap;
  try {
    rawBitmap = await createImageBitmap(file, {
      imageOrientation: 'from-image',
    });
  } catch (error) {
    throw new CorruptImageError(undefined, { cause: error });
  }

  if (signal?.aborted) {
    rawBitmap.close?.();
    throw new DecodeAbortedError();
  }

  if (rawBitmap.width === 0 || rawBitmap.height === 0) {
    rawBitmap.close?.();
    throw new CorruptImageError();
  }

  const originalSize: ImageDimensions = headerDims ?? {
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
    });
    if (signal?.aborted) {
      downscaledBitmap.close?.();
      throw new DecodeAbortedError();
    }
    return {
      bitmap: downscaledBitmap,
      width: downscaledBitmap.width,
      height: downscaledBitmap.height,
      wasDownscaled: true,
      originalSize,
    };
  } catch (error) {
    if (error instanceof DecodeAbortedError) {
      throw error;
    }
    throw new CorruptImageError(undefined, { cause: error });
  } finally {
    rawBitmap.close?.();
  }
}

/**
 * Decodes a photo from magic bytes with orientation applied exactly once
 * and safe downscaling for iOS Safari's ~16.7M pixel canvas limit.
 */
export async function decodeImage(
  file: Blob,
  options: DecodeImageOptions = {},
): Promise<DecodedImage> {
  const { signal, spawnWorker, timeoutMs, onStage } = options;

  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }

  if (file.size === 0) {
    throw new EmptyFileError();
  }

  const headerSlice = file.slice(0, SNIFF_HEADER_BYTES);
  const headerBytes = new Uint8Array(await headerSlice.arrayBuffer());
  if (signal?.aborted) {
    throw new DecodeAbortedError();
  }

  const format = detectImageFormatFromBytes(headerBytes);

  if (!format) {
    throw new NotAnImageError();
  }

  if (format === 'heic') {
    return decodeHeic(file, { signal, spawnWorker, timeoutMs, onStage });
  }

  if (format === 'svg') {
    return decodeSvg(file, signal);
  }

  return decodeRaster(file, format, signal);
}
