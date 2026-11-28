// PNG Squeeze v4 — lossless PNG re-encoder (Node 22, stdlib only)
// Fresh implementation. Design: colour-type reduction (palette by-count /
// by-luminance, grey, RGB, RGBA, tRNS-key) + filter search (minsum, pairs,
// per-row brute-force, whole-image uniform, 16-row band) screened with
// zlib-6, top-2 (+ brute) re-ranked with zlib-9, then custom optimal-parse DEFLATE
// (LZ77 hash chains + DP optimal parsing, two cost starts, package-style
// length-limited Huffman, fixed 256 KiB blocks) vs zlib-9, winner = min.
// Deterministic: no clock / env reads except the harness dirs. All search
// budgets are operation counts (chain limits by stream size).
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC32
// ---------------------------------------------------------------------------
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array, start: number, len: number): number {
  let c = 0xffffffff;
  const end = start + len;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// DEFLATE tables (RFC 1951)
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Precomputed symbol lookups: LEN_SYM[3..258], LEN_EX[3..258], DIST_SYM[1..32768], DIST_EX[1..32768]
// NOTE: LEN_SYM holds values up to 285, so it must be Uint16Array (a Uint8Array
// would wrap 285 -> 29 and silently corrupt every long match).
const LEN_SYM = new Uint16Array(259);
const LEN_EX = new Uint8Array(259);
for (let len = 3; len <= 258; len++) {
  for (let s = 0; s < 29; s++) {
    const base = LEN_BASE[s];
    const next = s === 28 ? 259 : LEN_BASE[s + 1];
    if (len >= base && len < next) { LEN_SYM[len] = 257 + s; LEN_EX[len] = LEN_EXTRA[s]; break; }
  }
}
const DIST_SYM = new Uint8Array(32769);
const DIST_EX = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  for (let s = 0; s < 30; s++) {
    const base = DIST_BASE[s];
    const next = s === 29 ? 32769 : DIST_BASE[s + 1];
    if (d >= base && d < next) { DIST_SYM[d] = s; DIST_EX[d] = DIST_EXTRA[s]; break; }
  }
}
const LEN_SYM_EXTRA_BITS = new Uint8Array(286); // extra bits per length symbol 257..285
for (let s = 0; s < 29; s++) LEN_SYM_EXTRA_BITS[257 + s] = LEN_EXTRA[s];
const DIST_SYM_EXTRA_BITS = new Uint8Array(30);
for (let s = 0; s < 30; s++) DIST_SYM_EXTRA_BITS[s] = DIST_EXTRA[s];

// Fixed Huffman lengths
const FIXED_LITLEN = new Float64Array(288);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Float64Array(30).fill(5);

// ---------------------------------------------------------------------------
// Huffman code lengths (heap tree + zlib-style overflow repair) and codes
// ---------------------------------------------------------------------------
interface HuffNode { freq: number; sym: number; left: HuffNode | null; right: HuffNode | null; }

function huffmanLengths(freqs: Uint32Array | number[], maxLen: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  // Collect live symbols; ensure at least two (caller guarantees via ensureTwo).
  const live: number[] = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) live.push(s);
  if (live.length === 0) return lengths;
  if (live.length === 1) { lengths[live[0]] = 1; return lengths; }
  // Build tree with a simple binary heap of nodes.
  const heap: HuffNode[] = [];
  const push = (nd: HuffNode) => {
    heap.push(nd);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].freq <= heap[i].freq) break;
      const tmp = heap[p]; heap[p] = heap[i]; heap[i] = tmp; i = p;
    }
  };
  const pop = (): HuffNode => {
    const top = heap[0];
    const last = heap.pop() as HuffNode;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].freq < heap[m].freq) m = l;
        if (r < heap.length && heap[r].freq < heap[m].freq) m = r;
        if (m === i) break;
        const tmp = heap[m]; heap[m] = heap[i]; heap[i] = tmp; i = m;
      }
    }
    return top;
  };
  for (const s of live) push({ freq: freqs[s], sym: s, left: null, right: null });
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ freq: a.freq + b.freq, sym: -1, left: a, right: b });
  }
  const root = heap[0];
  const walk = (nd: HuffNode, depth: number) => {
    if (nd.sym >= 0) { lengths[nd.sym] = depth; return; }
    if (nd.left) walk(nd.left, depth + 1);
    if (nd.right) walk(nd.right, depth + 1);
  };
  walk(root, 0);
  // Overflow repair (zlib gen_bitlen style): cap at maxLen.
  let overflow = 0;
  const blCount = new Int32Array(maxLen + 1);
  for (const s of live) {
    if (lengths[s] > maxLen) { lengths[s] = maxLen; overflow++; }
    blCount[lengths[s]]++;
  }
  if (overflow > 0) {
    do {
      let bits = maxLen - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxLen]--;
      overflow -= 2;
    } while (overflow > 0);
    // Reassign lengths from blCount: shortest lengths to most frequent symbols.
    const order = live.slice().sort((a, b) => (freqs[b] as number) - (freqs[a] as number) || a - b);
    let idx = 0;
    for (let len = 1; len <= maxLen; len++) {
      for (let k = 0; k < blCount[len]; k++) lengths[order[idx++]] = len;
    }
  }
  return lengths;
}

// Ensure at least two live symbols so the Huffman code is valid.
function ensureTwo(freqs: Uint32Array, fallbackSym: number): void {
  let live = 0;
  for (let i = 0; i < freqs.length; i++) if (freqs[i] > 0) live++;
  if (live < 2) {
    if (freqs[fallbackSym] === 0) freqs[fallbackSym] = 1;
    else { for (let i = 0; i < freqs.length; i++) if (freqs[i] === 0) { freqs[i] = 1; break; } }
  }
}

