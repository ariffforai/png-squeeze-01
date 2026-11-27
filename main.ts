// png-squeeze-01: squeeze 1280x720 RGBA screenshots into the smallest lossless PNGs.
// One program, one run over a set of 8 instances: /input/<id>/image.png -> /output/<id>/image.png.
// Method: decode the stored PNG, reduce the colour type (palette / grey / grey+alpha / RGB / RGBA,
// with a tRNS key when every transparent pixel shares one value), pick per-row PNG filters from
// several strategies and keep the one that really compresses smallest (ranked by zlib), then write
// the winner with our own optimal-parsing DEFLATE encoder (shortest-path parse over LZ77 matches,
// seven cost-model iterations keeping the best parse, dynamic Huffman, block splitting).
// v3 encoder: two matches per position (longest + longest-near, distance <= 256; the near match
// is offered only in the last two iterations, once the cost model has settled on the far-match
// optimum), full length-symbol-bucket landings for long matches, longer hash chains on small
// inputs.
// v4 encoder: adaptive block splitting on top of v3 — each 512 KiB block's fixed token
// stream is re-cut into segments (chunked DP over 128 equal-token-count chunks, each
// segment with its own Huffman trees) when the exact per-segment headers pay for
// themselves (DP header penalty 500 bits, verified exactly before adopting).
// v6 encoder: longer hash chains 1024/512 (was 768/384) recover score, plus a
// deterministic per-stream step cap: once a stream has burned 150M hash-chain
// steps, the rest of it searches only 128 deep. Flat/repetitive streams (grey
// screenshots) walk enormous chains for little gain, and the cap bounds the
// wall on hard drawn sets instead of timing out (v5 hit 41.4s local on one
// fresh set; uncapped 1024/512 hit 47.6s there). The cap never trips on the
// practice set's easy streams and only trims the tail of the hard ones.
// Practice 737,655 (was 732,289) at ~31.5s wall on 1 CPU; beats v5 on all five
// freshly drawn test sets (mean +2,143). Filter selection and colour-type
// reduction untouched.
// Pure Node stdlib, deterministic.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------- CRC32
const CRC_T = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_T[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) { a = (a + data[i]) % 65521; b = (b + a) % 65521; }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode (to RGBA)
function decodePng(bytes) {
  let pos = 8;
  const idat = [];
  let w = 0, h = 0, ct = 6;
  let plte = null, trns = null;
  while (pos + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(pos);
    const type = bytes.toString('ascii', pos + 4, pos + 8);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = w * ch;
  const out = new Uint8Array(w * h * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0;
      const v = row[x];
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = v + a;
      else if (f === 2) r = v + b;
      else if (f === 3) r = v + ((a + b) >> 1);
      else { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); r = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      cur[x] = r & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4, s = x * ch;
      if (ct === 6) { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = cur[s + 3]; }
      else if (ct === 2) {
        out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2];
        out[o + 3] = trns && cur[s] === trns[1] && cur[s + 1] === trns[3] && cur[s + 2] === trns[5] ? 0 : 255;
      }
      else if (ct === 0) {
        out[o] = out[o + 1] = out[o + 2] = cur[s];
        out[o + 3] = trns && cur[s] === trns[1] ? 0 : 255;
      }
      else if (ct === 4) { out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = cur[s + 1]; }
      else if (ct === 3) {
        const idx = cur[s];
        out[o] = plte[idx * 3]; out[o + 1] = plte[idx * 3 + 1]; out[o + 2] = plte[idx * 3 + 2];
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = cur;
  }
  return { rgba: out, w, h };
}

// ---------------------------------------------------------------- PNG filters
function filterRow(type, cur, prev, bpp, out) {
  for (let i = 0; i < cur.length; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = prev ? prev[i] : 0, c = i >= bpp && prev ? prev[i - bpp] : 0;
    let v;
    if (type === 0) v = cur[i];
    else if (type === 1) v = cur[i] - a;
    else if (type === 2) v = cur[i] - b;
    else if (type === 3) v = cur[i] - ((a + b) >> 1);
    else { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = cur[i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
    out[i] = v & 255;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const p = (row[i - 1] << 8) | row[i];
    if (seen[p] !== stamp) { seen[p] = stamp; n++; }
  }
  return n;
}

// ---------------------------------------------------------------- image analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([word, count]) => ({
    word, count, r: word & 255, g: (word >> 8) & 255, b: (word >> 16) & 255, a: (word >>> 24) & 255,
  }));
  return { opaque, grey, colours };
}
// The one fully transparent value the image may key by tRNS instead of an alpha channel.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filter strategies
// Build the filtered data for each named strategy in one pass over the rows: the five trial
// filters are computed once per row and shared by the minsum / pairs / brute choosers.
function filterStrategies(samples, width, height, bpp, strategies) {
  const stride = width * bpp;
  const out = new Map();
  for (const s of strategies) out.set(s, new Uint8Array(height * (stride + 1)));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t]);
    if (out.has('fixed0')) { const r = out.get('fixed0'); r[at] = 0; r.set(trial[0], at + 1); }
    if (out.has('minsum') || out.has('pairs') || out.has('brute')) {
      let msType = 0, msBest = Infinity;
      let prType = 0, prBest = Infinity;
      let brType = 0, brBest = Infinity;
      const before = out.get('brute') ? out.get('brute').subarray(Math.max(0, at - 32768), at) : null;
      for (let t = 0; t < 5; t++) {
        if (out.has('minsum')) { const c = signedSum(trial[t]); if (c < msBest) { msBest = c; msType = t; } }
        if (out.has('pairs')) { const c = pairsCost(trial[t], seen, ++stamp); if (c < prBest) { prBest = c; prType = t; } }
        if (out.has('brute')) {
          const probe = Buffer.concat([Buffer.from([t]), Buffer.from(trial[t])]);
          const c = deflateSync(probe, before && before.length > 0
            ? { level: 4, memLevel: 9, dictionary: Buffer.from(before) }
            : { level: 4, memLevel: 9 }).length;
          if (c < brBest) { brBest = c; brType = t; }
        }
      }
      if (out.has('minsum')) { const r = out.get('minsum'); r[at] = msType; r.set(trial[msType], at + 1); }
      if (out.has('pairs')) { const r = out.get('pairs'); r[at] = prType; r.set(trial[prType], at + 1); }
      if (out.has('brute')) { const r = out.get('brute'); r[at] = brType; r.set(trial[brType], at + 1); }
    }
  }
  return out;
}

