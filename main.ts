// PNG Squeeze v2 — lossless PNG re-encoder (Node 22, stdlib only).
//
// Reads /input/<id>/image.png (stored PNG, RGBA 1280x720) and writes a smaller
// lossless PNG to /output/<id>/image.png.
//
// Method: own PNG decoder (inflate + unfilter -> RGBA), per-image analysis
// (opaque? grey? distinct colours?), colour-type reduction (palette type 3
// for <=256 colours in by-count AND by-luminance order, grey type 0,
// grey+alpha type 4, RGB type 2, RGBA type 6), per-row filter search
// (minsum, distinct-pairs, brute-force with real zlib cost, fixed filters),
// screened with zlib level 6, winner compressed with a custom optimal-parse
// DEFLATE (LZ77 hash chains + DP optimal parsing + dynamic Huffman per
// block, with zlib level 9 fallback), own chunk writer (CRC32), and a
// round-trip decode check of every output.
//
// Deterministic: no clock, no randomness, no environment input beyond the
// input/output directory paths. Every choice is a pure function of the pixels.
// Tuned parameters (winner by corpus mean + runtime safety, 27 Nov 2026):
// chain 64 / iters 2 — corpus mean 719,223 over 13 sets (104 instances),
// practice 714,308; worst corpus set 42 s, safely under the 60 s limit.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { inflateSync, deflateSync } from "node:zlib";

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

// ---- Tuned parameters (hardcoded; no env reads). ----
const K = {
  filter: "all", // all|minsum|pairs|brute|fixed|comma list
  palette: "both", // both|count|luminance
  deflate: "optimal", // optimal|zlib
  chain: 64, // LZ77 hash-chain limit
  iters: 2, // cost-model iterations
  block: 262144, // optimal-parse block bytes
  lenBack: 4, // match lengths tried back from longest
  brute: true,
  pairs: true,
};

// ---- CRC32 (PNG polynomial 0xedb88320) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---- PNG decoder: bit depth 8, non-interlaced, colour types 0/2/3/4/6 ----
function decodePng(buf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(sig)) throw new Error("bad PNG signature");
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = Buffer.from(data);
    } else if (type === "tRNS") {
      trns = Buffer.from(data);
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error("unsupported PNG (bit depth / interlace)");
  if (colorType !== 0 && colorType !== 2 && colorType !== 3 && colorType !== 4 && colorType !== 6) {
    throw new Error("unsupported colour type " + colorType);
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const rgba = Buffer.alloc(width * height * 4);
  let src = 0;
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const recon = Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? recon[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let pred = 0;
      if (filter === 0) pred = 0;
      else if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else {
        throw new Error("bad filter " + filter);
      }
      recon[x] = (row[x] + pred) & 0xff;
    }
    const dst = y * width * 4;
    if (colorType === 6) {
      recon.copy(rgba, dst);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[dst + x * 4] = recon[x * 3];
        rgba[dst + x * 4 + 1] = recon[x * 3 + 1];
        rgba[dst + x * 4 + 2] = recon[x * 3 + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const g = recon[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const g = recon[x * 2];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = recon[x * 2 + 1];
      }
    } else if (colorType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = recon[x];
        rgba[dst + x * 4] = palette[idx * 3];
        rgba[dst + x * 4 + 1] = palette[idx * 3 + 1];
        rgba[dst + x * 4 + 2] = palette[idx * 3 + 2];
        rgba[dst + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = recon;
  }
  return { width, height, rgba };
}

// ---- Per-image analysis ----
function analyze(rgba) {
  const n = rgba.length / 4;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!tooMany) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size >= 256) tooMany = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, c + 1);
      }
    }
  }
  return { opaque, grey, colors: tooMany ? null : counts };
}

