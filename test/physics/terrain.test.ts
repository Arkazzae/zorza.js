import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, H, S, run, pos, rng, axisAngle, slot } from './helpers.ts';
import { meshQuery } from '../../src/physics/mesh.ts';
import { triangleMesh } from '../../src/physics/mesh-builder.ts';
import { heightfieldTriangle } from '../../src/physics/heightfield.ts';
import { heightfield } from '../../src/physics/mesh-builder.ts';
import { RayHit } from '../../src/physics/queries.ts';

function grid(n: number, size: number, height: (x: number, z: number) => number = () => 0): { v: number[]; i: number[] } {
  const v: number[] = [], idx: number[] = [];
  for (let k = 0; k <= n; k++) for (let i = 0; i <= n; i++) {
    const x = -size / 2 + size * i / n, z = -size / 2 + size * k / n;
    v.push(x, height(x, z), z);
  }
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) { const a = k * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1; idx.push(a, c, d, a, d, b); }
  return { v, i: idx };
}

/** Möller–Trumbore, reference for the tests. */
function rayTri(o: number[], d: number[], a: number[], b: number[], c: number[]): number {
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const p = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
  const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
  if (Math.abs(det) < 1e-14) return Infinity;
  const s = [o[0] - a[0], o[1] - a[1], o[2] - a[2]];
  const u = (s[0] * p[0] + s[1] * p[1] + s[2] * p[2]) / det;
  if (u < 0 || u > 1) return Infinity;
  const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
  const v = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) / det;
  if (v < 0 || u + v > 1) return Infinity;
  const t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / det;
  return t >= 0 ? t : Infinity;
}

test('a box rests and sleeps on a two-triangle mesh floor', () => {
  const w = new World();
  const g = grid(1, 4);
  w._createBody({ type: 'static', shape: triangleMesh(g.v, g.i) });
  const b = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0.3, 0.5, 0.1], quaternion: axisAngle(0, 1, 0, 0.4) });
  let slept = -1;
  run(w, 240, i => { if (slept < 0 && !H(w).isAwake(b)) slept = i; });
  assert.ok(slept > 0);
  assert.ok(Math.abs(pos(w, b)[1] - 0.2) < 1e-3, `rests at ${pos(w, b)[1]}`);
});

for (const terrain of ['heightfield', 'mesh'] as const) {
  test(`a wide box stays supported across a finely tessellated ${terrain}`, () => {
    const w = new World();
    const cells = 96, cell = 0.25, size = cells * cell;
    if (terrain === 'heightfield') {
      const field = heightfield(cells + 1, cells + 1, new Float64Array((cells + 1) ** 2), cell, cell);
      w._createBody({ type: 'static', shape: field, position: [-size / 2, 0, -size / 2] });
    } else {
      const g = grid(cells, size);
      w._createBody({ type: 'static', shape: triangleMesh(g.v, g.i) });
    }
    const b = w._createBody({ shape: S.boxShape(3, 0.4, 3), position: [0.013, 0.2005, 0.017] });
    let maxError = 0;
    run(w, 600, () => { maxError = Math.max(maxError, Math.abs(pos(w, b)[1] - 0.2)); });
    assert.ok(maxError < 0.01, `vertical drift reached ${maxError} m`);
  });
}

test('a box slides across a finely tessellated mesh without catching on internal edges', () => {
  const w = new World({ enableSleep: false });
  const g = grid(40, 8);
  w._createBody({ type: 'static', shape: triangleMesh(g.v, g.i), friction: 0 });
  const b = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [-3, 0.1, 0.03], velocity: [3, 0, 1], friction: 0 });
  let maxDy = 0, minV = Infinity;
  run(w, 90, () => { maxDy = Math.max(maxDy, Math.abs(pos(w, b)[1] - 0.1)); minV = Math.min(minV, Math.hypot(w.bodies.vel[6 * slot(w, b)], w.bodies.vel[6 * slot(w, b) + 2])); });
  assert.ok(maxDy < 1e-3, `vertical jitter ${maxDy}`);
  assert.ok(minV > 0.99 * Math.hypot(3, 1), `slowed to ${minV}`);
});

test('a ball settles at the bottom of a mesh bowl', () => {
  const w = new World();
  const g = grid(24, 4, (x, z) => 0.25 * (x * x + z * z));
  w._createBody({ type: 'static', shape: triangleMesh(g.v, g.i) });
  const ball = w._createBody({ shape: S.sphereShape(0.1), position: [1.2, 0.6, 0.4], rollingResistance: 0.002, linearDamping: 0.2 });
  run(w, 900);
  const p = pos(w, ball);
  assert.ok(Math.hypot(p[0], p[2]) < 0.05, `ball rests at ${p}`);
  assert.ok(p[1] > 0.09 && p[1] < 0.12, `ball height ${p[1]}`);
});

