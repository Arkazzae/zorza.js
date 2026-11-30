// Per-vertex tangent generation from UV derivatives, for primitives exported
// without TANGENT. Prepared assets with normal maps carry MikkTSpace tangents
// from Blender; this is the fallback and is close to, not identical with,
// MikkTSpace: face tangents are normalised, weighted by corner angle, Gram-
// Schmidt orthonormalised against the vertex normal, and (for normal-mapped
// materials) vertices whose faces disagree on handedness are split, as
// MikkTSpace does at mirrored UV seams.
//
// glTF UVs have a top-left origin, so the bitangent that matches a green-up
// normal map points toward decreasing v: B = −∂P/∂v, and the stored sign is
// sign(dot(cross(N, T), B)) so that bitangent = sign · cross(N, T).

import { gatherStreams } from './primitives.ts';
import type { VertexStreams } from './primitives.ts';
import { anyPerpendicular } from './math.ts';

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

export function generateTangents(input: VertexStreams, inputIndices: Uint32Array, splitMirrored: boolean): TangentResult {
  let s = input;
  let indices = inputIndices;
  const n = s.count;
  const uv = s.uv0;
  const pos = s.position;
  const nrm = s.normal;
  // Per vertex, two accumulators (positive / negative face handedness): T then B.
  const acc = new Float64Array(n * 12);
  const used = new Uint8Array(n); // bit 0: positive faces, bit 1: negative faces
  const faceSlot = new Uint8Array(indices.length); // per corner: 0 positive, 1 negative, 2 none
  faceSlot.fill(2);
  if (uv) {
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
  }

  // Split vertices used by both handedness groups (only when a normal map will read the basis).
  let split = 0;
  let sums: Float64Array;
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

  const count = s.count;
  const tangent = new Float32Array(count * 4);
  const perp = [0, 0, 0];
  let generated = 0;
  let arbitrary = 0;
  for (let v = 0; v < count; v++) {
    const nx = s.normal[v * 3], ny = s.normal[v * 3 + 1], nz = s.normal[v * 3 + 2];
    let tx = sums[v * 6], ty = sums[v * 6 + 1], tz = sums[v * 6 + 2];
    const bx = sums[v * 6 + 3], by = sums[v * 6 + 4], bz = sums[v * 6 + 5];
    const d = nx * tx + ny * ty + nz * tz;
    tx -= nx * d; ty -= ny * d; tz -= nz * d;
    const tl = Math.hypot(tx, ty, tz);
    let sign = 1;
    if (tl > 1e-9) {
      tx /= tl; ty /= tl; tz /= tl;
      const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
      sign = cx * bx + cy * by + cz * bz < 0 ? -1 : 1;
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