// Palette ordered by count (descending) or by luminance (ascending).
// Neighbouring indices with similar luminance make the filtered index
// stream smoother, which usually compresses better than count order.
function buildPalette(counts, order) {
  const entries = [...counts.entries()];
  const seen = new Map();
  entries.forEach(([k], i) => seen.set(k, i));
  if (order === "luminance") {
    const lum = (k) =>
      (299 * ((k >>> 24) & 0xff) + 587 * ((k >>> 16) & 0xff) + 114 * ((k >>> 8) & 0xff)) / 1000;
    entries.sort((a, b) => lum(a[0]) - lum(b[0]) || b[1] - a[1] || seen.get(a[0]) - seen.get(b[0]));
  } else {
    entries.sort((a, b) => b[1] - a[1] || seen.get(a[0]) - seen.get(b[0]));
  }
  const palette = Buffer.alloc(entries.length * 3);
  const trns = Buffer.alloc(entries.length);
  const index = new Map();
  let lastNonOpaque = -1;
  entries.forEach(([k], i) => {
    palette[i * 3] = (k >>> 24) & 0xff;
    palette[i * 3 + 1] = (k >>> 16) & 0xff;
    palette[i * 3 + 2] = (k >>> 8) & 0xff;
    const a = k & 0xff;
    trns[i] = a;
    if (a !== 255) lastNonOpaque = i;
    index.set(k, i);
  });
  return {
    palette,
    trns: lastNonOpaque >= 0 ? trns.subarray(0, lastNonOpaque + 1) : null,
    index,
  };
}

// ---- PNG filters ----
function filterRow(row, prev, bpp, type) {
  const out = Buffer.alloc(row.length);
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 0) pred = 0;
    else if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[x] = (row[x] - pred) & 0xff;
  }
  return out;
}

function absSigned(v) {
  return v >= 128 ? 256 - v : v;
}

// Pick the filter whose filtered bytes have the smallest sum of |signed byte|.
function chooseMinsum(row, prev, bpp) {
  const sums = [0, 0, 0, 0, 0];
  for (let x = 0; x < row.length; x++) {
    const v = row[x];
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    sums[0] += absSigned(v);
    sums[1] += absSigned((v - a) & 0xff);
    sums[2] += absSigned((v - b) & 0xff);
    sums[3] += absSigned((v - ((a + b) >> 1)) & 0xff);
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    sums[4] += absSigned((v - pr) & 0xff);
  }
  let best = 0;
  for (let t = 1; t < 5; t++) if (sums[t] < sums[best]) best = t;
  return best;
}

// Distinct adjacent byte-pairs in a filtered row (stamp array, no Set).
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;

function countPairs(filtered) {
  pairStamp++;
  let distinct = 0;
  let prev = filtered[0];
  for (let x = 1; x < filtered.length; x++) {
    const key = (prev << 8) | filtered[x];
    if (PAIR_SEEN[key] !== pairStamp) {
      PAIR_SEEN[key] = pairStamp;
      distinct++;
    }
    prev = filtered[x];
  }
  return distinct;
}

// Pick the filter with the fewest distinct byte-pairs in the filtered row.
// Few distinct pairs means the deflate dictionary stays small.
function choosePairs(row, prev, bpp) {
  let best = 0;
  let bestCount = Infinity;
  for (let t = 0; t < 5; t++) {
    const f = filterRow(row, prev, bpp, t);
    const c = countPairs(f);
    if (c < bestCount) {
      bestCount = c;
      best = t;
    }
  }
  return best;
}

// Brute force: try all 5 filters, compress the filtered row alone with
// zlib level 4, keep the smallest. The constant zlib overhead is the same
// for every filter, so the ranking is the ranking of the real cost.
function bruteRow(row, prev, bpp) {
  let best = 0;
  let bestSize = Infinity;
  for (let t = 0; t < 5; t++) {
    const f = filterRow(row, prev, bpp, t);
    const c = deflateSync(f, { level: 4 });
    if (c.length < bestSize) {
      bestSize = c.length;
      best = t;
    }
  }
  return best;
}

function buildFiltered(raw, width, height, bpp, mode) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  let prev = null;
  let w = 0;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * stride, (y + 1) * stride);
    let type;
    if (mode === "minsum") type = chooseMinsum(row, prev, bpp);
    else if (mode === "pairs") type = choosePairs(row, prev, bpp);
    else if (mode === "brute") type = bruteRow(row, prev, bpp);
    else type = mode;
    out[w++] = type;
    const f = filterRow(row, prev, bpp, type);
    f.copy(out, w);
    w += stride;
    prev = row;
  }
  return out;
}