test('mesh ray casts and BVH queries match brute force', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const r = rng(5);
  const g = grid(16, 6, (x, z) => 0.4 * Math.sin(x * 1.3) * Math.cos(z * 0.9));
  const mesh = triangleMesh(g.v, g.i);
  w._createBody({ type: 'static', shape: mesh, position: [0.3, -0.2, 0.1], quaternion: axisAngle(0.6, 0, 0.8, 0.3) });
  const hit = new RayHit();
  const B = w.bodies, C = w.colliders;
  const worldTri = (t: number): number[][] => [0, 1, 2].map(k => {
    const v = 3 * mesh.mesh!.indices[3 * t + k];
    const x = mesh.mesh!.vertices[v], y = mesh.mesh!.vertices[v + 1], z = mesh.mesh!.vertices[v + 2];
    const m = C.worldMat, p = C.worldPos;
    return [m[0] * x + m[1] * y + m[2] * z + p[0], m[3] * x + m[4] * y + m[5] * z + p[1], m[6] * x + m[7] * y + m[8] * z + p[2]];
  });
  void B;
  let hits = 0;
  for (let k = 0; k < 300; k++) {
    const o = [(r() - 0.5) * 8, 1 + r() * 2, (r() - 0.5) * 8];
    let d = [r() - 0.5, -r(), r() - 0.5];
    const l = Math.hypot(d[0], d[1], d[2]); d = d.map(x => x / l);
    let best = Infinity;
    for (let t = 0; t < mesh.mesh!.triangleCount; t++) { const [a, b, c] = worldTri(t); best = Math.min(best, rayTri(o, d, a, b, c)); }
    w.rayCast(o[0], o[1], o[2], d[0], d[1], d[2], 50, hit);
    assert.equal(hit.hit, best < Infinity, `ray ${k}`);
    if (hit.hit) { assert.ok(Math.abs(hit.distance - best) < 1e-9, `ray ${k}: ${hit.distance} vs ${best}`); hits++; }
  }
  assert.ok(hits > 50);
  // BVH box queries.
  const out = new Int32Array(4096), stack = new Int32Array(256);
  for (let k = 0; k < 100; k++) {
    const cx = (r() - 0.5) * 6, cz = (r() - 0.5) * 6, e = r();
    const n = meshQuery(mesh.mesh!, Float64Array.of(cx - e, -1, cz - e, cx + e, 1, cz + e), out, stack);
    const got = new Set(Array.from(out.subarray(0, n)));
    const m = mesh.mesh!;
    for (let t = 0; t < m.triangleCount; t++) {
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let j = 0; j < 3; j++) { const v = 3 * m.indices[3 * t + j]; x0 = Math.min(x0, m.vertices[v]); x1 = Math.max(x1, m.vertices[v]); z0 = Math.min(z0, m.vertices[v + 2]); z1 = Math.max(z1, m.vertices[v + 2]); }
      const overlaps = x0 <= cx + e && x1 >= cx - e && z0 <= cz + e && z1 >= cz - e;
      if (overlaps) assert.ok(got.has(t), `query ${k} missed triangle ${t}`);
    }
  }
});

test('heightfield: bodies rest on the surface and rays match brute force', () => {
  const w = new World();
  const n = 33, cell = 0.25, H: number[] = [];
  const f = (i: number, k: number): number => 0.15 * Math.sin(i * 0.3) + 0.1 * Math.cos(k * 0.25);
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) H.push(f(i, k));
  const hf = heightfield(n, n, H, cell, cell);
  w._createBody({ type: 'static', shape: hf, position: [-4, 0, -4] });
  const box = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0.1, 1, 0.2] });
  run(w, 300);
  const p = pos(w, box);
  // Surface height under the box (local coordinates).
  const lx = p[0] + 4, lz = p[2] + 4;
  const h0 = f(lx / cell, lz / cell);
  assert.ok(p[1] > h0 - 0.02 && p[1] < h0 + 0.2, `box at ${p[1]}, terrain ${h0}`);
  const r = rng(8), hit = new RayHit();
  const tri = new Float64Array(9);
  for (let k = 0; k < 200; k++) {
    const o = [(r() - 0.5) * 7, 1.5, (r() - 0.5) * 7];
    let d = [r() - 0.5, -1, r() - 0.5];
    const l = Math.hypot(d[0], d[1], d[2]); d = d.map(x => x / l);
    let best = Infinity;
    for (let t = 0; t < 2 * (n - 1) * (n - 1); t++) {
      heightfieldTriangle(hf.heightfield!, t, tri, 0);
      best = Math.min(best, rayTri(o, d, [tri[0] - 4, tri[1], tri[2] - 4], [tri[3] - 4, tri[4], tri[5] - 4], [tri[6] - 4, tri[7], tri[8] - 4]));
    }
    // Ignore rays that also hit the box.
    w.rayCast(o[0], o[1], o[2], d[0], d[1], d[2], 10, hit);
    if (hit.hit && hit.body?.id === box) continue;
    assert.equal(hit.hit, best < Infinity, `ray ${k}`);
    if (hit.hit) assert.ok(Math.abs(hit.distance - best) < 1e-9, `ray ${k}: ${hit.distance} vs ${best}`);
  }
});