// Canonical codes from lengths. Codes are stored as the plain canonical
// code value; emit them with BitWriter.codeMSB (MSB first), which is what
// DEFLATE requires for Huffman codes.
function canonicalCodes(lengths: Uint8Array): { codes: Uint32Array; } {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const order: number[] = [];
  for (let s = 0; s < n; s++) if (lengths[s] > 0) order.push(s);
  order.sort((a, b) => lengths[a] - lengths[b] || a - b);
  let code = 0, prevLen = 0;
  for (const s of order) {
    const len = lengths[s];
    code <<= (len - prevLen);
    codes[s] = code;
    code++;
    prevLen = len;
  }
  return { codes };
}

// ---------------------------------------------------------------------------
// Bit writer (DEFLATE: bits packed LSB-first into bytes; Huffman codes
// emitted MSB-first, other fields LSB-first)
// ---------------------------------------------------------------------------
class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  bit(b: number): void {
    this.acc |= (b & 1) << this.nbits;
    this.nbits++;
    if (this.nbits === 8) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  // Write `len` bits of `v`, LSB first (for header fields / extra bits).
  bitsLSB(v: number, len: number): void {
    for (let k = 0; k < len; k++) this.bit((v >> k) & 1);
  }
  // Write a Huffman code (canonical code value `code`, `len` bits), MSB first.
  codeMSB(code: number, len: number): void {
    for (let k = len - 1; k >= 0; k--) this.bit((code >> k) & 1);
  }
  // Byte-align (pad with zero bits) and return total bit count.
  align(): void {
    while (this.nbits !== 0) this.bit(0);
  }
  bitLength(): number { return this.bytes.length * 8 + this.nbits; }
  toBuffer(): Buffer { return Buffer.from(this.bytes); }
}

// ---------------------------------------------------------------------------
// Dynamic-block header: RLE of code lengths, code-length code, exact cost
// ---------------------------------------------------------------------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface RleItem { sym: number; extra: number; extraBits: number; }

function rleEncode(seq: Uint8Array): RleItem[] {
  const items: RleItem[] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    if (v === 0) {
      let run = 0;
      while (i + run < seq.length && seq[i + run] === 0) run++;
      i += run;
      while (run > 0) {
        if (run >= 11) {
          const take = Math.min(run, 138);
          items.push({ sym: 18, extra: take - 11, extraBits: 7 });
          run -= take;
        } else if (run >= 3) {
          const take = Math.min(run, 10);
          items.push({ sym: 17, extra: take - 3, extraBits: 3 });
          run -= take;
        } else {
          items.push({ sym: 0, extra: 0, extraBits: 0 });
          run -= 1;
        }
      }
    } else {
      items.push({ sym: v, extra: 0, extraBits: 0 });
      i++;
      let run = 0;
      while (i + run < seq.length && seq[i + run] === v) run++;
      let rem = run;
      while (rem >= 3) {
        const take = Math.min(rem, 6);
        items.push({ sym: 16, extra: take - 3, extraBits: 2 });
        rem -= take;
      }
      for (let k = 0; k < rem; k++) items.push({ sym: v, extra: 0, extraBits: 0 });
      i += run;
    }
  }
  return items;
}

interface DynHeader {
  hlit: number; hdist: number; hclen: number;
  clLens: Uint8Array; clCodes: Uint32Array;
  items: RleItem[];
  headerBits: number;
}

function buildDynamicHeader(litLens: Uint8Array, distLens: Uint8Array): DynHeader {
  let hlit = 288;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLens.subarray(0, hlit), 0);
  seq.set(distLens.subarray(0, hdist), hlit);
  const items = rleEncode(seq);
  const clFreq = new Uint32Array(19);
  for (const it of items) clFreq[it.sym]++;
  ensureTwo(clFreq, 0);
  const clLens = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let j = 0; j < 19; j++) if (clLens[CL_ORDER[j]] > 0) hclen = j + 1;
  if (hclen < 4) hclen = 4;
  const clCodes = canonicalCodes(clLens).codes;
  let headerBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const it of items) headerBits += clLens[it.sym] + it.extraBits;
  return { hlit, hdist, hclen, clLens, clCodes, items, headerBits };
}

// ---------------------------------------------------------------------------
// Parsed block representation
// ---------------------------------------------------------------------------
interface ParsedBlock {
  opLen: Int32Array;   // 0 = literal, else match length
  opDist: Int32Array;  // match distance (0 for literals)
  opLit: Uint8Array;   // literal byte (for literals)
  count: number;       // number of ops
  litFreq: Uint32Array; // frequencies incl. end-of-block 256
  distFreq: Uint32Array;
}

// Exact bit cost of emitting `blk` as dynamic / fixed / stored (excl. BFINAL
// handling differences are inside). Returns {type, bits}.
function blockBestType(blk: ParsedBlock, litLens: Uint8Array, distLens: Uint8Array, rawLen: number): { type: number; bits: number } {
  // Dynamic cost with these lengths.
  const hdr = buildDynamicHeader(litLens, distLens);
  let dynBits = hdr.headerBits;
  for (let k = 0; k < blk.count; k++) {
    if (blk.opLen[k] === 0) dynBits += litLens[blk.opLit[k]];
    else {
      const L = blk.opLen[k], D = blk.opDist[k];
      dynBits += litLens[LEN_SYM[L]] + LEN_EX[L] + distLens[DIST_SYM[D]] + DIST_EX[D];
    }
  }
  dynBits += litLens[256];
  // Fixed cost.
  let fixBits = 3;
  for (let k = 0; k < blk.count; k++) {
    if (blk.opLen[k] === 0) fixBits += FIXED_LITLEN[blk.opLit[k]];
    else {
      const L = blk.opLen[k], D = blk.opDist[k];
      fixBits += FIXED_LITLEN[LEN_SYM[L]] + LEN_EX[L] + FIXED_DIST[DIST_SYM[D]] + DIST_EX[D];
    }
  }
  fixBits += FIXED_LITLEN[256];
  // Stored cost.
  const chunks = Math.max(1, Math.ceil(rawLen / 65535));
  let storedBits = 3;
  storedBits += (8 - (storedBits % 8)) % 8;
  storedBits += 32 * chunks + 8 * rawLen;
  let type = 2, bits = dynBits;
  if (fixBits < bits) { type = 1; bits = fixBits; }
  if (storedBits < bits) { type = 0; bits = storedBits; }
  return { type, bits };
}