// ---- Raw scanlines for a chosen representation ----
function toRaw(rgba, width, height, rep) {
  const n = width * height;
  if (rep.colorType === 3) {
    const raw = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      const key =
        ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>>
        0;
      raw[i] = rep.index.get(key);
    }
    return raw;
  }
  if (rep.colorType === 0) {
    const raw = Buffer.alloc(n);
    for (let i = 0; i < n; i++) raw[i] = rgba[i * 4];
    return raw;
  }
  if (rep.colorType === 4) {
    const raw = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      raw[i * 2] = rgba[i * 4];
      raw[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return raw;
  }
  if (rep.colorType === 2) {
    const raw = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) {
      raw[i * 3] = rgba[i * 4];
      raw[i * 3 + 1] = rgba[i * 4 + 1];
      raw[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return raw;
  }
  return Buffer.from(rgba);
}

function assemblePng(width, height, colorType, palette, trns, idatData) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr)];
  if (palette) parts.push(chunk("PLTE", palette));
  if (trns) parts.push(chunk("tRNS", trns));
  parts.push(chunk("IDAT", idatData));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---- DEFLATE tables ----

// Length codes 257..285: base length + extra bits (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes 0..29: base distance + extra bits.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Int16Array(259); // by match length -> literal/length symbol 257..285
const LEN_EXTBITS = new Int16Array(259);
for (let i = 0; i < 29; i++) {
  const span = 1 << LEN_EXTRA[i];
  for (let L = LEN_BASE[i]; L < LEN_BASE[i] + span && L <= 258; L++) {
    LEN_SYM[L] = 257 + i;
    LEN_EXTBITS[L] = LEN_EXTRA[i];
  }
}
const DIST_SYM = new Int16Array(32769); // by distance -> distance symbol 0..29
const DIST_EXTBITS = new Int16Array(32769);
for (let i = 0; i < 30; i++) {
  const span = 1 << DIST_EXTRA[i];
  for (let d = DIST_BASE[i]; d < DIST_BASE[i] + span && d <= 32768; d++) {
    DIST_SYM[d] = i;
    DIST_EXTBITS[d] = DIST_EXTRA[i];
  }
}

// Fixed Huffman tables (RFC 1951).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

// Canonical Huffman codes from code lengths.
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

const FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);

// Length-limited Huffman code lengths via package-merge (Moffat-Turpin).
// Optimal for the given max length; deterministic (stable tie-breaks).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const items = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) items.push({ sym: i, f: freq[i] });
  if (items.length === 0) return lengths;
  if (items.length === 1) {
    lengths[items[0].sym] = 1;
    return lengths;
  }
  items.sort((a, b) => a.f - b.f || a.sym - b.sym);
  const leaf = (it) => ({ w: it.f, sym: it.sym, a: null, b: null });
  let cur = items.map(leaf);
  for (let lvl = 1; lvl < maxBits; lvl++) {
    const packaged = [];
    for (let j = 0; j < cur.length; j += 2) {
      if (j + 1 < cur.length) {
        packaged.push({ w: cur[j].w + cur[j + 1].w, sym: -1, a: cur[j], b: cur[j + 1] });
      } else {
        packaged.push(cur[j]);
      }
    }
    packaged.sort((a, b) => a.w - b.w);
    const singles = items.map(leaf);
    const merged = [];
    let p = 0;
    let s = 0;
    while (p < packaged.length && s < singles.length) {
      if (packaged[p].w <= singles[s].w) merged.push(packaged[p++]);
      else merged.push(singles[s++]);
    }
    while (p < packaged.length) merged.push(packaged[p++]);
    while (s < singles.length) merged.push(singles[s++]);
    cur = merged;
  }
  const take = 2 * items.length - 2;
  const counts = new Map();
  const walk = (node) => {
    if (node.sym >= 0) {
      counts.set(node.sym, (counts.get(node.sym) || 0) + 1);
    } else {
      walk(node.a);
      walk(node.b);
    }
  };
  for (let i = 0; i < Math.min(take, cur.length); i++) walk(cur[i]);
  for (const [s, c] of counts) lengths[s] = c;
  return lengths;
}

// A complete prefix code has Kraft sum exactly 1.
function validKraft(lengths) {
  let sum = 0;
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) {
      if (l > 15) return false;
      sum += 1 << (15 - l);
    }
  }
  return sum === 32768;
}

