// extrude (src/asset/outline.ts) without a bevel, in one step and along +z, against the extrusion of 0.7.1 (copied
// below from 75dea9ac, its caps taken from outline, which this lane leaves as it was): every byte of positions,
// normals, uvs and indices, and the groups. The steps, bevel and path options were added on top of that code, and a
// call that sets none of them must keep producing the very same mesh, so a model or a pack built from it does not
// change. The 0.7.1 arrays are made in the same process, so the comparison holds on any machine.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extrude, outline } from '../../src/asset/outline.ts';
import type { Geometry, Vec2Like } from '../../src/asset/primitives.ts';

type P2 = [number, number];

const pair = (p: Vec2Like): P2 => ('x' in p && !('length' in p) ? [p.x, p.y] : [(p as ArrayLike<number>)[0], (p as ArrayLike<number>)[1]]);

/** extrude as 0.7.1 wrote it: caps from the outline, then four vertices per wall edge, each ring walked with the solid on its left. */
function extrude071(outer: readonly Vec2Like[], holes: readonly (readonly Vec2Like[])[] = [], depth = 1): Geometry {
  const flat = outline(outer, { holes });
  const rings = [outer, ...holes].map(r => {
    const pts = r.map(pair);
    const last = pts.length - 1;
    if (last > 0 && pts[last][0] === pts[0][0] && pts[last][1] === pts[0][1]) pts.pop();
    return pts;
  });
  const x: number[] = [], y: number[] = [];
  for (const r of rings) for (const [px, py] of r) { x.push(px); y.push(py); }
  const n = x.length;
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  const vertex = (p: number[], nrm: number[], u: number, v: number): void => {
    positions.push(...p); normals.push(...nrm); uvs.push(u, 1 - Math.fround(v));
  };
  for (let i = 0; i < n; i++) vertex([x[i], y[i], depth], [0, 0, 1], x[i], y[i]);
  for (let i = 0; i < n; i++) vertex([x[i], y[i], 0], [0, 0, -1], x[i], y[i]);
  const triangles = Array.from(flat.indices);
  for (const i of triangles) indices.push(i);
  for (let t = 0; t < triangles.length; t += 3) indices.push(n + triangles[t], n + triangles[t + 2], n + triangles[t + 1]);
  const groups = [{ start: 0, count: indices.length, materialIndex: 0 }];
  const walls = indices.length;
  let first = 0;
  rings.forEach((r, k) => {
    let area2 = 0;
    for (let i = 0; i < r.length; i++) { const [ax, ay] = r[i], [bx, by] = r[(i + 1) % r.length]; area2 += ax * by - bx * ay; }
    const forward = (area2 > 0) === (k === 0);
    const order = r.map((_, j) => first + (forward ? j : (r.length - j) % r.length));
    let u = 0;
    for (let e = 0; e < order.length; e++) {
      const a = order[e], b = order[(e + 1) % order.length];
      const ax = x[a], ay = y[a], bx = x[b], by = y[b];
      const length = Math.hypot(bx - ax, by - ay);
      const nx = (by - ay) / length, ny = (ax - bx) / length;
      const v0 = positions.length / 3;
      vertex([ax, ay, 0], [nx, ny, 0], u, 0);
      vertex([bx, by, 0], [nx, ny, 0], u + length, 0);
      vertex([ax, ay, depth], [nx, ny, 0], u, depth);
      vertex([bx, by, depth], [nx, ny, 0], u + length, depth);
      indices.push(v0, v0 + 1, v0 + 3, v0, v0 + 3, v0 + 2);
      u += length;
    }
    first += r.length;
  });
  groups.push({ start: walls, count: indices.length - walls, materialIndex: 1 });
  return {
    positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices), groups,
  };
}

const square = (x: number, y: number, s: number): P2[] => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];

function blob(cx: number, cy: number, r: number, n: number, jitter: number, seed: number): P2[] {
  let s = seed;
  const random = (): number => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
  return Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2, rr = r + (random() * 2 - 1) * jitter;
    return [cx + rr * Math.cos(a), cy + rr * Math.sin(a)] as P2;
  });
}

interface Case { name: string; outer: Vec2Like[]; holes?: Vec2Like[][]; depth?: number }

const CASES: Case[] = [
  { name: 'unit square, default depth', outer: square(0, 0, 1) },
  { name: 'triangle', outer: [[0, 0], [3, 0], [3, 4]], depth: 2 },
  { name: 'clockwise triangle', outer: [[0, 0], [3, 4], [3, 0]], depth: 2 },
  {
    name: 'concave platform with two cutouts',
    outer: [[0, 0], [12, 0], [14, 6], [8, 6], [8, 3], [4, 3], [4, 6], [0, 6]],
    holes: [[[1, 0.5], [2, 1], [1, 1.5], [0.5, 1]], [[3.5, 3], [3, 2.5], [3, 3.5]]],
    depth: 1.75,
  },
  { name: 'province round a lake', outer: blob(0, 0, 10, 48, 1.5, 7), holes: [blob(2, 1, 3, 20, 0.5, 11)], depth: 0.3 },
  { name: 'holes in a row, either winding', outer: square(0, 0, 10).map(([x, y]) => [x, y * 0.3] as P2), holes: [square(1, 1, 1), square(3, 1, 1).reverse(), square(5, 1, 1)], depth: 0.1 },
  { name: 'closing points', outer: [...square(-2, -2, 4), [-2, -2]], holes: [[...square(-1, -1, 1), [-1, -1]]], depth: 3 },
  { name: 'points as objects', outer: square(0.25, -0.5, 2).map(([x, y]) => ({ x, y })), depth: 0.6 },
  { name: 'a negative zero keeps its sign', outer: [[-0, -0], [3, -0], [3, 2], [-0, 2]], depth: 1 / 3 },
];

const bytes = (a: Float32Array | Uint32Array): Buffer => Buffer.from(a.buffer, a.byteOffset, a.byteLength);

test('without steps, bevel or path, extrude writes the 0.7.1 bytes', () => {
  for (const c of CASES) {
    const want = extrude071(c.outer, c.holes, c.depth);
    const options = { ...(c.holes ? { holes: c.holes } : {}), ...(c.depth !== undefined ? { depth: c.depth } : {}) };
    const variants: [string, Geometry][] = [
      ['as 0.7.1 called it', extrude(c.outer, options)],
      ['with steps and bevelEnabled at their defaults', extrude(c.outer, { ...options, steps: 1, bevelEnabled: false })],
    ];
    for (const [how, got] of variants) {
      for (const k of ['positions', 'normals', 'uvs', 'indices'] as const) {
        assert.ok(bytes(got[k]).equals(bytes(want[k])), `${c.name}, ${how}: ${k} differ from 0.7.1`);
      }
      assert.deepEqual(got.groups, want.groups, `${c.name}, ${how}: groups`);
    }
  }
});
