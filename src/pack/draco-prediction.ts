// Prediction schemes and their transforms for Draco attributes, written from
// the Draco bitstream specification (version 2.2): "Prediction Decoder",
// "Parallelogram Prediction Decoder", "Multi Parallelogram Prediction
// Decoder", "TexCoords Prediction Decoder", "Normal Prediction Decoder",
// "Prediction Normal Transform" and "Prediction Wrap Transform".
//
// Values are the portable attribute's integers. The pseudocode computes in C
// integers: products and sums that can pass 2^53 (the texture coordinate
// predictor's 64-bit arithmetic, the normal predictor's cross products) are
// done exactly, in BigInt wrapped to 64 bits where a fast check cannot rule
// the overflow out, and every division truncates toward zero.

import { RabsReader } from './draco-entropy.ts';
import type { DracoReader, Fail, Meter } from './draco-entropy.ts';
import { next, previous } from './draco-connectivity.ts';

export const PREDICTION_NONE = -2;
export const PREDICTION_DIFFERENCE = 0;
export const MESH_PREDICTION_PARALLELOGRAM = 1;
export const MESH_PREDICTION_CONSTRAINED_MULTI_PARALLELOGRAM = 4;
export const MESH_PREDICTION_TEX_COORDS_PORTABLE = 5;
export const MESH_PREDICTION_GEOMETRIC_NORMAL = 6;

export const PREDICTION_TRANSFORM_WRAP = 1;
export const PREDICTION_TRANSFORM_NORMAL_OCTAHEDRON_CANONICALIZED = 3;

const MAX_PARALLELOGRAMS = 4;

export const SCHEME_NAMES: Record<number, string> = {
  [PREDICTION_NONE]: 'none',
  [PREDICTION_DIFFERENCE]: 'difference',
  [MESH_PREDICTION_PARALLELOGRAM]: 'parallelogram',
  [MESH_PREDICTION_CONSTRAINED_MULTI_PARALLELOGRAM]: 'constrained multi-parallelogram',
  [MESH_PREDICTION_TEX_COORDS_PORTABLE]: 'texture coordinates',
  [MESH_PREDICTION_GEOMETRIC_NORMAL]: 'geometric normal',
};

/** What a mesh prediction scheme reads of the mesh: one attribute decoder's view of the corner table. */
export interface PredictionMesh {
  /** encoded_attribute_value_index_to_corner_map: the corner of each entry, in decoding order. */
  entryCorner: Int32Array;
  /** vertex_to_encoded_attribute_value_index_map: the entry of each of this decoder's vertices, −1 when none. */
  vertexEntry: Int32Array;
  /** CornerToVert for this decoder. */
  cornerVertex: Int32Array;
  /** Opposite(att_dec, c): −1 across a seam of this decoder or a boundary. */
  opposite: (c: number) => number;
  /** GetPositionForEntryId: the quantized position (three integers) of an entry's corner into `out`. */
  position: (entry: number, out: number[]) => void;
  meter: Meter;
}

const swingLeft = (m: PredictionMesh, c: number): number => next(m.opposite(next(c)));
const swingRight = (m: PredictionMesh, c: number): number => previous(m.opposite(previous(c)));

// ---------------------------------------------------------------------------
// Transforms

/** PredictionSchemeTransform_ComputeOriginalValue: original = transform(prediction, correction). */
export interface Transform {
  type: number;
  /** The normal octahedron transform's grid, which the geometric normal prediction shares. */
  grid?: OctahedralGrid;
  apply(pred: ArrayLike<number>, predAt: number, corr: Int32Array, at: number, out: Int32Array, components: number): void;
}

/** ParseWrapTransformData and PredictionSchemeWrapDecodingTransform_ComputeOriginalValue. */
function wrapTransform(min: number, max: number, fail: Fail): Transform {
  if (min > max) fail(`wrap transform range [${min}, ${max}] is empty`);
  const span = 1 + max - min;
  return {
    type: PREDICTION_TRANSFORM_WRAP,
    apply(pred, predAt, corr, at, out, components) {
      for (let i = 0; i < components; i++) {
        let p = pred[predAt + i];
        p = p > max ? max : p < min ? min : p;
        let v = p + corr[at + i];
        if (v > max) v -= span;
        else if (v < min) v += span;
        out[at + i] = v;
      }
    },
  };
}

