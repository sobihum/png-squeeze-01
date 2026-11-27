// PNG Squeeze v1 — lossless PNG re-encoder (Node 22, stdlib only).
//
// Reads /input/<id>/image.png (stored PNG, RGBA 1280x720) and writes a smaller
// lossless PNG to /output/<id>/image.png.
//
// Method: own PNG decoder (inflate + unfilter -> RGBA), per-image analysis
// (opaque? grey? distinct colours?), colour-type reduction (palette type 3
// for <=256 colours, grey type 0, grey+alpha type 4, RGB type 2, RGBA type 6),
// per-row minsum filter search plus fixed-filter candidates, screened with
// zlib level 6, winner written with zlib level 9, own chunk writer (CRC32),
// and a round-trip decode check of every output.
//
// Deterministic: no clock, no randomness, no environment input beyond the
// input/output directory paths. Every choice is a pure function of the pixels.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { inflateSync, deflateSync } from "node:zlib";

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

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

// Palette ordered by count (descending), ties by first-seen order.
function buildPalette(counts) {
  const entries = [...counts.entries()];
  const seen = new Map();
  entries.forEach(([k], i) => seen.set(k, i));
  entries.sort((a, b) => b[1] - a[1] || seen.get(a[0]) - seen.get(b[0]));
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

function buildFiltered(raw, width, height, bpp, mode) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  let prev = null;
  let w = 0;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * stride, (y + 1) * stride);
    const type = mode === "minsum" ? chooseMinsum(row, prev, bpp) : mode;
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

// ---- Encode one image ----
function encodePng(rgba, width, height) {
  const { opaque, grey, colors } = analyze(rgba);
  let rep;
  if (colors && !(grey && opaque)) {
    // Palette (<=256 colours). Grey+opaque with <=256 colours goes to type 0
    // instead: same 1 byte/px without the PLTE overhead.
    const pal = buildPalette(colors);
    rep = { colorType: 3, bpp: 1, palette: pal.palette, trns: pal.trns, index: pal.index };
  } else if (grey && opaque) {
    rep = { colorType: 0, bpp: 1 };
  } else if (grey) {
    rep = { colorType: 4, bpp: 2 };
  } else if (opaque) {
    rep = { colorType: 2, bpp: 3 };
  } else {
    rep = { colorType: 6, bpp: 4 };
  }
  const raw = toRaw(rgba, width, height, rep);
  // Screen filter candidates with zlib level 6; winner is re-compressed at 9.
  // minsum (per-row best) plus every fixed filter: Paeth, Up, Sub, Average, None.
  const candidates = [];
  for (const mode of ["minsum", 4, 2, 1, 3, 0]) {
    const filtered = buildFiltered(raw, width, height, rep.bpp, mode);
    const comp = deflateSync(filtered, { level: 6 });
    candidates.push({ filtered, size: comp.length });
  }
  candidates.sort((a, b) => a.size - b.size);
  const best = candidates[0];
  const final = deflateSync(best.filtered, { level: 9 });
  const png = assemblePng(width, height, rep.colorType, rep.palette ?? null, rep.trns ?? null, final);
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