function emitBlock(bw: BitWriter, blk: ParsedBlock, litLens: Uint8Array, distLens: Uint8Array, raw: Uint8Array, rawOff: number, rawLen: number, bfinal: number): void {
  const best = blockBestType(blk, litLens, distLens, rawLen);
  if (best.type === 0) {
    // Stored.
    let off = rawOff, left = rawLen;
    let first = true;
    while (left > 0 || first) {
      const take = Math.min(left, 65535);
      const last = left - take <= 0;
      bw.bitsLSB(bfinal && last ? 1 : 0, 1);
      bw.bitsLSB(0, 2);
      bw.align();
      bw.bytes.push(take & 0xff, (take >> 8) & 0xff, (~take) & 0xff, ((~take) >> 8) & 0xff);
      for (let i = 0; i < take; i++) bw.bytes.push(raw[off + i]);
      off += take; left -= take; first = false;
    }
    return;
  }
  if (best.type === 1) {
    // Fixed Huffman.
    const litCodes = FIXED_LIT_CODES;
    const distCodes = FIXED_DIST_CODES;
    bw.bitsLSB(bfinal, 1);
    bw.bitsLSB(1, 2);
    for (let k = 0; k < blk.count; k++) {
      if (blk.opLen[k] === 0) {
        const b = blk.opLit[k];
        bw.codeMSB(litCodes[b], FIXED_LITLEN[b]);
      } else {
        const L = blk.opLen[k], D = blk.opDist[k];
        const ls = LEN_SYM[L];
        bw.codeMSB(litCodes[ls], FIXED_LITLEN[ls]);
        if (LEN_EX[L] > 0) bw.bitsLSB(L - LEN_BASE[ls - 257], LEN_EX[L]);
        const ds = DIST_SYM[D];
        bw.codeMSB(distCodes[ds], 5);
        if (DIST_EX[D] > 0) bw.bitsLSB(D - DIST_BASE[ds], DIST_EX[D]);
      }
    }
    bw.codeMSB(litCodes[256], FIXED_LITLEN[256]);
    return;
  }
  // Dynamic Huffman.
  const hdr = buildDynamicHeader(litLens, distLens);
  const litCodes = canonicalCodes(litLens).codes;
  const distCodes = canonicalCodes(distLens).codes;
  bw.bitsLSB(bfinal, 1);
  bw.bitsLSB(2, 2);
  bw.bitsLSB(hdr.hlit - 257, 5);
  bw.bitsLSB(hdr.hdist - 1, 5);
  bw.bitsLSB(hdr.hclen - 4, 4);
  for (let j = 0; j < hdr.hclen; j++) bw.bitsLSB(hdr.clLens[CL_ORDER[j]], 3);
  for (const it of hdr.items) {
    bw.codeMSB(hdr.clCodes[it.sym], hdr.clLens[it.sym]);
    if (it.extraBits > 0) bw.bitsLSB(it.extra, it.extraBits);
  }
  for (let k = 0; k < blk.count; k++) {
    if (blk.opLen[k] === 0) {
      const b = blk.opLit[k];
      bw.codeMSB(litCodes[b], litLens[b]);
    } else {
      const L = blk.opLen[k], D = blk.opDist[k];
      const ls = LEN_SYM[L];
      bw.codeMSB(litCodes[ls], litLens[ls]);
      if (LEN_EX[L] > 0) bw.bitsLSB(L - LEN_BASE[ls - 257], LEN_EX[L]);
      const ds = DIST_SYM[D];
      bw.codeMSB(distCodes[ds], distLens[ds]);
      if (DIST_EX[D] > 0) bw.bitsLSB(D - DIST_BASE[ds], DIST_EX[D]);
    }
  }
  bw.codeMSB(litCodes[256], litLens[256]);
}

// Precomputed fixed Huffman codes (canonical, from FIXED_* lengths).
const FIXED_LIT_CODES = canonicalCodes(FIXED_LITLEN as unknown as Uint8Array).codes;
const FIXED_DIST_CODES = canonicalCodes(FIXED_DIST as unknown as Uint8Array).codes;

// ---------------------------------------------------------------------------
// LZ77 hash-chain matching + DP optimal parsing for one block
// ---------------------------------------------------------------------------
const BLOCK_SIZE = 262144;
const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

interface CandSet {
  start: Int32Array; // start index into lens/dists per position (length n+1)
  lens: Uint16Array;
  dists: Uint16Array;
}

