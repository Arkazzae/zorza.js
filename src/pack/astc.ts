// ASTC block compression (LDR profile) for the GPU-native texture variants of a pack, the format every WebGPU phone
// samples. Offline, in the packer, from a PNG's pixels, as src/pack/bc.ts makes BC7 and BC5.
//
// Every block is 16 bytes for its footprint (4 × 4 up to 12 × 12 texels), rows of blocks top to bottom. A level
// smaller than a block, or the right and bottom edge of one whose size is not a multiple of the footprint, fills the
// missing texels by repeating the texels the block does hold, so that each counts alike in the fit; the device reads
// only the texels inside the level.
//
// A block holds a grid of weights (as large as the block or smaller, infilled bilinearly), one or two weight planes,
// one to four partitions of the texels (the partition hash's patterns) each with its own pair of endpoint colours, and
// those endpoints in one of the colour endpoint modes, one for all partitions or one each. The encoder, per block:
//   - a block of one colour becomes a void-extent block, exact;
//   - otherwise it fits, for each endpoint format the block's content allows, a line through the texels of each
//     partition (principal axis of the channels the format stores, weighted by the error each channel counts; a line
//     through the origin for the scale forms), and on a second weight plane the channel that leaves the others nearest
//     a line, on its own. Formats: luminance (modes 0 and 1) and luminance + alpha (4, 5) for grey texels; RGB (8
//     direct, 9 base + offset, 6 base + scale) and RGBA (12, 13, 10) for colour; for a normal map (channels 'rg'), RGB
//     with blue held at 0 (8, 9). Each line runs from its darker end to its brighter one, which the direct modes' sum
//     rule and the base + offset modes' sign rule need;
//   - partitions: the texels are clustered (k-means into two to four groups, in the format's channels and for a cut-out
//     also in colour alone), the patterns nearest each clustering are compared by their lines' residual, and the best
//     become candidates, one format throughout or the cheapest format that fits for each partition; more partitions
//     are tried while the model below still expects a visible error and the last count lowered it;
//   - every legal block mode (weight grid, weight range, one or two planes) is ranked by a model of its error: the
//     lines' residual; the loss of carrying the ideal weights on a smaller grid (weighted least squares along rows and
//     columns: a texel counts as much as its partition's line is long, so a flat partition leaves the grid to the
//     others); what the ideal weights lose rounded to the range; and the step of the colour range its free bits give;
//   - the best four are encoded in full: weights fitted to the grid and quantised; endpoints refitted by least squares
//     to the weights the device will interpolate with; endpoints quantised in each of the format's modes; each
//     texel's weight chosen again against the decoded endpoints; twice. When the best of them has a smaller grid it is
//     encoded once more with each stored weight moved a step while that lowers its texels' error. Every candidate is
//     scored with the exact decoded texels (the primitives of src/pack/astc-decode.ts) and the best is kept.
// The error is the squared difference in 8-bit units: the decoded bytes of an sRGB texture against its bytes (it is
// matched in its own encoding, as the device interpolates it), the UNORM16 value / 257 of a linear one. Alpha counts
// ALPHA_WEIGHT times a colour channel. An opaque block uses a mode without alpha, so it decodes to 255 exactly; a block
// whose alpha is one other value keeps it exactly or the candidate is refused. A normal map (channels 'rg') stores X in
// R and Y in G, B is 0 and A is 255 (the shader reads .rg and rebuilds Z, as for BC5) and only R and G count.
//
// The output is deterministic: integer arithmetic and IEEE double + − × ÷ and square root only, candidates in a fixed
// order, ties to the first.
//
// Reference: Khronos Data Format Specification 1.4, chapter "ASTC Compressed Texture Image Formats".

import { fail } from '../core/assert.ts';
import {
  astcBlockMode, astcEndpoints, astcInfill, astcLevelBlocks, astcPartition, COLOUR_LEVELS, colourUnquant, iseBits, iseRange,
  QUINT_TABLE, TRIT_TABLE, weightUnquant,
} from './astc-decode.ts';

export interface AstcOptions {
  /** The footprint, [width, height] in texels: one of the 14 2D footprints, 4 × 4 by default. */
  readonly block?: readonly [number, number];
  /** An sRGB texture (an _SRGB_BLOCK format): its bytes are matched as the device interpolates them. */
  readonly srgb?: boolean;
  /** 'rgba' for colour and data (the default); 'rg' for a normal map: X in R, Y in G, B 0 and A 255. */
  readonly channels?: 'rgba' | 'rg';
}

/** How much an alpha error counts against a colour error of the same size. */
const ALPHA_WEIGHT = 2;
/** Candidates encoded in full per block, best first by the model. */
const FULL_CANDIDATES = 4;
/** Partition counts tried with a second weight plane. */
const MAX_DUAL_PARTITIONS = 2;

// ---------------------------------------------------------------------------
// Ranges

/** A weight or colour range: the unquantised value of each stored value, and the stored values around each target. */
interface Range {
  readonly levels: number;
  readonly unq: Uint8Array;
  /** For each target 0..max: the stored value whose unquantised value is the largest at or below it. */
  readonly below: Uint8Array;
  /** … and the smallest at or above it. */
  readonly above: Uint8Array;
  /** Stored values in order of their unquantised values, and each stored value's place in that order. */
  readonly sorted: Uint8Array;
  readonly rank: Uint8Array;
  /** For each whole target 0..max, the nearest stored value. */
  readonly nearestInt: Uint8Array;
  /** Weights only: for w = k / 1024 (k = 0..1024), the squared distance to the nearest value, in units of the full range. */
  readonly round2: Float64Array;
}

function makeRange(levels: number, unq: Uint8Array, max: number): Range {
  const sorted = Uint8Array.from(Array.from(unq.keys()).sort((a, b) => unq[a] - unq[b] || a - b));
  const rank = new Uint8Array(levels);
  sorted.forEach((v, k) => { rank[v] = k; });
  const below = new Uint8Array(max + 1), above = new Uint8Array(max + 1);
  let k = 0;
  for (let x = 0; x <= max; x++) {
    while (k + 1 < levels && unq[sorted[k + 1]] <= x) k++;
    below[x] = sorted[k];
    above[x] = unq[sorted[k]] >= x ? sorted[k] : sorted[Math.min(k + 1, levels - 1)];
  }
  const nearestInt = new Uint8Array(max + 1);
  for (let x = 0; x <= max; x++) nearestInt[x] = x - unq[below[x]] <= unq[above[x]] - x ? below[x] : above[x];
  const round2 = new Float64Array(max === 64 ? 1025 : 0);
  for (let k = 0; k < round2.length; k++) {
    const w = (k * 64) / 1024, x = Math.floor(w), lo = unq[below[x]], hi = unq[above[Math.min(64, x + 1)]];
    const d = Math.min(w - lo, hi - w) / 64;
    round2[k] = d * d;
  }
  return { levels, unq, below, above, sorted, rank, nearestInt, round2 };
}

const weightRanges = new Map<number, Range>(), colourRanges = new Map<number, Range>();

function weightRange(levels: number): Range {
  let r = weightRanges.get(levels);
  if (!r) { r = makeRange(levels, weightUnquant(levels), 64); weightRanges.set(levels, r); }
  return r;
}

function colourRange(levels: number): Range {
  let r = colourRanges.get(levels);
  if (!r) { r = makeRange(levels, colourUnquant(levels), 255); colourRanges.set(levels, r); }
  return r;
}

/** The stored value of a range nearest to x (ties to the lower). */
function nearest(r: Range, x: number): number {
  const max = r.below.length - 1, xi = x <= 0 ? 0 : x >= max ? max : Math.floor(x);
  const lo = r.below[xi], hi = r.above[Math.min(max, xi + 1)];
  return x - r.unq[lo] <= r.unq[hi] - x ? lo : hi;
}

// ---------------------------------------------------------------------------
// Integer sequence encoding

/** For each combination of 5 trits (t0 + 3 t1 + … + 81 t4) and of 3 quints, the smallest packed value. */
const TRIT_CODE = new Uint8Array(243), QUINT_CODE = new Uint8Array(125);
for (let T = 255; T >= 0; T--) {
  let k = 0;
  for (let i = 4; i >= 0; i--) k = k * 3 + TRIT_TABLE[T * 5 + i];
  TRIT_CODE[k] = T;
}
for (let Q = 127; Q >= 0; Q--) QUINT_CODE[QUINT_TABLE[Q * 3] + 5 * QUINT_TABLE[Q * 3 + 1] + 25 * QUINT_TABLE[Q * 3 + 2]] = Q;

const stream = new Uint8Array(128);

/** `count` values of a range into `stream` from bit 0; returns the bit count. */
function iseWrite(values: ArrayLike<number>, count: number, levels: number): number {
  const { bits: n, trits, quints } = iseRange(levels), total = iseBits(count, levels);
  let at = 0;
  const put = (v: number, k: number): void => {
    for (let i = 0; i < k; i++, at++) if (at < total) stream[at] = (v >> i) & 1;
  };
  if (!trits && !quints) {
    for (let i = 0; i < count; i++) put(values[i], n);
    return total;
  }
  const group = trits ? 5 : 3, packed = trits ? TRIT_PACK : QUINT_PACK, mask = (1 << n) - 1;
  for (let g = 0; g < count; g += group) {
    let k = 0, scale = 1;
    for (let i = 0; i < group; i++) { k += (g + i < count ? values[g + i] >> n : 0) * scale; scale *= trits ? 3 : 5; }
    const code = trits ? TRIT_CODE[k] : QUINT_CODE[k];
    let shift = 0;
    for (let i = 0; i < group; i++) {
      put(g + i < count ? values[g + i] & mask : 0, n);
      put(code >> shift, packed[i]);
      shift += packed[i];
    }
  }
  return total;
}
/** Bits of the packed trit or quint value that follow each value's own bits. */
const TRIT_PACK = [2, 2, 1, 2, 1], QUINT_PACK = [3, 2, 2];

// ---------------------------------------------------------------------------
// Footprints: legal block modes, weight grids

/**
 * One axis of a weight grid: g weights across a block side of b texels. Along an axis the infill blends the two grid
 * weights either side of each texel, by the specification's fixed-point positions.
 */
interface Axis {
  readonly b: number;
  readonly g: number;
  /** Per texel position s: the grid weight before it (j) and the share of the one after (frac, 0 to 15/16). */
  readonly j: Uint8Array;
  readonly frac: Float64Array;
  /**
   * I − Π (b × b, row-major), Π the orthogonal projector onto what g weights can carry along the axis: a line of
   * weights w loses at least wᵀ (I − Π) w on it (the least-squares loss, before clamping to 0..1).
   */
  readonly residual: Float64Array;
}

function makeAxis(b: number, g: number): Axis {
  const d = Math.floor((1024 + (b >> 1)) / (b - 1)), j = new Uint8Array(b), frac = new Float64Array(b);
  for (let s = 0; s < b; s++) {
    const pos = (d * s * (g - 1) + 32) >> 6;
    j[s] = pos >> 4;
    frac[s] = (pos & 15) / 16;
  }
  // The interpolation matrix M (b × g), an orthonormal basis of its columns (modified Gram-Schmidt), and I − QQᵀ.
  const m = new Float64Array(b * g), q = new Float64Array(b * g), v = new Float64Array(b), residual = new Float64Array(b * b);
  for (let s = 0; s < b; s++) { m[s * g + j[s]] += 1 - frac[s]; if (frac[s] > 0) m[s * g + j[s] + 1] += frac[s]; }
  let rank = 0;
  for (let k = 0; k < g; k++) {
    for (let s = 0; s < b; s++) v[s] = m[s * g + k];
    for (let r = 0; r < rank; r++) {
      let dot = 0;
      for (let s = 0; s < b; s++) dot += v[s] * q[s * g + r];
      for (let s = 0; s < b; s++) v[s] -= dot * q[s * g + r];
    }
    let norm = 0;
    for (let s = 0; s < b; s++) norm += v[s] * v[s];
    norm = Math.sqrt(norm);
    if (norm < 1e-9) continue;
    for (let s = 0; s < b; s++) q[s * g + rank] = v[s] / norm;
    rank++;
  }
  for (let s = 0; s < b; s++) {
    for (let t = 0; t < b; t++) {
      let pi = 0;
      for (let r = 0; r < rank; r++) pi += q[s * g + r] * q[t * g + r];
      residual[s * b + t] = (s === t ? 1 : 0) - pi;
    }
  }
  return { b, g, j, frac, residual };
}

interface Grid {
  readonly gw: number;
  readonly gh: number;
  readonly count: number;
  /** The grid is as large as the block: each texel reads its own weight. */
  readonly full: boolean;
  /** Per texel, four grid indices and factors out of 16 (astcInfill). */
  readonly index: Uint8Array;
  readonly factor: Uint8Array;
  /** Per grid point, the texels it reaches (start[j] .. start[j + 1] in texel and tf). */
  readonly start: Uint16Array;
  readonly texel: Uint8Array;
  readonly tf: Uint8Array;
  /** Mean over texels of Σ (factor / 16)²: how much of a grid weight's rounding reaches a texel. */
  readonly spread: number;
  readonly ax: Axis;
  readonly ay: Axis;
}

interface Mode {
  readonly bits: number;
  /** Its place in Footprint.modes. */
  readonly index: number;
  readonly grid: Grid;
  readonly levels: number;
  readonly dual: boolean;
  /** Colour levels by partition count, colour values and encoding of the modes (colourIndex); 0: they do not fit. */
  readonly colour: Uint16Array;
}

interface Footprint {
  readonly bw: number;
  readonly bh: number;
  readonly n: number;
  readonly modes: readonly Mode[];
  /** Unique partitionings by partition count (2 to 4), built when first needed. */
  readonly partitionings: (Partitionings | null)[];
  /** The most colour levels any mode gives, by colourIndex. */
  readonly maxColour: Uint16Array;
  /** The modes by grid (the full grid first, then larger grids first), one plane and two. */
  readonly byGrid: readonly { readonly grid: Grid; readonly single: readonly Mode[]; readonly dual: readonly Mode[] }[];
  /** Indexed by Mode.index, shared by every ranking plan. */
  readonly modeWeightLevels: Uint8Array;
  /** Legal grids and modes in rank order by colourIndex and plane count, built on first use. */
  readonly rankPlans: (Uint16Array | undefined)[];
  /** The most partitions searched (FEW_PARTITIONS). */
  readonly maxPartitions: number;
}