function mostSignificantBit(n: number): number {
  return n <= 0 ? -1 : 31 - Math.clz32(n);
}

export interface OctahedralGrid {
  maxQuantized: number;
  maxValue: number;
  center: number;
}

/** The octahedral grid of a normal: MostSignificantBit(max_q_val) + 1 bits, values 0 to maxValue, center in the middle. */
export function octahedralGrid(maxQuantized: number, fail: Fail): OctahedralGrid {
  const bits = mostSignificantBit(maxQuantized) + 1;
  if (bits < 2 || bits > 30) fail(`normal transform has max_q_val ${maxQuantized}, which gives ${bits} bits; 2 to 30 are possible`);
  const q = (1 << bits) - 1;
  return { maxQuantized: q, maxValue: q - 1, center: (q - 1) / 2 };
}

/** PredictionSchemeNormalOctahedronCanonicalizedDecodingTransform_ComputeOriginalValue. */
function octahedronTransform(maxQ: number, fail: Fail): Transform {
  const grid = octahedralGrid(maxQ, fail);
  const { maxQuantized, center } = grid;
  const modMax = (x: number): number => (x > center ? x - maxQuantized : x < -center ? x + maxQuantized : x);
  return {
    type: PREDICTION_TRANSFORM_NORMAL_OCTAHEDRON_CANONICALIZED,
    grid,
    apply(pred, predAt, corr, at, out) {
      let s = pred[predAt] - center, t = pred[predAt + 1] - center;
      const inDiamond = Math.abs(s) + Math.abs(t) <= center;
      if (!inDiamond) [s, t] = invertDiamond(s, t, center);
      const bottomLeft = (s === 0 && t === 0) || (s < 0 && t <= 0);
      const rotation = rotationCount(s, t);
      if (!bottomLeft) [s, t] = rotate(s, t, rotation);
      let os = modMax(s + corr[at]), ot = modMax(t + corr[at + 1]);
      if (!bottomLeft) [os, ot] = rotate(os, ot, (4 - rotation) % 4);
      if (!inDiamond) [os, ot] = invertDiamond(os, ot, center);
      out[at] = os + center;
      out[at + 1] = ot + center;
    },
  };
}

function invertDiamond(s: number, t: number, center: number): [number, number] {
  let signS: number, signT: number;
  if (s >= 0 && t >= 0) signS = signT = 1;
  else if (s <= 0 && t <= 0) signS = signT = -1;
  else {
    signS = s > 0 ? 1 : -1;
    signT = t > 0 ? 1 : -1;
  }
  const cs = signS * center, ct = signT * center;
  let ss = 2 * s - cs, tt = 2 * t - ct;
  if (signS * signT >= 0) [ss, tt] = [-tt, -ss];
  else [ss, tt] = [tt, ss];
  return [Math.trunc((ss + cs) / 2), Math.trunc((tt + ct) / 2)];
}

function rotationCount(x: number, y: number): number {
  if (x === 0) return y === 0 ? 0 : y > 0 ? 3 : 1;
  if (x > 0) return y >= 0 ? 2 : 1;
  return y <= 0 ? 0 : 3;
}

function rotate(x: number, y: number, count: number): [number, number] {
  switch (count) {
    case 1: return [y, -x];
    case 2: return [-x, -y];
    case 3: return [-y, x];
    default: return [x, y];
  }
}

/** DecodeTransformData for the given transform type. */
export function readTransform(r: DracoReader, type: number, what: string): Transform {
  if (type === PREDICTION_TRANSFORM_WRAP) {
    const min = r.i32(`${what} wrap minimum`);
    const max = r.i32(`${what} wrap maximum`);
    return wrapTransform(min, max, r.fail);
  }
  if (type === PREDICTION_TRANSFORM_NORMAL_OCTAHEDRON_CANONICALIZED) {
    const maxQ = r.i32(`${what} normal transform max_q_val`);
    r.i32(`${what} normal transform center`);
    return octahedronTransform(maxQ, r.fail);
  }
  return r.fail(`${what} has prediction transform ${type}; the specification defines 1 (wrap) and 3 (normal octahedron canonicalized)`);
}