// LZ77 hash-chain matching for one block. The chain walk runs ONCE per block;
// the resulting non-dominated (length, distance) candidate lists are reused
// by every DP pass, so pass 2 costs only a DP (no second chain walk).
function findCandidates(data: Uint8Array, off: number, n: number, chain: number): CandSet {
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prevPos = new Int32Array(n).fill(-1);
  const start = new Int32Array(n + 1);
  const lens = new Uint16Array(n * 8);
  const dists = new Uint16Array(n * 8);
  let total = 0;
  const kLen = new Int32Array(8);
  const kDist = new Int32Array(8);
  for (let i = 0; i < n; i++) {
    start[i] = total;
    if (i + 3 > n) continue;
    const h = (((data[off + i] << 10) ^ (data[off + i + 1] << 5) ^ data[off + i + 2]) & HASH_MASK);
    let p = head[h];
    let steps = 0;
    let limit = chain;
    let best = 0;
    let kept = 0;
    const maxLen = Math.min(258, n - i);
    while (p >= 0 && i - p <= 32768 && steps < limit) {
      const dist = i - p;
      if (steps < 4 || best === 0 || data[off + p + best] === data[off + i + best]) {
        let len = 0;
        while (len < maxLen && data[off + p + len] === data[off + i + len]) len++;
        if (len >= 3) {
          // Incremental non-dominated insert (allocation-free).
          let dominated = false;
          for (let k = 0; k < kept; k++) {
            if (kLen[k] >= len && kDist[k] <= dist) { dominated = true; break; }
          }
          if (!dominated) {
            let w = 0;
            for (let k = 0; k < kept; k++) {
              if (len >= kLen[k] && dist <= kDist[k]) continue;
              kLen[w] = kLen[k]; kDist[w] = kDist[k]; w++;
            }
            kept = w;
            if (kept < 8) { kLen[kept] = len; kDist[kept] = dist; kept++; }
            else {
              let si = 0;
              for (let k = 1; k < kept; k++) if (kLen[k] < kLen[si]) si = k;
              if (len > kLen[si]) { kLen[si] = len; kDist[si] = dist; }
            }
          }
          if (len > best) {
            best = len;
            if (best >= 24) limit = chain >> 2;
            if (best >= 96) break;
          }
        }
      }
      p = prevPos[p];
      steps++;
    }
    for (let k = 0; k < kept; k++) { lens[total] = kLen[k]; dists[total] = kDist[k]; total++; }
    prevPos[i] = head[h];
    head[h] = i;
  }
  start[n] = total;
  return { start, lens: lens.subarray(0, total), dists: dists.subarray(0, total) };
}

// DP optimal parsing for one block, using precomputed candidates.
function dpParse(data: Uint8Array, off: number, n: number, cands: CandSet, litCost: Float64Array, distCost: Float64Array): ParsedBlock {
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const prev = new Int32Array(n + 1);
  const mlen = new Uint16Array(n + 1);
  const mdist = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lit = data[off + i];
    const nc = ci + litCost[lit];
    if (nc < cost[i + 1]) { cost[i + 1] = nc; prev[i + 1] = i; mlen[i + 1] = 0; }
    const s0 = cands.start[i], s1 = cands.start[i + 1];
    for (let k = s0; k < s1; k++) {
      const L = cands.lens[k], D = cands.dists[k];
      const j = i + L;
      const ls = LEN_SYM[L];
      const mc = ci + litCost[ls] + LEN_EX[L] + distCost[DIST_SYM[D]] + DIST_EX[D];
      if (mc < cost[j]) { cost[j] = mc; prev[j] = i; mlen[j] = L; mdist[j] = D; }
    }
  }
  // Backtrack into op arrays.
  const opLen = new Int32Array(n);
  const opDist = new Int32Array(n);
  const opLit = new Uint8Array(n);
  const revLen: number[] = [];
  const revDist: number[] = [];
  const revLit: number[] = [];
  let j = n;
  while (j > 0) {
    const L = mlen[j];
    if (L === 0) { revLit.push(data[off + j - 1]); revLen.push(0); revDist.push(0); j -= 1; }
    else { revLit.push(0); revLen.push(L); revDist.push(mdist[j]); j -= L; }
  }
  const count = revLen.length;
  for (let k = 0; k < count; k++) {
    const r = count - 1 - k;
    opLen[k] = revLen[r];
    opDist[k] = revDist[r];
    opLit[k] = revLit[r];
  }
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let k = 0; k < count; k++) {
    if (opLen[k] === 0) litFreq[opLit[k]]++;
    else { litFreq[LEN_SYM[opLen[k]]]++; distFreq[DIST_SYM[opDist[k]]]++; }
  }
  litFreq[256]++;
  return { opLen, opDist, opLit, count, litFreq, distFreq };
}

function chainFor(streamLen: number): number {
  if (streamLen <= 1048576) return 256;
  if (streamLen <= 3145728) return 96;
  return 64;
}

function lengthsFromFreqs(litFreq: Uint32Array, distFreq: Uint32Array): { litLens: Uint8Array; distLens: Uint8Array } {
  const lf = Uint32Array.from(litFreq);
  const df = Uint32Array.from(distFreq);
  ensureTwo(lf, 0);
  ensureTwo(df, 0);
  return { litLens: huffmanLengths(lf, 15), distLens: huffmanLengths(df, 15) };
}

function floatCosts(lens: Uint8Array): Float64Array {
  const c = new Float64Array(lens.length);
  for (let i = 0; i < lens.length; i++) c[i] = lens[i];
  return c;
}

