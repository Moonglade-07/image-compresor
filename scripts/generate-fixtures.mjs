import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegStatic from 'ffmpeg-static';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'tests', 'fixtures');

function resolveFfmpegPath() {
  if (typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  return 'ffmpeg';
}

function u32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function u16be(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff, 0);
  return b;
}

function box(type, ...parts) {
  const payload = Buffer.concat(parts);
  return Buffer.concat([
    u32be(8 + payload.length),
    Buffer.from(type, 'ascii'),
    payload,
  ]);
}

function fullbox(type, version, flags, ...parts) {
  const hdr = Buffer.from([
    version & 0xff,
    (flags >> 16) & 0xff,
    (flags >> 8) & 0xff,
    flags & 0xff,
  ]);
  return box(type, hdr, ...parts);
}

function findBoxes(buf, start, end) {
  const res = [];
  let pos = start;
  while (pos + 8 <= end) {
    const size = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (size < 8 || pos + size > end) break;
    res.push({ type, start: pos, dataStart: pos + 8, end: pos + size });
    pos += size;
  }
  return res;
}

function findBoxRecursive(buf, targetType, start = 0, end = buf.length) {
  for (const b of findBoxes(buf, start, end)) {
    if (b.type === targetType) return b;
    if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd'].includes(b.type)) {
      const childStart = b.type === 'stsd' ? b.dataStart + 8 : b.dataStart;
      const found = findBoxRecursive(buf, targetType, childStart, b.end);
      if (found) return found;
    }
    if (b.type === 'hev1' || b.type === 'hvc1') {
      const found = findBoxRecursive(buf, targetType, b.dataStart + 78, b.end);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Removes any existing APP1/EXIF segments (including GPS IFDs) and writes a clean
 * minimal APP1 segment containing only Orientation = 6.
 */
function writeCleanExifOrientation6(jpegBytes) {
  if (jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    throw new Error('Not a valid JPEG');
  }
  const segments = [jpegBytes.subarray(0, 2)];
  const app1Payload = Buffer.from([
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00,
    0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
  segments.push(
    Buffer.from([0xff, 0xe1]),
    u16be(app1Payload.length + 2),
    app1Payload,
  );

  let pos = 2;
  while (pos + 2 <= jpegBytes.length) {
    if (jpegBytes[pos] !== 0xff) {
      segments.push(jpegBytes.subarray(pos));
      break;
    }
    const marker = jpegBytes[pos + 1];
    if (marker === 0xda) {
      segments.push(jpegBytes.subarray(pos));
      break;
    }
    if (marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      segments.push(jpegBytes.subarray(pos, pos + 2));
      pos += 2;
      continue;
    }
    const segLen = jpegBytes.readUInt16BE(pos + 2);
    // Strip APP1 (EXIF/XMP/GPS) and APP13/COM segments to ensure no GPS metadata remains
    if (marker !== 0xe1 && marker !== 0xed && marker !== 0xfe) {
      segments.push(jpegBytes.subarray(pos, pos + 2 + segLen));
    }
    pos += 2 + segLen;
  }

  return Buffer.concat(segments);
}

function buildRotatedPatternRgb24(width, height, { noiseCenter = false } = {}) {
  const buf = Buffer.allocUnsafe(width * height * 3);
  const halfW = width >> 1;
  const halfH = height >> 1;

  const corners = {
    tl: [0, 255, 0],
    tr: [255, 255, 0],
    bl: [255, 0, 0],
    br: [0, 0, 255],
  };

  let seed = 0x12345678;
  const cornerMarginX = Math.min(halfW, Math.max(40, Math.floor(width * 0.12)));
  const cornerMarginY = Math.min(halfH, Math.max(40, Math.floor(height * 0.12)));

  for (let y = 0; y < height; y += 1) {
    const isBottom = y >= halfH;
    const inCornerY = y < cornerMarginY || y >= height - cornerMarginY;
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3;
      const isRight = x >= halfW;
      const inCornerX = x < cornerMarginX || x >= width - cornerMarginX;

      if (!noiseCenter || (inCornerX && inCornerY)) {
        const c = isBottom
          ? isRight
            ? corners.br
            : corners.bl
          : isRight
            ? corners.tr
            : corners.tl;
        buf[idx] = c[0];
        buf[idx + 1] = c[1];
        buf[idx + 2] = c[2];
      } else {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        buf[idx] = seed & 0xff;
        buf[idx + 1] = (seed >>> 8) & 0xff;
        buf[idx + 2] = (seed >>> 16) & 0xff;
      }
    }
  }
  return buf;
}

function encodeJpegWithExif6(ffmpeg, width, height, outFile) {
  const rgb = buildRotatedPatternRgb24(width, height);
  const rawJpg = execFileSync(
    ffmpeg,
    [
      '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      '-s', `${width}x${height}`,
      '-i', 'pipe:0',
      '-frames:v', '1',
      '-c:v', 'mjpeg',
      '-q:v', '2',
      '-f', 'image2',
      'pipe:1',
    ],
    { input: rgb, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const cleanJpg = writeCleanExifOrientation6(rawJpg);
  fs.writeFileSync(outFile, cleanJpg);
}

function encodeHevcFromRawRgb(
  ffmpeg,
  width,
  height,
  rgbBuf,
  { crf = 16, tenBit = false, preset = 'ultrafast', bt2020 = false } = {},
) {
  const tmpMp4 = path.join(os.tmpdir(), `tmp_enc_${width}x${height}_${Date.now()}.mp4`);
  const pixFmt = tenBit ? 'yuv420p10le' : 'yuv420p';
  const args = [
    '-y',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-s', `${width}x${height}`,
    '-i', 'pipe:0',
    '-frames:v', '1',
    '-vf', bt2020
      ? 'scale=out_color_matrix=bt2020:out_range=tv'
      : 'scale=out_color_matrix=bt709:out_range=tv',
    '-c:v', 'libx265',
    '-preset', preset,
    '-crf', String(crf),
    '-pix_fmt', pixFmt,
    '-x265-params', 'log-level=error',
    ...(bt2020
      ? ['-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-color_range', 'tv']
      : ['-color_primaries', 'bt709', '-color_trc', 'iec61966-2-1', '-colorspace', 'bt709', '-color_range', 'tv']),
    '-f', 'mp4',
    tmpMp4,
  ];
  execFileSync(ffmpeg, args, {
    input: rgbBuf,
    maxBuffer: 100 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const mp4 = fs.readFileSync(tmpMp4);
  fs.unlinkSync(tmpMp4);

  const hvccBox = findBoxRecursive(mp4, 'hvcC');
  const stszBox = findBoxRecursive(mp4, 'stsz');
  const stcoBox = findBoxRecursive(mp4, 'stco');
  const sampleSize =
    mp4.readUInt32BE(stszBox.dataStart + 4) ||
    mp4.readUInt32BE(stszBox.dataStart + 12);
  const sampleOffset = mp4.readUInt32BE(stcoBox.dataStart + 8);
  return {
    hvcC: mp4.subarray(hvccBox.start, hvccBox.end),
    sampleBytes: mp4.subarray(sampleOffset, sampleOffset + sampleSize),
  };
}

function buildHeic({ items, primaryId }) {
  const ftyp = box('ftyp', Buffer.from('heic', 'ascii'), u32be(0), Buffer.from('heicmif1', 'ascii'));
  const hdlr = fullbox('hdlr', 0, 0, u32be(0), Buffer.from('pict', 'ascii'), Buffer.alloc(12), Buffer.from([0]));
  const pitm = fullbox('pitm', 0, 0, u16be(primaryId));

  const infeBoxes = items.map((item) =>
    fullbox('infe', 2, 0, u16be(item.id), u16be(0), Buffer.from('hvc1', 'ascii'), Buffer.from('Image\0', 'ascii')),
  );
  const iinf = fullbox('iinf', 0, 0, u16be(items.length), ...infeBoxes);

  const ipcoBoxes = [];
  const ipmaEntries = [];
  for (const item of items) {
    const propIndices = [];
    ipcoBoxes.push(item.hvcC);
    propIndices.push({ idx: ipcoBoxes.length, essential: true });

    const ispe = fullbox('ispe', 0, 0, u32be(item.width), u32be(item.height));
    ipcoBoxes.push(ispe);
    propIndices.push({ idx: ipcoBoxes.length, essential: false });

    if (item.irotAngle !== undefined) {
      const angleCode = ((item.irotAngle / 90) % 4 + 4) % 4;
      ipcoBoxes.push(box('irot', Buffer.from([angleCode])));
      propIndices.push({ idx: ipcoBoxes.length, essential: true });
    }

    if (item.colr) {
      const colr = box(
        'colr',
        Buffer.from('nclx', 'ascii'),
        u16be(item.colr.primaries),
        u16be(item.colr.transfer),
        u16be(item.colr.matrix),
        Buffer.from([item.colr.fullRange ? 0x80 : 0x00]),
      );
      ipcoBoxes.push(colr);
      propIndices.push({ idx: ipcoBoxes.length, essential: false });
    }

    ipmaEntries.push(
      Buffer.concat([
        u16be(item.id),
        Buffer.from([propIndices.length]),
        ...propIndices.map((p) => Buffer.from([(p.essential ? 0x80 : 0x00) | (p.idx & 0x7f)])),
      ]),
    );
  }

  const ipco = box('ipco', ...ipcoBoxes);
  const ipma = fullbox('ipma', 0, 0, u32be(items.length), ...ipmaEntries);
  const iprp = box('iprp', ipco, ipma);

  const makeIloc = (offsets) =>
    fullbox(
      'iloc',
      0,
      0,
      Buffer.from([0x44, 0x00]),
      u16be(items.length),
      ...items.map((item, idx) =>
        Buffer.concat([
          u16be(item.id),
          u16be(0),
          u16be(1),
          u32be(offsets[idx]),
          u32be(item.sampleBytes.length),
        ]),
      ),
    );

  const metaPre = fullbox('meta', 0, 0, hdlr, pitm, iinf, makeIloc(items.map(() => 0)), iprp);
  const mdatHeaderStart = ftyp.length + metaPre.length;
  let cursor = mdatHeaderStart + 8;
  const offsets = items.map((item) => {
    const o = cursor;
    cursor += item.sampleBytes.length;
    return o;
  });

  const meta = fullbox('meta', 0, 0, hdlr, pitm, iinf, makeIloc(offsets), iprp);
  const mdat = box('mdat', ...items.map((item) => item.sampleBytes));
  return Buffer.concat([ftyp, meta, mdat]);
}

function encodeTransparentPng(ffmpeg, width, height, outFile) {
  const rgba = Buffer.alloc(width * height * 4, 0);
  // Top half is transparent (alpha=0); bottom half has solid red & blue blocks
  for (let y = Math.floor(height / 2); y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      if (x < width / 2) {
        rgba[idx] = 220;
        rgba[idx + 1] = 40;
        rgba[idx + 2] = 40;
      } else {
        rgba[idx] = 30;
        rgba[idx + 1] = 90;
        rgba[idx + 2] = 220;
      }
      rgba[idx + 3] = 255;
    }
  }
  const png = execFileSync(
    ffmpeg,
    [
      '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${width}x${height}`,
      '-i', 'pipe:0',
      '-frames:v', '1',
      '-c:v', 'png',
      '-f', 'image2',
      'pipe:1',
    ],
    { input: rgba, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  fs.writeFileSync(outFile, png);
}

function encodeDisplayP3Heic(ffmpeg, outFile) {
  const w = 64;
  const h = 96;
  // Solid Display P3 green-teal swatch (100, 200, 80) -> expected sRGB after P3->sRGB matrix:
  // linP3: (0.1274, 0.5776, 0.0802) -> linSrgb: (0.0262, 0.5965, 0.0405) -> sRGB: (~44, 203, 56)
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < rgb.length; i += 3) {
    rgb[i] = 100;
    rgb[i + 1] = 200;
    rgb[i + 2] = 80;
  }
  const encoded = encodeHevcFromRawRgb(ffmpeg, w, h, rgb, { crf: 0, bt2020: false });
  const heic = buildHeic({
    items: [
      {
        id: 1,
        width: w,
        height: h,
        ...encoded,
        colr: { primaries: 12, transfer: 13, matrix: 1, fullRange: false },
      },
    ],
    primaryId: 1,
  });
  fs.writeFileSync(outFile, heic);
}

function encodeNoiseIncompressibleJpeg(ffmpeg, width, height, outFile) {
  const buf = Buffer.allocUnsafe(width * height * 3);
  let x = 0x9e3779b9;
  for (let i = 0; i < buf.length; i += 3) {
    // xorshift32 yields high-entropy RGB noise across 8x8 DCT blocks
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    buf[i] = x & 0xff;
    buf[i + 1] = (x >>> 8) & 0xff;
    buf[i + 2] = (x >>> 16) & 0xff;
  }
  const jpg = execFileSync(
    ffmpeg,
    [
      '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      '-s', `${width}x${height}`,
      '-i', 'pipe:0',
      '-frames:v', '1',
      '-c:v', 'mjpeg',
      '-q:v', '1',
      '-f', 'image2',
      'pipe:1',
    ],
    { input: buf, maxBuffer: 60 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  fs.writeFileSync(outFile, jpg);
}

export async function ensureFixtures({ force = false } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const ffmpeg = resolveFfmpegPath();

  const largeJpegPath = path.join(outDir, 'large-40mp-rotated.jpg');
  if (force || !fs.existsSync(largeJpegPath)) {
    encodeJpegWithExif6(ffmpeg, 8000, 5000, largeJpegPath);
  }

  const largeHeicPath = path.join(outDir, 'sideways-10mb.heic');
  if (force || !fs.existsSync(largeHeicPath)) {
    const w = 3520;
    const h = 2640;
    const rgb = buildRotatedPatternRgb24(w, h, { noiseCenter: true });
    const encoded = encodeHevcFromRawRgb(ffmpeg, w, h, rgb, { crf: 4, preset: 'ultrafast' });
    const heic = buildHeic({
      items: [{ id: 1, width: w, height: h, ...encoded, irotAngle: 270 }],
      primaryId: 1,
    });
    fs.writeFileSync(largeHeicPath, heic);
  }

  const smallJpegPath = path.join(outDir, 'exif-rotated.jpg');
  if (force || !fs.existsSync(smallJpegPath)) {
    encodeJpegWithExif6(ffmpeg, 160, 80, smallJpegPath);
  }

  const transparentPngPath = path.join(outDir, 'transparent.png');
  if (force || !fs.existsSync(transparentPngPath)) {
    encodeTransparentPng(ffmpeg, 120, 180, transparentPngPath);
  }

  const p3HeicPath = path.join(outDir, 'p3-sdr.heic');
  if (force || !fs.existsSync(p3HeicPath)) {
    encodeDisplayP3Heic(ffmpeg, p3HeicPath);
  }

  const noiseJpgPath = path.join(outDir, 'noise-incompressible.jpg');
  if (force || !fs.existsSync(noiseJpgPath)) {
    encodeNoiseIncompressibleJpeg(ffmpeg, 3000, 4500, noiseJpgPath);
  }
}

export default async function globalSetup() {
  await ensureFixtures();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const force = process.argv.includes('--force');
  await ensureFixtures({ force });
  console.log('Fixtures ready in', outDir);
}