// ---------------------------------------------------------------------------
// Prediction data (DecodePredictionData)

/** What a scheme reads beside its transform: crease flags, orientations or flip bits. */
export interface PredictionData {
  transform: Transform;
  /** Constrained multi-parallelogram: is_crease_edge_ per context (number of parallelograms − 1). */
  creases?: Uint8Array[];
  /** Texture coordinates: the orientations, taken from the back. */
  orientations?: Uint8Array;
  /** Geometric normal: one flip bit per entry. */
  flips?: Uint8Array;
}

function readRansBits(r: DracoReader, what: string): RabsReader {
  const probZero = r.u8(`${what} probability`);
  const data = r.bytes(r.varU32(`${what} size`), what);
  return new RabsReader(data, probZero, r.fail, what);
}

export function readPredictionData(r: DracoReader, scheme: number, transformType: number, entries: number, what: string): PredictionData {
  if (scheme === MESH_PREDICTION_CONSTRAINED_MULTI_PARALLELOGRAM) {
    const creases: Uint8Array[] = [];
    for (let i = 0; i < MAX_PARALLELOGRAMS; i++) {
      const count = r.varU32(`${what} crease flag count`);
      // Context i holds i + 1 flags for each entry predicted from i + 1 parallelograms.
      if (count > entries * (i + 1)) r.fail(`${what} has ${count} crease flags for ${i + 1} parallelograms, more than its ${entries} values can use`);
      const flags = r.meter.u8(count, `${what} crease flags`);
      r.meter.steps(count, `${what} crease flags`);
      if (count > 0) {
        const bits = readRansBits(r, `${what} crease flags`);
        for (let j = 0; j < count; j++) flags[j] = bits.read() ? 1 : 0;
      }
      creases.push(flags);
    }
    return { transform: readTransform(r, transformType, what), creases };
  }
  if (scheme === MESH_PREDICTION_TEX_COORDS_PORTABLE) {
    const count = r.u32(`${what} orientation count`);
    if (count > entries) r.fail(`${what} has ${count} orientations for ${entries} values`);
    const bits = readRansBits(r, `${what} orientations`);
    const orientations = r.meter.u8(count, `${what} orientations`);
    r.meter.steps(count, `${what} orientations`);
    let last = true;
    for (let i = 0; i < count; i++) {
      if (!bits.read()) last = !last;
      orientations[i] = last ? 1 : 0;
    }
    return { transform: readTransform(r, transformType, what), orientations };
  }
  if (scheme === MESH_PREDICTION_GEOMETRIC_NORMAL) {
    const transform = readTransform(r, transformType, what);
    const bits = readRansBits(r, `${what} normal flips`);
    const flips = r.meter.u8(entries, `${what} normal flips`);
    r.meter.steps(entries, `${what} normal flips`);
    for (let i = 0; i < entries; i++) flips[i] = bits.read() ? 1 : 0;
    return { transform, flips };
  }
  return { transform: readTransform(r, transformType, what) };
}

// ---------------------------------------------------------------------------
// Schemes (PredictionScheme_ComputeOriginalValues)