// Custom optimal-parse DEFLATE for the whole stream. Returns the compressed
// bytes (single zlib stream, no wrapper — caller wraps in zlib format).
function deflateOptimal(data: Uint8Array): Buffer {
  const bw = new BitWriter();
  const chain = chainFor(data.length);
  const total = data.length;
  let done = 0;
  while (done < total || total === 0) {
    const n = Math.min(BLOCK_SIZE, total - done);
    const isLast = done + n >= total;
    const cands = findCandidates(data, done, n, chain);
    // Three DP passes: fixed-Huffman costs, then dynamic costs re-estimated
    // from each previous pass's frequencies; keep the best exact bit cost.
    // (Pass 3 is worth ~2k practice in the v2 sweep; the chain walk runs
    // once, so extra passes cost only a DP each.)
    let bestBlk: ParsedBlock | null = null;
    let bestLens: { litLens: Uint8Array; distLens: Uint8Array } | null = null;
    let bestCost = Infinity;
    let litCost: Float64Array = FIXED_LITLEN;
    let distCost: Float64Array = FIXED_DIST;
    for (let pass = 0; pass < 3; pass++) {
      const blk = dpParse(data, done, n, cands, litCost, distCost);
      const lens = lengthsFromFreqs(blk.litFreq, blk.distFreq);
      const cost = blockBestType(blk, lens.litLens, lens.distLens, n).bits;
      if (cost < bestCost) { bestCost = cost; bestBlk = blk; bestLens = lens; }
      litCost = floatCosts(lens.litLens);
      distCost = floatCosts(lens.distLens);
    }
    emitBlock(bw, bestBlk as ParsedBlock, (bestLens as { litLens: Uint8Array; distLens: Uint8Array }).litLens, (bestLens as { litLens: Uint8Array; distLens: Uint8Array }).distLens, data, done, n, isLast ? 1 : 0);
    done += n;
    if (total === 0) break;
  }
  bw.align();
  return bw.toBuffer();
}

// zlib-wrapped optimal-parse output (header 0x78 0x9c + adler32) so the
// result is a standard zlib stream like deflateSync's.
function wrapZlib(rawDeflate: Buffer, data: Uint8Array): Buffer {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  const out = Buffer.alloc(2 + rawDeflate.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  rawDeflate.copy(out, 2);
  out.writeUInt32BE(adler, 2 + rawDeflate.length);
  return out;
}

function deflateZ9(data: Uint8Array): Buffer {
  return deflateSync(data, { level: 9 }) as Buffer;
}

// ---------------------------------------------------------------------------
// PNG decoding (own decoder: chunk parse + inflate + unfilter -> RGBA)
// ---------------------------------------------------------------------------
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function bppOf(colorType: number): number {
  if (colorType === 0) return 1;
  if (colorType === 2) return 3;
  if (colorType === 3) return 1;
  if (colorType === 4) return 2;
  return 4;
}

interface DecodedPng { w: number; h: number; rgba: Uint8Array; }

function decodePng(buf: Buffer): DecodedPng {
  let pos = 8;
  let w = 0, h = 0, bitDepth = 8, colorType = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'PLTE') plte = new Uint8Array(data);
    else if (type === 'tRNS') trns = new Uint8Array(data);
    else if (type === 'IDAT') idatParts.push(Buffer.from(data));
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  const bpp = bppOf(colorType);
  const raw = inflateSync(Buffer.concat(idatParts));
  const rowLen = w * bpp;
  const rgba = new Uint8Array(w * h * 4);
  const prev = new Uint8Array(rowLen);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const row = new Uint8Array(rowLen);
    for (let x = 0; x < rowLen; x++) {
      const v = raw[p + x];
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let r: number;
      if (f === 0) r = v;
      else if (f === 1) r = (v + a) & 0xff;
      else if (f === 2) r = (v + b) & 0xff;
      else if (f === 3) r = (v + ((a + b) >> 1)) & 0xff;
      else r = (v + paeth(a, b, c)) & 0xff;
      row[x] = r;
    }
    prev.set(row);
    // Convert row to RGBA.
    const out = y * w * 4;
    if (colorType === 6) {
      rgba.set(row, out);
    } else if (colorType === 2) {
      for (let x = 0; x < w; x++) {
        const s = x * 3, d = out + x * 4;
        rgba[d] = row[s]; rgba[d + 1] = row[s + 1]; rgba[d + 2] = row[s + 2]; rgba[d + 3] = 255;
        if (trns && trns.length >= 6 && row[s] === trns[1] && row[s + 1] === trns[3] && row[s + 2] === trns[5]) rgba[d + 3] = 0;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < w; x++) {
        const g = row[x], d = out + x * 4;
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
        if (trns && trns.length >= 2 && g === trns[1]) rgba[d + 3] = 0;
      }
    } else if (colorType === 3) {
      for (let x = 0; x < w; x++) {
        const idx = row[x], d = out + x * 4;
        rgba[d] = plte![idx * 3]; rgba[d + 1] = plte![idx * 3 + 1]; rgba[d + 2] = plte![idx * 3 + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < w; x++) {
        const s = x * 2, d = out + x * 4;
        const g = row[s];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = row[s + 1];
      }
    }
    p += rowLen;
  }
  return { w, h, rgba };
}