/**
 * Footprints that search at most three partitions: on the P45 images four were chosen in 0.28% of the non-void 4 × 4
 * blocks and 0.07% at 6 × 6 and 8 × 8. Footprints without such a measurement search four.
 */
const FEW_PARTITIONS = new Set(['4x4', '6x6', '8x8']);

const footprints = new Map<string, Footprint>();

function makeGrid(bw: number, bh: number, gw: number, gh: number, axes: Map<string, Axis>): Grid {
  const { index, factor } = astcInfill(bw, bh, gw, gh), n = bw * bh, count = gw * gh;
  const lists: number[][] = Array.from({ length: count }, () => []);
  let spread = 0;
  for (let t = 0; t < n; t++) {
    for (let k = 0; k < 4; k++) {
      const f = factor[t * 4 + k];
      spread += (f / 16) * (f / 16);
      if (f > 0) lists[index[t * 4 + k]].push(t, f);
    }
  }
  const start = new Uint16Array(count + 1), texel: number[] = [], tf: number[] = [];
  for (let j = 0; j < count; j++) {
    start[j] = texel.length;
    for (let i = 0; i < lists[j].length; i += 2) { texel.push(lists[j][i]); tf.push(lists[j][i + 1]); }
  }
  start[count] = texel.length;
  const axis = (b: number, g: number): Axis => {
    let a = axes.get(`${b}:${g}`);
    if (!a) { a = makeAxis(b, g); axes.set(`${b}:${g}`, a); }
    return a;
  };
  return {
    gw, gh, count, full: gw === bw && gh === bh, index, factor, start, texel: Uint8Array.from(texel), tf: Uint8Array.from(tf),
    spread: spread / n, ax: axis(bw, gw), ay: axis(bh, gh),
  };
}

/** Where Mode.colour keeps the colour levels of p partitions holding `values` colour values, with mixed modes or not. */
function colourIndex(p: number, values: number, mixed: boolean): number {
  return (p * 19 + values) * 2 + (mixed ? 1 : 0);
}