/** Original values from corrections, for `entries` values of `components` each. */
export function computeOriginalValues(
  scheme: number, data: PredictionData, corr: Int32Array, entries: number, components: number, mesh: PredictionMesh | null, meter: Meter,
  fail: Fail, what: string,
): Int32Array {
  const out = meter.i32(entries * components, `${what} portable values`);
  meter.steps(entries, `${what} portable values`);
  if (entries === 0) return out;
  const t = data.transform;
  // The prediction of a value with nothing to predict from: zeros.
  const zero = meter.i32(components, `${what} prediction`);
  if (scheme === PREDICTION_DIFFERENCE) {
    t.apply(zero, 0, corr, 0, out, components);
    for (let i = components; i < entries * components; i += components) t.apply(out, i - components, corr, i, out, components);
    return out;
  }
  if (!mesh) return fail(`${what} uses the ${SCHEME_NAMES[scheme] ?? scheme} prediction, which needs EdgeBreaker connectivity`);
  if (scheme === MESH_PREDICTION_PARALLELOGRAM) {
    needWrap(t, scheme, fail, what);
    const pred = meter.i32(components, `${what} prediction`);
    t.apply(zero, 0, corr, 0, out, components);
    for (let p = 1; p < entries; p++) {
      const at = p * components;
      if (parallelogram(mesh, p, mesh.entryCorner[p], out, components, pred, 0, fail)) t.apply(pred, 0, corr, at, out, components);
      else t.apply(out, at - components, corr, at, out, components);
    }
    return out;
  }
  if (scheme === MESH_PREDICTION_CONSTRAINED_MULTI_PARALLELOGRAM) {
    multiParallelogram(mesh, data, corr, entries, components, out, zero, fail, what);
    return out;
  }
  if (scheme === MESH_PREDICTION_TEX_COORDS_PORTABLE) {
    needWrap(t, scheme, fail, what);
    if (components !== 2) fail(`${what} uses the texture coordinate prediction with ${components} components; it predicts 2`);
    texCoords(mesh, data, corr, entries, out, fail, what);
    return out;
  }
  if (scheme === MESH_PREDICTION_GEOMETRIC_NORMAL) {
    if (t.type !== PREDICTION_TRANSFORM_NORMAL_OCTAHEDRON_CANONICALIZED) fail(`${what} uses the geometric normal prediction without the normal octahedron transform`);
    if (components !== 2) fail(`${what} uses the geometric normal prediction with ${components} components; it predicts 2`);
    geometricNormal(mesh, data, corr, entries, out, fail, what);
    return out;
  }
  return fail(`${what} has prediction scheme ${scheme}, which the specification does not define`);
}

function needWrap(t: Transform, scheme: number, fail: Fail, what: string): void {
  if (t.type !== PREDICTION_TRANSFORM_WRAP) fail(`${what} uses the ${SCHEME_NAMES[scheme]} prediction with transform ${t.type}; it takes the wrap transform`);
}

/** The entry of a vertex, failing for a vertex the traversal never reached. */
function entryOf(mesh: PredictionMesh, v: number, fail: Fail): number {
  const e = v >= 0 && v < mesh.vertexEntry.length ? mesh.vertexEntry[v] : -1;
  if (e < 0) fail(`a prediction reads vertex ${v}, which has no decoded value`);
  return e;
}

/** ComputeParallelogramPrediction into out[outAt, outAt + components). */
function parallelogram(
  mesh: PredictionMesh, entry: number, corner: number, values: Int32Array, components: number, out: Int32Array, outAt: number, fail: Fail,
): boolean {
  const oc = mesh.opposite(corner);
  if (oc < 0) return false;
  const cv = mesh.cornerVertex;
  const opp = entryOf(mesh, cv[oc], fail), nx = entryOf(mesh, cv[next(oc)], fail), pv = entryOf(mesh, cv[previous(oc)], fail);
  if (opp >= entry || nx >= entry || pv >= entry) return false;
  for (let c = 0; c < components; c++) out[outAt + c] = values[nx * components + c] + values[pv * components + c] - values[opp * components + c];
  return true;
}

function multiParallelogram(
  mesh: PredictionMesh, data: PredictionData, corr: Int32Array, entries: number, components: number, out: Int32Array, zero: Int32Array,
  fail: Fail, what: string,
): void {
  const t = data.transform;
  const creases = data.creases as Uint8Array[];
  const meter = mesh.meter;
  const preds = meter.i32(MAX_PARALLELOGRAMS * components, `${what} prediction`);
  const sum = meter.f64(components, `${what} prediction`);
  const avg = meter.i32(components, `${what} prediction`);
  const creasePos = meter.i32(MAX_PARALLELOGRAMS, `${what} prediction`);
  t.apply(zero, 0, corr, 0, out, components);
  for (let p = 1; p < entries; p++) {
    const start = mesh.entryCorner[p];
    let corner = start;
    let count = 0;
    let firstPass = true;
    while (corner >= 0) {
      meter.walk();
      if (parallelogram(mesh, p, corner, out, components, preds, count * components, fail)) {
        if (++count === MAX_PARALLELOGRAMS) break;
      }
      corner = firstPass ? swingLeft(mesh, corner) : swingRight(mesh, corner);
      if (corner === start) break;
      if (corner < 0 && firstPass) {
        firstPass = false;
        corner = swingRight(mesh, start);
        if (corner === start) break;
      }
    }
    let used = 0;
    sum.fill(0);
    if (count > 0) {
      const context = count - 1;
      const flags = creases[context];
      for (let i = 0; i < count; i++) {
        if (creasePos[context] >= flags.length) fail(`${what} runs out of crease flags for ${count} parallelograms at value ${p}`);
        if (flags[creasePos[context]++]) continue;
        used++;
        for (let j = 0; j < components; j++) sum[j] += preds[i * components + j];
      }
    }
    const at = p * components;
    if (used === 0) {
      t.apply(out, at - components, corr, at, out, components);
    } else {
      for (let c = 0; c < components; c++) avg[c] = Math.trunc(sum[c] / used);
      t.apply(avg, 0, corr, at, out, components);
    }
  }
}

