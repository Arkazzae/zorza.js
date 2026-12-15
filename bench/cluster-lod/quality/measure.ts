// Two-sided surface distance between two triangle meshes, with normal and UV deviation.
//
// Sampling. Each triangle with longest edge L is cut into k² congruent sub-triangles, k = ceil(L / spacing),
// and every sub-triangle receives one uniformly random point (a seeded jitter) weighted by its area. Every
// point of the surface therefore lies within one sub-triangle diameter, at most `spacing`, of a sample: the
// covering radius is bounded by construction. Every vertex the mesh uses is added as a further sample.
// The samples depend only on the mesh, the spacing and the seed, never on the role the mesh plays, so
// swapping the two meshes swaps the two one-sided results exactly.
//
// Statistics. The distance from a sample to the other surface is exact (closest point on a triangle, found
// through a bounding volume hierarchy). Mean and root mean square are area-weighted over the jittered samples
// only, because vertices carry no area. The maximum is taken over the jittered samples and the vertices.
// Distance to a surface is 1-Lipschitz, so each one-sided maximum underestimates the true one by at most
// the covering radius; mean and RMS are stratified estimates of the area integrals.
//
// Two-sided figures: the maximum of both one-sided maxima; mean and RMS pooled over the area of both
// surfaces, so each figure is symmetric in its two arguments.
//
// Attributes are compared in one direction: at each sample of the simplified surface, its interpolated
// vertex normal (the shading normal; the face normal when the mesh has no normals) against the source's at
// the nearest source point, and likewise UVs. Where several source triangles are nearest within a tie
// tolerance, as on both sides of a UV seam, the smallest deviation counts: the two charts meet there and
// either value is the texture the source shows at that point. UV differences are taken modulo one texture
// repeat by default, because a repeating texture shows the same texel at u and u + 1: a simplified sample
// beside a seam whose nearest source point lies just across it would otherwise read a jump of a whole
// repeat. Both UV fixtures have seams of exactly one repeat. Charts packed into an atlas are not one repeat
// apart, so `wrapUvs: false` is the setting for them.
import { buildTriangleBvh } from '../../../src/core/triangle-bvh.ts';

/** An indexed triangle mesh. Normals (three per vertex) and UVs (two per vertex) are optional. */
export interface SurfaceMesh {
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  readonly normals?: ArrayLike<number> | null;
  readonly uvs?: ArrayLike<number> | null;
}

export const DEFAULT_SEED = 0x5eed;
/** Sample spacing as a fraction of the source's bounding-sphere radius, unless a caller states another. */
export const DEFAULT_SPACING_FRACTION = 1 / 128;
const MAX_SAMPLES = 40_000_000;
const LEAF_TRIANGLES = 4;

/** mulberry32: small, seeded and identical on every run. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------------------
// Closest point on a triangle

let outBeta = 0, outGamma = 0;

/**
 * Squared distance from p to the triangle (a, b, c) stored at t[o .. o + 9]. Leaves the closest point's
 * barycentric weights of b and c in outBeta and outGamma. Classifies p against the seven Voronoi regions of
 * the triangle (three corners, three edges, the face), as in Ericson, Real-Time Collision Detection, 5.1.5.
 */
function closestOnTriangle(t: Float64Array, o: number, px: number, py: number, pz: number): number {
  const ax = t[o], ay = t[o + 1], az = t[o + 2];
  const abx = t[o + 3] - ax, aby = t[o + 4] - ay, abz = t[o + 5] - az;
  const acx = t[o + 6] - ax, acy = t[o + 7] - ay, acz = t[o + 8] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let beta: number, gamma: number;
  if (d1 <= 0 && d2 <= 0) { beta = 0; gamma = 0; } else {
    const bpx = px - t[o + 3], bpy = py - t[o + 4], bpz = pz - t[o + 5];
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    const vc = d1 * d4 - d3 * d2;
    if (d3 >= 0 && d4 <= d3) { beta = 1; gamma = 0; } else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      beta = d1 / (d1 - d3); gamma = 0;
    } else {
      const cpx = px - t[o + 6], cpy = py - t[o + 7], cpz = pz - t[o + 8];
      const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
      const vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
      if (d6 >= 0 && d5 <= d6) { beta = 0; gamma = 1; } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
        beta = 0; gamma = d2 / (d2 - d6);
      } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
        gamma = (d4 - d3) / ((d4 - d3) + (d5 - d6)); beta = 1 - gamma;
      } else {
        const sum = va + vb + vc;
        if (sum > 0 && Number.isFinite(sum)) { beta = vb / sum; gamma = vc / sum; } else {
          // A zero-area triangle reaches the face case only through rounding; its closest point is on an edge.
          return closestOnDegenerate(t, o, px, py, pz);
        }
      }
    }
  }
  outBeta = beta; outGamma = gamma;
  const qx = ax + beta * abx + gamma * acx - px, qy = ay + beta * aby + gamma * acy - py, qz = az + beta * abz + gamma * acz - pz;
  return qx * qx + qy * qy + qz * qz;
}