// ---------------------------------------------------------------------------
// PNG encoding: filters + chunk writer
// ---------------------------------------------------------------------------
function filterRow(raw: Uint8Array, prev: Uint8Array | null, bpp: number, f: number): Uint8Array {
  const n = raw.length;
  const out = new Uint8Array(n);
  const zero = prev === null;
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? raw[x - bpp] : 0;
    const b = zero ? 0 : prev![x];
    const c = (zero || x < bpp) ? 0 : prev![x - bpp];
    let pred = 0;
    if (f === 1) pred = a;
    else if (f === 2) pred = b;
    else if (f === 3) pred = (a + b) >> 1;
    else if (f === 4) pred = paeth(a, b, c);
    out[x] = (raw[x] - pred) & 0xff;
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  const crc = crc32(out, 4, 4 + data.length);
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

interface PngOut { w: number; h: number; colorType: number; plte: Uint8Array | null; trns: Uint8Array | null; idat: Buffer; }

function encodePng(o: PngOut): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(o.w, 0);
  ihdr.writeUInt32BE(o.h, 4);
  ihdr[8] = 8; ihdr[9] = o.colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', new Uint8Array(ihdr))];
  if (o.plte) parts.push(chunk('PLTE', o.plte));
  if (o.trns) parts.push(chunk('tRNS', o.trns));
  parts.push(chunk('IDAT', new Uint8Array(o.idat)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// Analysis + colour-type representations
// ---------------------------------------------------------------------------
interface Rep {
  colorType: number;
  bpp: number;
  data: Uint8Array; // unfiltered scanlines (no filter bytes), rowLen = w*bpp
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  overhead: number; // PLTE/tRNS chunk overhead bytes (12 + payload each)
}

function repOverhead(plte: Uint8Array | null, trns: Uint8Array | null): number {
  return (plte ? 12 + plte.length : 0) + (trns ? 12 + trns.length : 0);
}

function buildReps(w: number, h: number, rgba: Uint8Array): Rep[] {
  const n = w * h;
  let opaque = true;
  let grey = true;
  const hist = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    hist.set(key, (hist.get(key) || 0) + 1);
  }
  const reps: Rep[] = [];
  // RGBA (only when the image has alpha: for an opaque image the RGB rep
  // carries the same information with 3 bytes/px, and the RGBA rep can
  // never win — its stream is 33% larger with no additional information.
  // Dropping it saves a whole full filter search on every opaque image.)
  if (!opaque) {
    reps.push({ colorType: 6, bpp: 4, data: rgba, plte: null, trns: null, overhead: 0 });
  }
  // RGB (opaque, or tRNS-key for a single transparent colour).
  {
    const rgb = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) { rgb[i * 3] = rgba[i * 4]; rgb[i * 3 + 1] = rgba[i * 4 + 1]; rgb[i * 3 + 2] = rgba[i * 4 + 2]; }
    if (opaque) {
      reps.push({ colorType: 2, bpp: 3, data: rgb, plte: null, trns: null, overhead: 0 });
    } else {
      // tRNS-key: exactly one fully-transparent RGB, unused by opaque pixels.
      const transparent = new Map<number, number>();
      const opaqueRgb = new Set<number>();
      for (let i = 0; i < n; i++) {
        const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
        const k = (r << 16) | (g << 8) | b;
        if (a === 0) transparent.set(k, (transparent.get(k) || 0) + 1);
        else opaqueRgb.add(k);
      }
      let partial = false;
      for (let i = 0; i < n; i++) { const a = rgba[i * 4 + 3]; if (a !== 0 && a !== 255) { partial = true; break; } }
      if (!partial && transparent.size === 1) {
        const key = transparent.keys().next().value as number;
        if (!opaqueRgb.has(key)) {
          const trns = new Uint8Array([0, (key >> 16) & 0xff, 0, (key >> 8) & 0xff, 0, key & 0xff]);
          reps.push({ colorType: 2, bpp: 3, data: rgb, plte: null, trns, overhead: repOverhead(null, trns) });
        }
      }
    }
  }
  // Grey (type 0 / type 4 / type 0 + tRNS-key).
  if (grey) {
    const gdata = new Uint8Array(n);
    for (let i = 0; i < n; i++) gdata[i] = rgba[i * 4];
    if (opaque) {
      reps.push({ colorType: 0, bpp: 1, data: gdata, plte: null, trns: null, overhead: 0 });
    } else {
      let partial = false;
      const transparent = new Set<number>();
      const opaqueGrey = new Set<number>();
      for (let i = 0; i < n; i++) {
        const a = rgba[i * 4 + 3], g = rgba[i * 4];
        if (a === 0) transparent.add(g);
        else opaqueGrey.add(g);
        if (a !== 0 && a !== 255) partial = true;
      }
      if (!partial && transparent.size === 1) {
        const v = transparent.values().next().value as number;
        if (!opaqueGrey.has(v)) {
          const trns = new Uint8Array([0, v]);
          reps.push({ colorType: 0, bpp: 1, data: gdata, plte: null, trns, overhead: repOverhead(null, trns) });
        }
      }
      const ga = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) { ga[i * 2] = rgba[i * 4]; ga[i * 2 + 1] = rgba[i * 4 + 3]; }
      reps.push({ colorType: 4, bpp: 2, data: ga, plte: null, trns: null, overhead: 0 });
    }
  }
  // Palette (<=256 distinct RGBA colours), by-count and by-luminance.
  if (hist.size <= 256) {
    const entries = [...hist.entries()];
    const byCount = entries.slice().sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const lum = (k: number) => 0.299 * ((k >>> 24) & 0xff) + 0.587 * ((k >>> 16) & 0xff) + 0.114 * ((k >>> 8) & 0xff);
    const byLum = entries.slice().sort((a, b) => lum(a[0]) - lum(b[0]) || a[0] - b[0]);
    for (const order of [byCount, byLum]) {
      const indexOf = new Map<number, number>();
      const plte = new Uint8Array(order.length * 3);
      const alphas: number[] = [];
      let lastTrans = -1;
      order.forEach(([key], idx) => {
        indexOf.set(key, idx);
        plte[idx * 3] = (key >>> 24) & 0xff;
        plte[idx * 3 + 1] = (key >>> 16) & 0xff;
        plte[idx * 3 + 2] = (key >>> 8) & 0xff;
        const a = key & 0xff;
        alphas.push(a);
        if (a < 255) lastTrans = idx;
      });
      const idx = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
        idx[i] = indexOf.get(key) as number;
      }
      const trns = lastTrans >= 0 ? new Uint8Array(alphas.slice(0, lastTrans + 1)) : null;
      reps.push({ colorType: 3, bpp: 1, data: idx, plte, trns, overhead: repOverhead(plte, trns) });
    }
  }
  return reps;
}

// ---------------------------------------------------------------------------
// Filter search: per-row minsum / pairs / brute + uniform + 16-row band
// ---------------------------------------------------------------------------
interface StreamCand { name: string; bytes: Uint8Array; }

const PAIR_STAMP = new Uint32Array(65536);
let pairGen = 0;