// ---------------------------------------------------------------------------
// Texture coordinates

const SAFE = 32768;

/**
 * IntSqrt(cx_norm2 · pn_norm2): the product formed and rooted in uint64, wrapping as the C types do (the reference
 * wraps it: note 20). Both paths of the predictor call this, so they agree by construction.
 */
function wrappedRoot(cxNorm2: bigint, pnNorm2: bigint): bigint {
  return intSqrt(BigInt.asUintN(64, cxNorm2 * pnNorm2));
}

/** IntSqrt on a uint64, as the specification's loop runs it. */
function intSqrt(n: bigint): bigint {
  if (n === 0n) return 0n;
  let act = n;
  let root = 1n;
  while (act >= 2n) {
    root *= 2n;
    act /= 4n;
  }
  do {
    root = (root + n / root) / 2n;
  } while (BigInt.asUintN(64, root * root) > n);
  return root;
}

function texCoords(mesh: PredictionMesh, data: PredictionData, corr: Int32Array, entries: number, out: Int32Array, fail: Fail, what: string): void {
  const t = data.transform;
  const orientations = data.orientations as Uint8Array;
  let left = orientations.length;
  const pred = mesh.meter.i32(2, `${what} prediction`);
  const tip = [0, 0, 0], np = [0, 0, 0], pp = [0, 0, 0];
  for (let p = 0; p < entries; p++) {
    const corner = mesh.entryCorner[p];
    const cv = mesh.cornerVertex;
    const nextEntry = entryOf(mesh, cv[next(corner)], fail);
    const prevEntry = entryOf(mesh, cv[previous(corner)], fail);
    predict: {
      if (prevEntry < p && nextEntry < p) {
        const nu = out[nextEntry * 2], nv = out[nextEntry * 2 + 1];
        const pu = out[prevEntry * 2], pv = out[prevEntry * 2 + 1];
        if (pu === nu && pv === nv) {
          pred[0] = pu;
          pred[1] = pv;
          break predict;
        }
        mesh.position(p, tip);
        mesh.position(nextEntry, np);
        mesh.position(prevEntry, pp);
        const pn = [pp[0] - np[0], pp[1] - np[1], pp[2] - np[2]];
        const pnNorm2 = pn[0] * pn[0] + pn[1] * pn[1] + pn[2] * pn[2];
        if (pnNorm2 !== 0) {
          const take = (): boolean => {
            if (left === 0) fail(`${what} runs out of texture coordinate orientations at value ${p}`);
            return orientations[--left] === 1;
          };
          const big = [...tip, ...np, ...pp].some((v) => Math.abs(v) >= SAFE) || [nu, nv, pu, pv].some((v) => Math.abs(v) >= SAFE);
          if (big) texCoordBig(tip, np, pp, nu, nv, pu, pv, take, pred);
          else texCoordSmall(tip, np, pn, pnNorm2, nu, nv, pu, pv, take, pred);
          break predict;
        }
      }
      // No position-based prediction: a decoded neighbour, else the previous value, else zero.
      let offset = 0;
      if (prevEntry < p) offset = prevEntry * 2;
      if (nextEntry < p) {
        offset = nextEntry * 2;
      } else if (p > 0) {
        offset = (p - 1) * 2;
      } else {
        pred[0] = pred[1] = 0;
        break predict;
      }
      pred[0] = out[offset];
      pred[1] = out[offset + 1];
    }
    t.apply(pred, 0, corr, p * 2, out, 2);
  }
}