function closestOnSegment(ax: number, ay: number, az: number, bx: number, by: number, bz: number, px: number, py: number, pz: number): number {
  const ux = bx - ax, uy = by - ay, uz = bz - az, len = ux * ux + uy * uy + uz * uz;
  const s = len > 0 ? Math.min(1, Math.max(0, ((px - ax) * ux + (py - ay) * uy + (pz - az) * uz) / len)) : 0;
  const qx = ax + s * ux - px, qy = ay + s * uy - py, qz = az + s * uz - pz;
  outBeta = s;
  return qx * qx + qy * qy + qz * qz;
}

function closestOnDegenerate(t: Float64Array, o: number, px: number, py: number, pz: number): number {
  const ab = closestOnSegment(t[o], t[o + 1], t[o + 2], t[o + 3], t[o + 4], t[o + 5], px, py, pz), sab = outBeta;
  const ac = closestOnSegment(t[o], t[o + 1], t[o + 2], t[o + 6], t[o + 7], t[o + 8], px, py, pz), sac = outBeta;
  const bc = closestOnSegment(t[o + 3], t[o + 4], t[o + 5], t[o + 6], t[o + 7], t[o + 8], px, py, pz), sbc = outBeta;
  if (ab <= ac && ab <= bc) { outBeta = sab; outGamma = 0; return ab; }
  if (ac <= bc) { outBeta = 0; outGamma = sac; return ac; }
  outBeta = 1 - sbc; outGamma = sbc;
  return bc;
}

/** Closest point on triangle (a, b, c) to p, with the barycentric weights of b and c. */
export function closestPointOnTriangle(p: readonly number[], a: readonly number[], b: readonly number[], c: readonly number[]):
{ point: [number, number, number]; beta: number; gamma: number; distance: number } {
  const t = Float64Array.of(...a, ...b, ...c);
  const d2 = closestOnTriangle(t, 0, p[0], p[1], p[2]);
  const beta = outBeta, gamma = outGamma;
  const point: [number, number, number] = [0, 1, 2].map(k => a[k] + beta * (b[k] - a[k]) + gamma * (c[k] - a[k])) as [number, number, number];
  return { point, beta, gamma, distance: Math.sqrt(d2) };
}

// ---------------------------------------------------------------------------------------------------------
// A prepared surface: float64 geometry, samples and a nearest-triangle hierarchy

export interface Surface {
  readonly positions: Float64Array;
  readonly indices: Int32Array;
  readonly normals: Float64Array | null;
  readonly uvs: Float64Array | null;
  /** Total triangle area. */
  readonly area: number;
  readonly spacing: number;
  readonly seed: number;
  /** Jittered area samples come first, then one sample per used vertex. */
  readonly areaSamples: number;
  readonly samples: number;
  /** Three coordinates per sample. */
  readonly points: Float64Array;
  /** Area weight of each jittered sample; the weights sum to `area`. */
  readonly weights: Float64Array;
  /** Triangle of each sample and its barycentric weights of corners b and c, so attributes interpolate exactly. */
  readonly sampleTriangle: Int32Array;
  readonly sampleBary: Float64Array;
  /** Hierarchy nodes from src/core/triangle-bvh.ts and the triangle corners in its leaf order. */
  readonly nodeBox: Float64Array;
  readonly nodeA: Int32Array;
  readonly nodeB: Int32Array;
  readonly slotCorners: Float64Array;
  readonly slotTriangle: Int32Array;
}