// ---------------------------------------------------------------- DEFLATE (optimal parsing)
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint16Array(259), LEN_EXT = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const base = LEN_BASE[s], next = s === 28 ? 259 : LEN_BASE[s + 1];
  for (let l = base; l < next; l++) { LEN_SYM[l] = 257 + s; LEN_EXT[l] = LEN_EXTRA[s]; }
}
const LEN_BUCKET_MAX = new Uint16Array(29);
for (let s = 0; s < 29; s++) LEN_BUCKET_MAX[s] = (s === 28 ? 258 : LEN_BASE[s + 1] - 1);
const DIST_SYM = new Uint16Array(32769), DIST_EXT = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const base = DIST_BASE[s], next = s === 29 ? 32769 : DIST_BASE[s + 1];
  for (let d = base; d < next; d++) { DIST_SYM[d] = s; DIST_EXT[d] = DIST_EXTRA[s]; }
}
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LITLEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LITLEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LITLEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LITLEN[i] = 8;
const FIXED_DIST = new Uint8Array(30).fill(5);
const fixedLitCode = codesFromLengths(FIXED_LITLEN);
const fixedDistCode = codesFromLengths(FIXED_DIST);

class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.bitbuf = 0; this.bitcnt = 0; }
  writeBits(val, len) {
    this.bitbuf |= (val & ((1 << len) - 1)) << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) { this.buf[this.pos++] = this.bitbuf & 255; this.bitbuf >>>= 8; this.bitcnt -= 8; }
  }
  writeCode(code, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | ((code >> i) & 1);
    this.writeBits(v, len);
  }
  flush() { if (this.bitcnt > 0) { this.buf[this.pos++] = this.bitbuf & 255; this.bitbuf = 0; this.bitcnt = 0; } }
}

function codesFromLengths(lengths) {
  const max = Math.max(...lengths, 0);
  const blCount = new Uint16Array(max + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint16Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

// Length-limited Huffman code lengths from frequencies (two-queue Huffman + the classic
// overflow redistribution when a depth exceeds maxLen). Returns lengths that may be invalid
// when the redistribution cannot reach a complete code; callers must check kraftValid.
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const q1 = syms.map((s) => ({ f: freq[s], syms: [s] }));
  const q2 = [];
  const take = () => {
    const a = q1.length ? q1[0] : null, b = q2.length ? q2[0] : null;
    if (a && (!b || a.f <= b.f)) { q1.shift(); return a; }
    q2.shift(); return b;
  };
  while (q1.length + q2.length > 1) {
    const x = take(), y = take();
    q2.push({ f: x.f + y.f, syms: null, left: x, right: y });
  }
  const root = q2.length ? q2[0] : q1[0];
  const assign = (node, depth) => {
    if (node.syms) { for (const s of node.syms) lengths[s] = depth; return; }
    assign(node.left, depth + 1); assign(node.right, depth + 1);
  };
  assign(root, 0);
  let overflow = 0;
  const blCount = new Uint16Array(maxLen + 2);
  for (let i = 0; i < n; i++) {
    if (lengths[i] > maxLen) { overflow++; lengths[i] = maxLen; }
    if (lengths[i] > 0) blCount[lengths[i]]++;
  }
  if (overflow > 0) {
    while (overflow > 0) {
      let m = maxLen - 1;
      while (m > 0 && blCount[m] === 0) m--;
      if (m === 0) break;
      blCount[m]--; blCount[m + 1] += 2; blCount[maxLen]--; overflow -= 2;
    }
    const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let idx = 0;
    for (let l = 1; l <= maxLen; l++) {
      for (let k = 0; k < blCount[l]; k++) lengths[order[idx++]] = l;
    }
  }
  for (const s of syms) if (lengths[s] === 0) lengths[s] = 1;
  return lengths;
}

// Exact Kraft check: sum 2^(maxLen-l) over used symbols must equal 2^maxLen (a complete code).
function kraftValid(lengths, maxLen) {
  let sum = 0;
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    if (l > maxLen) return false;
    sum += 1 << (maxLen - l);
  }
  return sum === 1 << maxLen;
}

