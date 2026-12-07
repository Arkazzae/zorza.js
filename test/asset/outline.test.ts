// Flat and extruded meshes from outlines (src/asset/outline.ts), against references built here rather than another
// library's arrays: cap area against the outer area minus the holes' areas, solid volume against cap area times
// depth, a closed surface (every edge met once each way), rays through each opening and through the solid, the
// silhouette from above against an inside test of the rings, uv, groups through buildMesh and createModel, and
// the diagnostics for rings that cannot make an outline. The fixtures stress the hole bridges: holes in a row on
// one horizontal line, a ray from a hole that ends on an earlier bridge, a hole level with a reflex corner, and a
// concave ring whose nearest corner along the ray is hidden.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createModel } from '../../src/asset/model.ts';
import { extrude, outline } from '../../src/asset/outline.ts';
import { plane, type Geometry } from '../../src/asset/primitives.ts';

type P2 = [number, number];
type V3 = [number, number, number];

const square = (x: number, y: number, s: number): P2[] => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];

/** A ring of `n` points round (cx, cy), radius r varied by up to `jitter` with a fixed seed, counter-clockwise. */
function blob(cx: number, cy: number, r: number, n: number, jitter: number, seed: number): P2[] {
  let s = seed;
  const random = (): number => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
  return Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2, rr = r + (random() * 2 - 1) * jitter;
    return [cx + rr * Math.cos(a), cy + rr * Math.sin(a)] as P2;
  });
}

interface Fixture { name: string; outer: P2[]; holes: P2[][]; open: P2[]; solid: P2[] }

const FIXTURES: Fixture[] = [
  {
    // A concave platform with two cutouts. From the diamond's rightmost point the ray meets the slanted right edge,
    // whose far end (14, 6) is hidden behind the notch corner (8, 3); the triangle's rightmost point lies level with
    // the notch corner (4, 3), so its ray ends on a corner.
    name: 'platform',
    outer: [[0, 0], [12, 0], [14, 6], [8, 6], [8, 3], [4, 3], [4, 6], [0, 6]],
    holes: [[[1, 0.5], [2, 1], [1, 1.5], [0.5, 1]], [[3.5, 3], [3, 2.5], [3, 3.5]]],
    open: [[1.1, 1], [3.2, 3]],
    solid: [[6, 1.5], [2, 5], [11, 5], [0.3, 0.2]],
  },
  {
    // A map province round a lake.
    name: 'province',
    outer: blob(0, 0, 10, 48, 1.5, 7),
    holes: [blob(2, 1, 3, 20, 0.5, 11)],
    open: [[2, 1], [3.5, 1.2]],
    solid: [[-6, 0], [0, -7], [6.5, 1]],
  },
  {
    name: 'holes in a row',
    outer: [[0, 0], [10, 0], [10, 3], [0, 3]],
    holes: [square(1, 1, 1), square(3, 1, 1), square(5, 1, 1)],
    open: [[1.5, 1.5], [3.5, 1.5], [5.5, 1.5]],
    solid: [[2.5, 1.5], [4.5, 1.5], [8, 1.5], [0.5, 0.5]],
  },
  {
    // The square's ray along y = 1 ends on the triangle's rightmost point, where the triangle's own bridge starts.
    name: 'ray onto a bridge',
    outer: [[0, 0], [10, 0], [10, 5], [0, 5]],
    holes: [[[6, 1], [5.9, 3], [4, 3]], square(1, 1, 1)],
    open: [[5.3, 2.6], [1.5, 1.5]],
    solid: [[3, 1.2], [8, 1], [5, 4]],
  },
  {
    // Points on straight edges: corners of the cap like any other.
    name: 'points on straight edges',
    outer: [[0, 0], [2, 0], [4, 0], [4, 2], [4, 4], [2, 4], [0, 4], [0, 2]],
    holes: [[[1.5, 1.5], [1.5, 2], [1.5, 2.5], [2, 2.5], [2.5, 2.5], [2.5, 2], [2.5, 1.5], [2, 1.5]]],
    open: [[2, 2]],
    solid: [[0.5, 0.5], [3.5, 3.5], [1, 3]],
  },
];

const vtx = (a: ArrayLike<number>, i: number): V3 => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function ringArea(r: readonly P2[]): number {
  let a = 0;
  r.forEach(([x, y], i) => { const [u, v] = r[(i + 1) % r.length]; a += x * v - u * y; });
  return a / 2;
}