function toFloat64(values: ArrayLike<number> | null | undefined, lanes: number, vertices: number, name: string): Float64Array | null {
  if (values === null || values === undefined) return null;
  if (values.length !== vertices * lanes) throw new RangeError(`Surface ${name} must have ${lanes} values per vertex`);
  const out = Float64Array.from(values as ArrayLike<number>);
  if (!out.every(Number.isFinite)) throw new RangeError(`Surface ${name} must be finite`);
  return out;
}

/** Copies a mesh to float64, samples it at `spacing` with `seed`, and builds its nearest-triangle hierarchy. */
export function prepareSurface(mesh: SurfaceMesh, spacing: number, seed = DEFAULT_SEED): Surface {
  if (!(spacing > 0 && Number.isFinite(spacing))) throw new RangeError('Sample spacing must be positive and finite');
  if (mesh.positions.length % 3 !== 0 || mesh.indices.length % 3 !== 0) throw new RangeError('Surface buffers must hold whole vertices and triangles');
  const vertices = mesh.positions.length / 3;
  const positions = toFloat64(mesh.positions, 3, vertices, 'positions')!;
  const normals = toFloat64(mesh.normals, 3, vertices, 'normals');
  const uvs = toFloat64(mesh.uvs, 2, vertices, 'UVs');
  const indices = Int32Array.from(mesh.indices as ArrayLike<number>);
  const triangles = indices.length / 3;
  if (triangles === 0) throw new RangeError('Surface has no triangles');
  for (let i = 0; i < indices.length; i++) {
    if (!(indices[i] >= 0 && indices[i] < vertices)) throw new RangeError('Surface index outside its vertices');
  }

  // Pass 1: subdivisions per triangle and the sample count.
  const subdivisions = new Int32Array(triangles), triangleArea = new Float64Array(triangles);
  let areaSamples = 0, area = 0;
  for (let t = 0; t < triangles; t++) {
    const a = 3 * indices[3 * t], b = 3 * indices[3 * t + 1], c = 3 * indices[3 * t + 2], p = positions;
    const abx = p[b] - p[a], aby = p[b + 1] - p[a + 1], abz = p[b + 2] - p[a + 2];
    const acx = p[c] - p[a], acy = p[c + 1] - p[a + 1], acz = p[c + 2] - p[a + 2];
    const bcx = p[c] - p[b], bcy = p[c + 1] - p[b + 1], bcz = p[c + 2] - p[b + 2];
    const nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx;
    const at = Math.hypot(nx, ny, nz) / 2;
    if (!(at > 0)) continue;
    const longest = Math.sqrt(Math.max(abx * abx + aby * aby + abz * abz, acx * acx + acy * acy + acz * acz, bcx * bcx + bcy * bcy + bcz * bcz));
    const k = Math.max(1, Math.ceil(longest / spacing));
    subdivisions[t] = k;
    triangleArea[t] = at;
    areaSamples += k * k;
    area += at;
    if (areaSamples > MAX_SAMPLES) throw new RangeError(`Sample spacing ${spacing} needs more than ${MAX_SAMPLES} samples`);
  }
  const used = new Int32Array(vertices).fill(-1);
  let vertexSamples = 0;
  for (let i = 0; i < indices.length; i++) if (used[indices[i]] < 0) { used[indices[i]] = i; vertexSamples++; }

  // Pass 2: one jittered point per sub-triangle, then the vertices.
  const samples = areaSamples + vertexSamples;
  const points = new Float64Array(3 * samples), weights = new Float64Array(areaSamples);
  const sampleTriangle = new Int32Array(samples), sampleBary = new Float64Array(2 * samples);
  const random = seeded(seed);
  let s = 0;
  for (let t = 0; t < triangles; t++) {
    const k = subdivisions[t];
    if (k === 0) continue;
    const a = 3 * indices[3 * t], b = 3 * indices[3 * t + 1], c = 3 * indices[3 * t + 2], p = positions;
    const w = triangleArea[t] / (k * k);
    for (let i = 0; i < k; i++) {
      for (let j = 0; i + j < k; j++) {
        for (let flip = 0; flip < 2; flip++) {
          // Sub-triangle (i, j) pointing up, then the one pointing down beside it when it exists.
          if (flip === 1 && i + j > k - 2) break;
          let r1 = random(), r2 = random();
          if (r1 + r2 > 1) { r1 = 1 - r1; r2 = 1 - r2; }
          const beta = flip === 0 ? (i + r1) / k : (i + 1 - r1) / k;
          const gamma = flip === 0 ? (j + r2) / k : (j + 1 - r2) / k;
          const alpha = 1 - beta - gamma;
          points[3 * s] = alpha * p[a] + beta * p[b] + gamma * p[c];
          points[3 * s + 1] = alpha * p[a + 1] + beta * p[b + 1] + gamma * p[c + 1];
          points[3 * s + 2] = alpha * p[a + 2] + beta * p[b + 2] + gamma * p[c + 2];
          weights[s] = w;
          sampleTriangle[s] = t;
          sampleBary[2 * s] = beta;
          sampleBary[2 * s + 1] = gamma;
          s++;
        }
      }
    }
  }
  for (let v = 0; v < vertices; v++) {
    const corner = used[v];
    if (corner < 0) continue;
    points.set(positions.subarray(3 * v, 3 * v + 3), 3 * s);
    sampleTriangle[s] = (corner - corner % 3) / 3;
    sampleBary[2 * s] = corner % 3 === 1 ? 1 : 0;
    sampleBary[2 * s + 1] = corner % 3 === 2 ? 1 : 0;
    s++;
  }

  const bvh = buildTriangleBvh(positions, indices, LEAF_TRIANGLES);
  const slotCorners = new Float64Array(9 * triangles), slotTriangle = Int32Array.from(bvh.triOrder);
  for (let slot = 0; slot < triangles; slot++) {
    const t = slotTriangle[slot];
    for (let k = 0; k < 3; k++) slotCorners.set(positions.subarray(3 * indices[3 * t + k], 3 * indices[3 * t + k] + 3), 9 * slot + 3 * k);
  }
  return {
    positions, indices, normals, uvs, area, spacing, seed, areaSamples, samples, points, weights, sampleTriangle, sampleBary,
    nodeBox: bvh.nodeBox, nodeA: bvh.nodeA, nodeB: bvh.nodeB, slotCorners, slotTriangle,
  };
}

