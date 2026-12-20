import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegStatic from 'ffmpeg-static';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PRE_GENERATED_FIXTURES_DIR = path.resolve(__dirname, '../fixtures');
export const MATRIX_FIXTURES_DIR = path.resolve(__dirname, '.fixtures');

function resolveFfmpegPath(): string {
  if (typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  return 'ffmpeg';
}

export interface QuadrantColors {
  tl: [number, number, number];
  tr: [number, number, number];
  bl: [number, number, number];
  br: [number, number, number];
}

export const STANDARD_QUADRANTS: QuadrantColors = {
  tl: [230, 30, 30],   // Red
  tr: [30, 210, 30],   // Green
  bl: [30, 60, 230],   // Blue
  br: [240, 220, 30],  // Yellow
};

function buildQuadrantRgb24(
  width: number,
  height: number,
  colors: QuadrantColors = STANDARD_QUADRANTS,
  centerCircle?: { radius: number; rgb: [number, number, number] },
): Buffer {
  const buf = Buffer.allocUnsafe(width * height * 3);
  const halfW = width >> 1;
  const halfH = height >> 1;
  const cx = width / 2;
  const cy = height / 2;
  const r2 = centerCircle ? centerCircle.radius * centerCircle.radius : 0;

  for (let y = 0; y < height; y += 1) {
    const isBottom = y >= halfH;
    const dy = y - cy;
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3;
      if (centerCircle) {
        const dx = x - cx;
        if (dx * dx + dy * dy <= r2) {
          buf[idx] = centerCircle.rgb[0];
          buf[idx + 1] = centerCircle.rgb[1];
          buf[idx + 2] = centerCircle.rgb[2];
          continue;
        }
      }
      const isRight = x >= halfW;
      const c = isBottom
        ? isRight
          ? colors.br
          : colors.bl
        : isRight
          ? colors.tr
          : colors.tl;
      buf[idx] = c[0];
      buf[idx + 1] = c[1];
      buf[idx + 2] = c[2];
    }
  }
  return buf;
}