const expectedArea = (f: Fixture): number => Math.abs(ringArea(f.outer)) - f.holes.reduce((s, h) => s + Math.abs(ringArea(h)), 0);

/** Even-odd over every ring: inside the outer ring and outside the holes. */
function insideOutline(f: Fixture, x: number, y: number): boolean {
  let odd = false;
  for (const r of [f.outer, ...f.holes]) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [ax, ay] = r[i], [bx, by] = r[j];
      if ((ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay)) odd = !odd;
    }
  }
  return odd;
}

/** Signed areas (seen from +z) of the triangles in [first, first + count) of the indices. */
function triangleAreas(g: Geometry, first = 0, count = g.indices.length): number[] {
  const out: number[] = [];
  for (let t = first; t < first + count; t += 3) {
    const a = vtx(g.positions, g.indices[t]), b = vtx(g.positions, g.indices[t + 1]), c = vtx(g.positions, g.indices[t + 2]);
    out.push(cross(sub(b, a), sub(c, a))[2] / 2);
  }
  return out;
}

/** Six times the signed volume enclosed: positive when every face is counter-clockwise from outside. */
function volume6(g: Geometry): number {
  let v = 0;
  for (let t = 0; t < g.indices.length; t += 3) {
    v += dot(vtx(g.positions, g.indices[t]), cross(vtx(g.positions, g.indices[t + 1]), vtx(g.positions, g.indices[t + 2])));
  }
  return v;
}

/**
 * Distances along the ray o + t·d to the surface (Möller–Trumbore, both sides, edges included), once per distance:
 * a ray through an edge two triangles share meets the surface once.
 */
function rayHits(g: Geometry, o: V3, d: V3): number[] {
  const hits: number[] = [];
  for (let t = 0; t < g.indices.length; t += 3) {
    const a = vtx(g.positions, g.indices[t]), b = vtx(g.positions, g.indices[t + 1]), c = vtx(g.positions, g.indices[t + 2]);
    const e1 = sub(b, a), e2 = sub(c, a), p = cross(d, e2), det = dot(e1, p);
    if (Math.abs(det) < 1e-12) continue;
    const s = sub(o, a), u = dot(s, p) / det;
    if (u < 0 || u > 1) continue;
    const q = cross(s, e1), v = dot(d, q) / det;
    if (v < 0 || u + v > 1) continue;
    const dist = dot(e2, q) / det;
    if (dist > 0 && !hits.some(h => Math.abs(h - dist) < 1e-9)) hits.push(dist);
  }
  return hits.sort((x, y) => x - y);
}

const down: V3 = [0, 0, -1];

test('a flat outline: a vertex per point, counter-clockwise triangles facing +z, n + 2h − 2 of them, the area outer minus holes', () => {
  for (const f of FIXTURES) {
    const g = outline(f.outer, { holes: f.holes });
    const points = [f.outer, ...f.holes].flat();
    assert.equal(g.positions.length, points.length * 3, `${f.name}: vertices`);
    points.forEach(([x, y], i) => assert.deepEqual(vtx(g.positions, i), [Math.fround(x), Math.fround(y), 0], `${f.name}: vertex ${i}`));
    for (let i = 0; i < points.length; i++) assert.deepEqual(vtx(g.normals, i), [0, 0, 1]);
    assert.equal(g.indices.length / 3, points.length + 2 * f.holes.length - 2, `${f.name}: triangles`);
    const areas = triangleAreas(g);
    areas.forEach((a, t) => assert.ok(a > 0, `${f.name}: triangle ${t} has area ${a}`));
    const total = areas.reduce((s, a) => s + a, 0);
    assert.ok(Math.abs(total - expectedArea(f)) < 1e-4 * expectedArea(f), `${f.name}: area ${total} against ${expectedArea(f)}`);
    assert.deepEqual(g.groups, []);
    // Every point is a corner, so walls meet the cap without T-junctions.
    const used = new Set(g.indices);
    assert.equal(used.size, points.length, `${f.name}: every point is used`);
  }
});