/** Centre of the bounding box and the largest distance from it to a used vertex. */
export function boundingSphere(positions: ArrayLike<number>, indices: ArrayLike<number>): { center: [number, number, number]; radius: number } {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < indices.length; i++) {
    for (let k = 0; k < 3; k++) {
      const x = positions[3 * indices[i] + k];
      if (x < min[k]) min[k] = x;
      if (x > max[k]) max[k] = x;
    }
  }
  const center: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  let radius = 0;
  for (let i = 0; i < indices.length; i++) {
    const o = 3 * indices[i];
    radius = Math.max(radius, Math.hypot(positions[o] - center[0], positions[o + 1] - center[1], positions[o + 2] - center[2]));
  }
  return { center, radius };
}

// ---------------------------------------------------------------------------------------------------------
// Nearest point queries

const stackNode = new Int32Array(256), stackDistance = new Float64Array(256);
const MAX_TIES = 64;
const tieSlot = new Int32Array(MAX_TIES), tieDistance = new Float64Array(MAX_TIES), tieBary = new Float64Array(2 * MAX_TIES);
let tieCount = 0;
let nearSlot = -1, nearDistance = Infinity, nearBeta = 0, nearGamma = 0;

function boxDistance(box: Float64Array, node: number, px: number, py: number, pz: number): number {
  const o = 6 * node;
  const dx = Math.max(box[o] - px, 0, px - box[o + 3]);
  const dy = Math.max(box[o + 1] - py, 0, py - box[o + 4]);
  const dz = Math.max(box[o + 2] - pz, 0, pz - box[o + 5]);
  return dx * dx + dy * dy + dz * dz;
}