function scorePairs(row: Uint8Array): number {
  pairGen++;
  let distinct = 0;
  let prev = row[0];
  for (let i = 1; i < row.length; i++) {
    const k = (prev << 8) | row[i];
    if (PAIR_STAMP[k] !== pairGen) { PAIR_STAMP[k] = pairGen; distinct++; }
    prev = row[i];
  }
  return distinct;
}

function scoreMinsum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const b = row[i]; s += b < 128 ? b : 256 - b; }
  return s;
}

function buildStreams(rep: Rep, w: number, h: number, onlyMinsum = false): StreamCand[] {
  const bpp = rep.bpp;
  const rowLen = w * bpp;
  const data = rep.data;
  const names = onlyMinsum ? ['minsum'] : ['minsum', 'pairs', 'brute', 'u0', 'u1', 'u2', 'u3', 'u4', 'band16'];
  const chunks: Uint8Array[][] = names.map(() => []);
  const pushRow = (si: number, f: number, row: Uint8Array) => {
    const c = new Uint8Array(rowLen + 1);
    c[0] = f;
    c.set(row, 1);
    chunks[si].push(c);
  };
  // Band-16 strip assembly state.
  let prevStripBytes: Uint8Array | null = null;
  const flushStrip = (strip: Uint8Array[][]) => {
    // strip: per-row array of 5 filtered variants; choose best uniform f.
    let bestLen = Infinity;
    let bestBytes: Uint8Array | null = null;
    for (let f = 0; f < 5; f++) {
      const parts: Uint8Array[] = [];
      let total = 0;
      for (let r = 0; r < strip.length; r++) {
        const c = new Uint8Array(rowLen + 1);
        c[0] = f; c.set(strip[r][f], 1);
        parts.push(c); total += rowLen + 1;
      }
      const joined = new Uint8Array(total);
      let o = 0;
      for (const p of parts) { joined.set(p, o); o += p.length; }
      const comp = deflateSync(joined, { level: 1, dictionary: prevStripBytes || undefined }) as Buffer;
      if (comp.length < bestLen) { bestLen = comp.length; bestBytes = joined; }
    }
    // Append best strip to band16 stream.
    chunks[8].push(bestBytes as Uint8Array);
    prevStripBytes = bestBytes;
  };

  let prevChosenBrute: Uint8Array | null = null;
  let stripBuf: Uint8Array[][] = [];
  for (let y = 0; y < h; y++) {
    const rawRow = data.subarray(y * rowLen, (y + 1) * rowLen);
    const prevRow = y === 0 ? null : data.subarray((y - 1) * rowLen, y * rowLen);
    const variants: Uint8Array[] = [];
    for (let f = 0; f < 5; f++) variants.push(filterRow(rawRow, prevRow, bpp, f));
    // minsum
    let bestF = 0, bestScore = Infinity;
    for (let f = 0; f < 5; f++) { const s = scoreMinsum(variants[f]); if (s < bestScore) { bestScore = s; bestF = f; } }
    pushRow(0, bestF, variants[bestF]);
    if (onlyMinsum) continue;
    // pairs
    bestF = 0; bestScore = Infinity;
    for (let f = 0; f < 5; f++) { const s = scorePairs(variants[f]); if (s < bestScore) { bestScore = s; bestF = f; } }
    pushRow(1, bestF, variants[bestF]);
    // brute (zlib level 4 per row, dict = previous chosen row)
    bestF = 0; bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      const c = new Uint8Array(rowLen + 1);
      c[0] = f; c.set(variants[f], 1);
      const comp = deflateSync(c, { level: 4, dictionary: prevChosenBrute || undefined }) as Buffer;
      if (comp.length < bestScore) { bestScore = comp.length; bestF = f; }
    }
    pushRow(2, bestF, variants[bestF]);
    prevChosenBrute = chunks[2][chunks[2].length - 1];
    // uniform
    for (let f = 0; f < 5; f++) pushRow(3 + f, f, variants[f]);
    // band16 accumulation
    stripBuf.push(variants);
    if (stripBuf.length === 16 || y === h - 1) { flushStrip(stripBuf); stripBuf = []; }
  }
  const out: StreamCand[] = [];
  for (let s = 0; s < names.length; s++) {
    let total = 0;
    for (const c of chunks[s]) total += c.length;
    const joined = new Uint8Array(total);
    let o = 0;
    for (const c of chunks[s]) { joined.set(c, o); o += c.length; }
    out.push({ name: names[s], bytes: joined });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Optimal-parse sample predictor
// ---------------------------------------------------------------------------
// Decide whether a full optimal-parse is worth running on this stream by
// parsing a 64 KiB slice from its middle (2 passes, chain 64) and comparing
// against zlib-9 on the same slice. The full optimal-parse LOSES to zlib-9
// by 6-11% on some streams (rich i002, flat i005, alpha i007) and WINS by
// 0.2-6% on others; the slice comparison separates them cleanly. Skip the
// parse when the slice says it loses by more than 1%: the score is
// protected by the min(z9, opt) winner rule, so a false skip costs at most
// a few hundred bytes while a false run costs seconds.
function optLikelyWins(data: Uint8Array): boolean {
  const sampleLen = 65536;
  if (data.length <= sampleLen) return true;
  const start = Math.floor((data.length - sampleLen) / 2);
  const cands = findCandidates(data, start, sampleLen, 64);
  const blk1 = dpParse(data, start, sampleLen, cands, FIXED_LITLEN, FIXED_DIST);
  const l1 = lengthsFromFreqs(blk1.litFreq, blk1.distFreq);
  const cost1 = blockBestType(blk1, l1.litLens, l1.distLens, sampleLen).bits;
  const blk2 = dpParse(data, start, sampleLen, cands, floatCosts(l1.litLens), floatCosts(l1.distLens));
  const l2 = lengthsFromFreqs(blk2.litFreq, blk2.distFreq);
  const cost2 = blockBestType(blk2, l2.litLens, l2.distLens, sampleLen).bits;
  const optBits = Math.min(cost1, cost2);
  const z9Bits = (deflateSync(data.subarray(start, start + sampleLen), { level: 9 }).length - 6) * 8;
  return optBits <= z9Bits * 1.01;
}

// ---------------------------------------------------------------------------
// Per-image pipeline
// ---------------------------------------------------------------------------
function processImage(w: number, h: number, rgba: Uint8Array): Buffer {
  const reps = buildReps(w, h, rgba);
  // Global top-2 by zlib-9: {stream, rep, z9: Buffer, total}
  let global: { stream: Uint8Array; rep: Rep; z9: Buffer; total: number }[] = [];
  const consider = (stream: Uint8Array, rep: Rep, z9: Buffer) => {
    const total = z9.length + rep.overhead;
    global.push({ stream, rep, z9, total });
    global.sort((a, b) => a.total - b.total);
    if (global.length > 2) global.length = 2;
  };
  // Phase A — cheap rep pre-screen: minsum stream only, ranked by zlib-6.
  // A full filter search + z9 re-rank on every rep wastes seconds on reps
  // that can never win (e.g. the RGBA/RGB reps of a grey image, whose
  // minsum-z6 is 40-60% worse than the grey rep's). Only reps within 15%
  // of the best minsum-z6 get the full search (max 3); reps within 30%
  // contribute their minsum stream as a z9 candidate; the rest are dropped.
  const pre: { rep: Rep; minsum: Uint8Array; z6len: number }[] = [];
  for (const rep of reps) {
    const minsum = buildStreams(rep, w, h, true)[0].bytes;
    const z6 = deflateSync(minsum, { level: 6 }) as Buffer;
    pre.push({ rep, minsum, z6len: z6.length + rep.overhead });
  }
  pre.sort((a, b) => a.z6len - b.z6len);
  const bestPre = pre[0].z6len;
  const fullReps = pre.filter((p) => p.z6len <= bestPre * 1.15).slice(0, 2);
  const candReps = pre.filter((p) => p.z6len > bestPre * 1.15 && p.z6len <= bestPre * 1.30);
  // Phase B — full filter search on the shortlisted reps.
  for (const p of fullReps) {
    const rep = p.rep;
    const streams = buildStreams(rep, w, h);
    // Screen with zlib-6 (+ overhead), keep top 2 (plus the brute stream,
    // which zlib-6 misranks). The 3rd stream by z6 almost never wins at
    // z9, and each z9 call on a hard stream costs hundreds of ms.
    const scored = streams.map((s) => {
      const z6 = deflateSync(s.bytes, { level: 6 }) as Buffer;
      return { s, z6len: z6.length + rep.overhead };
    });
    scored.sort((a, b) => a.z6len - b.z6len);
    const top = scored.slice(0, 2);
    // The per-row brute stream is historically the best on flat/rich images
    // but zlib-6 screening can rank it below the top 3 (uniform0 screens
    // better at level 6 yet loses at level 9). Always re-rank it with z9.
    const bruteEntry = scored.find((x) => x.s.name === 'brute');
    if (bruteEntry && top.indexOf(bruteEntry) === -1) top.push(bruteEntry);
    // Re-rank top 2 (+ brute) with zlib-9.
    for (const t of top) {
      const z9 = deflateSync(t.s.bytes, { level: 9 }) as Buffer;
      consider(t.s.bytes, rep, z9);
    }
  }
  // Phase C — minsum-z9 candidates for the middle reps.
  for (const p of candReps) {
    const z9 = deflateSync(p.minsum, { level: 9 }) as Buffer;
    consider(p.minsum, p.rep, z9);
  }
  // Winner so far: best zlib-9.
  let bestIdat: Buffer = global[0].z9;
  let bestTotal = global[0].total;
  let bestRep = global[0].rep;
  // Optimal-parse on the top stream only (the runner-up stream's optimal
  // parse almost never flips the winner, and a second parse costs ~40% of
  // the deflate budget). Gated by the sample predictor: skip when the
  // optimal-parse is expected to lose to zlib-9.
  if (optLikelyWins(global[0].stream)) {
    const opt = wrapZlib(deflateOptimal(global[0].stream), global[0].stream);
    const total = opt.length + global[0].rep.overhead;
    if (total < bestTotal) { bestTotal = total; bestIdat = opt; bestRep = global[0].rep; }
  }
  const png = encodePng({ w, h, colorType: bestRep.colorType, plte: bestRep.plte, trns: bestRep.trns, idat: bestIdat });
  // Round-trip verification; fallback to zlib-9 RGBA on any mismatch.
  try {
    const dec = decodePng(png);
    let ok = dec.w === w && dec.h === h;
    if (ok) {
      for (let i = 0; i < w * h * 4; i++) if (dec.rgba[i] !== rgba[i]) { ok = false; break; }
    }
    if (!ok) throw new Error('round-trip mismatch');
  } catch {
    const rgbarep = reps[0];
    const streams = buildStreams(rgbarep, w, h);
    // Reuse the minsum stream of the first rep as a safe fallback.
    const z9 = deflateSync(streams[0].bytes, { level: 9 }) as Buffer;
    return encodePng({ w, h, colorType: rgbarep.colorType, plte: rgbarep.plte, trns: rgbarep.trns, idat: z9 });
  }
  return png;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function main(): void {
  const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const ids = readdirSync(inDir).filter((d) => existsSync(join(inDir, d, 'image.png'))).sort();
  for (const id of ids) {
    const buf = readFileSync(join(inDir, id, 'image.png'));
    const { w, h, rgba } = decodePng(buf as Buffer);
    const png = processImage(w, h, rgba);
    const dir = join(outDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'image.png'), png);
  }
}

main();