function encodeRgb24Image(
  ffmpeg: string,
  width: number,
  height: number,
  rgbBuf: Buffer,
  outFile: string,
  format: 'mjpeg' | 'png',
  scaleTo?: { width: number; height: number },
): void {
  const args = [
    '-y',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-s', `${width}x${height}`,
    '-i', 'pipe:0',
    '-frames:v', '1',
    ...(scaleTo ? ['-vf', `scale=${scaleTo.width}:${scaleTo.height}:flags=neighbor`] : []),
    '-c:v', format,
    ...(format === 'mjpeg' ? ['-q:v', '2'] : []),
    '-f', 'image2',
    outFile,
  ];
  execFileSync(ffmpeg, args, {
    input: rgbBuf,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function encodeAnimatedGif(ffmpeg: string, outFile: string): void {
  const width = 360;
  const height = 480;
  const frame1 = buildQuadrantRgb24(width, height, STANDARD_QUADRANTS);
  const frame2 = buildQuadrantRgb24(width, height, {
    tl: [230, 30, 220],
    tr: [230, 30, 220],
    bl: [230, 30, 220],
    br: [230, 30, 220],
  });
  const input = Buffer.concat([frame1, frame2]);
  execFileSync(
    ffmpeg,
    [
      '-y',
      '-framerate', '2',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      '-s', `${width}x${height}`,
      '-i', 'pipe:0',
      '-vf', 'split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=none',
      '-loop', '0',
      '-f', 'gif',
      outFile,
    ],
    {
      input,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
}

function writeVectorSvg(outFile: string): void {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900">',
    '  <rect x="0" y="0" width="300" height="450" fill="#e61e1e" />',
    '  <rect x="300" y="0" width="300" height="450" fill="#1ed21e" />',
    '  <rect x="0" y="450" width="300" height="450" fill="#1e3ce6" />',
    '  <rect x="300" y="450" width="300" height="450" fill="#f0dc1e" />',
    '</svg>',
    '',
  ].join('\n');
  fs.writeFileSync(outFile, svg, 'utf8');
}

export interface MatrixFixturePaths {
  // Pre-generated in tests/fixtures/
  sideways10mbHeic: string;
  large40mpRotatedJpg: string;
  exifRotatedJpg: string;
  transparentPng: string;
  noiseIncompressibleJpg: string;

  // Generated in tests/e2e/.fixtures/
  large60mpJpg: string;
  highDetail4076Jpg: string;
  animatedGif: string;
  vectorSvg: string;
  portrait2x3Jpg: string;
  portraitHires2x3Jpg: string;
  landscape4x3Jpg: string;
  landscapeHires4x3Jpg: string;
  square1x1Jpg: string;
  tiny100x100Png: string;
  solidMagentaJpg: string;
  zeroByteJpg: string;
  corruptJpg: string;
  notAnImageJpg: string;
}

export function getMatrixFixturePaths(): MatrixFixturePaths {
  return {
    sideways10mbHeic: path.join(PRE_GENERATED_FIXTURES_DIR, 'sideways-10mb.heic'),
    large40mpRotatedJpg: path.join(PRE_GENERATED_FIXTURES_DIR, 'large-40mp-rotated.jpg'),
    exifRotatedJpg: path.join(PRE_GENERATED_FIXTURES_DIR, 'exif-rotated.jpg'),
    transparentPng: path.join(PRE_GENERATED_FIXTURES_DIR, 'transparent.png'),
    noiseIncompressibleJpg: path.join(PRE_GENERATED_FIXTURES_DIR, 'noise-incompressible.jpg'),

    large60mpJpg: path.join(MATRIX_FIXTURES_DIR, 'large-60mp.jpg'),
    highDetail4076Jpg: path.join(MATRIX_FIXTURES_DIR, 'high-detail-4076x2717.jpg'),
    animatedGif: path.join(MATRIX_FIXTURES_DIR, 'animated.gif'),
    vectorSvg: path.join(MATRIX_FIXTURES_DIR, 'vector.svg'),
    portrait2x3Jpg: path.join(MATRIX_FIXTURES_DIR, 'portrait-2x3.jpg'),
    portraitHires2x3Jpg: path.join(MATRIX_FIXTURES_DIR, 'portrait-hires-2x3.jpg'),
    landscape4x3Jpg: path.join(MATRIX_FIXTURES_DIR, 'landscape-4x3.jpg'),
    landscapeHires4x3Jpg: path.join(MATRIX_FIXTURES_DIR, 'landscape-hires-4x3.jpg'),
    square1x1Jpg: path.join(MATRIX_FIXTURES_DIR, 'square-1x1.jpg'),
    tiny100x100Png: path.join(MATRIX_FIXTURES_DIR, 'tiny-100x100.png'),
    solidMagentaJpg: path.join(MATRIX_FIXTURES_DIR, 'solid-magenta.jpg'),
    zeroByteJpg: path.join(MATRIX_FIXTURES_DIR, 'zero-byte.jpg'),
    corruptJpg: path.join(MATRIX_FIXTURES_DIR, 'corrupt.jpg'),
    notAnImageJpg: path.join(MATRIX_FIXTURES_DIR, 'not-an-image.jpg'),
  };
}

export async function ensureMatrixFixtures(force = false): Promise<MatrixFixturePaths> {
  fs.mkdirSync(MATRIX_FIXTURES_DIR, { recursive: true });
  const paths = getMatrixFixturePaths();
  const ffmpeg = resolveFfmpegPath();

  if (force || !fs.existsSync(paths.large60mpJpg)) {
    const small = buildQuadrantRgb24(200, 120, STANDARD_QUADRANTS);
    encodeRgb24Image(ffmpeg, 200, 120, small, paths.large60mpJpg, 'mjpeg', {
      width: 10000,
      height: 6000,
    });
  }

  if (force || !fs.existsSync(paths.highDetail4076Jpg)) {
    const w = 4076;
    const h = 2717;
    const rgb = Buffer.allocUnsafe(w * h * 3);
    let seed = 42;
    const halfH = h * 0.45;
    for (let y = 0; y < h; y += 1) {
      const detail = y > halfH ? 0.55 : 0.12;
      const blueBase = 160 - 70 * (y / h);
      const yCos = 50 * Math.cos(y * 0.012);
      for (let x = 0; x < w; x += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const n = (((seed >>> 16) & 255) - 128) * detail;
        const idx = (y * w + x) * 3;
        rgb[idx] = Math.max(0, Math.min(255, Math.round(120 + 60 * Math.sin(x * 0.015) + n)));
        rgb[idx + 1] = Math.max(0, Math.min(255, Math.round(135 + yCos + n)));
        rgb[idx + 2] = Math.max(0, Math.min(255, Math.round(blueBase + n)));
      }
    }
    encodeRgb24Image(ffmpeg, w, h, rgb, paths.highDetail4076Jpg, 'mjpeg');
  }

  if (force || !fs.existsSync(paths.animatedGif)) {
    encodeAnimatedGif(ffmpeg, paths.animatedGif);
  }

  if (force || !fs.existsSync(paths.vectorSvg)) {
    writeVectorSvg(paths.vectorSvg);
  }

  if (force || !fs.existsSync(paths.portrait2x3Jpg)) {
    const rgb = buildQuadrantRgb24(900, 1350, STANDARD_QUADRANTS, {
      radius: 90,
      rgb: [20, 220, 230],
    });
    encodeRgb24Image(ffmpeg, 900, 1350, rgb, paths.portrait2x3Jpg, 'mjpeg');
  }

  if (force || !fs.existsSync(paths.portraitHires2x3Jpg)) {
    const rgb = buildQuadrantRgb24(2400, 3600, STANDARD_QUADRANTS, {
      radius: 260,
      rgb: [20, 220, 230],
    });
    encodeRgb24Image(ffmpeg, 2400, 3600, rgb, paths.portraitHires2x3Jpg, 'mjpeg');
  }

  if (force || !fs.existsSync(paths.landscape4x3Jpg)) {
    const rgb = buildQuadrantRgb24(1200, 900, STANDARD_QUADRANTS);
    encodeRgb24Image(ffmpeg, 1200, 900, rgb, paths.landscape4x3Jpg, 'mjpeg');
  }

  if (force || !fs.existsSync(paths.landscapeHires4x3Jpg)) {
    const rgb = buildQuadrantRgb24(3600, 2700, STANDARD_QUADRANTS);
    encodeRgb24Image(ffmpeg, 3600, 2700, rgb, paths.landscapeHires4x3Jpg, 'mjpeg');
  }

  if (force || !fs.existsSync(paths.square1x1Jpg)) {
    const rgb = buildQuadrantRgb24(1000, 1000, STANDARD_QUADRANTS);
    encodeRgb24Image(ffmpeg, 1000, 1000, rgb, paths.square1x1Jpg, 'mjpeg');
  }

  if (force || !fs.existsSync(paths.tiny100x100Png)) {
    const rgb = buildQuadrantRgb24(100, 100, STANDARD_QUADRANTS);
    encodeRgb24Image(ffmpeg, 100, 100, rgb, paths.tiny100x100Png, 'png');
  }

  if (force || !fs.existsSync(paths.solidMagentaJpg)) {
    const rgb = buildQuadrantRgb24(600, 900, {
      tl: [230, 30, 210],
      tr: [230, 30, 210],
      bl: [230, 30, 210],
      br: [230, 30, 210],
    });
    encodeRgb24Image(ffmpeg, 600, 900, rgb, paths.solidMagentaJpg, 'mjpeg');
  }

  if (force || !fs.existsSync(paths.zeroByteJpg)) {
    fs.writeFileSync(paths.zeroByteJpg, Buffer.alloc(0));
  }

  if (force || !fs.existsSync(paths.corruptJpg)) {
    const corrupt = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      Buffer.from('JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00', 'binary'),
      Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00, 0xff, 0xff, 0x00, 0xde, 0xad, 0xbe, 0xef]),
      Buffer.from('truncated-corrupt-payload-without-eoi', 'ascii'),
    ]);
    fs.writeFileSync(paths.corruptJpg, corrupt);
  }

  if (force || !fs.existsSync(paths.notAnImageJpg)) {
    fs.writeFileSync(
      paths.notAnImageJpg,
      'This is plain ASCII text, not a real JPEG image.\n',
      'utf8',
    );
  }

  return paths;
}
