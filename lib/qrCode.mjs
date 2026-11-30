/**
 * Zero-dependency QR Code (ISO/IEC 18004 Byte Mode, Level M) and Code 39 Barcode SVG generator.
 */

// Code 39 encoding table (9 bars/spaces: 1=wide, 0=narrow; positions: B S B S B S B S B)
const CODE39_MAP = {
  '0': '000110100', '1': '100100001', '2': '001100001', '3': '101100000',
  '4': '000110001', '5': '100110000', '6': '001110000', '7': '000100101',
  '8': '100100100', '9': '001100100', 'A': '100001001', 'B': '001001001',
  'C': '101001000', 'D': '000011001', 'E': '100011000', 'F': '001011000',
  'G': '000001101', 'H': '100001100', 'I': '001001100', 'J': '000011100',
  'K': '100000011', 'L': '001000011', 'M': '101000010', 'N': '000010011',
  'O': '100010010', 'P': '001010010', 'Q': '000000111', 'R': '100000110',
  'S': '001000110', 'T': '000010110', 'U': '110000001', 'V': '011000001',
  'W': '111000000', 'X': '010010001', 'Y': '110010000', 'Z': '011010000',
  '-': '010000101', '.': '110000100', ' ': '011000100', '$': '010101000',
  '/': '010100010', '+': '010001010', '%': '000101010', '*': '010010100'
};

export function normalizeCode39(str) {
  return String(str || 'EQ-0000')
    .toUpperCase()
    .replace(/[^A-Z0-9\-. $/+%]/g, '-');
}