// Bit writer: DEFLATE packs bits LSB-first inside each byte; Huffman codes
// are emitted MSB-first.
class BitWriter {
  constructor() {
    this.bytes = [];
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  writeBits(value, count) {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code, len) {
    for (let i = len - 1; i >= 0; i--) this.writeBits((code >> i) & 1, 1);
  }
  finish() {
    if (this.bitCnt > 0) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return Buffer.from(this.bytes);
  }
  // Exact bit length (before finish()).
  bitLength() {
    return this.bytes.length * 8 + this.bitCnt;
  }
  // Append another writer's bits bit-exactly (no byte alignment).
  // DEFLATE blocks form one continuous bit stream, so blocks must be
  // spliced at the bit level, never byte-aligned individually.
  append(other) {
    for (const b of other.bytes) this.writeBits(b, 8);
    if (other.bitCnt > 0) this.writeBits(other.bitBuf, other.bitCnt);
  }
}

// Cost model for the DP: bit cost of a literal byte, of a match of length L,
// and of a match at distance D. Symbols absent from the current table get
// the maximum cost (15) so the parser never treats them as free.
function costsFromLengths(litLen, distLen) {
  const litCost = new Int32Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] === 0 ? 15 : litLen[i];
  const lenPart = new Int32Array(259);
  for (let L = 3; L <= 258; L++) {
    const sym = LEN_SYM[L];
    lenPart[L] = (litLen[sym] === 0 ? 15 : litLen[sym]) + LEN_EXTBITS[L];
  }
  const distPart = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const sym = DIST_SYM[d];
    distPart[d] = (distLen[sym] === 0 ? 15 : distLen[sym]) + DIST_EXTBITS[d];
  }
  return { litCost, lenPart, distPart };
}

// Optimal parsing (shortest path): at each position choose between a literal
// and the best hash-chain matches, with costs from the current Huffman model.
// The chain walk is adaptive: it stops early once a very good match is found
// (nice length) and shortens once a good match is found (good length), so a
// large chain limit stays affordable. Besides the longest match, the closest
// few chain positions are fully evaluated: a shorter match at a much closer
// distance can be cheaper than the longest far match. Candidates are kept
// non-dominated (no other candidate is both longer and closer). Deterministic:
// bounded by operation counts only (chain limit, lengths tried back).
function optimalParse(data, litCost, lenPart, distPart, chainLimit, lenBack) {
  const n = data.length;
  const INF = 0x3fffffff;
  const dp = new Int32Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = INF;
  dp[0] = 0;
  const prevPos = new Int32Array(n + 1);
  const choiceLen = new Int16Array(n + 1); // 0 = literal
  const choiceDist = new Int32Array(n + 1);
  const HASH_MASK = 32767;
  const head = new Int32Array(32768);
  head.fill(-1);
  const prev = new Int32Array(n);
  prev.fill(-1);
  const NICE_LEN = 96;
  const GOOD_LEN = 24;
  const CLOSE_N = 4;
  const candLen = new Int16Array(8);
  const candDist = new Int32Array(8);
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    const lc = base + litCost[data[i]];
    if (lc < dp[i + 1]) {
      dp[i + 1] = lc;
      prevPos[i + 1] = i;
      choiceLen[i + 1] = 0;
    }
    if (i + 2 < n) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
      const maxLen = Math.min(258, n - i);
      let ncand = 0;
      let bestLen = 0;
      let chain = 0;
      let effLimit = chainLimit;
      let cand = head[h];
      while (cand >= 0 && chain < effLimit) {
        const dist = i - cand;
        if (dist > 32768) break;
        const isClose = chain < CLOSE_N;
        if (isClose || (bestLen < maxLen && (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]))) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len >= 3) {
            let dominated = false;
            for (let k = 0; k < ncand; k++) {
              if (candLen[k] >= len && candDist[k] <= dist) {
                dominated = true;
                break;
              }
            }
            if (!dominated) {
              let w = 0;
              for (let k = 0; k < ncand; k++) {
                if (!(len >= candLen[k] && dist <= candDist[k])) {
                  candLen[w] = candLen[k];
                  candDist[w] = candDist[k];
                  w++;
                }
              }
              ncand = w;
              if (ncand < 8) {
                candLen[ncand] = len;
                candDist[ncand] = dist;
                ncand++;
              } else {
                let wi = 0;
                for (let k = 1; k < ncand; k++) {
                  if (candLen[k] < candLen[wi] || (candLen[k] === candLen[wi] && candDist[k] > candDist[wi])) wi = k;
                }
                if (len > candLen[wi] || (len === candLen[wi] && dist < candDist[wi])) {
                  candLen[wi] = len;
                  candDist[wi] = dist;
                }
              }
            }
            if (len > bestLen) {
              bestLen = len;
              if (bestLen >= NICE_LEN) break;
              if (bestLen >= GOOD_LEN) effLimit = chainLimit >> 2;
            }
          }
        }
        cand = prev[cand];
        chain++;
      }
      prev[i] = head[h];
      head[h] = i;
      for (let k = 0; k < ncand; k++) {
        const L0 = candLen[k];
        const dc = distPart[candDist[k]];
        const lo = Math.max(3, L0 - lenBack + 1);
        for (let L = L0; L >= lo; L--) {
          const c = base + lenPart[L] + dc;
          if (c < dp[i + L]) {
            dp[i + L] = c;
            prevPos[i + L] = i;
            choiceLen[i + L] = L;
            choiceDist[i + L] = candDist[k];
          }
        }
      }
    }
  }
  const syms = [];
  let p = n;
  while (p > 0) {
    const q = prevPos[p];
    const L = choiceLen[p];
    if (L === 0) syms.push(data[q]);
    else syms.push({ len: L, dist: choiceDist[p] });
    p = q;
  }
  syms.reverse();
  return syms;
}