test('winding and a closing point leave the triangles as they are', () => {
  for (const f of FIXTURES) {
    const g = outline(f.outer, { holes: f.holes });
    const closed = (r: P2[]): P2[] => [...r, r[0]];
    assert.deepEqual(outline(closed(f.outer), { holes: f.holes.map(closed) }), g, `${f.name}: closing points`);
    // Reversed from the same first point: vertex k is still the k-th point, and the triangles cover the same corners.
    const reverse = (r: P2[]): P2[] => [r[0], ...r.slice(1).reverse()];
    const r = outline(reverse(f.outer), { holes: f.holes.map(reverse) });
    const corners = (m: Geometry): string[] => {
      const out: string[] = [];
      for (let t = 0; t < m.indices.length; t += 3) {
        const tri = [0, 1, 2].map(k => vtx(m.positions, m.indices[t + k]).slice(0, 2).join(','));
        // Rotate so the smallest corner comes first, keeping the winding.
        const s = tri.indexOf([...tri].sort()[0]);
        out.push([tri[s], tri[(s + 1) % 3], tri[(s + 2) % 3]].join(' '));
      }
      return out.sort();
    };
    assert.deepEqual(corners(r), corners(g), `${f.name}: reversed rings`);
    assert.deepEqual(vtx(r.positions, 1).slice(0, 2), [Math.fround(f.outer.at(-1)![0]), Math.fround(f.outer.at(-1)![1])]);
  }
});

test('an extrusion: caps and walls in two groups, a closed surface facing out, the volume cap area times depth', () => {
  for (const f of FIXTURES) {
    const depth = 1.75;
    const g = extrude(f.outer, { holes: f.holes, depth });
    const n = [f.outer, ...f.holes].flat().length, caps = 2 * 3 * (n + 2 * f.holes.length - 2);
    assert.equal(g.positions.length / 3, 2 * n + 4 * n, `${f.name}: vertices`);
    assert.deepEqual(g.groups, [{ start: 0, count: caps, materialIndex: 0 }, { start: caps, count: 6 * n, materialIndex: 1 }]);
    for (let i = 0; i < n; i++) {
      assert.equal(g.positions[i * 3 + 2], Math.fround(depth));
      assert.deepEqual(vtx(g.normals, i), [0, 0, 1]);
      assert.equal(g.positions[(n + i) * 3 + 2], 0);
      assert.deepEqual(vtx(g.normals, n + i), [0, 0, -1]);
    }
    const front = triangleAreas(g, 0, caps / 2), back = triangleAreas(g, caps / 2, caps / 2);
    assert.ok(front.every(a => a > 0) && back.every(a => a < 0), `${f.name}: front faces +z, back faces −z`);
    const volume = volume6(g) / 6, expected = expectedArea(f) * depth;
    assert.ok(Math.abs(volume - expected) < 1e-4 * expected, `${f.name}: volume ${volume} against ${expected}`);

    // Welded by position, every edge is met exactly once in each direction: no cracks, no flipped face.
    const id = new Map<string, number>();
    const weld = (i: number): number => {
      const key = vtx(g.positions, i).join(',');
      if (!id.has(key)) id.set(key, id.size);
      return id.get(key)!;
    };
    const edges = new Map<string, number>();
    for (let t = 0; t < g.indices.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const key = `${weld(g.indices[t + k])}>${weld(g.indices[t + (k + 1) % 3])}`;
        edges.set(key, (edges.get(key) ?? 0) + 1);
      }
    }
    for (const [key, count] of edges) {
      const [a, b] = key.split('>');
      assert.equal(count, 1, `${f.name}: edge ${key} met ${count} times`);
      assert.equal(edges.get(`${b}>${a}`), 1, `${f.name}: edge ${key} has no reverse`);
    }

    // A wall's normal is level, its own triangles counter-clockwise from that side, and it points out of the solid:
    // out of the outline on the outer ring, into the opening on a hole.
    for (let t = caps; t < g.indices.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map(k => g.indices[t + k]);
      const normal = vtx(g.normals, a);
      assert.equal(normal[2], 0);
      assert.ok(Math.abs(Math.hypot(normal[0], normal[1]) - 1) < 1e-6);
      assert.deepEqual(vtx(g.normals, b), normal);
      assert.deepEqual(vtx(g.normals, c), normal);
      const pa = vtx(g.positions, a), pb = vtx(g.positions, b), pc = vtx(g.positions, c);
      assert.ok(dot(cross(sub(pb, pa), sub(pc, pa)), normal) > 0, `${f.name}: wall triangle ${t / 3} winds against its normal`);
      const mx = (pa[0] + pb[0] + pc[0]) / 3, my = (pa[1] + pb[1] + pc[1]) / 3, step = 1e-3;
      assert.ok(!insideOutline(f, mx + step * normal[0], my + step * normal[1]), `${f.name}: wall ${t / 3} faces into the solid`);
      assert.ok(insideOutline(f, mx - step * normal[0], my - step * normal[1]), `${f.name}: wall ${t / 3} has no solid behind it`);
    }
  }
});

