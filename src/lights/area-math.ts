// The CPU twin of the rectangular area light's shading (shaders/lights-area.wgsl.ts and its GLSL), for tests and the
// check page: the polygon's form factor with horizon clipping, and the LTC lookup.

import { energyCompensation, footprintRoughness, specularAlbedo } from '../render/material-layout.ts';
import { DIELECTRIC_F0 } from '../core/assert.ts';
import { LTC_BASE64, LTC_SIZE } from './ltc-table.ts';

export type V3 = readonly [number, number, number];

let table: Float32Array | null = null;

/** The LTC table as floats: LTC_SIZE² cells of a, b, c, d, n, fr. */
export function ltcTable(): Float32Array {
  if (table !== null) return table;
  const text = atob(LTC_BASE64);
  table = new Float32Array(text.length / 2);
  for (let i = 0; i < table.length; i++) {
    const h = text.charCodeAt(2 * i) | (text.charCodeAt(2 * i + 1) << 8);
    const e = (h >> 10) & 31, m = h & 1023;
    table[i] = (h >> 15 ? -1 : 1) * (e === 0 ? m * 2 ** -24 : (1024 + m) * 2 ** (e - 25));
  }
  return table;
}

/** The six table values at perceptual `roughness` and view cosine `NoV`, bilinear between cells. */
export function ltcAt(out: number[], roughness: number, NoV: number): number[] {
  const t = ltcTable(), last = LTC_SIZE - 1;
  const x = Math.min(Math.max(roughness, 0), 1) * last, y = Math.sqrt(Math.min(Math.max(1 - NoV, 0), 1)) * last;
  const x0 = Math.min(Math.floor(x), last - 1), y0 = Math.min(Math.floor(y), last - 1), fx = x - x0, fy = y - y0;
  for (let k = 0; k < 6; k++) {
    const at = (cx: number, cy: number): number => t[(cy * LTC_SIZE + cx) * 6 + k];
    out[k] = (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
  }
  return out;
}

/** What a polygon given in the receiver's frame (z along the normal) has above its horizon. */
function aboveHorizon(corners: readonly V3[]): V3[] {
  const poly: V3[] = [];
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i], b = corners[(i + 1) % corners.length];
    if (a[2] > 0) poly.push(a);
    if ((a[2] > 0) !== (b[2] > 0)) {
      const t = a[2] / (a[2] - b[2]);
      poly.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, 0]);
    }
  }
  return poly;
}

/**
 * ∫ cos θ / π over the solid angle of a polygon whose corners are given in the receiver's frame, clipped at its horizon:
 * Lambert's sum over the edges, in [0, 1].
 */
export function formFactor(corners: readonly V3[]): number {
  const poly = aboveHorizon(corners);
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const la = Math.hypot(...a) || 1, lb = Math.hypot(...b) || 1;
    const x = (a[1] * b[2] - a[2] * b[1]) / (la * lb), y = (a[2] * b[0] - a[0] * b[2]) / (la * lb), z = (a[0] * b[1] - a[1] * b[0]) / (la * lb);
    const s = Math.hypot(x, y, z), d = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb);
    if (s > 1e-7) sum += (Math.atan2(s, d) / s) * z;
  }
  return Math.abs(sum) / (2 * Math.PI);
}

/**
 * One area light's diffuse and specular radiance (unit emitted radiance, one channel) at a receiver at the origin with
 * normal +z seen from V = (sin, 0, cos): `corners` are the rectangle's in that frame.
 */
export function areaShade(
  corners: readonly V3[], NoV: number, roughness: number, f0: number, albedo: number, footprint = 0,
): { diffuse: number; specular: number } {
  const t = ltcAt([], footprintRoughness(roughness * roughness, footprint), NoV);
  const diffuse = albedo * (1 - DIELECTRIC_F0) * formFactor(corners);
  const ms = energyCompensation(f0, specularAlbedo(NoV, roughness));
  // Clipped at the surface's horizon first: the fitted distribution reaches below it, where the lobe is not.
  const moved = aboveHorizon(corners).map((p): V3 => [t[0] * p[0] + t[1] * p[2], t[2] * p[1], t[3] * p[0] + p[2]]);
  return { diffuse, specular: (f0 * t[4] + (1 - f0) * t[5]) * ms * formFactor(moved) };
}
