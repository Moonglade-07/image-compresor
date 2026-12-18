export interface HeicNclxProfile {
  colorPrimaries: number;
  transferCharacteristics: number;
  matrixCoefficients: number;
  fullRange: boolean;
}

export interface HeicPrimaryMetadata {
  primaryItemId: number | null;
  codedWidth: number | null;
  codedHeight: number | null;
  rotationCCW: 0 | 90 | 180 | 270;
  hasMirror: boolean;
  bitDepth: number | null;
  nclx: HeicNclxProfile | null;
}

interface BoxSlice {
  type: string;
  start: number;
  dataStart: number;
  end: number;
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

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readUint64BE(bytes: Uint8Array, offset: number): number {
  const high = readUint32BE(bytes, offset);
  const low = readUint32BE(bytes, offset + 4);
  return high * 4294967296 + low;
}

function iterateBoxes(
  bytes: Uint8Array,
  start: number,
  end: number,
): BoxSlice[] {
  const boxes: BoxSlice[] = [];
  let pos = start;

  while (pos + 8 <= end) {
    const size32 = readUint32BE(bytes, pos);
    const type = readAscii(bytes, pos + 4, 4);
    let headerLen = 8;
    let boxEnd: number;

    if (size32 === 0) {
      boxEnd = end;
    } else if (size32 === 1) {
      if (pos + 16 > end) {
        break;
      }
      const size64 = readUint64BE(bytes, pos + 8);
      if (size64 < 16) {
        break;
      }
      headerLen = 16;
      boxEnd = Math.min(end, pos + size64);
    } else {
      if (size32 < 8) {
        break;
      }
      boxEnd = Math.min(end, pos + size32);
    }

    if (boxEnd <= pos + headerLen && size32 !== 8) {
      break;
    }

    boxes.push({
      type,
      start: pos,
      dataStart: pos + headerLen,
      end: boxEnd,
    });

    if (boxEnd <= pos) {
      break;
    }
    pos = boxEnd;
  }

  return boxes;
}

/**
 * Parses primary item dimensions, HEIF irot/imir transforms, bit depth, and
 * NCLX color metadata from an ISO-BMFF HEIC/HEIF byte buffer.
 */
export function parseHeicMetadata(bytes: Uint8Array): HeicPrimaryMetadata {
  const result: HeicPrimaryMetadata = {
    primaryItemId: null,
    codedWidth: null,
    codedHeight: null,
    rotationCCW: 0,
    hasMirror: false,
    bitDepth: null,
    nclx: null,
  };

  const topBoxes = iterateBoxes(bytes, 0, bytes.length);
  const metaBox = topBoxes.find((b) => b.type === 'meta');
  if (!metaBox || metaBox.dataStart + 4 > metaBox.end) {
    return result;
  }

  const metaChildren = iterateBoxes(bytes, metaBox.dataStart + 4, metaBox.end);

  const pitmBox = metaChildren.find((b) => b.type === 'pitm');
  if (pitmBox && pitmBox.dataStart + 4 <= pitmBox.end) {
    const version = bytes[pitmBox.dataStart];
    if (version === 0 && pitmBox.dataStart + 6 <= pitmBox.end) {
      result.primaryItemId = readUint16BE(bytes, pitmBox.dataStart + 4);
    } else if (version >= 1 && pitmBox.dataStart + 8 <= pitmBox.end) {
      result.primaryItemId = readUint32BE(bytes, pitmBox.dataStart + 4);
    }
  }

  const iprpBox = metaChildren.find((b) => b.type === 'iprp');
  if (!iprpBox) {
    return result;
  }

  const iprpChildren = iterateBoxes(bytes, iprpBox.dataStart, iprpBox.end);
  const ipcoBox = iprpChildren.find((b) => b.type === 'ipco');
  const ipmaBox = iprpChildren.find((b) => b.type === 'ipma');
  if (!ipcoBox) {
    return result;
  }

  const properties = iterateBoxes(bytes, ipcoBox.dataStart, ipcoBox.end);
  let targetIndices: number[] | null = null;

  if (ipmaBox && ipmaBox.dataStart + 8 <= ipmaBox.end) {
    const version = bytes[ipmaBox.dataStart];
    const flags =
      (bytes[ipmaBox.dataStart + 1] << 16) |
      (bytes[ipmaBox.dataStart + 2] << 8) |
      bytes[ipmaBox.dataStart + 3];
    const entryCount = readUint32BE(bytes, ipmaBox.dataStart + 4);
    let pos = ipmaBox.dataStart + 8;
    let firstEntryIndices: number[] | null = null;

    for (let e = 0; e < entryCount && pos < ipmaBox.end; e += 1) {
      let itemId: number;
      if (version < 1) {
        if (pos + 2 > ipmaBox.end) break;
        itemId = readUint16BE(bytes, pos);
        pos += 2;
      } else {
        if (pos + 4 > ipmaBox.end) break;
        itemId = readUint32BE(bytes, pos);
        pos += 4;
      }

      if (pos + 1 > ipmaBox.end) break;
      const assocCount = bytes[pos];
      pos += 1;

      const indices: number[] = [];
      const largePropIndex = (flags & 1) !== 0;

      for (let a = 0; a < assocCount; a += 1) {
        if (largePropIndex) {
          if (pos + 2 > ipmaBox.end) break;
          const val = readUint16BE(bytes, pos);
          indices.push(val & 0x7fff);
          pos += 2;
        } else {
          if (pos + 1 > ipmaBox.end) break;
          const val = bytes[pos];
          indices.push(val & 0x7f);
          pos += 1;
        }
      }

      if (firstEntryIndices === null) {
        firstEntryIndices = indices;
      }
      if (result.primaryItemId !== null && itemId === result.primaryItemId) {
        targetIndices = indices;
        break;
      }
    }

    if (targetIndices === null) {
      targetIndices = firstEntryIndices;
    }
  }

  const propIndices =
    targetIndices ?? properties.map((_, idx) => idx + 1);

  for (const propIndex of propIndices) {
    const prop = properties[propIndex - 1];
    if (!prop) {
      continue;
    }

    if (prop.type === 'ispe' && prop.dataStart + 12 <= prop.end) {
      result.codedWidth = readUint32BE(bytes, prop.dataStart + 4);
      result.codedHeight = readUint32BE(bytes, prop.dataStart + 8);
    } else if (prop.type === 'irot' && prop.dataStart + 1 <= prop.end) {
      const code = bytes[prop.dataStart] & 0x03;
      result.rotationCCW = (code * 90) as 0 | 90 | 180 | 270;
    } else if (prop.type === 'imir' && prop.dataStart + 1 <= prop.end) {
      result.hasMirror = true;
    } else if (prop.type === 'hvcC' && prop.dataStart + 18 <= prop.end) {
      result.bitDepth = (bytes[prop.dataStart + 17] & 0x07) + 8;
    } else if (
      prop.type === 'colr' &&
      prop.dataStart + 11 <= prop.end &&
      readAscii(bytes, prop.dataStart, 4) === 'nclx'
    ) {
      result.nclx = {
        colorPrimaries: readUint16BE(bytes, prop.dataStart + 4),
        transferCharacteristics: readUint16BE(bytes, prop.dataStart + 6),
        matrixCoefficients: readUint16BE(bytes, prop.dataStart + 8),
        fullRange: (bytes[prop.dataStart + 10] & 0x80) !== 0,
      };
    }
  }

  return result;
}

const PQ_M1 = 2610 / 16384;
const PQ_M2 = (2523 / 4096) * 128;
const PQ_C1 = 3424 / 4096;
const PQ_C2 = (2413 / 4096) * 32;
const PQ_C3 = (2392 / 4096) * 32;
const SDR_WHITE_NITS = 203;

const HLG_A = 0.17883277;
const HLG_B = 1 - 4 * HLG_A;
const HLG_C = 0.5 - HLG_A * Math.log(4 * HLG_A);

function pqToLinear(v: number): number {
  if (v <= 0) return 0;
  const vp = Math.pow(v, 1 / PQ_M2);
  const num = Math.max(vp - PQ_C1, 0);
  const den = PQ_C2 - PQ_C3 * vp;
  if (den <= 0) return 1;
  const nits = Math.pow(num / den, 1 / PQ_M1) * 10000;
  const rel = nits / SDR_WHITE_NITS;
  return rel <= 0.8 ? rel : 0.8 + 0.2 * Math.tanh((rel - 0.8) / 0.8);
}

function hlgToLinear(v: number): number {
  if (v <= 0) return 0;
  const linear =
    v <= 0.5
      ? (v * v) / 3
      : (Math.exp((v - HLG_C) / HLG_A) + HLG_B) / 12;
  const rel = linear * 1.25;
  return rel <= 0.8 ? rel : 0.8 + 0.2 * Math.tanh((rel - 0.8) / 0.8);
}

function srgbToLinear(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

const SRGB_LUT_SIZE = 4096;
const SRGB_ENCODE_LUT = (() => {
  const lut = new Uint8Array(SRGB_LUT_SIZE + 1);
  for (let i = 0; i <= SRGB_LUT_SIZE; i += 1) {
    const x = i / SRGB_LUT_SIZE;
    const encoded =
      x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
    lut[i] = Math.min(255, Math.max(0, Math.round(encoded * 255)));
  }
  return lut;
})();

function linearToSrgbByte(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 255;
  return SRGB_ENCODE_LUT[Math.round(x * SRGB_LUT_SIZE)];
}

/**
 * Converts decoded 8-bit RGBA pixels from HDR (PQ / HLG) or wide gamut
 * (BT.2020 / Display P3) color spaces to sRGB 8-bit in place.
 */
export function convertHdrOrWideGamutRgbaToSrgb8(
  rgba: Uint8ClampedArray,
  nclx: HeicNclxProfile | null,
): void {
  if (!nclx) {
    return;
  }

  const isPq = nclx.transferCharacteristics === 16;
  const isHlg = nclx.transferCharacteristics === 18;
  const isBt2020 = nclx.colorPrimaries === 9;
  const isDisplayP3 = nclx.colorPrimaries === 12;

  if (!isPq && !isHlg && !isBt2020 && !isDisplayP3) {
    return;
  }

  const eotfLut = new Float32Array(256);
  for (let i = 0; i < 256; i += 1) {
    const v = i / 255;
    eotfLut[i] = isPq ? pqToLinear(v) : isHlg ? hlgToLinear(v) : srgbToLinear(v);
  }

  for (let i = 0; i < rgba.length; i += 4) {
    let r = eotfLut[rgba[i]];
    let g = eotfLut[rgba[i + 1]];
    let b = eotfLut[rgba[i + 2]];

    if (isBt2020) {
      const rs = 1.660491 * r - 0.5876411 * g - 0.0728499 * b;
      const gs = -0.1245505 * r + 1.1328999 * g - 0.0083494 * b;
      const bs = -0.0181508 * r - 0.1005789 * g + 1.1187297 * b;
      r = rs;
      g = gs;
      b = bs;
    } else if (isDisplayP3) {
      const rs = 1.2249401 * r - 0.2249401 * g;
      const gs = -0.0420569 * r + 1.0420569 * g;
      const bs = -0.0196376 * r - 0.0786361 * g + 1.0982737 * b;
      r = rs;
      g = gs;
      b = bs;
    }

    rgba[i] = linearToSrgbByte(r);
    rgba[i + 1] = linearToSrgbByte(g);
    rgba[i + 2] = linearToSrgbByte(b);
  }
}