// Search state of the query in progress; `limit` is the squared distance beyond which nothing can count.
let best = Infinity, limit = Infinity;

function consider(slotCorners: Float64Array, slot: number, px: number, py: number, pz: number, tie: number): void {
  const d2 = closestOnTriangle(slotCorners, 9 * slot, px, py, pz);
  if (d2 < best) {
    best = d2; nearSlot = slot; nearBeta = outBeta; nearGamma = outGamma;
    limit = tie > 0 ? (Math.sqrt(best) + tie) ** 2 : best;
    // Drop ties the closer triangle has overtaken, so the list keeps room for the ones that still count.
    let kept = 0;
    for (let k = 0; k < tieCount; k++) {
      if (tieDistance[k] > limit) continue;
      tieSlot[kept] = tieSlot[k]; tieDistance[kept] = tieDistance[k];
      tieBary[2 * kept] = tieBary[2 * k]; tieBary[2 * kept + 1] = tieBary[2 * k + 1];
      kept++;
    }
    tieCount = kept;
  }
  if (tie > 0 && d2 <= limit && tieCount < MAX_TIES) {
    tieSlot[tieCount] = slot; tieDistance[tieCount] = d2;
    tieBary[2 * tieCount] = outBeta; tieBary[2 * tieCount + 1] = outGamma;
    tieCount++;
  }
}

/**
 * Finds the nearest triangle of `to` to p and leaves it in nearSlot, nearDistance (squared), nearBeta and
 * nearGamma. `hint` is a slot to try first. With `tie` > 0, also lists in tieSlot every triangle whose
 * distance is within `tie` of the nearest.
 */
function nearest(to: Surface, px: number, py: number, pz: number, hint: number, tie: number): void {
  const { nodeBox, nodeA, nodeB, slotCorners } = to;
  best = Infinity; limit = Infinity; tieCount = 0; nearSlot = -1;
  if (hint >= 0) consider(slotCorners, hint, px, py, pz, tie);
  let sp = 0;
  stackNode[sp] = 0; stackDistance[sp++] = boxDistance(nodeBox, 0, px, py, pz);
  while (sp > 0) {
    const node = stackNode[--sp];
    if (stackDistance[sp] > limit || (tie === 0 && stackDistance[sp] >= best)) continue;
    const a = nodeA[node];
    if (a < 0) {
      const start = -1 - a, end = start + nodeB[node];
      for (let slot = start; slot < end; slot++) if (slot !== hint) consider(slotCorners, slot, px, py, pz, tie);
      continue;
    }
    const b = nodeB[node];
    const da = boxDistance(nodeBox, a, px, py, pz), db = boxDistance(nodeBox, b, px, py, pz);
    // The nearer child is pushed last so it is searched first and tightens the bound early.
    if (da <= db) {
      stackNode[sp] = b; stackDistance[sp++] = db;
      stackNode[sp] = a; stackDistance[sp++] = da;
    } else {
      stackNode[sp] = a; stackDistance[sp++] = da;
      stackNode[sp] = b; stackDistance[sp++] = db;
    }
  }
  nearDistance = best;
}

/** Distance from p to the nearest point of a prepared surface, and that triangle with its barycentric weights. */
export function nearestPoint(to: Surface, p: readonly number[]): { distance: number; triangle: number; beta: number; gamma: number } {
  nearest(to, p[0], p[1], p[2], -1, 0);
  return { distance: Math.sqrt(nearDistance), triangle: to.slotTriangle[nearSlot], beta: nearBeta, gamma: nearGamma };
}

// ---------------------------------------------------------------------------------------------------------
// Attributes at a point of a triangle