// LZ77 matches at every position, via a hash chain: the longest match, plus the
// longest match at a near distance (<= 256) so the parse can prefer a short,
// cheap-distance match over a long, far one. Positions inside a long match reuse
// its continuation (same distance, length shortened by the offset) instead of a
// fresh chain search: the continuation is exact for that candidate, and a fresh
// search at an interior position rarely finds a better match.
function findMatches(data, maxChain, skipMin) {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Uint16Array(n);
  // Second match per position: the longest match at a NEAR distance (<=256).
  // A long match at a far distance has an expensive distance code and can
  // crowd out a shorter near match the parse would prefer; keeping both
  // lets the shortest path choose. Gated in the parse on distance cost.
  const lenN = new Uint16Array(n);
  const distN = new Uint16Array(n);
  const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const MAX_CHAIN = maxChain;
  const SKIP_MIN = skipMin;
  // Adaptive chain cap (v6): a per-stream step budget. Flat/repetitive streams
  // (grey screenshots) walk enormous hash chains for little gain — the best
  // match is almost always among the nearest candidates. Once this stream has
  // burned CAP_STEPS chain steps, the rest of it searches only SHORT_CHAIN deep.
  // Deterministic (a function of the input only), no clock. On the practice set
  // the cap trips only near the tail of the three hardest streams (i004/i006/
  // i007), costing 345 points vs uncapped chains; on hard sets it bounds
  // the wall instead of timing out.
  const CAP_STEPS = 150000000;
  const SHORT_CHAIN = 128;
  let _steps = 0, _maxChainNow = MAX_CHAIN;
  // 32-bit word view for fast match extension (unaligned reads via DataView).
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const matchLen = (a, b, maxLen) => {
    let l = 0;
    const lim = maxLen - 4;
    while (l <= lim && dv.getUint32(a + l, true) === dv.getUint32(b + l, true)) l += 4;
    while (l < maxLen && data[a + l] === data[b + l]) l++;
    return l;
  };
  let skipUntil = -1;
  for (let i = 0; i < n; i++) {
    if (i + 2 >= n) { prev[i] = -1; continue; }
    const h = ((((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 2654435761) >>> 0) >>> (32 - HASH_BITS);
    const cand0 = head[h];
    prev[i] = cand0;
    head[h] = i;
    if (i < skipUntil) continue;
    if (cand0 < 0) continue;
    const maxLen = Math.min(258, n - i);
    let bestLen = 2, bestDist = 0;
    let nearLen = 2, nearDist = 0;
    let cand = cand0, chain = 0;
    const limit = Math.max(0, i - 32768);
    if (_steps > CAP_STEPS) _maxChainNow = SHORT_CHAIN;
    while (cand >= limit && chain++ < _maxChainNow) { _steps++;
      const d = i - cand;
      if (d <= 256 && data[cand + nearLen] === data[i + nearLen]) {
        const l = matchLen(cand, i, maxLen);
        if (l > nearLen) { nearLen = l; nearDist = d; }
      }
      if (data[cand + bestLen] === data[i + bestLen]) {
        const l = matchLen(cand, i, maxLen);
        if (l > bestLen) { bestLen = l; bestDist = i - cand; if (l >= 258) break; }
      }
      cand = prev[cand];
    }
    if (bestLen >= 3) {
      len[i] = bestLen; dist[i] = bestDist;
      if (nearLen >= 3 && nearDist !== bestDist) { lenN[i] = nearLen; distN[i] = nearDist; }
      if (bestLen >= SKIP_MIN) {
        const end = Math.min(n, i + bestLen);
        for (let k = 1; k < bestLen && i + k < end; k++) {
          if (bestLen - k >= 3) {
            len[i + k] = bestLen - k; dist[i + k] = bestDist;
            if (bestDist <= 256) { lenN[i + k] = bestLen - k; distN[i + k] = bestDist; }
          }
        }
        skipUntil = end;
      }
    }
  }
  return { len, dist, lenN, distN };
}

// Shortest-path parse of one block under a cost model (costs in bits). The incoming edge of
// each position is recorded so the token stream can be walked back from the block end.
function parseBlock(data, s, e, lenArr, distArr, lenNArr, distNArr, litCost, lenCost, distCost, work) {
  const m = e - s;
  const costs = work.costs, inLen = work.inLen, inDist = work.inDist;
  costs.fill(Infinity, 0, m + 1);
  costs[0] = 0;
  for (let i = 0; i < m; i++) {
    const base = costs[i];
    if (base === Infinity) continue;
    const pos = s + i;
    const lc = base + litCost[data[pos]];
    if (lc < costs[i + 1]) { costs[i + 1] = lc; inLen[i + 1] = 0; }
    const L = pos < data.length ? lenArr[pos] : 0;
    if (L >= 3) {
      const d = distArr[pos];
      const dc = distCost[DIST_SYM[d]] + DIST_EXT[d];
      // Long matches only: also try the farthest landing in each length-symbol
      // bucket above 64 (66, 82, 98, 114, 130, 162, 194, 226, 257). v1 tried
      // only 64 and L there, missing landings that reach a better match start.
      // At most 9 extra relaxations, only where L > 64.
      if (L > 64) {
        for (let sIdx = LEN_SYM[L] - 257 - 1; sIdx >= 19; sIdx--) {
          const l = LEN_BUCKET_MAX[sIdx];
          const c = base + lenCost[257 + sIdx] + LEN_EXT[l] + dc;
          if (c < costs[i + l]) { costs[i + l] = c; inLen[i + l] = l; inDist[i + l] = d; }
        }
      }
      const maxTry = Math.min(L, 64);
      for (let l = maxTry; l >= 3; l--) {
        const c = base + lenCost[LEN_SYM[l]] + LEN_EXT[l] + dc;
        if (c < costs[i + l]) { costs[i + l] = c; inLen[i + l] = l; inDist[i + l] = d; }
        else break;
      }
      if (L > maxTry) {
        const c = base + lenCost[LEN_SYM[L]] + LEN_EXT[L] + dc;
        if (c < costs[i + L]) { costs[i + L] = c; inLen[i + L] = L; inDist[i + L] = d; }
      }
      // Near match: only worth trying when its distance code is cheaper than
      // the far match's (else the far match dominates it at every length).
      // Enabled only in the last iterations (see deflateOptimal): the cost
      // model first settles on the far-match optimum, then near matches are
      // offered as an improvement under the mature model, and keep-best can
      // still take a pre-near parse if the near route is worse (i006).
      const L2 = lenNArr && pos < data.length ? lenNArr[pos] : 0;
      if (L2 >= 3) {
        const d2 = distNArr[pos];
        const dc2 = distCost[DIST_SYM[d2]] + DIST_EXT[d2];
        if (dc2 < dc && d2 !== d) {
          if (L2 > 64) {
            for (let sIdx = LEN_SYM[L2] - 257 - 1; sIdx >= 19; sIdx--) {
              const l = LEN_BUCKET_MAX[sIdx];
              const c = base + lenCost[257 + sIdx] + LEN_EXT[l] + dc2;
              if (c < costs[i + l]) { costs[i + l] = c; inLen[i + l] = l; inDist[i + l] = d2; }
            }
          }
          const maxTry2 = Math.min(L2, 64);
          for (let l = maxTry2; l >= 3; l--) {
            const c = base + lenCost[LEN_SYM[l]] + LEN_EXT[l] + dc2;
            if (c < costs[i + l]) { costs[i + l] = c; inLen[i + l] = l; inDist[i + l] = d2; }
            else break;
          }
          if (L2 > maxTry2) {
            const c = base + lenCost[LEN_SYM[L2]] + LEN_EXT[L2] + dc2;
            if (c < costs[i + L2]) { costs[i + L2] = c; inLen[i + L2] = L2; inDist[i + L2] = d2; }
          }
        }
      }
    }
  }
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  // Token stream in flat typed arrays (no per-token objects: the old
  // {lit}/{len,dist} objects were millions of allocations per run).
  // tokLen 0 = literal (byte in tokVal), >0 = match length (dist in tokVal).
  const tokLen = new Int16Array(m + 1);
  const tokVal = new Uint16Array(m + 1);
  let i = m, w = m;
  while (i > 0) {
    const l = inLen[i];
    if (l === 0) {
      const lit = data[s + i - 1];
      tokLen[w] = 0; tokVal[w] = lit; litFreq[lit]++;
      i -= 1;
    } else {
      const d = inDist[i];
      tokLen[w] = l; tokVal[w] = d;
      litFreq[LEN_SYM[l]]++; distFreq[DIST_SYM[d]]++;
      i -= l;
    }
    w--;
  }
  litFreq[256]++;
  return { tokLen, tokVal, tokStart: w + 1, tokCount: m - w, litFreq, distFreq };
}

function buildDynamicHeader(ll, dl) {
  let hlit = 288; while (hlit > 257 && ll[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && dl[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(ll[i]);
  for (let i = 0; i < hdist; i++) seq.push(dl[i]);
  const items = [];
  let j = 0;
  while (j < seq.length) {
    const v = seq[j];
    let run = 1;
    while (j + run < seq.length && seq[j + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); items.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) { items.push([17, r - 3, 3]); r = 0; }
      while (r > 0) { items.push([0, 0, 0]); r--; }
    } else {
      items.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); items.push([16, take - 3, 2]); r -= take; }
      while (r > 0) { items.push([v, 0, 0]); r--; }
    }
    j += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of items) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19; while (hclen > 4 && clLen[ORDER[hclen - 1]] === 0) hclen--;
  return { hlit, hdist, hclen, clLen, items, ORDER };
}


// Emit one DEFLATE block for tokens [start, start+count) of a parse, choosing
// fixed vs dynamic Huffman by exact bit count (3-bit header included, BFINAL
// supplied by the caller through isFinal). Returns the bits written.
function emitTokens(bw, parse, start, count, litLen, distLen, isFinal) {
  const litCode = codesFromLengths(litLen);
  const distCode = codesFromLengths(distLen);
  let dynBits = 0, fixBits = 0;
  const kend = start + count;
  for (let k = start; k < kend; k++) {
    const tl = parse.tokLen[k];
    if (tl === 0) { const lit = parse.tokVal[k]; dynBits += litLen[lit]; fixBits += FIXED_LITLEN[lit]; }
    else {
      const d = parse.tokVal[k];
      dynBits += litLen[LEN_SYM[tl]] + LEN_EXT[tl] + distLen[DIST_SYM[d]] + DIST_EXT[d];
      fixBits += FIXED_LITLEN[LEN_SYM[tl]] + LEN_EXT[tl] + FIXED_DIST[DIST_SYM[d]] + DIST_EXT[d];
    }
  }
  dynBits += litLen[256];
  fixBits += FIXED_LITLEN[256];
  const hdr = buildDynamicHeader(litLen, distLen);
  let hdrBits = 14 + hdr.hclen * 3;
  for (const [sym] of hdr.items) hdrBits += hdr.clLen[sym];
  const dynOk = kraftValid(litLen, 15) && kraftValid(distLen, 15) && kraftValid(hdr.clLen, 7);
  const useFixed = !dynOk || fixBits + 3 <= dynBits + hdrBits;
  bw.writeBits(isFinal ? 1 : 0, 1);
  if (useFixed) {
    bw.writeBits(1, 2);
    for (let k = start; k < kend; k++) {
      const tl = parse.tokLen[k];
      if (tl === 0) bw.writeCode(fixedLitCode[parse.tokVal[k]], FIXED_LITLEN[parse.tokVal[k]]);
      else {
        const d = parse.tokVal[k];
        const ls = LEN_SYM[tl];
        bw.writeCode(fixedLitCode[ls], FIXED_LITLEN[ls]);
        if (LEN_EXT[tl]) bw.writeBits(tl - LEN_BASE[ls - 257], LEN_EXT[tl]);
        const ds = DIST_SYM[d];
        bw.writeCode(fixedDistCode[ds], FIXED_DIST[ds]);
        if (DIST_EXT[d]) bw.writeBits(d - DIST_BASE[ds], DIST_EXT[d]);
      }
    }
    bw.writeCode(fixedLitCode[256], FIXED_LITLEN[256]);
    return fixBits + 3;
  }
  bw.writeBits(2, 2);
  bw.writeBits(hdr.hlit - 257, 5);
  bw.writeBits(hdr.hdist - 1, 5);
  bw.writeBits(hdr.hclen - 4, 4);
  for (let k = 0; k < hdr.hclen; k++) bw.writeBits(hdr.clLen[hdr.ORDER[k]], 3);
  const clCode = codesFromLengths(hdr.clLen);
  for (const [sym, extra, ebits] of hdr.items) {
    bw.writeCode(clCode[sym], hdr.clLen[sym]);
    if (ebits) bw.writeBits(extra, ebits);
  }
  for (let k = start; k < kend; k++) {
    const tl = parse.tokLen[k];
    if (tl === 0) bw.writeCode(litCode[parse.tokVal[k]], litLen[parse.tokVal[k]]);
    else {
      const d = parse.tokVal[k];
      const ls = LEN_SYM[tl];
      bw.writeCode(litCode[ls], litLen[ls]);
      if (LEN_EXT[tl]) bw.writeBits(tl - LEN_BASE[ls - 257], LEN_EXT[tl]);
      const ds = DIST_SYM[d];
      bw.writeCode(distCode[ds], distLen[ds]);
      if (DIST_EXT[d]) bw.writeBits(d - DIST_BASE[ds], DIST_EXT[d]);
    }
  }
  bw.writeCode(litCode[256], litLen[256]);
  return dynBits + hdrBits + 3;
}

// Exact bit cost of encoding tokens [start, start+count) as one block with the
// given code lengths (3-bit header included). Used to verify a split decision.
function segmentBits(parse, start, count, litLen, distLen) {
  let dynBits = 0, fixBits = 0;
  const kend = start + count;
  for (let k = start; k < kend; k++) {
    const tl = parse.tokLen[k];
    if (tl === 0) { const lit = parse.tokVal[k]; dynBits += litLen[lit]; fixBits += FIXED_LITLEN[lit]; }
    else {
      const d = parse.tokVal[k];
      dynBits += litLen[LEN_SYM[tl]] + LEN_EXT[tl] + distLen[DIST_SYM[d]] + DIST_EXT[d];
      fixBits += FIXED_LITLEN[LEN_SYM[tl]] + LEN_EXT[tl] + FIXED_DIST[DIST_SYM[d]] + DIST_EXT[d];
    }
  }
  dynBits += litLen[256];
  fixBits += FIXED_LITLEN[256];
  const hdr = buildDynamicHeader(litLen, distLen);
  let hdrBits = 14 + hdr.hclen * 3;
  for (const [sym] of hdr.items) hdrBits += hdr.clLen[sym];
  const dynOk = kraftValid(litLen, 15) && kraftValid(distLen, 15) && kraftValid(hdr.clLen, 7);
  return 3 + (dynOk ? Math.min(fixBits, dynBits + hdrBits) : fixBits);
}

// Frequencies of tokens [start, start+count): litFreq[288], distFreq[30].
function tokenFreqs(parse, start, count) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  const kend = start + count;
  for (let k = start; k < kend; k++) {
    const tl = parse.tokLen[k];
    if (tl === 0) litFreq[parse.tokVal[k]]++;
    else { litFreq[LEN_SYM[tl]]++; distFreq[DIST_SYM[parse.tokVal[k]]]++; }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// Adaptive block splitting (zopfli direction): the parse is fixed, but a 512 KiB
// block's token stream is re-cut into segments, each with its own Huffman trees,
// when the local statistics pay for the extra headers. Chunked DP over K
// equal-token-count chunks: segment cost from prefix-sum frequencies, dynamic
// header charged at a constant HDR_PENALTY for ranking; the chosen cut is then
// verified with exact per-segment headers and adopted only if it beats the
// unsplit block exactly. Returns null (no split) or an array of token ranges.
function splitBlock(parse, litLen, distLen) {
  const tokCount = parse.tokCount;
  if (tokCount < 8192) return null;
  const K = 64; // v5: was 128 — DP cost is O(K^2); 64 keeps ~all of the split gain at ~1/4 the DP time
  const chunkSize = Math.ceil(tokCount / K);
  const Kc = Math.ceil(tokCount / chunkSize);
  const start0 = parse.tokStart;
  // Per-chunk frequencies, then prefix sums.
  const prefLit = new Uint32Array((Kc + 1) * 288);
  const prefDist = new Uint32Array((Kc + 1) * 30);
  for (let c = 0; c < Kc; c++) {
    const cs = start0 + c * chunkSize;
    const cc = Math.min(chunkSize, tokCount - c * chunkSize);
    prefLit.set(prefLit.subarray(c * 288, (c + 1) * 288), (c + 1) * 288);
    prefDist.set(prefDist.subarray(c * 30, (c + 1) * 30), (c + 1) * 30);
    for (let k = cs; k < cs + cc; k++) {
      const tl = parse.tokLen[k];
      if (tl === 0) prefLit[(c + 1) * 288 + parse.tokVal[k]]++;
      else {
        prefLit[(c + 1) * 288 + LEN_SYM[tl]]++;
        prefDist[(c + 1) * 30 + DIST_SYM[parse.tokVal[k]]]++;
      }
    }
  }
  const HDR_PENALTY = 500;
  const litF = new Uint32Array(288), distF = new Uint32Array(30);
  const approxSegCost = (i, j) => {
    for (let s = 0; s < 288; s++) litF[s] = prefLit[j * 288 + s] - prefLit[i * 288 + s];
    for (let s = 0; s < 30; s++) distF[s] = prefDist[j * 30 + s] - prefDist[i * 30 + s];
    litF[256]++;
    const ll = huffmanLengths(litF, 15);
    const dl = huffmanLengths(distF, 15);
    let dyn = 0, fix = 0;
    for (let s = 0; s < 288; s++) { dyn += litF[s] * ll[s]; fix += litF[s] * FIXED_LITLEN[s]; }
    for (let s = 0; s < 30; s++) { dyn += distF[s] * dl[s]; fix += distF[s] * FIXED_DIST[s]; }
    const dynOk = kraftValid(ll, 15) && kraftValid(dl, 15);
    return 3 + (dynOk ? Math.min(fix, dyn + HDR_PENALTY) : fix);
  };
  const dp = new Float64Array(Kc + 1).fill(Infinity);
  const par = new Int16Array(Kc + 1).fill(-1);
  dp[0] = 0;
  for (let j = 1; j <= Kc; j++) {
    for (let i = 0; i < j; i++) {
      const c = dp[i] + approxSegCost(i, j);
      if (c < dp[j]) { dp[j] = c; par[j] = i; }
    }
  }
  if (par[Kc] === 0) return null; // unsplit wins the DP outright
  // Reconstruct chunk cuts.
  const cuts = [];
  for (let j = Kc; j > 0;) { const i = par[j]; cuts.push([i, j]); j = i; }
  cuts.reverse();
  // Exact verification: per-segment lengths + exact headers vs the unsplit block.
  let splitBits = 0;
  const segs = [];
  for (const [i, j] of cuts) {
    const s = start0 + i * chunkSize;
    const cnt = Math.min(j * chunkSize, tokCount) - i * chunkSize;
    const { litFreq, distFreq } = tokenFreqs(parse, s, cnt);
    const ll = huffmanLengths(litFreq, 15);
    const dl = huffmanLengths(distFreq, 15);
    splitBits += segmentBits(parse, s, cnt, ll, dl);
    segs.push({ start: s, count: cnt, litLen: ll, distLen: dl });
  }
  const unsplitBits = segmentBits(parse, start0, tokCount, litLen, distLen);
  if (splitBits >= unsplitBits) return null;
  return segs;
}

// Optimal-parsing DEFLATE: raw deflate stream (no zlib wrapper) for `data`.
function deflateOptimal(data) {
  const n = data.length;
  const BLOCK = 1 << 19; // 512 KiB blocks
  const ITERATIONS = 7;
  // Longer chains on small inputs only: palette/grey streams are ~0.9 MB and
  // their findMatches is cheap, while the big RGB/RGBA streams dominate the
  // wall. (Chain 2048 everywhere cost +15s for +2,434; most of the gain is
  // on the small streams.)
  const CHAIN = data.length < 1500000 ? 1024 : 512; // v6: longer chains (was 768/384) — worth ~+5k practice points; the per-stream step cap in findMatches bounds the wall on hard sets
  const SKIP_MIN = 128; // only very long matches skip the interior search
  const { len, dist, lenN, distN } = findMatches(data, CHAIN, SKIP_MIN);
  const bw = new BitWriter(n + 65536);
  for (let s = 0; s < n; s += BLOCK) {
    const e = Math.min(n, s + BLOCK);
    const isFinal = e === n;
    const work = {
      costs: new Float64Array(e - s + 1),
      inLen: new Int16Array(e - s + 1),
      inDist: new Uint16Array(e - s + 1),
    };
    let litCost = FIXED_LITLEN, lenCost = FIXED_LITLEN, distCost = FIXED_DIST;
    let litLen = FIXED_LITLEN, distLen = FIXED_DIST;
    let parse = null;
    // Keep the best parse seen across iterations, scored by its own actual
    // encoded bit length: the cost model oscillates, so the last iteration
    // is not always the smallest (e.g. i002 regressed from iter 3 to 10).
    let bestParse = null, bestLitLen = null, bestDistLen = null, bestBits = Infinity;
    for (let it = 0; it < ITERATIONS; it++) {
      // Near matches off for the early iterations, on for the last two.
      const useNear = it >= ITERATIONS - 2;
      parse = parseBlock(data, s, e, len, dist, useNear ? lenN : null, useNear ? distN : null, litCost, lenCost, distCost, work);
      litLen = huffmanLengths(parse.litFreq, 15);
      distLen = huffmanLengths(parse.distFreq, 15);
      let dynBits = 0, fixBits = 0;
      for (let k = parse.tokStart, kend = parse.tokStart + parse.tokCount; k < kend; k++) {
        const tl = parse.tokLen[k];
        if (tl === 0) { const lit = parse.tokVal[k]; dynBits += litLen[lit]; fixBits += FIXED_LITLEN[lit]; }
        else {
          const d = parse.tokVal[k];
          dynBits += litLen[LEN_SYM[tl]] + LEN_EXT[tl] + distLen[DIST_SYM[d]] + DIST_EXT[d];
          fixBits += FIXED_LITLEN[LEN_SYM[tl]] + LEN_EXT[tl] + FIXED_DIST[DIST_SYM[d]] + DIST_EXT[d];
        }
      }
      dynBits += litLen[256];
      fixBits += FIXED_LITLEN[256];
      const hdrIt = buildDynamicHeader(litLen, distLen);
      let hdrBitsIt = 14 + hdrIt.hclen * 3;
      for (const [sym] of hdrIt.items) hdrBitsIt += hdrIt.clLen[sym];
      const dynOkIt = kraftValid(litLen, 15) && kraftValid(distLen, 15) && kraftValid(hdrIt.clLen, 7);
      const bitsIt = dynOkIt ? Math.min(fixBits, dynBits + hdrBitsIt) : fixBits;
      if (bitsIt < bestBits) { bestBits = bitsIt; bestParse = parse; bestLitLen = litLen; bestDistLen = distLen; }
      litCost = new Uint8Array(288);
      for (let k = 0; k < 288; k++) litCost[k] = litLen[k] === 0 ? 15 : litLen[k];
      lenCost = litCost;
      distCost = new Uint8Array(30);
      for (let k = 0; k < 30; k++) distCost[k] = distLen[k] === 0 ? 15 : distLen[k];
    }
    parse = bestParse; litLen = bestLitLen; distLen = bestDistLen;
    const segs = splitBlock(parse, litLen, distLen);
    if (segs) {
      for (let si = 0; si < segs.length; si++) {
        emitTokens(bw, parse, segs[si].start, segs[si].count, segs[si].litLen, segs[si].distLen, isFinal && si === segs.length - 1);
      }
    } else {
      emitTokens(bw, parse, parse.tokStart, parse.tokCount, litLen, distLen, isFinal);
    }
  }
  bw.flush();
  return bw.buf.subarray(0, bw.pos);
}

// ---------------------------------------------------------------- PNG encode
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])), 8 + data.length);
  return out;
}
function pngOf(width, height, ct, plte, trns, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = ct; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}
function zlibWrap(rawDeflate, rawData) {
  const out = Buffer.alloc(2 + rawDeflate.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  Buffer.from(rawDeflate).copy(out, 2);
  out.writeUInt32BE(adler32(rawData), 2 + rawDeflate.length);
  return out;
}

// ---------------------------------------------------------------- one image
function compressImage(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        ct: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        strategies: order === 'count' ? ['fixed0'] : ['fixed0', 'minsum'],
      });
    }
    if (!grey) return pickBest(forms, rgba);
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    strategies: ['fixed0', 'minsum', 'pairs', 'brute'],
  });
  return pickBest(forms, rgba);
}