export function generateCode39Svg(rawText, height = 44) {
  const safe = normalizeCode39(rawText);
  const full = `*${safe}*`;
  const narrow = 1.6;
  const wide = 3.8;
  const gap = 1.6;

  let x = 8;
  const rects = [];
  for (let i = 0; i < full.length; i++) {
    const pattern = CODE39_MAP[full[i]] || CODE39_MAP['-'];
    for (let j = 0; j < 9; j++) {
      const w = pattern[j] === '1' ? wide : narrow;
      if (j % 2 === 0) {
        rects.push(`<rect x="${x.toFixed(1)}" y="4" width="${w.toFixed(1)}" height="${height}" fill="#0f172a"/>`);
      }
      x += w;
    }
    x += gap;
  }
  const totalW = Math.ceil(x + 6);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${height + 22}" width="100%" height="${height + 22}" role="img" aria-label="Barcode ${safe}">
    <rect width="${totalW}" height="${height + 22}" fill="#ffffff"/>
    ${rects.join('')}
    <text x="${(totalW / 2).toFixed(1)}" y="${height + 17}" text-anchor="middle" font-family="ui-monospace,monospace" font-size="11" font-weight="700" fill="#0f172a">${safe}</text>
  </svg>`;
}

// ---------------- QR CODE (Byte Mode, Level M, Versions 1-8) ----------------
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(data.length + ecCount);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const factor = res[i];
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return res.slice(data.length);
}

// Level M specs for versions 1..8: [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignPositions]
const QR_SPECS_M = {
  1: [26, 10, 1, 16, 0, 0, []],
  2: [44, 16, 1, 28, 0, 0, [6, 18]],
  3: [70, 26, 1, 44, 0, 0, [6, 22]],
  4: [100, 18, 2, 32, 0, 0, [6, 26]],
  5: [134, 24, 2, 43, 0, 0, [6, 30]],
  6: [172, 16, 4, 27, 0, 0, [6, 34]],
  7: [196, 18, 4, 31, 0, 0, [6, 22, 38]],
  8: [242, 22, 2, 38, 2, 39, [6, 24, 42]]
};

function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  let version = 1;
  while (version <= 8) {
    const spec = QR_SPECS_M[version];
    const dataCap = spec[2] * spec[3] + spec[4] * spec[5];
    const headerBits = 4 + 8; // byte mode + 8-bit char count for V1-V8
    if (headerBits + bytes.length * 8 + 4 <= dataCap * 8) break;
    version++;
  }
  if (version > 8) version = 8;

  const [totalCw, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignPos] = QR_SPECS_M[version];
  const dataCap = g1Blocks * g1Data + g2Blocks * g2Data;

  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(Math.min(bytes.length, dataCap - 2), 8);
  for (let i = 0; i < Math.min(bytes.length, dataCap - 2); i++) {
    pushBits(bytes[i], 8);
  }
  const maxBits = dataCap * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataBytes.push(b);
  }
  let padIdx = 0;
  while (dataBytes.length < dataCap) {
    dataBytes.push(padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx++;
  }

  // Split into blocks & compute ECC
  const blocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < g1Blocks; b++) {
    const slice = Uint8Array.from(dataBytes.slice(offset, offset + g1Data));
    offset += g1Data;
    blocks.push(slice);
    ecBlocks.push(rsRemainder(slice, ecPerBlock));
  }
  for (let b = 0; b < g2Blocks; b++) {
    const slice = Uint8Array.from(dataBytes.slice(offset, offset + g2Data));
    offset += g2Data;
    blocks.push(slice);
    ecBlocks.push(rsRemainder(slice, ecPerBlock));
  }

  // Interleave
  const finalBytes = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of blocks) {
      if (i < blk.length) finalBytes.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      if (i < ec.length) finalBytes.push(ec[i]);
    }
  }

  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setModule = (r, c, val, func = true) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    grid[r][c] = val ? 1 : 0;
    if (func) isFunc[r][c] = 1;
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const inBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setModule(r, c, inOuter && (inBorder || inCenter), true);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setModule(6, i, i % 2 === 0, true);
    setModule(i, 6, i % 2 === 0, true);
  }

  // Alignment patterns
  for (const ar of alignPos) {
    for (const ac of alignPos) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === size - 7) || (ar === size - 7 && ac === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const val = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setModule(ar + dr, ac + dc, val, true);
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      if (!isFunc[8][i]) setModule(8, i, 0, true);
      if (!isFunc[i][8]) setModule(i, 8, 0, true);
    }
  }
  for (let i = size - 8; i < size; i++) {
    if (!isFunc[8][i]) setModule(8, i, 0, true);
    if (!isFunc[i][8]) setModule(i, 8, 0, true);
  }
  setModule(size - 8, 8, 1, true);

  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        setModule(i, size - 11 + j, 0, true);
        setModule(size - 11 + j, i, 0, true);
      }
    }
  }

  // Place data bits (mask 0: (r + c) % 2 === 0)
  const bitStream = [];
  for (const byte of finalBytes) {
    for (let i = 7; i >= 0; i--) bitStream.push((byte >> i) & 1);
  }

  let bitIdx = 0;
  let dirUp = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = dirUp ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!isFunc[r][c]) {
          const rawBit = bitIdx < bitStream.length ? bitStream[bitIdx++] : 0;
          const masked = rawBit ^ ((r + c) % 2 === 0 ? 1 : 0);
          grid[r][c] = masked;
        }
      }
    }
    dirUp = !dirUp;
  }

  // Write format info for Level M (00) + Mask 0 (000) -> 5-bit data = 00000
  // Precomputed BCH(15,5) masked with 101010000010010 = 101010000010010 (0x5412)
  const formatBits = 0x5412;
  const getFmt = (idx) => (formatBits >> idx) & 1;

  const fmtCoords1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ];
  const fmtCoords2 = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1]
  ];
  for (let i = 0; i < 15; i++) {
    const bit = getFmt(14 - i);
    grid[fmtCoords1[i][0]][fmtCoords1[i][1]] = bit;
    grid[fmtCoords2[i][0]][fmtCoords2[i][1]] = bit;
  }

  // Version info for v7, v8
  if (version >= 7) {
    const verTable = { 7: 0x07c94, 8: 0x085bc };
    const vBits = verTable[version];
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >> i) & 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      grid[r][c] = bit;
      grid[c][r] = bit;
    }
  }

  return grid;
}

export function generateQrSvg(text, pxSize = 148) {
  const grid = encodeQrMatrix(text);
  const n = grid.length;
  const quiet = 2;
  const dim = n + quiet * 2;
  let paths = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r][c] === 1) {
        paths += `<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1"/>`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${pxSize}" height="${pxSize}" shape-rendering="crispEdges" role="img" aria-label="QR Code">
    <rect width="${dim}" height="${dim}" fill="#ffffff"/>
    <g fill="#0f172a">${paths}</g>
  </svg>`;
}