function normalAt(s: Surface, t: number, beta: number, gamma: number, out: Float64Array): void {
  const i = s.indices, a = i[3 * t], b = i[3 * t + 1], c = i[3 * t + 2];
  let x = 0, y = 0, z = 0;
  if (s.normals) {
    const n = s.normals, alpha = 1 - beta - gamma;
    x = alpha * n[3 * a] + beta * n[3 * b] + gamma * n[3 * c];
    y = alpha * n[3 * a + 1] + beta * n[3 * b + 1] + gamma * n[3 * c + 1];
    z = alpha * n[3 * a + 2] + beta * n[3 * b + 2] + gamma * n[3 * c + 2];
  }
  let length = Math.hypot(x, y, z);
  if (!(length > 0)) {
    const p = s.positions;
    const abx = p[3 * b] - p[3 * a], aby = p[3 * b + 1] - p[3 * a + 1], abz = p[3 * b + 2] - p[3 * a + 2];
    const acx = p[3 * c] - p[3 * a], acy = p[3 * c + 1] - p[3 * a + 1], acz = p[3 * c + 2] - p[3 * a + 2];
    x = aby * acz - abz * acy; y = abz * acx - abx * acz; z = abx * acy - aby * acx;
    length = Math.hypot(x, y, z) || 1;
  }
  out[0] = x / length; out[1] = y / length; out[2] = z / length;
}

function uvAt(s: Surface, t: number, beta: number, gamma: number, out: Float64Array): void {
  const uv = s.uvs!, i = s.indices, a = i[3 * t], b = i[3 * t + 1], c = i[3 * t + 2], alpha = 1 - beta - gamma;
  out[0] = alpha * uv[2 * a] + beta * uv[2 * b] + gamma * uv[2 * c];
  out[1] = alpha * uv[2 * a + 1] + beta * uv[2 * b + 1] + gamma * uv[2 * c + 1];
}

// ---------------------------------------------------------------------------------------------------------
// Statistics

export interface OneSided {
  /** Largest distance over jittered samples and vertices. */
  readonly max: number;
  /** Area-weighted over the jittered samples. */
  readonly rms: number;
  readonly mean: number;
  readonly area: number;
  /** Area-weighted sums of distance and squared distance, so two sides can be pooled. */
  readonly sum: number;
  readonly sumSquares: number;
  readonly areaSamples: number;
  readonly vertexSamples: number;
}

export interface Deviation {
  readonly mean: number;
  readonly max: number;
}

interface Attributes {
  normal: Deviation | null;
  uv: Deviation | null;
}

/**
 * Distances from the samples of `from` to the surface `to`. With `attributes`, also the normal deviation in
 * degrees and, when `uvs` is set and both carry UVs, the UV deviation, at the nearest point of `to`.
 */
export function oneSided(from: Surface, to: Surface, attributes?: { uvs: boolean; wrapUvs: boolean; tie: number }): OneSided & Attributes {
  let max = 0, sum = 0, sumSquares = 0;
  let normalSum = 0, normalMax = 0, uvSum = 0, uvMax = 0;
  const compareUvs = attributes !== undefined && attributes.uvs && from.uvs !== null && to.uvs !== null;
  const tie = attributes ? attributes.tie : 0;
  const mine = new Float64Array(3), theirs = new Float64Array(3);
  let hint = -1;
  for (let s = 0; s < from.samples; s++) {
    nearest(to, from.points[3 * s], from.points[3 * s + 1], from.points[3 * s + 2], hint, tie);
    hint = nearSlot;
    const d = Math.sqrt(nearDistance);
    if (d > max) max = d;
    const w = s < from.areaSamples ? from.weights[s] : 0;
    sum += w * d;
    sumSquares += w * d * d;
    if (!attributes) continue;
    const t = from.sampleTriangle[s], beta = from.sampleBary[2 * s], gamma = from.sampleBary[2 * s + 1];
    const reach = (d + tie) ** 2;
    // Each tie is a source point at the nearest distance; the smallest deviation among them counts.
    let angle = Infinity, uvGap = Infinity;
    normalAt(from, t, beta, gamma, mine);
    const mx = mine[0], my = mine[1], mz = mine[2];
    let mu = 0, mv = 0;
    if (compareUvs) { uvAt(from, t, beta, gamma, mine); mu = mine[0]; mv = mine[1]; }
    // The nearest triangle is always in the list: the list is compacted whenever the nearest changes.
    const ties = tieCount > 0 ? tieCount : 1;
    for (let k = 0; k < ties; k++) {
      const slot = tieCount > 0 ? tieSlot[k] : nearSlot;
      if (tieCount > 0 && tieDistance[k] > reach) continue;
      const tb = tieCount > 0 ? tieBary[2 * k] : nearBeta, tg = tieCount > 0 ? tieBary[2 * k + 1] : nearGamma;
      const other = to.slotTriangle[slot];
      normalAt(to, other, tb, tg, theirs);
      const dot = Math.min(1, Math.max(-1, mx * theirs[0] + my * theirs[1] + mz * theirs[2]));
      angle = Math.min(angle, Math.acos(dot) * 180 / Math.PI);
      if (compareUvs) {
        uvAt(to, other, tb, tg, theirs);
        let du = mu - theirs[0], dv = mv - theirs[1];
        if (attributes.wrapUvs) { du -= Math.round(du); dv -= Math.round(dv); }
        uvGap = Math.min(uvGap, Math.hypot(du, dv));
      }
    }
    normalSum += w * angle;
    if (angle > normalMax) normalMax = angle;
    if (compareUvs) {
      uvSum += w * uvGap;
      if (uvGap > uvMax) uvMax = uvGap;
    }
  }
  const area = from.area;
  return {
    max, rms: Math.sqrt(sumSquares / area), mean: sum / area, area, sum, sumSquares,
    areaSamples: from.areaSamples, vertexSamples: from.samples - from.areaSamples,
    normal: attributes ? { mean: normalSum / area, max: normalMax } : null,
    uv: compareUvs ? { mean: uvSum / area, max: uvMax } : null,
  };
}