// Rank every form x strategy by a real zlib run and keep the smallest; then write the
// winner with the optimal-parsing encoder. Validation gate: the written PNG is decoded
// again and compared pixel for pixel; on any mismatch the same filtered data is written
// with zlib level 9 instead, so a defect in the custom encoder can never cost an instance.
function pickBest(forms, rgba) {
  let best = null;
  for (const form of forms) {
    const chunkBytes = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    const filtered = filterStrategies(form.samples, W, H, form.bpp, form.strategies);
    for (const [name, data] of filtered) {
      const z = deflateSync(data, { level: 6, memLevel: 9 });
      const bytes = z.length + chunkBytes + 45; // signature + IHDR + IDAT header + IEND
      if (best === null || bytes < best.bytes) best = { bytes, form, data, strategy: name };
    }
  }
  const raw = deflateOptimal(best.data);
  let png = pngOf(W, H, best.form.ct, best.form.plte, best.form.trns, zlibWrap(raw, best.data));
  const check = decodePng(png);
  let exact = check.rgba.length === rgba.length;
  if (exact) {
    for (let i = 0; i < rgba.length; i++) {
      if (check.rgba[i] !== rgba[i]) { exact = false; break; }
    }
  }
  if (!exact) {
    // Fall back to the proven zlib stream for the same filtered data.
    const z = deflateSync(best.data, { level: 9, memLevel: 9 });
    png = pngOf(W, H, best.form.ct, best.form.plte, best.form.trns, z);
  }
  return { png, bytes: png.length, ct: best.form.ct, strategy: best.strategy, verified: exact };
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba } = decodePng(readFileSync(join(I, id, 'image.png')));
  const { png, bytes, ct, strategy, verified } = compressImage(rgba);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
  console.error(`${id}: ${bytes} bytes (colour type ${ct}, filter ${strategy}, verified=${verified})`);
}
