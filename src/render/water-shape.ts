// The flat shape of one water (zorzajs/water): a simple polygon in x and z, checked and cut into triangles by ear
// clipping (D. Eberly, "Triangulation by Ear Clipping"), and the CPU twin of the ring slope of shaders/water.wgsl.ts.

import { fail } from '../core/assert.ts';

/** Most points an outline takes: the shaders' array. */
export const MAX_OUTLINE_POINTS = 32;

/** Twice the signed area of the triangle a, b, c. */
const cross = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number): number =>
  (bx - ax) * (cz - az) - (bz - az) * (cx - ax);

/** Whether the point lies on the segment, when it is known to lie on its line. */
const within = (ax: number, az: number, bx: number, bz: number, x: number, z: number): boolean =>
  x >= Math.min(ax, bx) && x <= Math.max(ax, bx) && z >= Math.min(az, bz) && z <= Math.max(az, bz);

/** Whether the closed segments ab and cd have a point in common. */
function meet(o: ArrayLike<number>, a: number, b: number, c: number, d: number): boolean {
  const ax = o[a * 2], az = o[a * 2 + 1], bx = o[b * 2], bz = o[b * 2 + 1];
  const cx = o[c * 2], cz = o[c * 2 + 1], dx = o[d * 2], dz = o[d * 2 + 1];
  const u = cross(ax, az, bx, bz, cx, cz), v = cross(ax, az, bx, bz, dx, dz);
  const s = cross(cx, cz, dx, dz, ax, az), t = cross(cx, cz, dx, dz, bx, bz);
  if (u * v < 0 && s * t < 0) return true;
  return (u === 0 && within(ax, az, bx, bz, cx, cz)) || (v === 0 && within(ax, az, bx, bz, dx, dz))
    || (s === 0 && within(cx, cz, dx, dz, ax, az)) || (t === 0 && within(cx, cz, dx, dz, bx, bz));
}

/**
 * Checks an outline [x0, z0, x1, z1, …] of a simple polygon, in either winding, and returns its triangles as point
 * numbers, three each. `where` names the water in an error.
 */
export function triangulateOutline(o: ArrayLike<number>, where: string): number[] {
  const n = o.length / 2;
  if (!Number.isInteger(n) || n < 3 || n > MAX_OUTLINE_POINTS) fail(`${where}: an outline is 3 to ${MAX_OUTLINE_POINTS} points as x, z pairs`);
  for (let i = 0; i < o.length; i++) {
    if (typeof o[i] !== 'number' || !Number.isFinite(Math.fround(o[i]))) fail(`${where}: outline numbers must be finite`);
  }
  let area = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    if (o[i * 2] === o[j * 2] && o[i * 2 + 1] === o[j * 2 + 1]) fail(`${where}: outline point ${j} repeats point ${i}`);
    area += o[i * 2] * o[j * 2 + 1] - o[j * 2] * o[i * 2 + 1];
    // Edges that share no point must not touch.
    for (let k = i + 2; k < n; k++) {
      if ((k + 1) % n === i) continue;
      if (meet(o, i, j, k, (k + 1) % n)) fail(`${where}: the outline crosses itself (edges ${i} and ${k})`);
    }
  }
  if (area === 0) fail(`${where}: the outline has no area`);
  const turn = area > 0 ? 1 : -1;
  const left = Array.from({ length: n }, (_, i) => i);
  const out: number[] = [];
  while (left.length > 2) {
    const m = left.length;
    let ear = -1, flat = -1;
    for (let i = 0; i < m && ear < 0; i++) {
      const a = left[(i + m - 1) % m], b = left[i], c = left[(i + 1) % m];
      const side = turn * cross(o[a * 2], o[a * 2 + 1], o[b * 2], o[b * 2 + 1], o[c * 2], o[c * 2 + 1]);
      if (side === 0) flat = i;
      if (side <= 0) continue;
      const holds = left.some((p) => {
        if (p === a || p === b || p === c) return false;
        const x = o[p * 2], z = o[p * 2 + 1];
        return turn * cross(o[a * 2], o[a * 2 + 1], o[b * 2], o[b * 2 + 1], x, z) >= 0
          && turn * cross(o[b * 2], o[b * 2 + 1], o[c * 2], o[c * 2 + 1], x, z) >= 0
          && turn * cross(o[c * 2], o[c * 2 + 1], o[a * 2], o[a * 2 + 1], x, z) >= 0;
      });
      if (!holds) ear = i;
    }
    if (ear >= 0) out.push(left[(ear + m - 1) % m], left[ear], left[(ear + 1) % m]);
    // A corner on a straight edge covers nothing: it goes without a triangle.
    else if (flat < 0) fail(`${where}: the outline cannot be cut into triangles`);
    left.splice(ear >= 0 ? ear : flat, 1);
  }
  return out;
}

/** Slope of a ring of strength 1 at its crest: the normal's tilt. */
export const RING_SLOPE = 0.35;

/**
 * The radial slope a ring gives the surface `distance` world units from its centre, `age` seconds after it started:
 * a wave packet of `wavelength` that travels at `speed`, fades over `life` and thins as it spreads. The CPU twin of
 * waterRings in shaders/water.wgsl.ts.
 */
export function ringSlope(distance: number, age: number, strength: number, speed: number, wavelength: number, life: number): number {
  if (age < 0 || age >= life) return 0;
  const x = distance - speed * age;
  if (Math.abs(x) >= 2 * wavelength) return 0;
  const fade = 1 - age / life;
  return RING_SLOPE * strength * fade * fade / Math.sqrt(1 + distance / wavelength)
    * Math.exp(-((x / wavelength) ** 2)) * Math.cos(2 * Math.PI * x / wavelength);
}