export interface SurfaceQuality {
  /** Bounding-sphere radius of the source, the unit of the relative figures. */
  readonly radius: number;
  readonly spacing: number;
  /** Two-sided: the larger one-sided maximum, and mean and RMS pooled over both surfaces' area. */
  readonly max: number;
  readonly rms: number;
  readonly mean: number;
  /** Source samples to the simplified surface, and simplified samples to the source. */
  readonly forward: OneSided;
  readonly backward: OneSided;
  /** Shading-normal angle in degrees and UV distance, at simplified samples against the nearest source point. */
  readonly normal: Deviation | null;
  readonly uv: Deviation | null;
}

/** Tie tolerance for attribute lookups, as a fraction of the source radius. */
const TIE_FRACTION = 1e-6;

/** Compares two prepared surfaces sampled at the same spacing. `radius` is the source's bounding-sphere radius. */
export function compareSurfaces(source: Surface, simplified: Surface, options: { radius: number; uvs?: boolean; wrapUvs?: boolean }): SurfaceQuality {
  if (source.spacing !== simplified.spacing) throw new RangeError('Both surfaces must be sampled at the same spacing');
  const forward = oneSided(source, simplified);
  const backward = oneSided(simplified, source, { uvs: options.uvs ?? true, wrapUvs: options.wrapUvs ?? true, tie: TIE_FRACTION * options.radius });
  const area = forward.area + backward.area;
  return {
    radius: options.radius, spacing: source.spacing,
    max: Math.max(forward.max, backward.max),
    rms: Math.sqrt((forward.sumSquares + backward.sumSquares) / area),
    mean: (forward.sum + backward.sum) / area,
    forward: strip(forward), backward: strip(backward), normal: backward.normal, uv: backward.uv,
  };
}

function strip(side: OneSided & Attributes): OneSided {
  const { normal: _normal, uv: _uv, ...rest } = side;
  return rest;
}

/**
 * The whole measure in one call. Spacing defaults to DEFAULT_SPACING_FRACTION of the source's bounding-sphere
 * radius; `spacing` sets it in absolute units instead.
 */
export function surfaceDistance(source: SurfaceMesh, simplified: SurfaceMesh,
  options: { spacing?: number; spacingFraction?: number; seed?: number; uvs?: boolean; wrapUvs?: boolean } = {}): SurfaceQuality {
  const { radius } = boundingSphere(source.positions, source.indices);
  const spacing = options.spacing ?? radius * (options.spacingFraction ?? DEFAULT_SPACING_FRACTION);
  const seed = options.seed ?? DEFAULT_SEED;
  return compareSurfaces(prepareSurface(source, spacing, seed), prepareSurface(simplified, spacing, seed), { radius, uvs: options.uvs, wrapUvs: options.wrapUvs });
}