test('a ray through each opening meets nothing; through the solid it meets the flat mesh once and the solid twice', () => {
  for (const f of FIXTURES) {
    const flat = outline(f.outer, { holes: f.holes }), solid = extrude(f.outer, { holes: f.holes, depth: 2 });
    for (const [x, y] of f.open) {
      assert.ok(!insideOutline(f, x, y), `${f.name}: (${x}, ${y}) is in an opening`);
      assert.deepEqual(rayHits(flat, [x, y, 5], down), [], `${f.name}: flat, through the opening at (${x}, ${y})`);
      assert.deepEqual(rayHits(solid, [x, y, 5], down), [], `${f.name}: extruded, through the opening at (${x}, ${y})`);
    }
    for (const [x, y] of f.solid) {
      assert.ok(insideOutline(f, x, y), `${f.name}: (${x}, ${y}) is solid`);
      assert.equal(rayHits(flat, [x, y, 5], down).length, 1, `${f.name}: flat at (${x}, ${y})`);
      const hits = rayHits(solid, [x, y, 5], down);
      assert.deepEqual(hits.map(h => Math.round((5 - h) * 1e5) / 1e5), [2, 0], `${f.name}: extruded at (${x}, ${y}) meets the front cap, then the back`);
    }
  }
});

test('from above, the flat and the extruded silhouettes match the rings', () => {
  for (const f of FIXTURES) {
    const flat = outline(f.outer, { holes: f.holes }), solid = extrude(f.outer, { holes: f.holes, depth: 0.5 });
    const xs = f.outer.map(p => p[0]), ys = f.outer.map(p => p[1]);
    const [x0, x1, y0, y1] = [Math.min(...xs) - 0.5, Math.max(...xs) + 0.5, Math.min(...ys) - 0.5, Math.max(...ys) + 0.5];
    // An irrational offset keeps the samples off the edges.
    const steps = 48;
    let solidSamples = 0;
    for (let i = 0; i < steps; i++) {
      for (let j = 0; j < steps; j++) {
        const x = x0 + (x1 - x0) * (i + Math.SQRT1_2) / steps, y = y0 + (y1 - y0) * (j + Math.PI / 7) / steps;
        const inside = insideOutline(f, x, y);
        if (inside) solidSamples++;
        assert.equal(rayHits(flat, [x, y, 5], down).length > 0, inside, `${f.name}: flat at (${x}, ${y})`);
        assert.equal(rayHits(solid, [x, y, 5], down).length > 0, inside, `${f.name}: extruded at (${x}, ${y})`);
      }
    }
    assert.ok(solidSamples > steps, `${f.name}: the grid samples the solid`);
  }
});

