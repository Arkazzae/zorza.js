// Triangulation of one planar polygon of a file's face: the plane from Newell's method, then ear clipping
// (G. Meisters, "Polygons have ears", 1975) in the projection along the normal's largest axis. A convex polygon
// becomes a fan from its first corner. Where any corner of a simple polygon lies in a candidate ear, one that does
// not turn left lies in it too, so candidates are refused by testing those corners alone.

import { PACE_ITEMS } from './common.ts';

/** Above this many corners a concave polygon is cut as a fan: one polygon is cut without a pause. */
export const EAR_LIMIT = 2048;

/** Ear clipping done for one file, in ring steps and corners tested: what is concave beyond it is cut as a fan. */
export const EAR_WORK = 2 ** 28;

/** What is left of {@link EAR_WORK}: one per file, shared by all of its polygons. */
export interface EarBudget { left: number }
export const earBudget = (): EarBudget => ({ left: EAR_WORK });

/** @internal Corners tested against candidate ears so far: what the growth tests count. */
export let pointTests = 0;

/** What a polygon adds to the work a parser does between two calls of its pacer, in lines or records. */
export const polygonCost = (corners: number): number => corners <= 4 ? 0 : corners < 256 ? corners : PACE_ITEMS;

/**
 * Appends to `out` the corner numbers (0 to corners.length - 1) of corners.length - 2 triangles with the winding
 * of the polygon. Returns null, or what to report where part of the ring or all of it was fanned instead.
 */
export function triangulatePolygon(positions: ArrayLike<number>, corners: ArrayLike<number>, out: number[], budget: EarBudget): string | null {
  const n = corners.length;
  if (n === 3) { out.push(0, 1, 2); return null; }
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < n; i++) {
    const a = corners[i] * 3, b = corners[(i + 1) % n] * 3;
    nx += (positions[a + 1] - positions[b + 1]) * (positions[a + 2] + positions[b + 2]);
    ny += (positions[a + 2] - positions[b + 2]) * (positions[a] + positions[b]);
    nz += (positions[a] - positions[b]) * (positions[a + 1] + positions[b + 1]);
  }
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
  // The two axes kept, ordered so that the polygon is counter-clockwise in them.
  let u = 0, v = 1, sign = nz;
  if (ax > ay && ax > az) { u = 1; v = 2; sign = nx; } else if (ay > az) { u = 2; v = 0; sign = ny; }
  if (sign < 0) { const t = u; u = v; v = t; }
  const x = new Float64Array(n), y = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = positions[corners[i] * 3 + u]; y[i] = positions[corners[i] * 3 + v]; }
  const turn = (a: number, b: number, c: number): number => (x[b] - x[a]) * (y[c] - y[a]) - (y[b] - y[a]) * (x[c] - x[a]);
  const fan = (ring: readonly number[]): void => {
    for (let i = 1; i + 1 < ring.length; i++) out.push(ring[0], ring[i], ring[i + 1]);
  };
  const notSimple = 'a polygon that is not simple was cut as a fan';
  const ring = Array.from({ length: n }, (_, i) => i);
  let convex = true;
  for (let i = 0; i < n && convex; i++) convex = turn(i, (i + 1) % n, (i + 2) % n) >= 0;
  // A star turns left at every corner too, but winds twice: its turning angles sum to more than one circle.
  if (convex) {
    let angle = 0;
    for (let i = 0; i < n; i++) {
      const a = i, b = (i + 1) % n, c = (i + 2) % n;
      angle += Math.atan2(turn(a, b, c), (x[b] - x[a]) * (x[c] - x[b]) + (y[b] - y[a]) * (y[c] - y[b]));
    }
    fan(ring);
    return angle < 3 * Math.PI ? null : notSimple;
  }
  if (n > EAR_LIMIT) {
    fan(ring);
    return `a concave polygon of more than ${EAR_LIMIT} corners was cut as a fan, which may fold outside it`;
  }
  // The corners that do not turn left, as a list with each one's place in it.
  const reflex: number[] = [];
  const slot = new Int32Array(n).fill(-1);
  const drop = (p: number): void => {
    const at = slot[p];
    if (at < 0) return;
    const last = reflex.pop()!;
    if (last !== p) { reflex[at] = last; slot[last] = at; }
    slot[p] = -1;
  };
  /** Files the corner at place `k` of the ring by its turn. */
  const classify = (k: number): void => {
    const m = ring.length, p = ring[k];
    if (turn(ring[(k + m - 1) % m], p, ring[(k + 1) % m]) > 0) drop(p);
    else if (slot[p] < 0) slot[p] = reflex.push(p) - 1;
  };
  for (let k = 0; k < n; k++) classify(k);
  const clip = (k: number): void => {
    clipped[ring[k]] = 1;
    drop(ring[k]);
    ring.splice(k, 1);
    const m = ring.length;
    classify((k + m - 1) % m);
    classify(k % m);
  };
  // What last blocked the ear at a corner. With the same neighbours, and that point still on the ring, it blocks
  // again: a corner passed over is not tested against the whole list a second time.
  const blocker = new Int32Array(n).fill(-1), before = new Int32Array(n), after = new Int32Array(n);
  const clipped = new Uint8Array(n);
  /** The first of `among` inside the triangle or on its edge, or -1. */
  const inside = (among: readonly number[], a: number, b: number, c: number): number => {
    for (let k = 0; k < among.length; k++) {
      const p = among[k];
      pointTests++;
      budget.left--;
      if (p === a || p === b || p === c) continue;
      if ((x[p] === x[a] && y[p] === y[a]) || (x[p] === x[b] && y[p] === y[b]) || (x[p] === x[c] && y[p] === y[c])) continue;
      if (turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0) return p;
    }
    return -1;
  };
  const isEar = (a: number, b: number, c: number): boolean => {
    if (turn(a, b, c) <= 0) return false;
    const w = blocker[b];
    if (w >= 0 && !clipped[w] && before[b] === a && after[b] === c) return false;
    let p = inside(reflex, a, b, c);
    // Once per ear to be cut, the whole ring: on a ring that is not simple a corner that turns left can block too.
    if (p < 0) p = inside(ring, a, b, c);
    if (p < 0) return true;
    blocker[b] = p; before[b] = a; after[b] = c;
    return false;
  };
  let i = 0, stall = 0;
  while (ring.length > 3) {
    // A file may hold any number of large polygons, so the limit on one of them does not bound the whole.
    if (--budget.left < 0) { fan(ring); return 'a concave polygon was cut as a fan, which may fold outside it: the file asks for too much ear clipping'; }
    const m = ring.length;
    const a = ring[(i + m - 1) % m], b = ring[i % m], c = ring[(i + 1) % m];
    if (isEar(a, b, c)) {
      out.push(a, b, c);
      clip(i % m);
      stall = 0;
    } else {
      i++;
      if (++stall > m) {
        // A corner on a straight edge clips as a triangle without area; anything else is not a simple polygon.
        let flat = -1;
        for (let k = 0; k < m && flat < 0; k++) if (turn(ring[(k + m - 1) % m], ring[k], ring[(k + 1) % m]) === 0) flat = k;
        if (flat < 0) { fan(ring); return notSimple; }
        out.push(ring[(flat + m - 1) % m], ring[flat], ring[(flat + 1) % m]);
        clip(flat);
        stall = 0;
      }
    }
    i %= ring.length;
  }
  out.push(ring[0], ring[1], ring[2]);
  return null;
}