test('oblique rays through grid vertices hit the mesh and the heightfield from either side', () => {
  const r = rng(2), n = 7, cell = 0.83, height: number[] = [];
  for (let i = 0; i < (n + 1) ** 2; i++) height.push(0.4 * (r() - 0.5));
  const size = cell * n;
  const g = grid(n, size, (x, z) => height[Math.round((z + size / 2) / cell) * (n + 1) + Math.round((x + size / 2) / cell)]);
  const mesh = triangleMesh(g.v, g.i), field = heightfield(n + 1, n + 1, height, cell, cell);
  for (const shape of [mesh, field]) {
    const w = new World();
    w._createBody({ type: 'static', shape });
    for (let z = 1; z < n; z++) for (let x = 1; x < n; x++) {
      const o = 3 * (z * (n + 1) + x), y = height[o / 3];
      const px = shape === mesh ? g.v[o] : x * cell, pz = shape === mesh ? g.v[o + 2] : z * cell;
      const dx = (r() - 0.5) * 0.8, dz = (r() - 0.5) * 0.8;
      for (const sign of [-1, 1]) {
        const hit = w.rayCast({ from: [px - dx, y - sign, pz - dz], to: [px + dx, y + sign, pz + dz] });
        assert.ok(hit, `${shape.kind} vertex ${x},${z} with direction ${sign}`);
        assert.ok(Math.abs(hit.distance - Math.hypot(dx, 1, dz)) < 1e-10);
        assert.ok(hit.normal[1] * sign < 0);
      }
    }
  }
});

test('continuous collision stops a fast spinning plank at a thin wall', () => {
  for (const ccd of [false, true]) {
    const w = new World({ gravity: [0, 0, 0] });
    w._createBody({ type: 'static', shape: S.boxShape(0.01, 4, 4) });
    const b = w._createBody({ shape: S.boxShape(0.6, 0.01, 0.1), position: [-2, 0.2, 0], velocity: [100, 0, 0], angularVelocity: [0, 0, 120], ccd });
    let maxX = -Infinity;
    run(w, 60, () => { maxX = Math.max(maxX, pos(w, b)[0]); });
    // Without ccd it tunnels (documents why the option exists); with ccd it never passes the wall.
    if (ccd) assert.ok(maxX < 0, `centre reached x = ${maxX}`);
    else assert.ok(maxX > 1, 'without ccd this case tunnels');
  }
});

test('a tilted wide box touches either far edge of a dense floor beyond 4096 candidates', () => {
  const g = grid(72, 4);
  for (const shape of [triangleMesh(g.v, g.i), heightfield(73, 73, new Float64Array(73 * 73), 4 / 72, 4 / 72)]) {
    for (const angle of [0.2, -0.2]) {
      const w = new World({ maxBodies: 4, gravity: [0, 0, 0] });
      w.createBody({ type: 'static', shape, position: shape.mesh ? [0, 0, 0] : [-2, 0, -2] });
      // Only a strip along the low edge penetrates, but the box spans almost the entire grid.
      const y = 1.9 * Math.sin(0.2) + 0.1 * Math.cos(0.2) - 0.002;
      const probe = { shape: S.boxShape(3.8, 0.2, 3.8), position: [0, y, 0] as [number, number, number], quaternion: axisAngle(1, 0, 0, angle) };
      assert.equal(w.overlapShape(probe).length, 1);
      w.createBody(probe);
      w.fixedStep();
      assert.ok(w.stats.manifolds > 0);
    }
  }
});