test('uv: the point in world units with v flipped; a square from 0 to 1 is laid out as the plane, walls run along their ring', () => {
  const unit: P2[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const g = outline(unit), p = plane();
  const uvAt = (m: Geometry, x: number, y: number): number[] => {
    for (let i = 0; i < m.positions.length / 3; i++) {
      if (Math.abs(m.positions[i * 3] - x) < 1e-6 && Math.abs(m.positions[i * 3 + 1] - y) < 1e-6) return [m.uvs[i * 2], m.uvs[i * 2 + 1]];
    }
    return [];
  };
  // The image's top left (uv 0, 0) at the top-left corner seen from +z, as on the plane.
  assert.deepEqual(uvAt(g, 0, 1), [0, 0]);
  assert.deepEqual(uvAt(g, 1, 0), [1, 1]);
  assert.deepEqual(uvAt(p, -0.5, 0.5), [0, 0]);
  assert.deepEqual(uvAt(p, 0.5, -0.5), [1, 1]);
  assert.deepEqual(Array.from(outline([[2, 3], [5, 3], [5, 7]]).uvs), [2, 1 - 3, 5, 1 - 3, 5, 1 - 7]);

  // Walls: u is the distance along the ring from its first point, v is 1 − z.
  const e = extrude([[0, 0], [3, 0], [3, 4]], { depth: 2 });
  const walls = Array.from(e.uvs).slice(2 * 2 * 3);
  assert.deepEqual(walls, [0, 1, 3, 1, 0, -1, 3, -1, 3, 1, 7, 1, 3, -1, 7, -1, 7, 1, 12, 1, 7, -1, 12, -1]);
  // A clockwise ring is walked the other way, so the image is not mirrored seen from outside.
  const cw = extrude([[0, 0], [3, 4], [3, 0]], { depth: 2 });
  assert.deepEqual(Array.from(cw.positions).slice(3 * 6, 3 * 8), [0, 0, 0, 3, 0, 0]);
});

test('an outline spreads into buildMesh, and createModel gives caps and walls a material each', () => {
  const f = FIXTURES[0];
  const flat = buildMesh({ name: 'decal', ...outline(f.outer, { holes: f.holes }) });
  assert.equal(flat.vertexCount, 15);
  const solid = buildMesh({ name: 'platform', ...extrude(f.outer, { holes: f.holes, depth: 0.5 }) });
  assert.deepEqual(Array.from(solid.aabbMin), [0, 0, 0]);
  assert.deepEqual(Array.from(solid.aabbMax), [14, 6, 0.5]);
  const model = createModel().add(extrude(f.outer, { holes: f.holes }), { material: [2, 5], rotation: [-Math.PI / 2, 0, 0] }).build('slab');
  assert.deepEqual(model.submeshes.map(s => s.material), [2, 5]);
});

test('outlines that cannot be built fail with an EngineError naming the ring and the point', () => {
  const fails = (f: () => unknown, re: RegExp): void => { assert.throws(f, (e: Error) => e.name === 'EngineError' && re.test(e.message), re.source); };
  const box = square(0, 0, 10);
  fails(() => outline([[0, 0], [1, 0]]), /^outline: outer has 2 points; a ring needs at least 3$/);
  fails(() => outline([[0, 0], [1, 0], [0, 0]]), /^outline: outer has 2 points besides its closing point/);
  fails(() => outline(box, { holes: [[[1, 1], [2, 1], [2, 1], [1, 2]]] }), /^outline: holes\[0\]\[2\] equals holes\[0\]\[1\]$/);
  fails(() => outline([[0, 0], [1, 1], [2, 2]]), /^outline: outer encloses no area$/);
  fails(() => outline([[0, 0], [NaN, 0], [1, 1]]), /^outline: outer\[1\] is \(NaN, 0\)/);
  fails(() => outline([[0, 0], [4, 4], [4, 0], [0, 2]]), /^outline: the edge from outer\[\d\] to outer\[\d\] crosses the edge from outer\[\d\] to outer\[\d\]$/);
  // A figure eight through one point, and a spike that runs back along its own edge.
  fails(() => outline([[0, 0], [2, 0], [2, 2], [4, 2], [4, 4], [2, 4], [2, 2], [0, 2]]), /^outline: the edge from outer\[\d\] to outer\[\d\] touches the edge/);
  fails(() => outline([[0, 0], [4, 0], [4, 4], [2, 4], [2, 6], [2, 4], [0, 4]]), /^outline: outer turns back on itself at outer\[4\]$/);
  fails(() => outline(box, { holes: [square(20, 20, 1)] }), /^outline: holes\[0\] lies outside outer$/);
  fails(() => outline(box, { holes: [square(9, 4, 2)] }), /^outline: the edge from (outer|holes\[0\])\[\d\] to \1\[\d\] crosses the edge from (outer|holes\[0\])/);
  fails(() => outline(box, { holes: [[[0, 5], [2, 4], [2, 6]]] }), /^outline: the edge from .* touches the edge/);
  fails(() => outline(box, { holes: [square(1, 1, 2), square(3, 3, 2)] }), /touches/);
  fails(() => outline(box, { holes: [square(1, 1, 6), square(2, 2, 1)] }), /^outline: holes\[1\] lies inside holes\[0\]$/);
  fails(() => outline(box, { holes: [square(2, 2, 1), square(1, 1, 6)] }), /^outline: holes\[0\] lies inside holes\[1\]$/);
  fails(() => outline(box, { holes: square(1, 1, 1) as never }), /^outline: holes\[0\]\[0\] is not a 2D point/);
  fails(() => outline(box, { holes: {} as never }), /^outline: holes is not an array of rings$/);
  fails(() => outline({} as never), /^outline: outer is not an array of 2D points$/);
  fails(() => extrude(box, { depth: 0 }), /^extrude: depth is 0; it needs to be positive$/);
  fails(() => extrude(box, { depth: -1 }), /^extrude: depth is -1; it needs to be positive$/);
  fails(() => extrude(box, { depth: Infinity }), /^extrude: depth is Infinity, not a finite number$/);
  fails(() => extrude(box, { holes: [square(20, 20, 1)] }), /^extrude: holes\[0\] lies outside outer$/);
  // Points given as objects with x and y (three.js's Vector2) work as pairs do.
  assert.deepEqual(outline(box.map(([x, y]) => ({ x, y }))), outline(box));
});

test('outlines on an integer grid: rays through corners and several bridges to one point still cover the area exactly', () => {
  // Holes of four shapes in either winding on a grid of 4-unit cells, a comb of dents on the right: many holes
  // share a rightmost y, rays end on corners and on earlier bridges, and points are reached by several bridges.
  // Choosing the wrong copy of such a point, or skipping the hidden-corner search, breaks some of these seeds.
  for (let seed = 1; seed <= 400; seed++) {
    let s = seed;
    const random = (): number => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
    const below = (n: number): number => Math.floor(random() * n);
    const w = 4 + below(4), h = 4 + below(4), cell = 4;
    const outer: P2[] = [[0, 0], [w * cell, 0]];
    for (let j = 0; j < h; j++) if (random() < 0.5) outer.push([w * cell, j * cell + 1], [w * cell - 1 - below(3), j * cell + 2], [w * cell, j * cell + 3]);
    outer.push([w * cell, h * cell], [0, h * cell]);
    const holes: P2[][] = [];
    for (let i = 0; i < w - 1; i++) {
      for (let j = 0; j < h; j++) {
        if (random() < 0.35) continue;
        const x = i * cell + 1, y = j * cell + 1;
        const shape = ([
          square(x, y, 2),
          [[x, y], [x + 2, y + 1], [x, y + 2]],
          [[x + 1, y], [x + 2, y + 1], [x + 1, y + 2], [x, y + 1]],
          [[x, y + 1], [x + 2, y], [x + 2, y + 2]],
        ] as P2[][])[below(4)];
        holes.push(random() < 0.5 ? shape : shape.reverse());
      }
    }
    const f: Fixture = { name: `seed ${seed}`, outer, holes, open: [], solid: [] };
    const g = outline(outer, { holes });
    const n = outer.length + holes.reduce((sum, r) => sum + r.length, 0);
    assert.equal(g.indices.length / 3, n + 2 * holes.length - 2, `${f.name}: triangles`);
    const areas = triangleAreas(g);
    assert.ok(areas.every(a => a > 0), `${f.name}: a triangle without positive area`);
    assert.equal(areas.reduce((sum, a) => sum + a, 0), expectedArea(f), `${f.name}: area`);
    // Clipping a corner takes its triangle's area off what remains, ear or not, so the sums above follow from the
    // count. Where the triangles lie is checked here: inside the outline, none over an opening.
    for (let t = 0; t < g.indices.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map(k => vtx(g.positions, g.indices[t + k]));
      const cx = (a[0] + b[0] + c[0]) / 3, cy = (a[1] + b[1] + c[1]) / 3;
      assert.ok(insideOutline(f, cx, cy), `${f.name}: triangle ${t / 3} lies outside the outline at (${cx}, ${cy})`);
    }
    for (const hole of holes) {
      const cx = hole.reduce((sum, p) => sum + p[0], 0) / hole.length, cy = hole.reduce((sum, p) => sum + p[1], 0) / hole.length;
      assert.deepEqual(rayHits(g, [cx, cy, 5], down), [], `${f.name}: a triangle covers the opening at (${cx}, ${cy})`);
    }
  }
});

test('a detailed outline with many holes builds at load time', () => {
  const holes: P2[][] = [];
  for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) holes.push(blob(-25 + i * 10, -25 + j * 10, 2.5, 24, 0.4, i * 6 + j + 1));
  const outer = blob(0, 0, 45, 1200, 1, 3);
  const started = performance.now();
  const g = extrude(outer, { holes, depth: 1 });
  const elapsed = performance.now() - started;
  const n = outer.length + holes.length * 24;
  assert.equal(g.groups[0].count, 2 * 3 * (n + 2 * holes.length - 2));
  const f: Fixture = { name: 'detailed', outer, holes, open: [], solid: [] };
  const volume = volume6(g) / 6;
  assert.ok(Math.abs(volume - expectedArea(f)) < 1e-4 * expectedArea(f), `volume ${volume} against ${expectedArea(f)}`);
  assert.ok(elapsed < 2000, `${n} points and ${holes.length} holes took ${elapsed.toFixed(0)} ms`);
});
