// Float vertex streams and their encoding into the §5 vertex layouts, shared by
// the packer (src/pack/) and the mesh builder (mesh-builder.ts), so a mesh
// built in code is quantised by the same code as a packed one: normals
// normalised (zero ones repaired from the faces), source tangents
// orthonormalised or tangents generated from uv0, skin influences reduced to
// four that sum to 255, then quantizeStreams with the pack format's
// quantisers. Pure: no DOM, no node: imports. Load-time and tool-time code:
// allocation is fine here.
//
// Not in the determinism list of tools/check-architecture.ts (pack-format.ts
// is): the normalisation and the tangent weights use Math.hypot and Math.acos,
// which JavaScript engines approximate, so another engine than the packer's
// may store a different code where a value falls on a rounding tie.
//
// Tangent generation follows the glTF / MikkTSpace convention and is close
// to, not identical with, MikkTSpace: face tangents are normalised, weighted
// by corner angle, Gram-Schmidt orthonormalised against the vertex normal,
// and (when the basis matters) vertices whose faces disagree on handedness
// are split, as MikkTSpace does at mirrored UV seams. glTF UVs have a
// top-left origin, so the bitangent that matches a green-up normal map points
// toward decreasing v: B = −∂P/∂v, and the stored sign is
// sign(dot(cross(N, T), B)) so that bitangent = sign · cross(N, T).

import {
  VERTEX_OFFSET_COLOR,
  VERTEX_OFFSET_JOINTS,
  VERTEX_OFFSET_NORMAL_TANGENT,
  VERTEX_OFFSET_POSITION,
  VERTEX_OFFSET_UV,
  VERTEX_OFFSET_WEIGHTS,
  dequantizeUnorm16,
  encodeBitangentSign,
  octDecodeSnorm16,
  octEncodeSnorm16,
  quantizePositionUnorm16,
  quantizeUnorm16,
  vertexStrideOf,
} from './pack-format.ts';
import type { Vec2, Vec3, VertexLayoutName } from './pack-format.ts';

// ---------------------------------------------------------------------------
// Streams

export interface VertexStreams {
  count: number;
  position: Float32Array;
  normal: Float32Array;
  /** xyz unit tangent, w = bitangent sign ±1. */
  tangent: Float32Array | null;
  uv0: Float32Array | null;
  uv1: Float32Array | null;
  /** The alternate raw set for a glTF material that uses both sets. */
  secondaryUv?: Float32Array;
  /** COLOR_0 as linear RGBA floats, 4 per vertex (A = 1 for a VEC3 accessor); null without COLOR_0. */
  color: Float32Array | null;
  /** 4 joint indices per vertex, already remapped to the packed skeleton order. */
  joints: Uint8Array | null;
  /** 4 weights per vertex summing to exactly 255. */
  weights: Uint8Array | null;
  /** Morph target deltas (glTF primitive targets) in the same space as the other streams; absent without targets. */
  morph?: MorphStreams | null;
  /**
   * The mesh's own vertex attributes (MeshInput.attributes, TocMesh.attributes), stored as float32 untouched: every
   * copy, split and reorder of the vertices carries them (gatherStreams), so a value stays with its vertex.
   */
  custom?: CustomStream[];
}

/** One vertex attribute: `size` floats a vertex. */
export interface CustomStream {
  readonly name: string;
  readonly size: number;
  values: Float32Array;
}

/** The (name, size) list of streams' attributes, as one string: meshes join and batch only with the same one. */
export function customSignature(custom: readonly CustomStream[] | undefined): string {
  return custom === undefined ? '' : custom.map((c) => `${c.name}:${c.size}`).join(',');
}

/** An attribute's values as stored: little-endian float32, `size` a vertex. */
export function customBytes(values: Float32Array): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) view.setFloat32(i * 4, values[i], true);
  return out;
}

/** Floats per vertex and target in MorphStreams.data: position, normal and tangent deltas, xyz each. */
export const MORPH_FLOATS = 9;

export interface MorphStreams {
  targets: number;
  /** What the deltas hold: 1 position; 2 position and normal; 3 position, normal and tangent (the rest is 0). */
  attributes: number;
  /** count × targets × MORPH_FLOATS, vertex-major: vertex v, target t at (v · targets + t) · 9. */
  data: Float32Array;
}