function footprint(bw: number, bh: number): Footprint {
  const key = `${bw}x${bh}`;
  let f = footprints.get(key);
  if (f) return f;
  const grids = new Map<string, Grid>(), axes = new Map<string, Axis>(), seen = new Set<string>(), modes: Mode[] = [];
  for (let m = 0; m < 2048; m++) {
    if ((m & 0x1ff) === 0x1fc) continue;
    const b = astcBlockMode(m);
    if (b === null || b.gridWidth > bw || b.gridHeight > bh) continue;
    const weights = b.gridWidth * b.gridHeight * (b.dualPlane ? 2 : 1);
    if (weights > 64) continue;
    const weightBits = iseBits(weights, b.weightLevels);
    if (weightBits < 24 || weightBits > 96) continue;
    const id = `${b.gridWidth}x${b.gridHeight}:${b.weightLevels}:${b.dualPlane}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const gk = `${b.gridWidth}x${b.gridHeight}`;
    let grid = grids.get(gk);
    if (!grid) { grid = makeGrid(bw, bh, b.gridWidth, b.gridHeight, axes); grids.set(gk, grid); }
    const colour = new Uint16Array(5 * 19 * 2);
    for (let p = 1; p <= 4; p++) {
      if (b.dualPlane && p === 4) continue;
      for (let values = 2 * p; values <= 18; values += 2) {
        for (const mixed of p === 1 ? [false] : [false, true]) {
          // Configuration: 17 bits for one partition; 29 for several sharing a mode; 25 + 3 per partition for mixed modes.
          const free = 128 - (p === 1 ? 17 : mixed ? 25 + 3 * p : 29) - (b.dualPlane ? 2 : 0) - weightBits;
          if (free < Math.ceil((13 * values) / 5)) continue;
          colour[colourIndex(p, values, mixed)] = COLOUR_LEVELS.find((l) => iseBits(values, l) <= free) ?? 0;
        }
      }
    }
    modes.push({ bits: m, index: modes.length, grid, levels: b.weightLevels, dual: b.dualPlane, colour });
  }
  const byGrid = [...grids.values()].map((grid) => ({
    grid, single: modes.filter((m) => m.grid === grid && !m.dual), dual: modes.filter((m) => m.grid === grid && m.dual),
  })).sort((a, b) => b.grid.count - a.grid.count || b.grid.gw - a.grid.gw);
  const maxColour = new Uint16Array(5 * 19 * 2);
  for (const m of modes) for (let i = 0; i < maxColour.length; i++) maxColour[i] = Math.max(maxColour[i], m.colour[i]);
  f = {
    bw, bh, n: bw * bh, modes, partitionings: [null, null, null, null, null], byGrid, maxColour,
    modeWeightLevels: Uint8Array.from(modes, (mode) => mode.levels), rankPlans: [], maxPartitions: FEW_PARTITIONS.has(key) ? 3 : 4,
  };
  footprints.set(key, f);
  return f;
}

/** The distinct ways the partition hash splits a footprint into `count` non-empty partitions. */
interface Partitionings {
  readonly count: number;
  readonly seeds: Uint16Array;
  /** Per partitioning, the partition of each texel (n per partitioning). */
  readonly labels: Uint8Array;
  /** Per partitioning and partition, its texels as a bit set of MASK_WORDS words. */
  readonly masks: Uint32Array;
  /** Number of texels in each partition, in the same order as the masks. */
  readonly sizes: Uint8Array;
}

const MASK_WORDS = 5;

function partitionings(f: Footprint, count: number): Partitionings {
  let p = f.partitionings[count];
  if (p) return p;
  const seen = new Set<string>(), seeds: number[] = [], all: number[] = [], small = f.n < 31, lab = new Array<number>(f.n);
  for (let seed = 0; seed < 1024; seed++) {
    const used = new Array<number>(count).fill(0);
    for (let t = 0; t < f.n; t++) { lab[t] = astcPartition(seed, t % f.bw, Math.floor(t / f.bw), count, small); used[lab[t]]++; }
    if (used.some((u) => u === 0)) continue;
    // The same split under other partition numbers is the same partitioning: number them by first appearance.
    const order: number[] = [];
    for (const l of lab) if (!order.includes(l)) order.push(l);
    const key = lab.map((l) => order.indexOf(l)).join('');
    if (seen.has(key)) continue;
    seen.add(key);
    seeds.push(seed);
    all.push(...lab);
  }
  const masks = new Uint32Array(seeds.length * count * MASK_WORDS), sizes = new Uint8Array(seeds.length * count);
  for (let k = 0; k < seeds.length; k++) {
    for (let t = 0; t < f.n; t++) {
      const partition = k * count + all[k * f.n + t];
      masks[partition * MASK_WORDS + (t >> 5)] |= 1 << (t & 31);
      sizes[partition]++;
    }
  }
  p = { count, seeds: Uint16Array.from(seeds), labels: Uint8Array.from(all), masks, sizes };
  f.partitionings[count] = p;
  return p;
}

// ---------------------------------------------------------------------------
// Endpoint formats

/** What a block's endpoints store: the coordinates a line runs through, and the modes that encode them. */
interface Format {
  /** Colour values per partition. */
  readonly values: number;
  /** The endpoint modes tried, in order. */
  readonly cems: readonly number[];
  /** 'l' luminance (R = G = B), 'la', 'rgb', 'rgba', 'rg' (B 0). */
  readonly kind: 'l' | 'la' | 'rgb' | 'rgba' | 'rg';
  /** A line through the origin in RGB (base + scale modes). */
  readonly origin: boolean;
  /** Channels that may take the second weight plane. */
  readonly planes2: readonly number[];
  /** Summed error weight of the channels the endpoints store (set per texture). */
  chW: number;
}

const F_L: Format = { values: 2, cems: [0, 1], kind: 'l', origin: false, planes2: [], chW: 0 };
const F_LA: Format = { values: 4, cems: [4, 5], kind: 'la', origin: false, planes2: [3], chW: 0 };
const F_RGB: Format = { values: 6, cems: [8, 9], kind: 'rgb', origin: false, planes2: [0, 1, 2], chW: 0 };
const F_RGB_SCALE: Format = { values: 4, cems: [6], kind: 'rgb', origin: true, planes2: [], chW: 0 };
const F_RGBA: Format = { values: 8, cems: [12, 13], kind: 'rgba', origin: false, planes2: [0, 1, 2, 3], chW: 0 };
const F_RGB_SCALE_A: Format = { values: 6, cems: [10], kind: 'rgba', origin: true, planes2: [3], chW: 0 };
const F_RG: Format = { values: 6, cems: [8, 9], kind: 'rg', origin: false, planes2: [1], chW: 0 };
const FORMATS = [F_L, F_LA, F_RGB, F_RGB_SCALE, F_RGBA, F_RGB_SCALE_A, F_RG];

// ---------------------------------------------------------------------------
// Block state (one block at a time; no allocation per block)

const MAX = 144;
/** The block's texels, 4 channels each (0..255). */
const px = new Float64Array(MAX * 4);
/** Error weight per channel. */
const cw = new Float64Array(4);
let N = 0, srgbMode = false, rgMode = false;
/** The block's alpha when every texel shares it, else −1. */
let flatAlpha = -1;
let fp: Footprint = footprint(4, 4);
/** Partition of each texel for the partitioning in use. */
const labels = new Uint8Array(MAX);
let partitions = 1, partitionSeed = 0;

/** Texel indices in raster order within each partition, shared by every fit of the current pattern. */
const allTexels = Uint8Array.from({ length: MAX }, (_, i) => i);
const splitTexels = new Uint8Array(4 * MAX), partitionCounts = new Uint8Array(4);
let partitionTexels = allTexels;

function indexPartitionTexels(lab: Uint8Array | null, at = 0): void {
  if (!lab) {
    partitionCounts[0] = N;
    partitionTexels = allTexels;
    return;
  }
  partitionCounts.fill(0);
  for (let t = 0; t < N; t++) {
    const p = lab[at + t];
    splitTexels[p * MAX + partitionCounts[p]++] = t;
  }
  partitionTexels = splitTexels;
}

/** One partitioning, format and plane-2 choice, with its ideal lines and weights. */
interface Group {
  /** The format of every partition (format = formats[0]); with mixed modes they differ. */
  format: Format;
  readonly formats: Format[];
  /** Colour values of all partitions; written with a mode per partition (mixed) or one shared. */
  values: number;
  mixed: boolean;
  /** Summed error weight of the channels the endpoints store, per texel, averaged over the partitions. */
  chW: number;
  plane2: number;
  partitions: number;
  seed: number;
  readonly labels: Uint8Array;
  /** Ideal endpoints per partition: 8 floats (e0 RGBA, e1 RGBA). */
  readonly ends: Float64Array;
  /** Ideal weights 0..1 per texel, planes 1 and 2. */
  readonly w1: Float64Array;
  readonly w2: Float64Array;
  /** Squared length of each texel's line (its error per unit of weight error), planes 1 and 2. */
  readonly lam1: Float64Array;
  readonly lam2: Float64Array;
  /** Error off the lines. */
  residual: number;
  /** Σ lam1 + Σ lam2. */
  lamSum: number;
  /** What the weights' rows (x) and columns (y) lose on g weights, by g, planes 1 and 2 together; NaN until needed. */
  readonly lossX: Float64Array;
  readonly lossY: Float64Array;
  /**
   * One partition only (its importance the same for every texel): Σ over rows of w wᵀ (bw × bw) and over columns
   * (bh × bh), planes 1 and 2, for lossBound; NaN-filled bounds by axis size until needed.
   */
  readonly gramX: Float64Array;
  readonly gramY: Float64Array;
  readonly boundX: Float64Array;
  readonly boundY: Float64Array;
  /** What the ideal weights lose rounded to each weight range (by levels), both planes; NaN until needed. */
  readonly roundLoss: Float64Array;
}

function newGroup(): Group {
  return {
    format: F_RGB, formats: [F_RGB, F_RGB, F_RGB, F_RGB], values: 6, mixed: false, chW: 3, plane2: -1, partitions: 1, seed: 0,
    labels: new Uint8Array(MAX), ends: new Float64Array(32),
    w1: new Float64Array(MAX), w2: new Float64Array(MAX), lam1: new Float64Array(MAX), lam2: new Float64Array(MAX),
    residual: 0, lamSum: 0, lossX: new Float64Array(13), lossY: new Float64Array(13), roundLoss: new Float64Array(33),
    gramX: new Float64Array(2 * 144), gramY: new Float64Array(2 * 144), boundX: new Float64Array(13), boundY: new Float64Array(13),
  };
}
const groups: Group[] = Array.from({ length: 48 }, newGroup);
let groupCount = 0;

// ---------------------------------------------------------------------------
// Encoding

/** ASTC blocks of an RGBA8 image (4 bytes per texel, rows top to bottom). */
export function encodeAstc(rgba: Uint8Array, width: number, height: number, options: AstcOptions = {}): Uint8Array {
  const [bw, bh] = options.block ?? [4, 4];
  const [nx, ny] = astcLevelBlocks(width, height, bw, bh, 'encodeAstc');
  if (rgba.length !== width * height * 4) {
    fail(`encodeAstc: expected ${width * height * 4} bytes (4 per texel of ${width} × ${height}), got ${rgba.length}`);
  }
  const channels = options.channels ?? 'rgba';
  if (channels !== 'rgba' && channels !== 'rg') fail(`encodeAstc: channels must be 'rgba' or 'rg' (got ${String(channels)})`);
  srgbMode = options.srgb === true;
  rgMode = channels === 'rg';
  fp = footprint(bw, bh);
  N = fp.n;
  cw.set(rgMode ? [1, 1, 0, 0] : [1, 1, 1, ALPHA_WEIGHT]);
  for (const f of FORMATS) {
    f.chW = f.kind === 'rg' ? cw[0] + cw[1] : f.kind === 'l' || f.kind === 'rgb' ? cw[0] + cw[1] + cw[2] : cw[0] + cw[1] + cw[2] + cw[3];
  }
  const blocks = nx * ny, out = new Uint8Array(blocks * 16);
  // A block whose gathered texels repeat an earlier block's takes its 16 bytes: encodeBlock reads the texels alone.
  // Open addressing on the texels' hash, at most a quarter full up to tableSlots (past it fuller, the walk still
  // bounded); an entry is a block number + 1 (0: empty).
  let size = 16;
  while (size < 4 * blocks && size < tableSlots) size *= 2;
  const slots = new Int32Array(size), hashes = new Int32Array(size), mask = size - 1;
  tableVisited = 0; tableLongest = 0;
  for (let by = 0; by < ny; by++) {
    for (let bx = 0; bx < nx; bx++) {
      const hash = gather(rgba, width, height, bx, by), at = (by * nx + bx) * 16;
      // One colour: a void extent at once, cheaper than looking it up.
      if (gatheredFlat) { writeVoidExtent(out, at); continue; }
      let slot = hash & mask, earlier = -1, seen = 0;
      for (; slots[slot] !== 0 && seen < TABLE_PROBES; slot = (slot + 1) & mask) {
        const k = slots[slot] - 1;
        seen++;
        if (hashes[slot] === hash && sameTexels(rgba, width, height, k % nx, Math.floor(k / nx))) { earlier = k; break; }
      }
      tableVisited += seen;
      if (seen > tableLongest) tableLongest = seen;
      if (earlier >= 0) { out.copyWithin(at, earlier * 16, earlier * 16 + 16); continue; }
      // A run of TABLE_PROBES occupied slots (texels built to collide): encode the block and leave it out.
      if (slots[slot] === 0) { slots[slot] = by * nx + bx + 1; hashes[slot] = hash; }
      encodeBlock(out, at);
    }
  }
  return out;
}

/**
 * The occupied slots one lookup may visit before its block is encoded afresh, so texels whose hashes collide on
 * purpose cost at most this many comparisons per block, not one per earlier block. A quarter-full table of honest
 * hashes keeps runs far shorter: the longest on the P45, noise and held-out images is 12, as for random hashes in a
 * quarter million blocks.
 */
const TABLE_PROBES = 32;
let tableVisited = 0, tableLongest = 0;
/**
 * The most slots a table takes: 1 << 22 (32 MB in its two arrays) holds a 4096 × 4096 image at 4 × 4 a quarter full.
 * A larger image fills it further; a block whose walk finds no free slot is encoded afresh, with the same bytes.
 */
let tableSlots = 1 << 22;

/** Sets the most slots a table takes (a power of two, at least 16), for tests of a full table; returns the previous. */
export function setAstcTableSlots(slots: number): number {
  const previous = tableSlots;
  tableSlots = slots;
  return previous;
}

/** Occupied slots the last encodeAstc call visited in its table of repeats, in all and at most in one lookup. */
export function astcTableProbes(): { visited: number; longest: number } {
  return { visited: tableVisited, longest: tableLongest };
}

/**
 * The texels of block (bx, by) into px, the block's own texels repeated past the image's edge; flatAlpha, and
 * gatheredFlat when every texel is the first. Returns a hash of the texels.
 */
function gather(rgba: Uint8Array, width: number, height: number, bx: number, by: number): number {
  const { bw, bh } = fp, w = Math.min(bw, width - bx * bw), h = Math.min(bh, height - by * bh);
  let hash = 0x811c9dc5, first = -1, flat = true;
  for (let y = 0; y < bh; y++) {
    const sy = by * bh + (y % h);
    for (let x = 0; x < bw; x++) {
      const s = (sy * width + bx * bw + (x % w)) * 4, d = (y * bw + x) * 4;
      const r = rgba[s], g = rgba[s + 1], b = rgMode ? 0 : rgba[s + 2], a = rgMode ? 255 : rgba[s + 3];
      px[d] = r; px[d + 1] = g; px[d + 2] = b; px[d + 3] = a;
      const word = r | (g << 8) | (b << 16) | (a << 24);
      if (d === 0) first = word; else if (word !== first) flat = false;
      hash = Math.imul(hash ^ word, 0x9e3779b1);
      hash ^= hash >>> 15;
    }
  }
  flatAlpha = px[3];
  for (let i = 1; i < N; i++) if (px[i * 4 + 3] !== flatAlpha) { flatAlpha = -1; break; }
  gatheredFlat = flat;
  return hash;
}
let gatheredFlat = false;

/** Whether block (bx, by) of the image gathers to the texels in px. */
function sameTexels(rgba: Uint8Array, width: number, height: number, bx: number, by: number): boolean {
  const { bw, bh } = fp, w = Math.min(bw, width - bx * bw), h = Math.min(bh, height - by * bh);
  for (let y = 0; y < bh; y++) {
    const sy = by * bh + (y % h);
    for (let x = 0; x < bw; x++) {
      const s = (sy * width + bx * bw + (x % w)) * 4, d = (y * bw + x) * 4;
      if (px[d] !== rgba[s] || px[d + 1] !== rgba[s + 1]) return false;
      if (!rgMode && (px[d + 2] !== rgba[s + 2] || px[d + 3] !== rgba[s + 3])) return false;
    }
  }
  return true;
}

const best = new Uint8Array(16);
let bestErr = Infinity;

function encodeBlock(out: Uint8Array, o: number): void {
  // One colour: a void-extent block, exact.
  let flat = true;
  for (let i = 1; i < N && flat; i++) for (let c = 0; c < 4; c++) if (px[i * 4 + c] !== px[c]) { flat = false; break; }
  if (flat) { writeVoidExtent(out, o); return; }
  bestErr = Infinity; bestGroup = null; bestMode = null;
  best.fill(0);
  // Content: grey (R = G = B throughout), opaque.
  let grey = !rgMode;
  for (let i = 0; i < N && grey; i++) grey = px[i * 4] === px[i * 4 + 1] && px[i * 4 + 1] === px[i * 4 + 2];
  const opaque = flatAlpha === 255;
  const formats = rgMode ? FORMATS_RG : grey ? (opaque ? FORMATS_L : FORMATS_LA) : opaque ? FORMATS_RGB : FORMATS_RGBA;
  groupCount = 0;
  startRanking();
  addGroups(formats, 1, 0, null);
  let estimate = rank(0, groupCount);
  // The best one-partition candidate first: a block it encodes exactly ends there.
  descend = false;
  const firstGroup = topCount > 0 ? groups[topGroup[0]] : null, firstMode = topCount > 0 ? fp.modes[topMode[0]] : null;
  if (firstGroup && firstMode) encodeCandidate(firstGroup, firstMode);
  if (bestErr > 0) {
    // More partitions while the model's best estimate is not yet small, and two or more while the last count lowered it.
    for (let count = 2; count <= fp.maxPartitions && estimate > PARTITION_ENOUGH * N; count++) {
      // No mode of `count` partitions can rank if even its colour rounding alone, at the finest colour range any such
      // mode has, is past the best estimate so far or the error of the first candidate.
      if (partitionFloor(formats, count) >= Math.min(estimate, bestErr)) break;
      const from = groupCount, before = estimate;
      addPartitionedGroups(formats, count);
      estimate = Math.min(estimate, rank(from, groupCount));
      if (estimate >= before) break;
    }
    encodeRanked(firstGroup, firstMode);
  }
  refineBest();
  out.set(best, o);
}
const NOT_MIXED = [false], EITHER = [false, true];

/** The least the model can estimate for `count` partitions of any of the formats: their colour rounding alone. */
function partitionFloor(formats: readonly Format[], count: number): number {
  let floor = Infinity;
  for (const f of formats) {
    for (const mixed of rgMode ? NOT_MIXED : EITHER) {
      // A mode per partition may take formats of fewer values: the fewest a partition can have is 2.
      const values = mixed ? 2 * count : f.values * count;
      if (values > 18) continue;
      const cl = fp.maxColour[colourIndex(count, values, mixed)];
      if (cl === 0) continue;
      const step = 256 / cl;
      floor = Math.min(floor, ((N * (mixed ? Math.min(f.chW, F_L.chW) : f.chW)) / 18) * step * step);
    }
  }
  return floor;
}

const FORMATS_RG = [F_RG], FORMATS_L = [F_L], FORMATS_LA = [F_LA], FORMATS_RGB = [F_RGB, F_RGB_SCALE], FORMATS_RGBA = [F_RGBA, F_RGB_SCALE_A];

/**
 * Groups for one partitioning (`lab`, or every texel in partition 0): each format on one plane, and on two planes with
 * the second on the channel whose own line leaves the rest nearest a line.
 */
function addGroups(formats: readonly Format[], count: number, seed: number, lab: Uint8Array | null): void {
  indexPartitionTexels(lab);
  // Every format on one plane; on two the main one (every one for one partition); and the cheapest per partition.
  for (const f of formats) {
    setGroup(groups[groupCount++], f, -1, count, seed, lab);
    if (count > MAX_DUAL_PARTITIONS || (count > 1 && f !== formats[0])) continue;
    const c = secondPlane(f, count);
    if (c >= 0) setGroup(groups[groupCount++], f, c, count, seed, lab);
  }
  if (count > 1 && lab && !rgMode && setCheapGroup(groups[groupCount], count, seed, lab)) groupCount++;
}

/**
 * The channel to put on the second plane for format f: the one that leaves the others nearest a line (the least
 * residual summed over the partitions, from each partition's covariance with that channel left out); −1 when no
 * channel may take it (an alpha that is one value, or a channel that does not vary).
 */
function secondPlane(f: Format, count: number): number {
  let only = -1, choices = 0;
  for (const c of f.planes2) if (!(c === 3 && flatAlpha >= 0) && channelVaries(c)) { only = c; choices++; }
  if (choices <= 1) return only;
  // Covariance of the channels the format stores (weighted), per partition.
  const dims = f.kind === 'rgba' ? 4 : 3;
  for (let c = 0; c < 4; c++) planeRes[c] = 0;
  for (let p = 0; p < count; p++) {
    const n = partitionCounts[p], start = p * MAX, end = start + n;
    covMean.fill(0); covFull.fill(0);
    for (let i = start; i < end; i++) {
      const t = partitionTexels[i];
      for (let d = 0; d < dims; d++) covMean[d] += px[t * 4 + d];
    }
    if (n < 2) continue;
    for (let d = 0; d < dims; d++) covMean[d] /= n;
    for (let i = start; i < end; i++) {
      const t = partitionTexels[i];
      for (let d = 0; d < dims; d++) {
        const a = px[t * 4 + d] - covMean[d];
        for (let e = d; e < dims; e++) covFull[d * 4 + e] += a * (px[t * 4 + e] - covMean[e]);
      }
    }
    for (const c of f.planes2) {
      // The others' covariance, weighted, into cov; its residual off the principal axis.
      let k = 0, trace = 0;
      for (let d = 0; d < dims; d++) if (d !== c) subCh[k++] = d;
      for (let i = 0; i < k; i++) {
        for (let j = 0; j < k; j++) {
          const di = subCh[i], dj = subCh[j];
          cov[i * 4 + j] = covFull[Math.min(di, dj) * 4 + Math.max(di, dj)] * Math.sqrt(cw[di] * cw[dj]);
        }
        trace += cov[i * 4 + i];
      }
      principalAxis(k);
      let lambda = 0;
      for (let i = 0; i < k; i++) { let r = 0; for (let j = 0; j < k; j++) r += cov[i * 4 + j] * axis[j]; lambda += axis[i] * r; }
      planeRes[c] += Math.max(0, trace - lambda);
    }
  }
  let best = -1, bestRes = Infinity;
  for (const c of f.planes2) {
    if ((c === 3 && flatAlpha >= 0) || !channelVaries(c)) continue;
    if (planeRes[c] < bestRes) { bestRes = planeRes[c]; best = c; }
  }
  return best;
}
const planeRes = new Float64Array(4), covMean = new Float64Array(4), covFull = new Float64Array(16), subCh = new Int32Array(4);

function channelVaries(c: number): boolean {
  for (let i = 1; i < N; i++) if (px[i * 4 + c] !== px[c]) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Partitions

/** Partition patterns matched to each clustering, and patterns kept as groups, by partition count, per block. */
const PARTITION_MATCHES = 8, PARTITION_KEEP = [0, 0, 2, 2, 1], MATCHES = [0, 0, 8, 8, 4];
/** Modelled error per texel below which more partitions are not tried (8-bit units squared, weighted). */
const PARTITION_ENOUGH = 0.25;
const kc = new Float64Array(MAX * 4), km = new Uint8Array(MAX), kmMasks = new Uint32Array(4 * MASK_WORDS), kmSizes = new Uint8Array(4);
const centre = new Float64Array(16);
const matchMiss = new Int32Array(PARTITION_MATCHES), matchIndex = new Int32Array(PARTITION_MATCHES);
const keepRes = new Float64Array(4), keepIndex = new Int32Array(4), overlap = new Int32Array(16);
let kept = 0;

function popcount(v: number): number {
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24);
}

/**
 * Groups of 2, 3 and 4 partitions. The texels are clustered (k-means) in the channels the format stores and, when it
 * stores alpha, in colour alone (a cut-out's edge: a transparent colour beside an alpha ramp); the partition patterns
 * nearest each clustering (fewest texels in another partition, under the best numbering) have their lines fitted, and
 * the patterns whose lines leave the least residual become groups.
 */
function addPartitionedGroups(formats: readonly Format[], count: number): void {
  const f = formats[0], alpha = f.kind === 'la' || f.kind === 'rgba';
  const colourOnly = f.kind === 'la' ? CH_L : CH_RGB;
  // Colour values beyond 18: no block mode holds this many partitions of the format.
  const fit = fitting[count];
  fit.length = 0;
  for (const g of formats) if (g.values * count <= 18) fit.push(g);
  if (fit.length === 0) return;
  const table = partitionings(fp, count);
  if (table.seeds.length === 0 || N < count * 2) return;
  kept = 0;
  matchAndFit(table, f, alpha ? (f.kind === 'la' ? CH_LA : CH_RGBA) : chansOf(f), PARTITION_KEEP[count]);
  if (alpha && channelsVary(colourOnly)) matchAndFit(table, f, colourOnly, PARTITION_KEEP[count]);
  for (let i = 0; i < kept; i++) {
    const k = keepIndex[i];
    addGroups(fit, count, table.seeds[k], table.labels.subarray(k * N, k * N + N));
  }
}

/** The formats that fit each partition count (scratch for addPartitionedGroups). */
const fitting: Format[][] = [[], [], [], [], []];

function chansOf(f: Format): readonly number[] {
  return f.kind === 'rg' ? CH_RG : f.kind === 'l' ? CH_L : f.kind === 'la' ? CH_LA : f.kind === 'rgb' ? CH_RGB : CH_RGBA;
}

function channelsVary(chans: readonly number[]): boolean {
  for (const c of chans) if (c < 0 ? channelVaries(0) || channelVaries(1) || channelVaries(2) : channelVaries(c)) return true;
  return false;
}

/** Count the intersections of the pattern's partitions and the current k-means clusters. */
function countOverlaps(table: Partitionings, pattern: number, words: number): void {
  const count = table.count, last = count - 1, base = pattern * count, masks = table.masks;
  // Each texel appears in one row and one column. The last row and column are determined by their totals,
  // so only (count − 1)² bitset intersections are needed.
  for (let i = 0; i < last; i++) {
    const row = i * 4, bit = (base + i) * MASK_WORDS;
    let rest = table.sizes[base + i];
    for (let j = 0; j < last; j++) {
      const cluster = j * MASK_WORDS;
      let hits = 0;
      for (let w = 0; w < words; w++) hits += popcount(masks[bit + w] & kmMasks[cluster + w]);
      overlap[row + j] = hits;
      rest -= hits;
    }
    overlap[row + last] = rest;
  }
  const row = last * 4;
  for (let j = 0; j < count; j++) {
    let rest = kmSizes[j];
    for (let i = 0; i < last; i++) rest -= overlap[i * 4 + j];
    overlap[row + j] = rest;
  }
}

/** k-means in `chans`, the patterns nearest it, their residuals: the best `keep` in keepIndex / keepRes. */
function matchAndFit(table: Partitionings, f: Format, chans: readonly number[], keep: number): void {
  const count = table.count, words = (N + 31) >> 5, limit = MATCHES[count];
  kMeans(chans, count);
  let m = 0;
  for (let k = 0; k < table.seeds.length; k++) {
    const base = k * count * MASK_WORDS;
    let miss: number;
    if (count === 2) {
      // Two partitions: texels of partition 1 outside cluster 1, either numbering.
      miss = 0;
      for (let w = 0; w < words; w++) miss += popcount(table.masks[base + MASK_WORDS + w] ^ kmMasks[MASK_WORDS + w]);
      if (N - miss < miss) miss = N - miss;
    } else {
      countOverlaps(table, k, words);
      // The numbering that puts most texels in their cluster: all six for three partitions; for four, the largest
      // overlaps first, each partition and cluster used once.
      let hit = 0;
      if (count === 3) {
        hit = Math.max(
          overlap[0] + overlap[5] + overlap[10], overlap[0] + overlap[6] + overlap[9],
          overlap[1] + overlap[4] + overlap[10], overlap[1] + overlap[6] + overlap[8],
          overlap[2] + overlap[4] + overlap[9], overlap[2] + overlap[5] + overlap[8],
        );
      } else {
        let rows = 0, cols = 0;
        for (let step = 0; step < count; step++) {
          let bi = 0, bj = 0, bo = -1;
          for (let i = 0; i < count; i++) {
            if (rows & (1 << i)) continue;
            for (let j = 0; j < count; j++) if (!(cols & (1 << j)) && overlap[i * 4 + j] > bo) { bo = overlap[i * 4 + j]; bi = i; bj = j; }
          }
          hit += bo; rows |= 1 << bi; cols |= 1 << bj;
        }
      }
      miss = N - hit;
    }
    if (m === limit && miss >= matchMiss[m - 1]) continue;
    let i = m < limit ? m++ : m - 1;
    while (i > 0 && matchMiss[i - 1] > miss) { matchMiss[i] = matchMiss[i - 1]; matchIndex[i] = matchIndex[i - 1]; i--; }
    matchMiss[i] = miss; matchIndex[i] = k;
  }
  // The residual of each near pattern's lines.
  for (let i = 0; i < m; i++) {
    const k = matchIndex[i];
    let known = false;
    for (let j = 0; j < kept; j++) if (keepIndex[j] === k) known = true;
    if (known) continue;
    const r = patternResidual(f, count, table.labels, k * N, kept === keep ? keepRes[kept - 1] : Infinity);
    if (kept === keep && r >= keepRes[kept - 1]) continue;
    let j = kept < keep ? kept++ : kept - 1;
    while (j > 0 && keepRes[j - 1] > r) { keepRes[j] = keepRes[j - 1]; keepIndex[j] = keepIndex[j - 1]; j--; }
    keepRes[j] = r; keepIndex[j] = k;
  }
}

/**
 * What the lines of format f leave off the texels of a partition pattern (labels from `at`): per partition, the
 * weighted variance less its largest eigenvalue, and for luminance what grey cannot hold.
 */
function patternResidual(f: Format, count: number, lab: Uint8Array, at: number, limit: number): number {
  const chans = chansOf(f), dims = chans.length;
  indexPartitionTexels(lab, at);
  let residual = 0;
  for (let p = 0; p < count; p++) {
    const n = partitionCounts[p], start = p * MAX, end = start + n;
    mean.fill(0);
    for (let i = start; i < end; i++) {
      const t = partitionTexels[i];
      for (let d = 0; d < dims; d++) {
        const c = chans[d], v = c < 0 ? (px[t * 4] + px[t * 4 + 1] + px[t * 4 + 2]) / 3 : px[t * 4 + c];
        co[t * 4 + d] = v * Math.sqrt(c < 0 ? cw[0] + cw[1] + cw[2] : cw[c]);
        mean[d] += co[t * 4 + d];
        if (c < 0) for (let k = 0; k < 3; k++) residual += cw[k] * sq(px[t * 4 + k] - v);
      }
    }
    // A tie cannot displace an earlier pattern. Every remaining term is non-negative.
    if (residual >= limit) return residual;
    if (n < 2) continue;
    for (let d = 0; d < dims; d++) mean[d] /= n;
    cov.fill(0);
    let total = 0;
    for (let i = start; i < end; i++) {
      const t = partitionTexels[i];
      for (let d = 0; d < dims; d++) {
        const a = co[t * 4 + d] - mean[d];
        total += a * a;
        for (let e = d; e < dims; e++) cov[d * 4 + e] += a * (co[t * 4 + e] - mean[e]);
      }
    }
    if (dims === 1) continue;
    for (let d = 0; d < dims; d++) for (let e = 0; e < d; e++) cov[d * 4 + e] = cov[e * 4 + d];
    principalAxis(dims);
    // The largest eigenvalue: the axis's Rayleigh quotient.
    let lambda = 0;
    for (let d = 0; d < dims; d++) { let r = 0; for (let e = 0; e < dims; e++) r += cov[d * 4 + e] * axis[e]; lambda += axis[d] * r; }
    residual += Math.max(0, total - lambda);
    if (residual >= limit) return residual;
  }
  return residual;
}

/** Squared distance of texel t's k-means coordinates (kc) from centre k, over kDims coordinates. */
function kDistance(t: number, k: number): number {
  let s = 0;
  for (let d = 0; d < kDims; d++) { const v = kc[t * 4 + d] - centre[k * 4 + d]; s += v * v; }
  return s;
}
let kDims = 0;

/**
 * k-means of the block's texels into `count` clusters in the error-weighted channels `chans` (−1: luminance), from
 * centres each as far as can be from those before (the first the texel farthest from the mean): km, kmMasks.
 */
function kMeans(chans: readonly number[], count: number): void {
  const dims = chans.length;
  // Coordinates scaled by the square root of their error weights: distances are then plain.
  for (let d = 0; d < dims; d++) {
    const c = chans[d], s = Math.sqrt(c < 0 ? cw[0] + cw[1] + cw[2] : cw[c]);
    for (let t = 0; t < N; t++) kc[t * 4 + d] = (c < 0 ? (px[t * 4] + px[t * 4 + 1] + px[t * 4 + 2]) / 3 : px[t * 4 + c]) * s;
  }
  kDims = dims;
  const dist = kDistance;
  // The mean, then maximin centres.
  for (let d = 0; d < dims; d++) { let s = 0; for (let t = 0; t < N; t++) s += kc[t * 4 + d]; centre[d] = s / N; }
  let far = 0, farD = -1;
  for (let t = 0; t < N; t++) { const dd = dist(t, 0); if (dd > farD) { farD = dd; far = t; } }
  for (let d = 0; d < dims; d++) centre[d] = kc[far * 4 + d];
  for (let k = 1; k < count; k++) {
    let pick = 0, pickD = -1;
    for (let t = 0; t < N; t++) {
      let near = Infinity;
      for (let j = 0; j < k; j++) near = Math.min(near, dist(t, j));
      if (near > pickD) { pickD = near; pick = t; }
    }
    for (let d = 0; d < dims; d++) centre[k * 4 + d] = kc[pick * 4 + d];
  }
  km.fill(255, 0, N);
  for (let it = 0; it < 5; it++) {
    let moved = false;
    for (let t = 0; t < N; t++) {
      let side = 0, sideD = Infinity;
      for (let k = 0; k < count; k++) { const dd = dist(t, k); if (dd < sideD) { sideD = dd; side = k; } }
      if (side !== km[t]) { km[t] = side; moved = true; }
    }
    if (!moved) break;
    centre.fill(0);
    const sizes = [0, 0, 0, 0];
    for (let t = 0; t < N; t++) { sizes[km[t]]++; for (let d = 0; d < dims; d++) centre[km[t] * 4 + d] += kc[t * 4 + d]; }
    for (let k = 0; k < count; k++) for (let d = 0; d < dims; d++) centre[k * 4 + d] = sizes[k] > 0 ? centre[k * 4 + d] / sizes[k] : 0;
  }
  kmMasks.fill(0);
  kmSizes.fill(0);
  for (let t = 0; t < N; t++) {
    const cluster = km[t];
    kmMasks[cluster * MASK_WORDS + (t >> 5)] |= 1 << (t & 31);
    kmSizes[cluster]++;
  }
}

// ---------------------------------------------------------------------------
// Lines

const mean = new Float64Array(4), axis = new Float64Array(4), cov = new Float64Array(16), tmp = new Float64Array(4);
const proj = new Float64Array(MAX), co = new Float64Array(MAX * 4);
/** Channels a line runs through (−1: luminance, R, G and B together). */
const lineCh = new Int32Array(4), sw = new Float64Array(4);

function setGroup(g: Group, f: Format, plane2: number, count: number, seed: number, lab: Uint8Array | null): void {
  g.format = f; g.plane2 = plane2; g.partitions = count; g.seed = seed;
  for (let p = 0; p < 4; p++) g.formats[p] = f;
  g.values = f.values * count; g.mixed = false; g.chW = f.chW;
  if (lab) g.labels.set(lab.subarray(0, N)); else g.labels.fill(0, 0, N);
  g.residual = 0;
  g.lossX.fill(NaN); g.lossY.fill(NaN); g.roundLoss.fill(NaN);
  for (let p = 0; p < count; p++) {
    g.residual += fitPartition(g, p, f, plane2);
    if (plane2 >= 0) fitPlane2(g, p, plane2);
  }
  sumLam(g);
  gramOf(g);
}

/** The Gram matrices of a one-partition group's weights, rows and columns, both planes (for lossBound). */
function gramOf(g: Group): void {
  const { bw, bh } = fp;
  g.boundX.fill(NaN); g.boundY.fill(NaN);
  if (g.partitions !== 1) return;
  for (let plane = 0; plane < (g.plane2 >= 0 ? 2 : 1); plane++) {
    const w = plane === 0 ? g.w1 : g.w2, gx = g.gramX, gy = g.gramY, ox = plane * 144, oy = plane * 144;
    for (let i = 0; i < bw; i++) {
      for (let k = i; k < bw; k++) {
        let s = 0;
        for (let y = 0; y < bh; y++) s += w[y * bw + i] * w[y * bw + k];
        gx[ox + i * bw + k] = s; gx[ox + k * bw + i] = s;
      }
    }
    for (let i = 0; i < bh; i++) {
      for (let k = i; k < bh; k++) {
        let s = 0;
        for (let x = 0; x < bw; x++) s += w[i * bw + x] * w[k * bw + x];
        gy[oy + i * bh + k] = s; gy[oy + k * bh + i] = s;
      }
    }
  }
}

/**
 * A lower bound on a one-partition group's grid loss along one axis (x for rows): Σ over the lines of λ wᵀ (I − Π) w,
 * from the Gram matrix; 0 for a group of several partitions.
 */
function lossBound(g: Group, ax: Axis, rows: boolean): number {
  if (g.partitions !== 1) return 0;
  const cache = rows ? g.boundX : g.boundY;
  let v = cache[ax.g];
  if (!Number.isNaN(v)) return v;
  const b = ax.b, r = ax.residual, gram = rows ? g.gramX : g.gramY;
  v = 0;
  for (let plane = 0; plane < (g.plane2 >= 0 ? 2 : 1); plane++) {
    let s = 0;
    const o = plane * 144;
    for (let i = 0; i < b * b; i++) s += r[i] * gram[o + i];
    // Every texel of the one partition has the same importance.
    v += (plane === 0 ? g.lam1[0] : g.lam2[0]) * Math.max(0, s);
  }
  cache[ax.g] = v;
  return v;
}

function sumLam(g: Group): void {
  let s = 0;
  for (let t = 0; t < N; t++) s += g.lam1[t] + (g.plane2 >= 0 ? g.lam2[t] : 0);
  g.lamSum = s;
}

/** Partition p's line in format f (fixed channels first: alpha 255 where f has none, blue 0 for a normal map). */
function fitPartition(g: Group, p: number, f: Format, plane2: number): number {
  g.formats[p] = f;
  g.ends.fill(255, p * 8, p * 8 + 8);
  if (f.kind === 'rg') { g.ends[p * 8 + 2] = 0; g.ends[p * 8 + 6] = 0; }
  return fitLine(g, p, plane2);
}

/** Partition p's texels: whether R = G = B in all of them, and whether all are opaque (into partGrey, partOpaque). */
function partitionContent(p: number): void {
  let grey = true, opaque = true;
  const start = p * MAX, end = start + partitionCounts[p];
  for (let i = start; i < end; i++) {
    const t = partitionTexels[i];
    if (px[t * 4] !== px[t * 4 + 1] || px[t * 4 + 1] !== px[t * 4 + 2]) grey = false;
    if (px[t * 4 + 3] !== 255) opaque = false;
  }
  partGrey = grey; partOpaque = opaque;
}
let partGrey = false, partOpaque = false;

/**
 * The partitioned group of cheaper formats: each partition takes, of the formats its texels allow, the one with the
 * fewest colour values whose line fits nearly as well as the best (luminance for a grey partition, RGB without alpha
 * for an opaque one inside a cut-out, the base + scale forms for a colour that only darkens); classes are then raised
 * until they span two adjacent ones, as the encoding requires: a mode per partition. False when every partition takes
 * the same format (a group of its own already) or the group holds too many values.
 */
function setCheapGroup(g: Group, count: number, seed: number, lab: Uint8Array): boolean {
  const opaqueBlock = flatAlpha === 255;
  for (let p = 0; p < count; p++) {
    partitionContent(p);
    const grey = partGrey, opaque = partOpaque;
    partitionMoments(p);
    let best = Infinity, allowed = 0;
    for (const f of MIX_ORDER) {
      if ((f.kind === 'l' || f.kind === 'la') && !grey) continue;
      if ((f.kind === 'l' || f.kind === 'rgb') && !opaque) continue;
      if ((f.kind === 'rgba' || f.kind === 'la') && opaqueBlock) continue;
      mixAllowed[p * 8 + allowed] = f;
      // Mode 10 on one plane has no closed form: its own fit.
      const r = f === F_RGB_SCALE_A ? fitPartition(g, p, f, -1) : formatResidual(f);
      mixRes[p * 8 + allowed++] = r;
      if (r < best) best = r;
    }
    mixAllowedCount[p] = allowed;
    const tol = Math.max(MIX_TOLERANCE * moN, 0.1 * best);
    let pick = mixAllowed[p * 8 + allowed - 1];
    for (let k = 0; k < allowed; k++) if (mixRes[p * 8 + k] <= best + tol) { pick = mixAllowed[p * 8 + k]; break; }
    g.formats[p] = pick;
  }
  // Classes must be adjacent (one class per pair of values). Terminate even if a future format leaves a
  // partition with no legal promotion. Every pass either finishes or strictly raises a class, whose maximum is 3.
  for (;;) {
    let high = 0, changed = false;
    for (let p = 0; p < count; p++) high = Math.max(high, g.formats[p].values);
    for (let p = 0; p < count; p++) {
      if (g.formats[p].values >= high - 2) continue;
      let k = 0;
      while (k < mixAllowedCount[p] && mixAllowed[p * 8 + k].values < high - 2) k++;
      if (k === mixAllowedCount[p]) return false;
      g.formats[p] = mixAllowed[p * 8 + k];
      changed = true;
    }
    if (!changed) break;
  }
  let values = 0, same = true, chW = 0;
  for (let p = 0; p < count; p++) {
    values += g.formats[p].values;
    if (g.formats[p] !== g.formats[0]) same = false;
  }
  if (same || values > 18) return false;
  g.format = g.formats[0]; g.plane2 = -1; g.partitions = count; g.seed = seed;
  g.labels.set(lab.subarray(0, N));
  g.lossX.fill(NaN); g.lossY.fill(NaN); g.roundLoss.fill(NaN);
  g.residual = 0;
  for (let p = 0; p < count; p++) {
    const f = g.formats[p];
    g.residual += fitPartition(g, p, f, -1);
    chW += f.chW * partitionCounts[p];
  }
  g.values = values; g.mixed = !same; g.chW = chW / N;
  sumLam(g);
  return true;
}
/** Formats the cheaper group draws on, fewest colour values first; and how much worse than the best a cheaper one may fit (per texel). */
const MIX_ORDER = [F_L, F_LA, F_RGB_SCALE, F_RGB, F_RGB_SCALE_A, F_RGBA], MIX_TOLERANCE = 4;
const mixRes = new Float64Array(32), mixAllowed: Format[] = new Array<Format>(32).fill(F_RGB), mixAllowedCount = new Int32Array(4);

/** One partition's texel count, channel sums and sums of products (unweighted), for formatResidual. */
let moN = 0;
const moS = new Float64Array(4), moSS = new Float64Array(16);

function partitionMoments(p: number): void {
  moN = partitionCounts[p]; moS.fill(0); moSS.fill(0);
  const start = p * MAX, end = start + moN;
  for (let i = start; i < end; i++) {
    const o = partitionTexels[i] * 4;
    for (let c = 0; c < 4; c++) {
      const x = px[o + c];
      moS[c] += x;
      for (let d = c; d < 4; d++) moSS[c * 4 + d] += x * px[o + d];
    }
  }
  for (let c = 0; c < 4; c++) for (let d = 0; d < c; d++) moSS[c * 4 + d] = moSS[d * 4 + c];
}

/**
 * What the line of format f leaves off the partition in partitionMoments: the weighted covariance's trace less its
 * largest eigenvalue (about the origin in RGB for the scale form), plus what grey cannot hold for luminance.
 */
function formatResidual(f: Format): number {
  const n = moN, chans = chansOf(f), dims = chans.length, lum = f.kind === 'l' || f.kind === 'la';
  if (n < 2) return 0;
  let trace = 0;
  for (let i = 0; i < dims; i++) {
    for (let j = i; j < dims; j++) {
      const a = chans[i], b = chans[j];
      // About the mean, or about the origin for the scale form's colour.
      const centre = !f.origin || a === 3 || b === 3 ? (sumOf(a) * sumOf(b)) / n : 0;
      const v = (prodOf(a, b) - centre) * Math.sqrt(weightOf(a) * weightOf(b));
      cov[i * 4 + j] = v; cov[j * 4 + i] = v;
    }
    trace += cov[i * 5];
  }
  let lambda = cov[0];
  if (dims > 1) {
    principalAxis(dims);
    lambda = 0;
    for (let i = 0; i < dims; i++) { let r = 0; for (let j = 0; j < dims; j++) r += cov[i * 4 + j] * axis[j]; lambda += axis[i] * r; }
  }
  let residual = Math.max(0, trace - lambda);
  if (lum) {
    // Σ cw_c (x_c − L)² over the partition, from the moments.
    const sLL = prodOf(-1, -1);
    for (let c = 0; c < 3; c++) residual += cw[c] * (moSS[c * 5] - 2 * prodOf(-1, c) + sLL);
  }
  return residual;
}

/** Sum and sum of products of coordinates (a channel, or −1 for luminance, the mean of R, G and B) from the moments. */
function sumOf(c: number): number {
  return c < 0 ? (moS[0] + moS[1] + moS[2]) / 3 : moS[c];
}

function prodOf(a: number, b: number): number {
  if (a >= 0 && b >= 0) return moSS[a * 4 + b];
  if (a < 0 && b < 0) {
    let s = 0;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) s += moSS[i * 4 + j];
    return s / 9;
  }
  const c = a < 0 ? b : a;
  return (moSS[c] + moSS[4 + c] + moSS[8 + c]) / 3;
}

function weightOf(c: number): number {
  return c < 0 ? cw[0] + cw[1] + cw[2] : cw[c];
}

/**
 * The line of partition p through the format's channels other than `skip`: ideal endpoints into g.ends, weights into
 * g.w1, squared length into g.lam1; returns its residual (weighted).
 */
function fitLine(g: Group, p: number, skip: number): number {
  const f = g.formats[p], count = partitionCounts[p], start = p * MAX, end = start + count;
  if (count === 0) return 0;
  let dims = 0;
  const lum = f.kind === 'l' || f.kind === 'la';
  if (lum) lineCh[dims++] = -1;
  else {
    if (skip !== 0) lineCh[dims++] = 0;
    if (skip !== 1) lineCh[dims++] = 1;
    if (f.kind !== 'rg' && skip !== 2) lineCh[dims++] = 2;
  }
  if ((f.kind === 'la' || f.kind === 'rgba') && skip !== 3) lineCh[dims++] = 3;
  // A scale form with alpha on the same plane: RGB through the origin, alpha regressed on the position along it.
  if (f.origin && lineCh[dims - 1] === 3) return fitScaleAlpha(g, p, count);
  for (let d = 0; d < dims; d++) sw[d] = Math.sqrt(lineCh[d] < 0 ? cw[0] + cw[1] + cw[2] : cw[lineCh[d]]);
  mean.fill(0);
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    for (let d = 0; d < dims; d++) {
      const c = lineCh[d], v = (c < 0 ? (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3 : px[i * 4 + c]) * sw[d];
      co[i * 4 + d] = v;
      mean[d] += v;
    }
  }
  // A scale form's line runs through the origin in RGB: its moments there are about 0, not the mean.
  for (let d = 0; d < dims; d++) mean[d] = !f.origin || lineCh[d] === 3 ? mean[d] / count : 0;
  cov.fill(0);
  let total = 0;
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    for (let d = 0; d < dims; d++) {
      const a = co[i * 4 + d] - mean[d];
      total += a * a;
      for (let e = d; e < dims; e++) cov[d * 4 + e] += a * (co[i * 4 + e] - mean[e]);
    }
  }
  for (let d = 0; d < dims; d++) for (let e = 0; e < d; e++) cov[d * 4 + e] = cov[e * 4 + d];
  principalAxis(dims);
  // Dark to bright: the colour part of the axis sums to 0 or more (alpha decides when colour does not vary).
  let s = 0, sa = 0;
  for (let d = 0; d < dims; d++) { if (lineCh[d] === 3) sa += axis[d]; else s += axis[d] / sw[d]; }
  if (s < 0 || (s === 0 && sa < 0)) for (let d = 0; d < dims; d++) axis[d] = -axis[d];
  let tMin = Infinity, tMax = -Infinity, along = 0;
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    let t = 0;
    for (let d = 0; d < dims; d++) t += (co[i * 4 + d] - mean[d]) * axis[d];
    proj[i] = t;
    along += t * t;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
  }
  // A scale form's dark end is at least the origin.
  if (f.origin && tMin < 0) tMin = 0;
  const len = tMax - tMin, e = g.ends, o = p * 8;
  for (let d = 0; d < dims; d++) {
    const a = clamp255((mean[d] + tMin * axis[d]) / sw[d]), b = clamp255((mean[d] + tMax * axis[d]) / sw[d]), c = lineCh[d];
    if (c < 0) { e[o] = e[o + 1] = e[o + 2] = a; e[o + 4] = e[o + 5] = e[o + 6] = b; }
    else { e[o + c] = a; e[o + 4 + c] = b; }
  }
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    g.w1[i] = len > 0 ? Math.min(1, Math.max(0, (proj[i] - tMin) / len)) : 0;
    g.lam1[i] = len * len;
  }
  // Residual off the line, plus what a luminance line cannot hold (each texel's colour apart from its grey).
  let residual = Math.max(0, total - along);
  if (lum) {
    for (let k = start; k < end; k++) {
      const i = partitionTexels[k];
      const l = (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3;
      for (let c = 0; c < 3; c++) residual += cw[c] * sq(px[i * 4 + c] - l);
    }
  }
  return residual;
}

/**
 * Mode 10 on one plane: e0 = (s · RGB1, A0), e1 = (RGB1, A1). The weights come from the free line through all four
 * channels (colour or alpha, whichever leads); the endpoints are their least-squares fit, the dark end's colour then
 * pulled onto the line from the origin to the bright one. Ends into g.ends, weights into g.w1, squared length into
 * g.lam1; returns the residual of that model.
 */
function fitScaleAlpha(g: Group, p: number, count: number): number {
  const e = g.ends, o = p * 8, start = p * MAX, end = start + count;
  for (let d = 0; d < 4; d++) { lineCh[d] = d; sw[d] = Math.sqrt(cw[d]); }
  mean.fill(0);
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    for (let d = 0; d < 4; d++) { co[i * 4 + d] = px[i * 4 + d] * sw[d]; mean[d] += co[i * 4 + d]; }
  }
  for (let d = 0; d < 4; d++) mean[d] /= count;
  cov.fill(0);
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    for (let d = 0; d < 4; d++) for (let f = d; f < 4; f++) cov[d * 4 + f] += (co[i * 4 + d] - mean[d]) * (co[i * 4 + f] - mean[f]);
  }
  for (let d = 0; d < 4; d++) for (let f = 0; f < d; f++) cov[d * 4 + f] = cov[f * 4 + d];
  principalAxis(4);
  let tMin = Infinity, tMax = -Infinity;
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    let t = 0;
    for (let d = 0; d < 4; d++) t += (co[i * 4 + d] - mean[d]) * axis[d];
    proj[i] = t;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
  }
  const len = tMax - tMin;
  let aa = 0, ab = 0, bb = 0;
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    const w = len > 0 ? (proj[i] - tMin) / len : 0;
    g.w1[i] = w;
    aa += (1 - w) * (1 - w); ab += (1 - w) * w; bb += w * w;
  }
  const det = aa * bb - ab * ab;
  for (let c = 0; c < 4; c++) {
    let ax = 0, bx = 0;
    for (let k = start; k < end; k++) {
      const i = partitionTexels[k], w = g.w1[i], x = px[i * 4 + c];
      ax += (1 - w) * x; bx += w * x;
    }
    if (Math.abs(det) < 1e-9) { e[o + c] = e[o + 4 + c] = clamp255((ax + bx) / count); continue; }
    e[o + c] = clamp255((bb * ax - ab * bx) / det);
    e[o + 4 + c] = clamp255((aa * bx - ab * ax) / det);
  }
  // Bright end first: swap (and turn the weights round) if the fit ran the other way.
  if (e[o] + e[o + 1] + e[o + 2] > e[o + 4] + e[o + 5] + e[o + 6]) {
    for (let c = 0; c < 4; c++) { const t = e[o + c]; e[o + c] = e[o + 4 + c]; e[o + 4 + c] = t; }
    for (let k = start; k < end; k++) { const i = partitionTexels[k]; g.w1[i] = 1 - g.w1[i]; }
  }
  let num = 0, den = 0;
  for (let c = 0; c < 3; c++) { num += e[o + c] * e[o + 4 + c]; den += e[o + 4 + c] * e[o + 4 + c]; }
  const scale = den > 0 ? Math.min(1, Math.max(0, num / den)) : 0;
  for (let c = 0; c < 3; c++) e[o + c] = scale * e[o + 4 + c];
  let residual = 0, l2 = 0;
  for (let c = 0; c < 4; c++) l2 += cw[c] * sq(e[o + 4 + c] - e[o + c]);
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    const w = g.w1[i];
    for (let c = 0; c < 4; c++) residual += cw[c] * sq(px[i * 4 + c] - (e[o + c] + w * (e[o + 4 + c] - e[o + c])));
    g.lam1[i] = l2;
  }
  return residual;
}

/** Fits channel c of partition p on its own (the second plane): ends, weights into g.w2, squared length into g.lam2. */
function fitPlane2(g: Group, p: number, c: number): void {
  let lo = 255, hi = 0;
  const start = p * MAX, end = start + partitionCounts[p];
  for (let k = start; k < end; k++) { const v = px[partitionTexels[k] * 4 + c]; if (v < lo) lo = v; if (v > hi) hi = v; }
  const o = p * 8, len = hi - lo;
  g.ends[o + c] = lo; g.ends[o + 4 + c] = hi;
  for (let k = start; k < end; k++) {
    const i = partitionTexels[k];
    g.w2[i] = len > 0 ? (px[i * 4 + c] - lo) / len : 0;
    g.lam2[i] = cw[c] * len * len;
  }
}

/** The covariance's principal axis (power iteration) into axis. */
function principalAxis(dims: number): void {
  let row = 0, rowNorm = -1;
  for (let d = 0; d < dims; d++) {
    let s = 0;
    for (let e = 0; e < dims; e++) s += cov[d * 4 + e] * cov[d * 4 + e];
    if (s > rowNorm) { rowNorm = s; row = d; }
  }
  axis.fill(0);
  if (rowNorm <= 1e-12 || dims === 1) { axis[0] = 1; return; }
  if (dims === 2) {
    // In two dimensions, the eigenvector of the larger eigenvalue directly (square root only).
    const a = cov[0], b = cov[1], c = cov[5], h = (a - c) / 2, l = (a + c) / 2 + Math.sqrt(h * h + b * b);
    const x0 = b, y0 = l - a, x1 = l - c, y1 = b, n0 = x0 * x0 + y0 * y0, n1 = x1 * x1 + y1 * y1;
    if (n0 >= n1 && n0 > 0) { const n = Math.sqrt(n0); axis[0] = x0 / n; axis[1] = y0 / n; }
    else if (n1 > 0) { const n = Math.sqrt(n1); axis[0] = x1 / n; axis[1] = y1 / n; }
    else axis[a >= c ? 0 : 1] = 1;
    return;
  }
  for (let d = 0; d < dims; d++) axis[d] = cov[row * 4 + d];
  // Power iteration from the row of largest norm, until the axis stops moving (at most 8 steps).
  for (let it = 0; it < 8; it++) {
    let len = 0;
    for (let d = 0; d < dims; d++) {
      let s = 0;
      for (let e = 0; e < dims; e++) s += cov[d * 4 + e] * axis[e];
      tmp[d] = s; len += s * s;
    }
    len = Math.sqrt(len);
    if (len === 0) break;
    let moved = 0;
    for (let d = 0; d < dims; d++) { const v = tmp[d] / len, dv = v - axis[d]; moved += dv * dv; axis[d] = v; }
    if (it > 0 && moved < 1e-12) break;
  }
}

/** x², by multiplication (exponentiation is approximated differently by different engines). */
function sq(x: number): number {
  return x * x;
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

// ---------------------------------------------------------------------------
// Ranking by the model, then encoding in full


/** What the ideal weights w (importance lam) lose along the rows or columns of this grid. */
function axisLoss(w: Float64Array, lam: Float64Array, ax: Axis, rows: boolean, uniform: boolean): number {
  const lines = rows ? fp.bh : fp.bw, step = rows ? 1 : fp.bw;
  let loss = 0;
  for (let l = 0; l < lines; l++) {
    const base = rows ? l * fp.bw : l;
    if (uniform && l > 0) solveFactoredAxisLine(w, base, step, ax);
    else solveAxisLine(w, lam, base, step, ax, false, uniform);
    loss += fittedLineLoss(w, lam, base, step, ax);
  }
  return loss;
}

/** Tridiagonal normal equations of one line, and its solution. */
const tdDiag = new Float64Array(13), tdOff = new Float64Array(13), tdRhs = new Float64Array(13), lineG = new Float64Array(13);
const lineImportance = new Float64Array(13);
/** Coefficients and elimination multipliers reusable across lines of the same axis and uniform importance. */
const nearCoef = new Float64Array(13), farCoef = new Float64Array(13), lower = new Float64Array(13);

/**
 * Weighted least squares of a line of ax.b texel weights (w[base + s · step], importance lam the same way) carried on
 * ax.g grid weights: along one axis each texel blends the two grid weights either side of it, so the normal equations
 * are tridiagonal. Puts the clamped solution into lineG and, when needed for a second axis, the unregularised
 * diagonal (Σ lam · share²) into lineImportance. Floor each texel's importance at 2% of the largest on its line.
 */
function solveAxisLine(
  w: Float64Array, lam: Float64Array, base: number, step: number, ax: Axis, keepImportance: boolean, keepFactor = false,
): void {
  const { b, g, j, frac } = ax;
  let top = 0;
  for (let s = 0; s < b; s++) top = Math.max(top, lam[base + s * step]);
  const floor = 0.02 * top;
  for (let k = 0; k < g; k++) { tdDiag[k] = 0; tdOff[k] = 0; tdRhs[k] = 0; }
  for (let s = 0; s < b; s++) {
    const l = Math.max(floor, lam[base + s * step]), x = w[base + s * step], c = frac[s], a = 1 - c, k = j[s];
    const near = l * a, far = l * c;
    tdDiag[k] += near * a; tdRhs[k] += near * x;
    if (c > 0) { tdDiag[k + 1] += far * c; tdOff[k] += near * c; tdRhs[k + 1] += far * x; }
    if (keepFactor) { nearCoef[s] = near; farCoef[s] = far; }
  }
  // A small ridge keeps a grid weight no texel pulls at 0 (Thomas algorithm, the matrix symmetric).
  const ridge = 1e-9 * top + 1e-12;
  if (keepImportance) for (let k = 0; k < g; k++) lineImportance[k] = tdDiag[k];
  for (let k = 0; k < g; k++) tdDiag[k] += ridge;
  for (let k = 1; k < g; k++) {
    const m = tdOff[k - 1] / tdDiag[k - 1];
    if (keepFactor) lower[k] = m;
    tdDiag[k] -= m * tdOff[k - 1];
    tdRhs[k] -= m * tdRhs[k - 1];
  }
  finishAxisLine(g);
}

/** Same normal equations as the preceding line. Recompute just the right-hand side from its new texel weights. */
function solveFactoredAxisLine(w: Float64Array, base: number, step: number, ax: Axis): void {
  const { b, g, j, frac } = ax;
  for (let k = 0; k < g; k++) tdRhs[k] = 0;
  for (let s = 0; s < b; s++) {
    const x = w[base + s * step], k = j[s];
    tdRhs[k] += nearCoef[s] * x;
    if (frac[s] > 0) tdRhs[k + 1] += farCoef[s] * x;
  }
  for (let k = 1; k < g; k++) tdRhs[k] -= lower[k] * tdRhs[k - 1];
  finishAxisLine(g);
}

function finishAxisLine(g: number): void {
  lineG[g - 1] = tdRhs[g - 1] / tdDiag[g - 1];
  for (let k = g - 2; k >= 0; k--) lineG[k] = (tdRhs[k] - tdOff[k] * lineG[k + 1]) / tdDiag[k];
  for (let k = 0; k < g; k++) lineG[k] = clamp01(lineG[k]);
}

function fittedLineLoss(w: Float64Array, lam: Float64Array, base: number, step: number, ax: Axis): number {
  const { b, j, frac } = ax;
  let loss = 0;
  for (let s = 0; s < b; s++) {
    const c = frac[s], k = j[s];
    const fit = (1 - c) * lineG[k] + (c > 0 ? c * lineG[k + 1] : 0), r = w[base + s * step] - fit;
    loss += lam[base + s * step] * r * r;
  }
  return loss;
}

/** The modelled error of carrying a group's weights on grid gr: rows onto its width plus columns onto its height. */
function gridLoss(g: Group, gr: Grid): number {
  if (gr.full) return 0;
  let lx = 0, ly = 0;
  // Each plane uses a single line length for the texels of a one-partition group.
  const uniform = g.partitions === 1;
  if (gr.gw < fp.bw) {
    lx = g.lossX[gr.gw];
    if (Number.isNaN(lx)) {
      lx = axisLoss(g.w1, g.lam1, gr.ax, true, uniform) + (g.plane2 >= 0 ? axisLoss(g.w2, g.lam2, gr.ax, true, uniform) : 0);
      g.lossX[gr.gw] = lx;
    }
  }
  if (gr.gh < fp.bh) {
    ly = g.lossY[gr.gh];
    if (Number.isNaN(ly)) {
      ly = axisLoss(g.w1, g.lam1, gr.ay, false, uniform) + (g.plane2 >= 0 ? axisLoss(g.w2, g.lam2, gr.ay, false, uniform) : 0);
      g.lossY[gr.gh] = ly;
    }
  }
  return lx + ly;
}

/** What a group's ideal weights lose rounded to the nearest values of each weight range: into g.roundLoss by levels. */
function roundingLosses(g: Group): void {
  for (let t = 0; t < N; t++) wIdx1[t] = Math.round(g.w1[t] * 1024);
  if (g.plane2 >= 0) for (let t = 0; t < N; t++) wIdx2[t] = Math.round(g.w2[t] * 1024);
  for (const levels of WEIGHT_RANGES) {
    const r2 = weightRange(levels).round2, l1 = g.lam1;
    let loss = 0;
    for (let t = 0; t < N; t++) loss += l1[t] * r2[wIdx1[t]];
    if (g.plane2 >= 0) { const l2 = g.lam2; for (let t = 0; t < N; t++) loss += l2[t] * r2[wIdx2[t]]; }
    g.roundLoss[levels] = loss;
  }
}
const WEIGHT_RANGES = [2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32], wIdx1 = new Int32Array(MAX), wIdx2 = new Int32Array(MAX);

const topEst = new Float64Array(FULL_CANDIDATES), topGroup = new Int32Array(FULL_CANDIDATES), topMode = new Int32Array(FULL_CANDIDATES);
let topCount = 0;

function offer(est: number, gi: number, mi: number): void {
  if (topCount === FULL_CANDIDATES && est >= topEst[topCount - 1]) return;
  let k = topCount < FULL_CANDIDATES ? topCount++ : topCount - 1;
  while (k > 0 && topEst[k - 1] > est) { topEst[k] = topEst[k - 1]; topGroup[k] = topGroup[k - 1]; topMode[k] = topMode[k - 1]; k--; }
  topEst[k] = est; topGroup[k] = gi; topMode[k] = mi;
}

// The fallback when the best are all refused: the best estimate among the modes with the most colour levels.
let safeEst = Infinity, safeGroup = -1, safeMode = -1, safeLevels = 0;

function startRanking(): void {
  topCount = 0;
  safeEst = Infinity; safeGroup = -1; safeMode = -1; safeLevels = 0;
}

const RANK_MODE_BITS = 11, RANK_MODE_MASK = (1 << RANK_MODE_BITS) - 1;
const colourCode = new Uint8Array(257), colourStep = new Float64Array(COLOUR_LEVELS.length);
for (let code = 0; code < COLOUR_LEVELS.length; code++) {
  const levels = COLOUR_LEVELS[code];
  colourCode[levels] = code;
  colourStep[code] = 256 / levels;
}

/**
 * The same legal modes as byGrid, in its original iteration order. Each grid header holds its index and mode
 * count in one byte each. Then each word holds an 11-bit mode index and an index into COLOUR_LEVELS.
 * Grids are at most 12 × 12, their modes differ only in weight levels on one plane count, and mode indices are
 * below 2048. Weight levels are shared across plans in modeWeightLevels.
 */
function planForRanking(index: number, dual: boolean): Uint16Array {
  const key = 2 * index + (dual ? 1 : 0);
  const known = fp.rankPlans[key];
  if (known) return known;
  const entries: number[] = [];
  for (let grid = 0; grid < fp.byGrid.length; grid++) {
    const { single, dual: two } = fp.byGrid[grid], header = entries.length;
    entries.push(0);
    for (const m of dual ? two : single) {
      const cl = m.colour[index];
      if (cl !== 0) entries.push((colourCode[cl] << RANK_MODE_BITS) | m.index);
    }
    const count = entries.length - header - 1;
    if (count === 0) entries.pop();
    else entries[header] = (grid << 8) | count;
  }
  const plan = Uint16Array.from(entries);
  fp.rankPlans[key] = plan;
  return plan;
}

/** Offers every legal mode of groups from..to − 1 by its modelled error; returns the least. */
function rank(from: number, to: number): number {
  let least = Infinity;
  for (let gi = from; gi < to; gi++) {
    const g = groups[gi], dual = g.plane2 >= 0, cIndex = colourIndex(g.partitions, g.values, g.mixed);
    const cq = (N * g.chW) / 18, rls = g.roundLoss, residual = g.residual;
    roundingLosses(g);
    const plan = planForRanking(cIndex, dual), modeWeightLevels = fp.modeWeightLevels;
    for (let k = 0; k < plan.length;) {
      const header = plan[k++], grid = fp.byGrid[header >>> 8].grid, end = k + (header & 255);
      // Each mode's estimate but the grid's loss, the least first; the loss only when a mode could still rank.
      let count = 0;
      for (; k < end; k++) {
        const entry = plan[k], mode = entry & RANK_MODE_MASK, code = entry >>> RANK_MODE_BITS, cl = COLOUR_LEVELS[code];
        // Weight rounding: as the ideal weights round, on a smaller grid as much of it as reaches a texel.
        const cStep = colourStep[code], rl = rls[modeWeightLevels[mode]];
        const lb = residual + (grid.full ? rl : rl * grid.spread) + cq * cStep * cStep;
        if (cl > safeLevels || (cl === safeLevels && lb < safeEst)) { safeLevels = cl; safeEst = lb; safeGroup = gi; safeMode = mode; }
        if (topCount === FULL_CANDIDATES && lb >= topEst[topCount - 1]) continue;
        rankLb[count] = lb; rankMode[count] = mode; count++;
      }
      if (count === 0) continue;
      // The grid's loss is at least its unclamped least-squares loss (lossBound): skip the grid if that cannot rank.
      if (topCount === FULL_CANDIDATES && !grid.full) {
        const floor = (grid.gw < fp.bw ? lossBound(g, grid.ax, true) : 0) + (grid.gh < fp.bh ? lossBound(g, grid.ay, false) : 0);
        const limit = topEst[topCount - 1];
        let keep = 0;
        for (let k = 0; k < count; k++) if (rankLb[k] + floor < limit) { rankLb[keep] = rankLb[k]; rankMode[keep] = rankMode[k]; keep++; }
        if (keep === 0) continue;
        count = keep;
      }
      const loss = gridLoss(g, grid);
      for (let k = 0; k < count; k++) {
        const est = rankLb[k] + loss;
        offer(est, gi, rankMode[k]);
        if (est < least) least = est;
      }
    }
  }
  return least;
}
const rankLb = new Float64Array(64), rankMode = new Int32Array(64);

/** The ranked candidates (but `doneGroup` in `doneMode`, encoded already), and the fallback if all were refused. */
function encodeRanked(doneGroup: Group | null, doneMode: Mode | null): void {
  descend = false;
  for (let i = 0; i < topCount; i++) {
    const g = groups[topGroup[i]], m = fp.modes[topMode[i]];
    if (g !== doneGroup || m !== doneMode) encodeCandidate(g, m);
  }
  if (bestErr === Infinity && safeGroup >= 0) encodeCandidate(groups[safeGroup], fp.modes[safeMode]);
}

/** The best candidate once more, on a smaller grid, with its stored weights refined one by one. */
function refineBest(): void {
  if (bestErr === Infinity && safeGroup >= 0) { descend = false; encodeCandidate(groups[safeGroup], fp.modes[safeMode]); }
  if (bestGroup !== null && bestMode !== null && !bestMode.grid.full) {
    descend = true;
    encodeCandidate(bestGroup, bestMode);
  }
}
/** Whether chooseWeights refines a smaller grid's stored weights one by one; the candidate that is best so far. */
let descend = false, bestGroup: Group | null = null, bestMode: Mode | null = null;

// ---------------------------------------------------------------------------
// One candidate in full

const sw1 = new Uint8Array(64), sw2 = new Uint8Array(64);
/** Effective weights per texel (0..64), planes 1 and 2. */
const tw1 = new Int32Array(MAX), tw2 = new Int32Array(MAX);
const gridW = new Float64Array(64), rowsW = new Float64Array(MAX), rowsLam = new Float64Array(MAX);
const fitEnds = new Float64Array(32);
/** Decoded endpoints (8 per partition) and stored colour values (by partition). */
const dec = new Int32Array(32), decTry = new Int32Array(8);
const stored = new Int32Array(18), storedTry = new Int32Array(8);
const unqTry = new Int32Array(8);
const chosenCems = [0, 0, 0, 0];
let candPlane2 = -1;

/** Least-squares grid weights (0..1, clamped) for texel weights w: each row onto the grid's width, then each column. */
function decimate(gr: Grid, w: Float64Array, lam: Float64Array, out: Float64Array): void {
  const { bw, bh } = fp;
  if (gr.full) { for (let t = 0; t < N; t++) out[t] = w[t]; return; }
  const gw = gr.gw, gh = gr.gh;
  // Each row onto the grid's width (weighted by importance), then each column of that onto its height, weighted by
  // what each value gathered.
  for (let y = 0; y < bh; y++) {
    if (gw === bw) { for (let x = 0; x < bw; x++) { rowsW[y * gw + x] = w[y * bw + x]; rowsLam[y * gw + x] = lam[y * bw + x]; } continue; }
    solveAxisLine(w, lam, y * bw, 1, gr.ax, true);
    for (let k = 0; k < gw; k++) { rowsW[y * gw + k] = lineG[k]; rowsLam[y * gw + k] = lineImportance[k]; }
  }
  for (let k = 0; k < gw; k++) {
    if (gh === bh) { for (let y = 0; y < bh; y++) out[y * gw + k] = clamp01(rowsW[y * gw + k]); continue; }
    solveAxisLine(rowsW, rowsLam, k, gw, gr.ay, false);
    for (let l = 0; l < gh; l++) out[l * gw + k] = clamp01(lineG[l]);
  }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Encodes group g in mode m in full, keeping it in `best` if it is the best so far. */
function encodeCandidate(g: Group, m: Mode): void {
  const gr = m.grid, wr = weightRange(m.levels), dual = m.dual;
  const cl = m.colour[colourIndex(g.partitions, g.values, g.mixed)], cr = colourRange(cl);
  partitions = g.partitions; partitionSeed = g.seed;
  labels.set(g.labels.subarray(0, N));
  candPlane2 = dual ? g.plane2 : -1;
  setPlaneChannels();
  // Weights: the ideal ones carried on the grid, quantised.
  decimate(gr, g.w1, g.lam1, gridW);
  for (let j = 0; j < gr.count; j++) sw1[j] = nearest(wr, gridW[j] * 64);
  if (dual) {
    decimate(gr, g.w2, g.lam2, gridW);
    for (let j = 0; j < gr.count; j++) sw2[j] = nearest(wr, gridW[j] * 64);
  }
  fitEnds.set(g.ends);
  effectiveWeights(gr, wr, dual);
  // On a smaller grid the weights change only by the refinement: without it a second pass would repeat the first.
  const passes = gr.full || descend ? 2 : 1;
  for (let it = 0; it < passes; it++) {
    refitEndpoints(g, dual);
    if (!quantiseEndpoints(g, cr)) return;
    chooseWeights(gr, wr, dual);
    // A full grid: the weights were chosen by their errors, which sum to the block's.
    const e = gr.full ? chosenErr : blockError();
    if (e < bestErr) {
      bestErr = e; bestGroup = g; bestMode = m;
      writeBlock(best, m, g, cl, dual);
    }
    if (e === 0) return;
  }
}

/** Texel weights 0..64 from the stored grid weights: tw1, tw2. */
function effectiveWeights(gr: Grid, wr: Range, dual: boolean): void {
  const unq = wr.unq, index = gr.index, factor = gr.factor;
  for (let t = 0; t < N; t++) {
    const o = t * 4;
    tw1[t] = (unq[sw1[index[o]]] * factor[o] + unq[sw1[index[o + 1]]] * factor[o + 1] + unq[sw1[index[o + 2]]] * factor[o + 2]
      + unq[sw1[index[o + 3]]] * factor[o + 3] + 8) >> 4;
    if (dual) {
      tw2[t] = (unq[sw2[index[o]]] * factor[o] + unq[sw2[index[o + 1]]] * factor[o + 1] + unq[sw2[index[o + 2]]] * factor[o + 2]
        + unq[sw2[index[o + 3]]] * factor[o + 3] + 8) >> 4;
    }
  }
}

/** Least-squares endpoints of each partition and channel for the texel weights in tw1 / tw2: into fitEnds. */
function refitEndpoints(g: Group, dual: boolean): void {
  for (let p = 0; p < partitions; p++) {
    const f = g.formats[p], chans = chansOf(f);
    for (const c of chans) {
      const tw = dual && c === g.plane2 ? tw2 : tw1;
      let aa = 0, ab = 0, bb = 0, ax = 0, bx = 0;
      for (let t = 0; t < N; t++) {
        if (labels[t] !== p) continue;
        const b = tw[t] / 64, a = 1 - b, x = c < 0 ? (px[t * 4] + px[t * 4 + 1] + px[t * 4 + 2]) / 3 : px[t * 4 + c];
        aa += a * a; ab += a * b; bb += b * b; ax += a * x; bx += b * x;
      }
      const det = aa * bb - ab * ab;
      if (Math.abs(det) < 1e-9) continue;
      const e0 = clamp255((bb * ax - ab * bx) / det), e1 = clamp255((aa * bx - ab * ax) / det), o = p * 8;
      if (c < 0) { fitEnds[o] = fitEnds[o + 1] = fitEnds[o + 2] = e0; fitEnds[o + 4] = fitEnds[o + 5] = fitEnds[o + 6] = e1; }
      else { fitEnds[o + c] = e0; fitEnds[o + 4 + c] = e1; }
    }
    // A scale form: the dark end on the line from the origin to the bright one.
    if (f.origin) {
      const o = p * 8;
      let num = 0, den = 0;
      for (let c = 0; c < 3; c++) { num += fitEnds[o + c] * fitEnds[o + 4 + c]; den += fitEnds[o + 4 + c] * fitEnds[o + 4 + c]; }
      const s = den > 0 ? Math.min(1, Math.max(0, num / den)) : 0;
      for (let c = 0; c < 3; c++) fitEnds[o + c] = s * fitEnds[o + 4 + c];
    }
  }
}
const CH_RG = [0, 1], CH_L = [-1], CH_LA = [-1, 3], CH_RGB = [0, 1, 2], CH_RGBA = [0, 1, 2, 3];

// ---------------------------------------------------------------------------
// Endpoint quantisation

/** Per partition: Σ (1 − w)², Σ w (1 − w) and Σ w² of its texels' weights, by plane (for the endpoint error proxy). */
const moments = new Float64Array(4 * 6);

/** Quantises each partition's endpoints in the best of the format's modes: stored, dec, chosenCems. False if none fits. */
function quantiseEndpoints(g: Group, cr: Range): boolean {
  const dual = g.plane2 >= 0;
  moments.fill(0);
  for (let t = 0; t < N; t++) {
    const p = labels[t], b1 = tw1[t] / 64, b2 = tw2[t] / 64;
    moments[p * 6] += (1 - b1) * (1 - b1); moments[p * 6 + 1] += b1 * (1 - b1); moments[p * 6 + 2] += b1 * b1;
    if (dual) { moments[p * 6 + 3] += (1 - b2) * (1 - b2); moments[p * 6 + 4] += b2 * (1 - b2); moments[p * 6 + 5] += b2 * b2; }
  }
  let at = 0;
  for (let p = 0; p < partitions; p++) {
    const f = g.formats[p];
    let bestE = Infinity, bestCem = -1;
    for (const cem of f.cems) {
      // One mode shared by the partitions: the first chooses it.
      if (!g.mixed && p > 0 && cem !== chosenCems[0]) continue;
      if (!encodeEndpoints(cem, cr, p, g.plane2)) continue;
      const e = proxyError(p, g.plane2);
      if (e < bestE) {
        bestE = e; bestCem = cem;
        for (let i = 0; i < f.values; i++) stored[at + i] = storedTry[i];
        for (let i = 0; i < 8; i++) dec[p * 8 + i] = decTry[i];
      }
    }
    if (bestCem < 0) return false;
    chosenCems[p] = bestCem;
    at += f.values;
  }
  return true;
}

/** The endpoint error, weighted by how much each endpoint reaches the partition's texels. */
function proxyError(p: number, plane2: number): number {
  let e = 0;
  const o = p * 8;
  for (let c = 0; c < 4; c++) {
    if (cw[c] === 0) continue;
    const mo = c === plane2 ? p * 6 + 3 : p * 6;
    const d0 = decTry[c] - fitEnds[o + c], d1 = decTry[4 + c] - fitEnds[o + 4 + c];
    e += cw[c] * (moments[mo] * d0 * d0 + 2 * moments[mo + 1] * d0 * d1 + moments[mo + 2] * d1 * d1);
  }
  return e;
}

/**
 * Stored values for partition p's endpoints (fitEnds) in mode `cem` and colour range cr: storedTry, decoded into
 * decTry. False when the mode cannot hold them (a base + offset beyond its offsets, an alpha that must be exact).
 */
function encodeEndpoints(cem: number, cr: Range, p: number, plane2: number): boolean {
  const o = p * 8, e = fitEnds;
  const lum0 = (e[o] + e[o + 1] + e[o + 2]) / 3, lum1 = (e[o + 4] + e[o + 5] + e[o + 6]) / 3;
  switch (cem) {
    case 0:
      pairDirect(cr, lum0, lum1, 0);
      break;
    case 4:
      pairDirect(cr, lum0, lum1, 0);
      pairDirect(cr, e[o + 3], e[o + 7], 2);
      break;
    case 8: case 12:
      for (let c = 0; c < 3; c++) pairDirect(cr, e[o + c], e[o + 4 + c], 2 * c);
      if (cem === 12) pairDirect(cr, e[o + 3], e[o + 7], 6);
      if (!keepOrder(cr)) return false;
      break;
    case 1:
      if (!lumBaseOffset(cr, lum0, lum1)) return false;
      break;
    case 5: case 9: case 13: {
      const pairs: number[][] = cem === 5 ? [[lum0, lum1], [e[o + 3], e[o + 7]]] : [[e[o], e[o + 4]], [e[o + 1], e[o + 5]], [e[o + 2], e[o + 6]]];
      if (cem === 13) pairs.push([e[o + 3], e[o + 7]]);
      for (let k = 0; k < pairs.length; k++) if (!pairBaseOffset(cr, pairs[k][0], pairs[k][1], 2 * k)) return false;
      if (cem !== 5 && !offsetsNonNegative(cr)) return false;
      break;
    }
    case 6: case 10: {
      for (let c = 0; c < 3; c++) storedTry[c] = nearest(cr, e[o + 4 + c]);
      let num = 0, den = 0;
      for (let c = 0; c < 3; c++) { const u = cr.unq[storedTry[c]]; num += e[o + c] * u; den += u * u; }
      storedTry[3] = nearest(cr, den > 0 ? (256 * num) / den : 0);
      if (cem === 10) { storedTry[4] = nearest(cr, e[o + 3]); storedTry[5] = nearest(cr, e[o + 7]); }
      // The scale one stored value either side.
      let bestS = storedTry[3], bestE = Infinity;
      const r = cr.rank[storedTry[3]];
      for (let k = Math.max(0, r - 1); k <= Math.min(cr.levels - 1, r + 1); k++) {
        storedTry[3] = cr.sorted[k];
        decodeTry(cem, cr);
        const err = proxyError(p, plane2);
        if (err < bestE) { bestE = err; bestS = cr.sorted[k]; }
      }
      storedTry[3] = bestS;
      break;
    }
    default:
      return false;
  }
  decodeTry(cem, cr);
  if (rgMode && (decTry[2] !== 0 || decTry[6] !== 0)) return false;
  if (flatAlpha >= 0 && (decTry[3] !== flatAlpha || decTry[7] !== flatAlpha)) return false;
  return true;
}

function decodeTry(cem: number, cr: Range): void {
  const n = ((cem >> 2) + 1) * 2;
  for (let i = 0; i < n; i++) unqTry[i] = cr.unq[storedTry[i]];
  astcEndpoints(cem, unqTry, 0, decTry);
}

/** Two directly stored values, nearest to targets a and b, into storedTry[i] and [i + 1]. */
function pairDirect(cr: Range, a: number, b: number, i: number): void {
  storedTry[i] = nearest(cr, a);
  storedTry[i + 1] = nearest(cr, b);
}

/**
 * Modes 8 and 12 read their endpoints in order only when the second end's RGB sum is at least the first's (else they
 * blue-contract them). The lines run dark to bright, so only rounding can break it: raise the second end a step.
 */
function keepOrder(cr: Range): boolean {
  for (let c = 0; ; c = (c + 1) % 3) {
    let s0 = 0, s1 = 0;
    for (let k = 0; k < 3; k++) { s0 += cr.unq[storedTry[2 * k]]; s1 += cr.unq[storedTry[2 * k + 1]]; }
    if (s1 >= s0) return true;
    const r = cr.rank[storedTry[2 * c + 1]];
    if (r + 1 < cr.levels) storedTry[2 * c + 1] = cr.sorted[r + 1];
    else if (c === 2 && [0, 1, 2].every((k) => cr.rank[storedTry[2 * k + 1]] === cr.levels - 1)) return false;
  }
}

/**
 * Base + offset (bit_transfer_signed): the decoded base is (u0 >> 1) | (u1 & 0x80), the offset the signed 6 bits
 * (u1 >> 1) & 0x3f. Stored values for targets base a and end b into storedTry[i], [i + 1]; false when b − a is beyond
 * −32..31 by more than rounding can cover.
 */
function pairBaseOffset(cr: Range, a: number, b: number, i: number): boolean {
  let bestE = Infinity, bv0 = 0, bv1 = 0;
  const base = Math.round(a);
  for (const top of base >= 120 && base <= 135 ? [0, 0x80] : [base & 0x80]) {
    // Stored values for v0 whose u0 >> 1 lies near the base's low 7 bits.
    const low = Math.min(127, Math.max(0, (top ? base - 128 : base)));
    const r0 = cr.rank[nearest(cr, low * 2 + 0.5)];
    for (let k0 = Math.max(0, r0 - 1); k0 <= Math.min(cr.levels - 1, r0 + 1); k0++) {
      const v0 = cr.sorted[k0], decodedBase = (cr.unq[v0] >> 1) | top;
      const off = Math.round(b - decodedBase);
      if (off < -40 || off > 39) continue;
      // Stored values for v1 with the top bit and an offset near the target.
      const want = top | ((Math.min(31, Math.max(-32, off)) & 0x3f) << 1);
      const r1 = cr.rank[nearest(cr, want)];
      for (let k1 = Math.max(0, r1 - 2); k1 <= Math.min(cr.levels - 1, r1 + 2); k1++) {
        const v1 = cr.sorted[k1], u1 = cr.unq[v1];
        if ((u1 & 0x80) !== top) continue;
        let o6 = (u1 >> 1) & 0x3f;
        if (o6 & 0x20) o6 -= 0x40;
        const d0 = decodedBase - a, d1 = clamp255(decodedBase + o6) - b, err = d0 * d0 + d1 * d1;
        if (err < bestE) { bestE = err; bv0 = v0; bv1 = v1; }
      }
    }
  }
  if (bestE === Infinity) return false;
  storedTry[i] = bv0; storedTry[i + 1] = bv1;
  return true;
}

/** Modes 9 and 13 take the direct order only when the RGB offsets sum to 0 or more. */
function offsetsNonNegative(cr: Range): boolean {
  let s = 0;
  for (let c = 0; c < 3; c++) {
    let o6 = (cr.unq[storedTry[2 * c + 1]] >> 1) & 0x3f;
    if (o6 & 0x20) o6 -= 0x40;
    s += o6;
  }
  return s >= 0;
}

/** Mode 1: L0 = (u0 >> 2) | (u1 & 0xc0), L1 = L0 + (u1 & 0x3f) (at most 255). */
function lumBaseOffset(cr: Range, a: number, b: number): boolean {
  const base = Math.round(a), off = Math.round(b - a);
  if (off < 0 || off > 70) return false;
  let bestE = Infinity, bv0 = 0, bv1 = 0;
  // The top two bits of L0 come from u1: the base's own, and those of the quarter next to it when the base is near its edge.
  const tops = [base & 0xc0];
  if ((base & 0x3f) < 8 && base >= 64) tops.push((base - 64) & 0xc0);
  if ((base & 0x3f) > 55 && base < 192) tops.push((base + 64) & 0xc0);
  for (const top of tops) {
    const low = Math.min(63, Math.max(0, base - top));
    const r0 = cr.rank[nearest(cr, low * 4 + 1.5)];
    for (let k0 = Math.max(0, r0 - 1); k0 <= Math.min(cr.levels - 1, r0 + 1); k0++) {
      const v0 = cr.sorted[k0], l0 = (cr.unq[v0] >> 2) | top;
      const r1 = cr.rank[nearest(cr, top | Math.min(63, Math.max(0, Math.round(b - l0))))];
      for (let k1 = Math.max(0, r1 - 2); k1 <= Math.min(cr.levels - 1, r1 + 2); k1++) {
        const v1 = cr.sorted[k1], u1 = cr.unq[v1];
        if ((u1 & 0xc0) !== top) continue;
        const l1 = Math.min(255, l0 + (u1 & 0x3f)), err = sq(l0 - a) + sq(l1 - b);
        if (err < bestE) { bestE = err; bv0 = v0; bv1 = v1; }
      }
    }
  }
  if (bestE === Infinity) return false;
  storedTry[0] = bv0; storedTry[1] = bv1;
  return true;
}

// ---------------------------------------------------------------------------
// Weights against the decoded endpoints, and the exact error

/** Per partition and channel: 64 · C0 + 32 and C1 − C0 of the widened (16-bit) endpoints, so C = (a + d · i) >> 6. */
const wideA = new Int32Array(16), wideD = new Int32Array(16);

function widen(): void {
  for (let p = 0; p < partitions; p++) {
    for (let c = 0; c < 4; c++) {
      const e0 = dec[p * 8 + c], e1 = dec[p * 8 + 4 + c];
      const c0 = srgbMode ? (e0 << 8) | 0x80 : e0 * 257, c1 = srgbMode ? (e1 << 8) | 0x80 : e1 * 257;
      wideA[p * 4 + c] = c0 * 64 + 32;
      wideD[p * 4 + c] = c1 - c0;
    }
  }
}

/** Error of texel t at weights i1 (plane 1) and i2 (plane 2, channel candPlane2), in 8-bit units squared (weighted). */
function texelError(t: number, i1: number, i2: number): number {
  const p4 = labels[t] * 4, x = t * 4;
  let e = 0;
  for (let c = 0; c < 4; c++) {
    const w = cw[c];
    if (w === 0) continue;
    const C = (wideA[p4 + c] + wideD[p4 + c] * (c === candPlane2 ? i2 : i1)) >> 6;
    const d = srgbMode ? (C >> 8) - px[x + c] : C / 257 - px[x + c];
    e += w * d * d;
  }
  return e;
}

/** Channels counted on each plane for the candidate in hand: plane 1 from index 0, plane 2 from 5 (−1 ends each). */
const planeCh = new Int32Array(8);

function setPlaneChannels(): void {
  let k = 0;
  for (let c = 0; c < 4; c++) if (cw[c] > 0 && c !== candPlane2) planeCh[k++] = c;
  planeCh[k] = -1;
  planeCh[5] = candPlane2 >= 0 && cw[candPlane2] > 0 ? candPlane2 : -1;
  planeCh[6] = -1;
}

/** Error of texel t's channels on one plane (1 or 2) at weight i. */
function planeError(t: number, i: number, plane: number): number {
  const p4 = labels[t] * 4, x = t * 4;
  let e = 0;
  for (let k = plane === 1 ? 0 : 5; ; k++) {
    const c = planeCh[k];
    if (c < 0) break;
    const C = (wideA[p4 + c] + wideD[p4 + c] * i) >> 6;
    const d = srgbMode ? (C >> 8) - px[x + c] : C / 257 - px[x + c];
    e += cw[c] * d * d;
  }
  return e;
}

/** Per texel: the infill sum (Σ weight · factor + 8) and the error, on the plane being refined. */
const sumT = new Int32Array(MAX), errT = new Float64Array(MAX);

/** Each stored weight chosen again against the decoded endpoints (dec): sw1, sw2, tw1, tw2. */
function chooseWeights(gr: Grid, wr: Range, dual: boolean): void {
  widen();
  if (gr.full) {
    chosenErr = 0;
    for (let t = 0; t < N; t++) {
      sw1[t] = bestTexelWeight(t, wr, 1);
      if (dual) sw2[t] = bestTexelWeight(t, wr, 2);
    }
    effectiveWeights(gr, wr, dual);
    return;
  }
  // A smaller grid: move each stored weight a step either way while that lowers the error of the texels it reaches.
  if (!descend) return;
  const unq = wr.unq, index = gr.index, factor = gr.factor;
  for (let plane = 1; plane <= (dual ? 2 : 1); plane++) {
    const sw = plane === 1 ? sw1 : sw2, tw = plane === 1 ? tw1 : tw2;
    for (let t = 0; t < N; t++) {
      const o = t * 4;
      sumT[t] = unq[sw[index[o]]] * factor[o] + unq[sw[index[o + 1]]] * factor[o + 1] + unq[sw[index[o + 2]]] * factor[o + 2]
        + unq[sw[index[o + 3]]] * factor[o + 3] + 8;
      tw[t] = sumT[t] >> 4;
      errT[t] = planeError(t, tw[t], plane);
    }
    for (let j = 0; j < gr.count; j++) {
      const now = sw[j], r = wr.rank[now], u = unq[now], k0 = gr.start[j], k1 = gr.start[j + 1];
      let bestV = now, bestD = 0;
      for (let k = r - 1; k <= r + 1; k += 2) {
        if (k < 0 || k >= wr.levels) continue;
        const v = wr.sorted[k], du = unq[v] - u;
        let delta = 0;
        for (let q = k0; q < k1; q++) {
          const t = gr.texel[q];
          delta += planeError(t, (sumT[t] + du * gr.tf[q]) >> 4, plane) - errT[t];
        }
        if (delta < bestD) { bestD = delta; bestV = v; }
      }
      if (bestV === now) continue;
      sw[j] = bestV;
      const du = unq[bestV] - u;
      for (let q = k0; q < k1; q++) {
        const t = gr.texel[q];
        sumT[t] += du * gr.tf[q];
        tw[t] = sumT[t] >> 4;
        errT[t] = planeError(t, tw[t], plane);
      }
    }
  }
}

/** The stored weight that decodes texel t best on one plane. */
function bestTexelWeight(t: number, wr: Range, plane: number): number {
  // The weight along the decoded line, then the stored values either side of it and one further.
  const p = labels[t];
  let num = 0, den = 0;
  for (let c = 0; c < 4; c++) {
    if (cw[c] === 0 || (plane === 2) !== (c === candPlane2)) continue;
    const a = dec[p * 8 + c], d = dec[p * 8 + 4 + c] - a;
    num += cw[c] * (px[t * 4 + c] - a) * d; den += cw[c] * d * d;
  }
  const ideal = den > 0 ? Math.min(64, Math.max(0, (64 * num) / den)) : 0;
  // The two stored values either side of it, then onward the way the error falls.
  const lo = wr.rank[wr.below[Math.floor(ideal)]], hi = lo + 1 < wr.levels ? lo + 1 : lo;
  let k = lo, e = planeError(t, wr.unq[wr.sorted[lo]], plane);
  if (hi !== lo) {
    const eh = planeError(t, wr.unq[wr.sorted[hi]], plane);
    if (eh < e) {
      k = hi; e = eh;
      for (let up = hi + 1; up < wr.levels; up++) { const eu = planeError(t, wr.unq[wr.sorted[up]], plane); if (eu >= e) break; k = up; e = eu; }
      chosenErr += e;
      return wr.sorted[k];
    }
  }
  for (let down = lo - 1; down >= 0; down--) { const ed = planeError(t, wr.unq[wr.sorted[down]], plane); if (ed >= e) break; k = down; e = ed; }
  chosenErr += e;
  return wr.sorted[k];
}
/** The summed error of the weights bestTexelWeight chose (both planes): the block's error on a full grid. */
let chosenErr = 0;

function blockError(): number {
  widen();
  let e = 0;
  for (let t = 0; t < N; t++) e += texelError(t, tw1[t], tw2[t]);
  return e;
}

// ---------------------------------------------------------------------------
// Writing blocks

const bits = new Uint8Array(128);

function putBits(at: number, v: number, n: number): void {
  for (let i = 0; i < n; i++) bits[at + i] = (v >> i) & 1;
}

function flush(out: Uint8Array, o: number): void {
  for (let i = 0; i < 16; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) b |= bits[i * 8 + k] << k;
    out[o + i] = b;
  }
}

function writeVoidExtent(out: Uint8Array, o: number): void {
  bits.fill(0);
  putBits(0, 0x1fc, 9);
  putBits(10, 3, 2);
  // No extent: all coordinates ones.
  for (let i = 12; i < 64; i++) bits[i] = 1;
  for (let c = 0; c < 4; c++) putBits(64 + 16 * c, px[c] * 257, 16);
  flush(out, o);
}

const weightStore = new Uint8Array(64);

function writeBlock(out: Uint8Array, m: Mode, g: Group, colourLevels: number, dual: boolean): void {
  bits.fill(0);
  putBits(0, m.bits, 11);
  putBits(11, partitions - 1, 2);
  let extra = 0, extraBits = 0;
  if (partitions === 1) putBits(13, chosenCems[0], 4);
  else if (!g.mixed) { putBits(13, partitionSeed, 10); putBits(23, chosenCems[0] << 2, 6); }
  else {
    // A mode per partition: the lowest class + 1, then a class bit per partition (0 lowest, 1 the next), then each
    // mode's low two bits; the first six bits at 23, the rest just below the weights.
    let base = 3;
    for (let p = 0; p < partitions; p++) base = Math.min(base, chosenCems[p] >> 2);
    let all = base + 1;
    for (let p = 0; p < partitions; p++) {
      all |= ((chosenCems[p] >> 2) - base) << (2 + p);
      all |= (chosenCems[p] & 3) << (2 + partitions + 2 * p);
    }
    putBits(13, partitionSeed, 10);
    putBits(23, all & 0x3f, 6);
    extra = all >> 6; extraBits = 3 * partitions - 4;
  }
  // Weights from bit 127 down, both planes of a grid point together.
  const count = m.grid.count * (dual ? 2 : 1);
  for (let j = 0; j < m.grid.count; j++) {
    if (dual) { weightStore[j * 2] = sw1[j]; weightStore[j * 2 + 1] = sw2[j]; } else weightStore[j] = sw1[j];
  }
  stream.fill(0);
  const wb = iseWrite(weightStore, count, m.levels);
  for (let i = 0; i < wb; i++) bits[127 - i] = stream[i];
  if (extraBits > 0) putBits(128 - wb - extraBits, extra, extraBits);
  if (dual) putBits(128 - wb - extraBits - 2, g.plane2, 2);
  stream.fill(0);
  const values = g.values, start = partitions === 1 ? 17 : 29;
  const cb = iseWrite(stored, values, colourLevels);
  for (let i = 0; i < cb; i++) bits[start + i] = stream[i];
  flush(out, 0);
}