function symbolFrequencies(syms) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const s of syms) {
    if (typeof s === "number") {
      litFreq[s]++;
    } else {
      litFreq[LEN_SYM[s.len]]++;
      distFreq[DIST_SYM[s.dist]]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

function emitSymbols(bw, syms, litCode, litLen, distCode, distLen) {
  for (const s of syms) {
    if (typeof s === "number") {
      bw.writeCode(litCode[s], litLen[s]);
    } else {
      const lc = LEN_SYM[s.len];
      bw.writeCode(litCode[lc], litLen[lc]);
      const le = LEN_EXTBITS[s.len];
      if (le) bw.writeBits(s.len - LEN_BASE[lc - 257], le);
      const dc = DIST_SYM[s.dist];
      bw.writeCode(distCode[dc], distLen[dc]);
      const de = DIST_EXTBITS[s.dist];
      if (de) bw.writeBits(s.dist - DIST_BASE[dc], de);
    }
  }
}

// Run-length encode the code lengths for a dynamic header (symbols 16/17/18).
function rleEncode(lens) {
  const out = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        out.push({ sym: 18, extra: take - 11, extraBits: 7 });
        r -= take;
      }
      if (r >= 3) out.push({ sym: 17, extra: r - 3, extraBits: 3 });
      else for (let k = 0; k < r; k++) out.push({ sym: 0, extra: 0, extraBits: 0 });
    } else {
      out.push({ sym: v, extra: 0, extraBits: 0 });
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        out.push({ sym: 16, extra: take - 3, extraBits: 2 });
        r -= take;
      }
      for (let k = 0; k < r; k++) out.push({ sym: v, extra: 0, extraBits: 0 });
    }
    i += run;
  }
  return out;
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitDynamicBlock(bw, syms, litLen, distLen, isLast) {
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2); // BTYPE 10
  let hlit = 257;
  for (let i = 285; i >= 257; i--) {
    if (litLen[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 30; i >= 1; i--) {
    if (distLen[i - 1] > 0) {
      hdist = i;
      break;
    }
  }
  const lens = [];
  for (let i = 0; i < hlit; i++) lens.push(litLen[i]);
  for (let i = 0; i < hdist; i++) lens.push(distLen[i]);
  const rle = rleEncode(lens);
  const clenFreq = new Uint32Array(19);
  for (const e of rle) clenFreq[e.sym]++;
  // A code-length code needs at least two symbols to be a complete code.
  let nClen = 0;
  for (let i = 0; i < 19; i++) if (clenFreq[i] > 0) nClen++;
  if (nClen < 2) {
    for (let i = 0; i < 19; i++) {
      if (clenFreq[i] === 0) {
        clenFreq[i] = 1;
        break;
      }
    }
  }
  const clenLen = huffmanLengths(clenFreq, 7);
  const clenCode = canonicalCodes(clenLen);
  let hclen = 19;
  while (hclen > 4 && clenLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.writeBits(clenLen[CLEN_ORDER[i]], 3);
  for (const e of rle) {
    bw.writeCode(clenCode[e.sym], clenLen[e.sym]);
    if (e.extraBits) bw.writeBits(e.extra, e.extraBits);
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  emitSymbols(bw, syms, litCode, litLen, distCode, distLen);
  bw.writeCode(litCode[256], litLen[256]);
}

function emitFixedBlock(bw, syms, isLast) {
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(1, 2); // BTYPE 01
  emitSymbols(bw, syms, FIXED_LIT_CODE, FIXED_LIT_LEN, FIXED_DIST_CODE, FIXED_DIST_LEN);
  bw.writeCode(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);
}

// One optimal-parse block: iterate the cost model, emit dynamic and fixed
// Huffman for each parse, keep the smallest (by bit length). Falls back to
// fixed Huffman if the dynamic tables ever fail validation. Returns the
// winning block as a BitWriter (not byte-aligned: the caller splices it
// into the shared stream at the bit level).
function compressBlock(data, isLast) {
  let { litCost, lenPart, distPart } = costsFromLengths(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let bestWriter = null;
  let bestBits = Infinity;
  for (let iter = 0; iter < K.iters; iter++) {
    const syms = optimalParse(data, litCost, lenPart, distPart, K.chain, K.lenBack);
    const { litFreq, distFreq } = symbolFrequencies(syms);
    let nd = 0;
    for (let i = 0; i < 30; i++) if (distFreq[i] > 0) nd++;
    if (nd < 2) {
      for (let i = 0; i < 30; i++) {
        if (distFreq[i] === 0) {
          distFreq[i] = 1;
          break;
        }
      }
    }
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    if (!validKraft(litLen) || !validKraft(distLen)) {
      const bw = new BitWriter();
      emitFixedBlock(bw, syms, isLast);
      if (bw.bitLength() < bestBits) {
        bestBits = bw.bitLength();
        bestWriter = bw;
      }
      break;
    }
    const bwD = new BitWriter();
    emitDynamicBlock(bwD, syms, litLen, distLen, isLast);
    const bwF = new BitWriter();
    emitFixedBlock(bwF, syms, isLast);
    const cand = bwD.bitLength() <= bwF.bitLength() ? bwD : bwF;
    if (cand.bitLength() < bestBits) {
      bestBits = cand.bitLength();
      bestWriter = cand;
    }
    ({ litCost, lenPart, distPart } = costsFromLengths(litLen, distLen));
  }
  return bestWriter;
}

function adler32(buf) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Full zlib stream: header 0x78 0x9c, optimal-parse blocks spliced into
// ONE continuous bit stream, Adler-32.
function compressDeflate(data) {
  const bw = new BitWriter();
  const blockSize = K.block;
  const nBlocks = Math.max(1, Math.ceil(data.length / blockSize));
  for (let b = 0; b < nBlocks; b++) {
    const start = b * blockSize;
    const end = Math.min(data.length, start + blockSize);
    bw.append(compressBlock(data.subarray(start, end), b === nBlocks - 1));
  }
  const deflateBytes = bw.finish();
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(adler32(data), 0);
  return Buffer.concat([Buffer.from([0x78, 0x9c]), deflateBytes, tail]);
}

// ---- Filter mode list from knobs ----
function filterModes() {
  const f = K.filter;
  let modes;
  if (f === "all") {
    modes = ["minsum", "pairs", "brute", 4, 2, 1, 3, 0];
    if (!K.pairs) modes = modes.filter((m) => m !== "pairs");
    if (!K.brute) modes = modes.filter((m) => m !== "brute");
  } else if (f === "minsum") modes = ["minsum"];
  else if (f === "pairs") modes = ["pairs"];
  else if (f === "brute") modes = ["brute"];
  else if (f === "fixed") modes = [4, 2, 1, 3, 0];
  else {
    modes = f
      .split(",")
      .map((s) => s.trim())
      .map((s) => (/^\d$/.test(s) ? parseInt(s, 10) : s));
  }
  return modes;
}

// Chunk overhead of a representation (PLTE + tRNS), counted in screening:
// the screen compares total PNG size, not just the IDAT bytes, or a
// palette rep would win on IDAT alone and lose after its PLTE overhead.
function repOverhead(rep) {
  let o = 0;
  if (rep.palette) o += 12 + rep.palette.length;
  if (rep.trns) o += 12 + rep.trns.length;
  return o;
}

// ---- Encode one image ----
function encodePng(rgba, width, height) {
  const { opaque, grey, colors } = analyze(rgba);
  const reps = [];
  const paletteOrders = K.palette === "both" ? ["count", "luminance"] : [K.palette];
  if (colors) {
    for (const order of paletteOrders) {
      const pal = buildPalette(colors, order);
      reps.push({ colorType: 3, bpp: 1, palette: pal.palette, trns: pal.trns, index: pal.index });
    }
    if (grey && opaque) reps.push({ colorType: 0, bpp: 1 });
  } else if (grey && opaque) {
    reps.push({ colorType: 0, bpp: 1 });
  } else if (grey) {
    reps.push({ colorType: 4, bpp: 2 });
  } else if (opaque) {
    reps.push({ colorType: 2, bpp: 3 });
  } else {
    reps.push({ colorType: 6, bpp: 4 });
  }
  const modes = filterModes();
  // Screen the primary rep over all filter modes with zlib level 6.
  const primary = reps[0];
  const primaryRaw = toRaw(rgba, width, height, primary);
  let bestMode = modes[0];
  let bestFiltered = null;
  let bestRep = primary;
  let bestSize = Infinity;
  for (const mode of modes) {
    const filtered = buildFiltered(primaryRaw, width, height, primary.bpp, mode);
    const comp = deflateSync(filtered, { level: 6 });
    const total = comp.length + repOverhead(primary);
    if (total < bestSize) {
      bestSize = total;
      bestMode = mode;
      bestFiltered = filtered;
      bestRep = primary;
    }
  }
  // Screen alternative reps with the winning mode plus minsum/pairs.
  const altModes = [...new Set([bestMode, "minsum", "pairs"])].filter(
    (m) => m === bestMode || modes.includes(m),
  );
  for (let r = 1; r < reps.length; r++) {
    const rep = reps[r];
    const raw = toRaw(rgba, width, height, rep);
    for (const mode of altModes) {
      const filtered = buildFiltered(raw, width, height, rep.bpp, mode);
      const comp = deflateSync(filtered, { level: 6 });
      const total = comp.length + repOverhead(rep);
      if (total < bestSize) {
        bestSize = total;
        bestMode = mode;
        bestFiltered = filtered;
        bestRep = rep;
      }
    }
  }
  // Compress the winner: optimal-parse vs zlib level 9, keep the smaller.
  let idat;
  if (K.deflate === "optimal") {
    const opt = compressDeflate(bestFiltered);
    const z9 = deflateSync(bestFiltered, { level: 9 });
    idat = opt.length <= z9.length ? opt : z9;
  } else {
    idat = deflateSync(bestFiltered, { level: 9 });
  }
  const png = assemblePng(width, height, bestRep.colorType, bestRep.palette ?? null, bestRep.trns ?? null, idat);
  // Round-trip check: the output must decode to exactly the input pixels.
  const back = decodePng(png);
  if (back.width !== width || back.height !== height || !back.rgba.equals(rgba)) {
    // Fallback: plain RGBA, filter 0, level 9 (always correct by construction).
    const rawRgba = Buffer.from(rgba);
    const filtered = buildFiltered(rawRgba, width, height, 4, 0);
    const comp = deflateSync(filtered, { level: 9 });
    const fallback = assemblePng(width, height, 6, null, null, comp);
    const check = decodePng(fallback);
    if (check.width !== width || check.height !== height || !check.rgba.equals(rgba)) {
      throw new Error("round-trip verification failed even for the RGBA fallback");
    }
    return fallback;
  }
  return png;
}

function main() {
  const ids = readdirSync(INPUT_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const id of ids) {
    const input = readFileSync(join(INPUT_DIR, id, "image.png"));
    const { width, height, rgba } = decodePng(input);
    const png = encodePng(rgba, width, height);
    const outDir = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "image.png"), png);
  }
}

main();