/**
 * The predictor with every value under 2^15: each product stays under 2^53 except the square root's argument, which
 * wrappedRoot forms in BigInt; its root is under 2^32, so the products with it stay exact too.
 */
function texCoordSmall(
  tip: number[], np: number[], pn: number[], pnNorm2: number, nu: number, nv: number, pu: number, pv: number, take: () => boolean, pred: Int32Array,
): void {
  const cn = [tip[0] - np[0], tip[1] - np[1], tip[2] - np[2]];
  const cnDotPn = cn[0] * pn[0] + cn[1] * pn[1] + cn[2] * pn[2];
  const pnU = pu - nu, pnV = pv - nv;
  const xU = pnU * cnDotPn + nu * pnNorm2;
  const xV = pnV * cnDotPn + nv * pnNorm2;
  let cxNorm2 = 0;
  for (let i = 0; i < 3; i++) {
    const x = np[i] + Math.trunc((pn[i] * cnDotPn) / pnNorm2);
    const d = tip[i] - x;
    cxNorm2 += d * d;
  }
  const root = Number(wrappedRoot(BigInt(cxNorm2), BigInt(pnNorm2)));
  const cxU = pnV * root, cxV = -pnU * root;
  const flip = take();
  pred[0] = Math.trunc((flip ? xU + cxU : xU - cxU) / pnNorm2);
  pred[1] = Math.trunc((flip ? xV + cxV : xV - cxV) / pnNorm2);
}

/** The same predictor in 64-bit integers, wrapping as C's int64 does. */
function texCoordBig(
  tip: number[], np: number[], pp: number[], nu: number, nv: number, pu: number, pv: number, take: () => boolean, pred: Int32Array,
): void {
  const w = (x: bigint): bigint => BigInt.asIntN(64, x);
  const T = tip.map(BigInt), N = np.map(BigInt), P = pp.map(BigInt);
  const pn = [0, 1, 2].map((i) => w(P[i] - N[i]));
  const cn = [0, 1, 2].map((i) => w(T[i] - N[i]));
  const dot = (a: bigint[], b: bigint[]): bigint => w(w(w(a[0] * b[0]) + w(a[1] * b[1])) + w(a[2] * b[2]));
  const pnNorm2 = dot(pn, pn);
  const cnDotPn = dot(cn, pn);
  const NU = BigInt(nu), NV = BigInt(nv);
  const pnU = w(BigInt(pu) - NU), pnV = w(BigInt(pv) - NV);
  const xU = w(w(pnU * cnDotPn) + w(NU * pnNorm2));
  const xV = w(w(pnV * cnDotPn) + w(NV * pnNorm2));
  const cx = [0, 1, 2].map((i) => w(T[i] - w(N[i] + w(w(pn[i] * cnDotPn) / pnNorm2))));
  const cxNorm2 = dot(cx, cx);
  const root = w(wrappedRoot(cxNorm2, pnNorm2));
  const cxU = w(pnV * root), cxV = w(-pnU * root);
  const flip = take();
  pred[0] = Number(BigInt.asIntN(32, w(flip ? xU + cxU : xU - cxU) / pnNorm2));
  pred[1] = Number(BigInt.asIntN(32, w(flip ? xV + cxV : xV - cxV) / pnNorm2));
}

// ---------------------------------------------------------------------------
// Geometric normals

function geometricNormal(
  mesh: PredictionMesh, data: PredictionData, corr: Int32Array, entries: number, out: Int32Array, fail: Fail, what: string,
): void {
  const t = data.transform;
  const flips = data.flips as Uint8Array;
  // The grid comes from the transform's max_q_val, as the scheme's own text says.
  const { center, maxValue } = t.grid as OctahedralGrid;
  const normal = [0, 0, 0];
  const st = mesh.meter.i32(2, `${what} prediction`);
  for (let p = 0; p < entries; p++) {
    areaNormal(mesh, mesh.entryCorner[p], normal, fail);
    canonicalize(normal, center);
    if (flips[p]) {
      normal[0] = -normal[0];
      normal[1] = -normal[1];
      normal[2] = -normal[2];
    }
    toOctahedral(normal, center, maxValue, st);
    t.apply(st, 0, corr, p * 2, out, 2);
  }
}