/** Copies the vertices at `sourceIndex` (one per output vertex) into new streams. */
export function gatherStreams(s: VertexStreams, sourceIndex: ArrayLike<number>): VertexStreams {
  const n = sourceIndex.length;
  const pick = <T extends Float32Array | Uint8Array>(src: T | null, k: number, make: (len: number) => T): T | null => {
    if (!src) return null;
    const out = make(n * k);
    for (let i = 0; i < n; i++) {
      const from = sourceIndex[i] * k;
      for (let c = 0; c < k; c++) out[i * k + c] = src[from + c];
    }
    return out;
  };
  const f32 = (len: number) => new Float32Array(len);
  const u8 = (len: number) => new Uint8Array(len);
  const m = s.morph;
  return {
    count: n,
    position: pick(s.position, 3, f32) as Float32Array,
    normal: s.normal.length ? (pick(s.normal, 3, f32) as Float32Array) : new Float32Array(0),
    tangent: pick(s.tangent, 4, f32),
    uv0: pick(s.uv0, 2, f32),
    uv1: pick(s.uv1, 2, f32),
    ...(s.secondaryUv ? { secondaryUv: pick(s.secondaryUv, 2, f32) as Float32Array } : {}),
    color: pick(s.color, 4, f32),
    joints: pick(s.joints, 4, u8),
    weights: pick(s.weights, 4, u8),
    ...(m ? { morph: { targets: m.targets, attributes: m.attributes, data: pick(m.data, m.targets * MORPH_FLOATS, f32) as Float32Array } } : {}),
    ...(s.custom ? { custom: s.custom.map((c) => ({ name: c.name, size: c.size, values: pick(c.values, c.size, f32) as Float32Array })) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Small vector helpers

export function normalize3(v: number[]): number {
  const l = Math.hypot(v[0], v[1], v[2]);
  if (l > 0) {
    v[0] /= l;
    v[1] /= l;
    v[2] /= l;
  }
  return l;
}

/** A unit vector perpendicular to the unit vector (x, y, z), chosen deterministically. */
export function anyPerpendicular(x: number, y: number, z: number, out: number[]): void {
  // Cross with the coordinate axis least aligned with n.
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (ax <= ay && ax <= az) {
    out[0] = 0; out[1] = z; out[2] = -y; // n × (1,0,0) = (0, z, −y)
  } else if (ay <= az) {
    out[0] = -z; out[1] = 0; out[2] = x; // n × (0,1,0) = (−z, 0, x)
  } else {
    out[0] = y; out[1] = -x; out[2] = 0; // n × (0,0,1) = (y, −x, 0)
  }
  normalize3(out);
}

/** Unnormalised normal of triangle (a, b, c), counter-clockwise front: its length is twice the area. */
export function faceNormal(p: Float32Array, a: number, b: number, c: number, out: number[]): void {
  const ax = p[b * 3] - p[a * 3], ay = p[b * 3 + 1] - p[a * 3 + 1], az = p[b * 3 + 2] - p[a * 3 + 2];
  const bx = p[c * 3] - p[a * 3], by = p[c * 3 + 1] - p[a * 3 + 1], bz = p[c * 3 + 2] - p[a * 3 + 2];
  out[0] = ay * bz - az * by;
  out[1] = az * bx - ax * bz;
  out[2] = ax * by - ay * bx;
}

// ---------------------------------------------------------------------------
// Normals

/**
 * Normalises normals; zero-length ones get the area-weighted normal of their
 * faces (or +Y if they have none). Returns the number of fixed vertices.
 */
export function fixNormals(s: VertexStreams, indices: Uint32Array): number {
  const bad: number[] = [];
  for (let i = 0; i < s.count; i++) {
    const x = s.normal[i * 3], y = s.normal[i * 3 + 1], z = s.normal[i * 3 + 2];
    const l = Math.hypot(x, y, z);
    if (l > 1e-12) {
      s.normal[i * 3] = x / l;
      s.normal[i * 3 + 1] = y / l;
      s.normal[i * 3 + 2] = z / l;
    } else {
      bad.push(i);
    }
  }
  if (bad.length === 0) return 0;
  const acc = new Float64Array(s.count * 3);
  const n = [0, 0, 0];
  for (let t = 0; t < indices.length; t += 3) {
    faceNormal(s.position, indices[t], indices[t + 1], indices[t + 2], n);
    for (let k = 0; k < 3; k++) {
      const v = indices[t + k];
      acc[v * 3] += n[0];
      acc[v * 3 + 1] += n[1];
      acc[v * 3 + 2] += n[2];
    }
  }
  for (const i of bad) {
    n[0] = acc[i * 3];
    n[1] = acc[i * 3 + 1];
    n[2] = acc[i * 3 + 2];
    if (!(normalize3(n) > 0)) {
      n[0] = 0;
      n[1] = 1;
      n[2] = 0;
    }
    s.normal[i * 3] = n[0];
    s.normal[i * 3 + 1] = n[1];
    s.normal[i * 3 + 2] = n[2];
  }
  return bad.length;
}

// ---------------------------------------------------------------------------
// Tangents

export interface TangentResult {
  streams: VertexStreams;
  indices: Uint32Array;
  /** Vertices whose tangent came from UV derivatives. */
  generated: number;
  /** Vertices with no usable UV derivative (no UVs, degenerate UVs): any perpendicular. */
  arbitrary: number;
  /** Vertices duplicated because their faces disagree on handedness. */
  split: number;
}

function cornerAngle(p: Float32Array, v: number, a: number, b: number): number {
  const ax = p[a * 3] - p[v * 3], ay = p[a * 3 + 1] - p[v * 3 + 1], az = p[a * 3 + 2] - p[v * 3 + 2];
  const bx = p[b * 3] - p[v * 3], by = p[b * 3 + 1] - p[v * 3 + 1], bz = p[b * 3 + 2] - p[v * 3 + 2];
  const la = Math.hypot(ax, ay, az), lb = Math.hypot(bx, by, bz);
  if (!(la > 0) || !(lb > 0)) return 0;
  const c = (ax * bx + ay * by + az * bz) / (la * lb);
  return Math.acos(c < -1 ? -1 : c > 1 ? 1 : c);
}

/**
 * Per-vertex tangents from UV derivatives (see the header). With `splitMirrored` a vertex whose faces disagree
 * on handedness is split: the copy, appended after the input's vertices, takes the mirrored faces.
 */
export function generateTangents(input: VertexStreams, inputIndices: Uint32Array, splitMirrored: boolean): TangentResult {
  let s = input;
  let indices = inputIndices;
  const n = s.count;
  const uv = s.uv0;
  const pos = s.position;
  const nrm = s.normal;
  let split = 0;
  // Null without UVs: every tangent is then arbitrary, and nothing is accumulated.
  let sums: Float64Array | null = null;
  if (uv) {
    // Per vertex, two accumulators (positive / negative face handedness): T then B.
    const acc = new Float64Array(n * 12);
    const used = new Uint8Array(n); // bit 0: positive faces, bit 1: negative faces
    const faceSlot = new Uint8Array(indices.length); // per corner: 0 positive, 1 negative, 2 none
    faceSlot.fill(2);
    for (let t = 0; t < indices.length; t += 3) {
      const i0 = indices[t], i1 = indices[t + 1], i2 = indices[t + 2];
      const e1x = pos[i1 * 3] - pos[i0 * 3], e1y = pos[i1 * 3 + 1] - pos[i0 * 3 + 1], e1z = pos[i1 * 3 + 2] - pos[i0 * 3 + 2];
      const e2x = pos[i2 * 3] - pos[i0 * 3], e2y = pos[i2 * 3 + 1] - pos[i0 * 3 + 1], e2z = pos[i2 * 3 + 2] - pos[i0 * 3 + 2];
      const du1 = uv[i1 * 2] - uv[i0 * 2], dv1 = uv[i1 * 2 + 1] - uv[i0 * 2 + 1];
      const du2 = uv[i2 * 2] - uv[i0 * 2], dv2 = uv[i2 * 2 + 1] - uv[i0 * 2 + 1];
      const r = du1 * dv2 - du2 * dv1;
      if (!(Math.abs(r) > 1e-20)) continue;
      // T = ∂P/∂u, B = −∂P/∂v (see the header comment).
      let tx = (e1x * dv2 - e2x * dv1) / r, ty = (e1y * dv2 - e2y * dv1) / r, tz = (e1z * dv2 - e2z * dv1) / r;
      let bx = -(e2x * du1 - e1x * du2) / r, by = -(e2y * du1 - e1y * du2) / r, bz = -(e2z * du1 - e1z * du2) / r;
      const tl = Math.hypot(tx, ty, tz), bl = Math.hypot(bx, by, bz);
      if (!(tl > 0) || !(bl > 0) || !Number.isFinite(tl) || !Number.isFinite(bl)) continue;
      tx /= tl; ty /= tl; tz /= tl;
      bx /= bl; by /= bl; bz /= bl;
      for (let k = 0; k < 3; k++) {
        const v = indices[t + k];
        const a = indices[t + ((k + 1) % 3)];
        const b = indices[t + ((k + 2) % 3)];
        const w = cornerAngle(pos, v, a, b);
        if (!(w > 0)) continue;
        const nx = nrm[v * 3], ny = nrm[v * 3 + 1], nz = nrm[v * 3 + 2];
        const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
        const slot = cx * bx + cy * by + cz * bz < 0 ? 1 : 0;
        const o = v * 12 + slot * 6;
        acc[o] += tx * w; acc[o + 1] += ty * w; acc[o + 2] += tz * w;
        acc[o + 3] += bx * w; acc[o + 4] += by * w; acc[o + 5] += bz * w;
        used[v] |= 1 << slot;
        faceSlot[t + k] = slot;
      }
    }

    // Split vertices used by both handedness groups (only when a normal map will read the basis).
    if (splitMirrored) {
      const extra: number[] = [];
      const extraOf = new Int32Array(n).fill(-1);
      for (let v = 0; v < n; v++) {
        if (used[v] === 3) {
          extraOf[v] = n + extra.length;
          extra.push(v);
        }
      }
      split = extra.length;
      if (split > 0) {
        const source = new Uint32Array(n + split);
        for (let v = 0; v < n; v++) source[v] = v;
        for (let k = 0; k < split; k++) source[n + k] = extra[k];
        s = gatherStreams(s, source);
        indices = Uint32Array.from(indices);
        for (let c = 0; c < indices.length; c++) {
          const v = indices[c];
          if (extraOf[v] >= 0 && faceSlot[c] === 1) indices[c] = extraOf[v];
        }
      }
      sums = new Float64Array((n + split) * 6);
      for (let v = 0; v < n; v++) {
        const slot = used[v] === 2 ? 1 : 0;
        for (let k = 0; k < 6; k++) sums[v * 6 + k] = acc[v * 12 + slot * 6 + k];
      }
      for (let k = 0; k < split; k++) {
        const v = extra[k];
        for (let c = 0; c < 6; c++) sums[(n + k) * 6 + c] = acc[v * 12 + 6 + c];
      }
    } else {
      sums = new Float64Array(n * 6);
      for (let v = 0; v < n; v++) {
        for (let k = 0; k < 6; k++) sums[v * 6 + k] = acc[v * 12 + k] + acc[v * 12 + 6 + k];
      }
    }
  }

  const count = s.count;
  const tangent = new Float32Array(count * 4);
  const perp = [0, 0, 0];
  let generated = 0;
  let arbitrary = 0;
  for (let v = 0; v < count; v++) {
    const nx = s.normal[v * 3], ny = s.normal[v * 3 + 1], nz = s.normal[v * 3 + 2];
    let tx = 0, ty = 0, tz = 0, tl = 0;
    if (sums) {
      tx = sums[v * 6]; ty = sums[v * 6 + 1]; tz = sums[v * 6 + 2];
      const d = nx * tx + ny * ty + nz * tz;
      tx -= nx * d; ty -= ny * d; tz -= nz * d;
      tl = Math.hypot(tx, ty, tz);
    }
    let sign = 1;
    if (tl > 1e-9) {
      tx /= tl; ty /= tl; tz /= tl;
      const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
      sign = cx * sums![v * 6 + 3] + cy * sums![v * 6 + 4] + cz * sums![v * 6 + 5] < 0 ? -1 : 1;
      generated++;
    } else {
      anyPerpendicular(nx, ny, nz, perp);
      tx = perp[0]; ty = perp[1]; tz = perp[2];
      arbitrary++;
    }
    tangent[v * 4] = tx;
    tangent[v * 4 + 1] = ty;
    tangent[v * 4 + 2] = tz;
    tangent[v * 4 + 3] = sign;
  }
  s.tangent = tangent;
  return { streams: s, indices, generated, arbitrary, split };
}

/** Normalises source tangents (xyz unit, w ±1); degenerate ones get any perpendicular. Returns that count. */
export function normalizeSourceTangents(s: VertexStreams): number {
  const t = s.tangent;
  if (!t) return 0;
  const perp = [0, 0, 0];
  let fixedCount = 0;
  for (let v = 0; v < s.count; v++) {
    const nx = s.normal[v * 3], ny = s.normal[v * 3 + 1], nz = s.normal[v * 3 + 2];
    let x = t[v * 4], y = t[v * 4 + 1], z = t[v * 4 + 2];
    const d = nx * x + ny * y + nz * z;
    x -= nx * d; y -= ny * d; z -= nz * d;
    const l = Math.hypot(x, y, z);
    if (l > 1e-9) {
      t[v * 4] = x / l;
      t[v * 4 + 1] = y / l;
      t[v * 4 + 2] = z / l;
    } else {
      anyPerpendicular(nx, ny, nz, perp);
      t[v * 4] = perp[0];
      t[v * 4 + 1] = perp[1];
      t[v * 4 + 2] = perp[2];
      fixedCount++;
    }
    t[v * 4 + 3] = t[v * 4 + 3] < 0 ? -1 : 1;
  }
  return fixedCount;
}

// ---------------------------------------------------------------------------
// Skin influences

/** Top-4 influences by weight, renormalised to sum to exactly 255 by largest remainder. */
export function packInfluences(
  joints: ArrayLike<number>,
  weights: ArrayLike<number>,
  outJoints: Uint8Array,
  outWeights: Uint8Array,
  o: number,
): { unweighted: boolean; dropped: number } {
  // Merge repeated joints first, so a joint split over two slots counts once.
  const js: number[] = [];
  const ws: number[] = [];
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i];
    if (!(w > 0)) continue;
    const k = js.indexOf(joints[i]);
    if (k >= 0) ws[k] += w;
    else {
      js.push(joints[i]);
      ws.push(w);
    }
  }
  const order: number[] = [];
  for (let i = 0; i < js.length; i++) order.push(i);
  // Stable sort by descending weight.
  order.sort((a, b) => ws[b] - ws[a] || a - b);
  const keep = order.slice(0, 4);
  const dropped = Math.max(0, order.length - 4);
  let sum = 0;
  for (const i of keep) sum += ws[i];
  for (let s = 0; s < 4; s++) {
    outJoints[o + s] = 0;
    outWeights[o + s] = 0;
  }
  if (!(sum > 0)) {
    outWeights[o] = 255;
    return { unweighted: true, dropped };
  }
  const floors = [0, 0, 0, 0];
  const fracs = [0, 0, 0, 0];
  let total = 0;
  for (let s = 0; s < keep.length; s++) {
    const exact = (ws[keep[s]] / sum) * 255;
    floors[s] = Math.floor(exact);
    fracs[s] = exact - floors[s];
    total += floors[s];
  }
  let remainder = 255 - total;
  const bySlot = [0, 1, 2, 3].slice(0, keep.length).sort((a, b) => fracs[b] - fracs[a] || a - b);
  for (let k = 0; remainder > 0; k = (k + 1) % bySlot.length, remainder--) floors[bySlot[k]]++;
  for (let s = 0; s < keep.length; s++) {
    outWeights[o + s] = floors[s];
    outJoints[o + s] = floors[s] > 0 ? js[keep[s]] : 0;
  }
  return { unweighted: false, dropped };
}

// ---------------------------------------------------------------------------
// Quantisation into the §5 layouts

export interface QuantRanges {
  positionOffset: Vec3;
  positionScale: Vec3;
  uv0Offset: Vec2;
  uv0Scale: Vec2;
}

/** The lightmap UV is stored as plain unorm16 over [0, 1] (the renderer applies the atlas placement). */
const UV1_OFFSET: Vec2 = [0, 0];
const UV1_SCALE: Vec2 = [1, 1];

/** Largest quantisation errors seen, measured by decoding what was encoded. */
export interface QuantErrors {
  /** Max per-axis position error, metres. */
  position: number;
  /** Max normal angle error, degrees. */
  normalDeg: number;
  /** Max tangent angle error, degrees. */
  tangentDeg: number;
  /** Max per-component uv0 error, UV units. */
  uv0: number;
  /** The same per axis, [u, v]: a texture tiled along one axis multiplies only that one. */
  uv0Axis: [number, number];
  /** Max per-component uv1 error, UV units (includes clamping to [0, 1]). */
  uv1: number;
  /** uv1 components outside [0, 1], clamped. */
  uv1Clamped: number;
  /** Max per-channel COLOR_0 error after 8-bit quantisation, linear units (includes clamping to [0, 1]). */
  color: number;
  /** COLOR_0 components outside [0, 1], clamped. */
  colorClamped: number;
}

export function emptyErrors(): QuantErrors {
  return { position: 0, normalDeg: 0, tangentDeg: 0, uv0: 0, uv0Axis: [0, 0], uv1: 0, uv1Clamped: 0, color: 0, colorClamped: 0 };
}

/** COLOR_0 channel → unorm8: linear, rounded to nearest, clamped to [0, 1]. */
export function quantizeColor8(value: number): number {
  const q = Math.round(value * 255);
  return q < 0 ? 0 : q > 255 ? 255 : q;
}

const DEG = 180 / Math.PI;

function angleDeg(ax: number, ay: number, az: number, b: number[]): number {
  const l = Math.hypot(ax, ay, az);
  if (!(l > 0)) return 0;
  const c = (ax * b[0] + ay * b[1] + az * b[2]) / l;
  return Math.acos(c > 1 ? 1 : c < -1 ? -1 : c) * DEG;
}

/** Whether the three floats at `at` equal the three one vertex (`step` floats) before. */
const repeats = (a: Float32Array, at: number, step: number): boolean =>
  a[at] === a[at - step] && a[at + 1] === a[at - step + 1] && a[at + 2] === a[at - step + 2];

/**
 * Quantises vertex streams into §5 vertex bytes. With `colors` (the mesh has vertex colours) uv.zw holds COLOR_0
 * as unorm8 RGBA, white where the part has none, and uv1 is not written. The errors are recorded into `errors`;
 * measuring them decodes what was encoded, so a caller that does not read them passes null. The bytes are the same.
 */
export function quantizeStreams(
  s: VertexStreams,
  layout: VertexLayoutName,
  r: QuantRanges,
  errors: QuantErrors | null,
  colors = false,
): Uint8Array {
  const stride = vertexStrideOf(layout);
  const out = new Uint8Array(s.count * stride);
  const dv = new DataView(out.buffer);
  const oct = [0, 0];
  const dec = [0, 0, 0];
  const t = s.tangent;
  const uvSets: [Float32Array | null, number, Vec2, Vec2, 'uv0' | 'uv1'][] = [
    [s.uv0, 0, r.uv0Offset, r.uv0Scale, 'uv0'],
    [colors ? null : s.uv1, 4, UV1_OFFSET, UV1_SCALE, 'uv1'],
  ];
  for (let v = 0; v < s.count; v++) {
    const o = v * stride;
    for (let c = 0; c < 3; c++) {
      const value = s.position[v * 3 + c];
      const q = quantizePositionUnorm16(value, r.positionOffset[c], r.positionScale[c]);
      dv.setUint16(o + VERTEX_OFFSET_POSITION + c * 2, q, true);
      if (errors) {
        const e = Math.abs(dequantizeUnorm16(q, r.positionOffset[c], r.positionScale[c]) - value);
        if (e > errors.position) errors.position = e;
      }
    }
    const sign = t ? (t[v * 4 + 3] < 0 ? -1 : 1) : 1;
    dv.setUint16(o + VERTEX_OFFSET_POSITION + 6, encodeBitangentSign(sign), true);

    // A flat-shaded face (every STL triangle) repeats one normal and tangent: copy the codes, which are a
    // function of the direction alone. Their errors are those of the vertex before.
    const at = o + VERTEX_OFFSET_NORMAL_TANGENT;
    if (v > 0 && repeats(s.normal, v * 3, 3) && (!t || repeats(t, v * 4, 4))) {
      out.copyWithin(at, at - stride, at - stride + (t ? 8 : 4));
    } else {
      const nx = s.normal[v * 3], ny = s.normal[v * 3 + 1], nz = s.normal[v * 3 + 2];
      octEncodeSnorm16(nx, ny, nz, oct, 0);
      dv.setInt16(at, oct[0], true);
      dv.setInt16(at + 2, oct[1], true);
      if (errors) {
        octDecodeSnorm16(oct[0], oct[1], dec);
        const e = angleDeg(nx, ny, nz, dec);
        if (e > errors.normalDeg) errors.normalDeg = e;
      }
      if (t) {
        const tx = t[v * 4], ty = t[v * 4 + 1], tz = t[v * 4 + 2];
        octEncodeSnorm16(tx, ty, tz, oct, 0);
        dv.setInt16(at + 4, oct[0], true);
        dv.setInt16(at + 6, oct[1], true);
        if (errors) {
          octDecodeSnorm16(oct[0], oct[1], dec);
          const e = angleDeg(tx, ty, tz, dec);
          if (e > errors.tangentDeg) errors.tangentDeg = e;
        }
      }
    }

    for (const [uv, from, off, scale, key] of uvSets) {
      if (!uv) continue;
      for (let c = 0; c < 2; c++) {
        const value = uv[v * 2 + c];
        const q = quantizeUnorm16(value, off[c], scale[c]);
        dv.setUint16(o + VERTEX_OFFSET_UV + from + c * 2, q, true);
        if (!errors) continue;
        if (key === 'uv1' && (value < 0 || value > 1)) errors.uv1Clamped++;
        const e = Math.abs(dequantizeUnorm16(q, off[c], scale[c]) - value);
        if (e > errors[key]) errors[key] = e;
        if (key === 'uv0' && e > errors.uv0Axis[c]) errors.uv0Axis[c] = e;
      }
    }
    if (colors) {
      // Byte order R, G, B, A: the shader reads uv.zw back as two unorm16 and unpacks them as four unorm8.
      const col = s.color;
      for (let c = 0; c < 4; c++) {
        if (!col) { out[o + VERTEX_OFFSET_COLOR + c] = 255; continue; }
        const value = col[v * 4 + c];
        const q = quantizeColor8(value);
        out[o + VERTEX_OFFSET_COLOR + c] = q;
        if (!errors) continue;
        if (value < 0 || value > 1) errors.colorClamped++;
        const e = Math.abs(q / 255 - value);
        if (e > errors.color) errors.color = e;
      }
    }
    if (layout === 'skinned') {
      const j = s.joints as Uint8Array;
      const w = s.weights as Uint8Array;
      for (let c = 0; c < 4; c++) {
        out[o + VERTEX_OFFSET_JOINTS + c] = j[v * 4 + c];
        out[o + VERTEX_OFFSET_WEIGHTS + c] = w[v * 4 + c];
      }
    }
  }
  return out;
}

/** min and max of component `c` over arrays of `comps`-component vectors; [0, 0] when there are none. */
export function streamRange(values: Float32Array[], comps: number, c: number): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const a of values) {
    for (let i = c; i < a.length; i += comps) {
      const v = a[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return min <= max ? [min, max] : [0, 0];
}

/** The quantisation ranges of a mesh made of these parts: the box of every position and the range of every uv0. */
export function quantRangesOf(parts: readonly VertexStreams[]): QuantRanges {
  const positions = parts.map((s) => s.position);
  const uv0s = parts.filter((s) => s.uv0).map((s) => s.uv0 as Float32Array);
  const px = streamRange(positions, 3, 0), py = streamRange(positions, 3, 1), pz = streamRange(positions, 3, 2);
  const u0 = streamRange(uv0s, 2, 0), v0 = streamRange(uv0s, 2, 1);
  return {
    positionOffset: [px[0], py[0], pz[0]],
    positionScale: [px[1] - px[0], py[1] - py[0], pz[1] - pz[0]],
    uv0Offset: [u0[0], v0[0]],
    uv0Scale: [u0[1] - u0[0], v0[1] - v0[0]],
  };
}