/** MeshPredictionSchemeGeometricNormalPredictorArea_ComputePredictedValue, exact in 64-bit integers. */
function areaNormal(mesh: PredictionMesh, corner: number, normal: number[], fail: Fail): void {
  const pos = (c: number, out: number[]): void => mesh.position(entryOf(mesh, mesh.cornerVertex[c], fail), out);
  const cent = [0, 0, 0], pn = [0, 0, 0], pp = [0, 0, 0];
  pos(corner, cent);
  let n0 = 0n, n1 = 0n, n2 = 0n;
  let c = corner;
  const start = c;
  let leftward = true;
  while (c >= 0) {
    mesh.meter.walk();
    pos(next(c), pn);
    pos(previous(c), pp);
    const ax = BigInt(pn[0] - cent[0]), ay = BigInt(pn[1] - cent[1]), az = BigInt(pn[2] - cent[2]);
    const bx = BigInt(pp[0] - cent[0]), by = BigInt(pp[1] - cent[1]), bz = BigInt(pp[2] - cent[2]);
    n0 = BigInt.asIntN(64, n0 + ay * bz - az * by);
    n1 = BigInt.asIntN(64, n1 + az * bx - ax * bz);
    n2 = BigInt.asIntN(64, n2 + ax * by - ay * bx);
    if (leftward) {
      c = swingLeft(mesh, c);
      if (c < 0) {
        c = swingRight(mesh, start);
        leftward = false;
      } else if (c === start) {
        c = -1;
      }
    } else {
      c = swingRight(mesh, c);
    }
    if (c === start) break;
  }
  const abs = (x: bigint): bigint => (x < 0n ? -x : x);
  const sum = abs(n0) + abs(n1) + abs(n2);
  const upper = 1n << 29n;
  if (sum > upper) {
    const q = sum / upper;
    n0 /= q;
    n1 /= q;
    n2 /= q;
  }
  normal[0] = Number(n0);
  normal[1] = Number(n1);
  normal[2] = Number(n2);
}

/** CanonicalizeIntegerVector: an L1 length of `center`. */
function canonicalize(v: number[], center: number): void {
  const sum = Math.abs(v[0]) + Math.abs(v[1]) + Math.abs(v[2]);
  if (sum === 0) {
    v[0] = center;
    return;
  }
  const scale = (x: number): number => (Math.abs(x * center) <= Number.MAX_SAFE_INTEGER ? Math.trunc((x * center) / sum) : Number((BigInt(x) * BigInt(center)) / BigInt(sum)));
  v[0] = scale(v[0]);
  v[1] = scale(v[1]);
  const rest = center - Math.abs(v[0]) - Math.abs(v[1]);
  v[2] = v[2] >= 0 ? rest : -rest;
}

/** IntegerVectorToQuantizedOctahedralCoords with CanonicalizeOctahedralCoords. */
function toOctahedral(v: number[], center: number, maxValue: number, out: Int32Array): void {
  let s: number, t: number;
  if (v[0] >= 0) {
    s = v[1] + center;
    t = v[2] + center;
  } else {
    s = v[1] < 0 ? Math.abs(v[2]) : maxValue - Math.abs(v[2]);
    t = v[2] < 0 ? Math.abs(v[1]) : maxValue - Math.abs(v[1]);
  }
  if ((s === 0 && t === 0) || (s === 0 && t === maxValue) || (s === maxValue && t === 0)) {
    s = maxValue;
    t = maxValue;
  } else if (s === 0 && t > center) {
    t = center - (t - center);
  } else if (s === maxValue && t < center) {
    t = center + (center - t);
  } else if (t === maxValue && s < center) {
    s = center + (center - s);
  } else if (t === 0 && s > center) {
    s = center - (s - center);
  }
  out[0] = s;
  out[1] = t;
}
