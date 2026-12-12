// Shadow maths: reverse-Z projections, the atlas transform, cascade splits,
// stable (texel-snapped) cascade fitting and atlas packing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mat4 from '../../src/core/math/mat4.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import {
  allocateAtlas, atlasTransform, cascadeSplits, createCascadeFit, cubeFace, fitCascade as fitCascadeAt, lightRotation, MIN_TILE, orthoBoxDepths as orthoBoxDepthsAt, orthoReverseZ,
  pointFaceMatrix, SHADOW_KERNEL_MARGIN, SNAP_CELLS, spotShadowMatrix, tileSide,
} from '../../src/render/shadow-math.ts';

/** clip → (x/w, y/w, z/w) */
function project(m: Float32Array, x: number, y: number, z: number): [number, number, number] {
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
  const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
  const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [cx / cw, cy / cw, cz / cw];
}

const near = (a: number, b: number, eps = 1e-5): void => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);

function fitCascade(
  fit: ReturnType<typeof createCascadeFit>,
  cx: number, cy: number, cz: number, fx: number, fy: number, fz: number, tanHalfFovY: number, aspect: number,
  d0: number, d1: number, lx: number, ly: number, lz: number, res: number, sceneNear: number, snap = true, orthoHalfHeight = 0,
): void {
  fitCascadeAt(fit, Float64Array.of(cx, cy, cz, fx, fy, fz, tanHalfFovY, aspect, d0, d1, lx, ly, lz, sceneNear, orthoHalfHeight), res, snap);
}

function orthoBoxDepths(out: Float64Array, bounds: ArrayLike<number>, ...args: number[]): Float64Array {
  return orthoBoxDepthsAt(out, bounds, Float64Array.from(args));
}

test('orthoReverseZ: near plane → depth 1, far plane → 0, box edges → ±1', () => {
  const m = orthoReverseZ(new Float32Array(16), -2, 6, -1, 3, -5, 20);
  // view space looks down −Z: view depth d is z = −d
  near(project(m, -2, -1, 5)[2], 1);
  near(project(m, 6, 3, -20)[2], 0);
  near(project(m, -2, 0, 0)[0], -1);
  near(project(m, 6, 0, 0)[0], 1);
  near(project(m, 0, -1, 0)[1], -1);
  near(project(m, 0, 3, 0)[1], 1);
  // linear in depth
  near(project(m, 0, 0, -7.5)[2], 0.5);
});

test('lightRotation: orthonormal, view −Z is the light direction', () => {
  for (const d of [[0, -1, 0], [0.3, -0.8, 0.52], [1, 0, 0], [0, 1, 0]]) {
    const l = Math.hypot(d[0], d[1], d[2]);
    const m = lightRotation(new Float32Array(16), d[0] / l, d[1] / l, d[2] / l);
    // −(row 2) = light direction
    near(-m[2], d[0] / l); near(-m[6], d[1] / l); near(-m[10], d[2] / l);
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) {
      const dot = m[a] * m[b] + m[4 + a] * m[4 + b] + m[8 + a] * m[8 + b];
      near(dot, a === b ? 1 : 0);
    }
  }
});

test('spot shadow matrix: reverse-Z, occluders nearer the light have larger depth, cone fits with a kernel margin', () => {
  const m = new Float32Array(16);
  const res = 1024, outer = 0.6;
  const texel = spotShadowMatrix(m, 1, 5, 2, 0, -1, 0, outer, 0.1, res);
  const onAxis = project(m, 1, 3, 2);
  near(onAxis[0], 0); near(onAxis[1], 0);
  near(onAxis[2], 0.1 / 2);
  const occluder = project(m, 1, 4, 2)[2], receiver = project(m, 1, 0, 2)[2];
  assert.ok(occluder > receiver, 'reverse-Z: closer to the light is larger');
  // A point on the cone's outer edge lands inside the tile, margin texels from its edge.
  const d = 3, edge = project(m, 1 + Math.tan(outer) * d, 5 - d, 2);
  near(Math.abs(edge[0]), 1 / (1 + (2 * SHADOW_KERNEL_MARGIN) / res));
  // Texel size per metre matches the projection width.
  near(texel, (2 * Math.tan(outer) * (1 + (2 * SHADOW_KERNEL_MARGIN) / res)) / res);
  // A non-vertical axis works too.
  spotShadowMatrix(m, 0, 0, 0, 1, -1, 0, 0.5, 0.05, res);
  const p = project(m, 2, -2, 0);
  near(p[0], 0); near(p[1], 0);
});

test('point light faces: every direction projects inside its cube face, away from the tile edge', () => {
  const m = new Float32Array(16);
  const rng = createRng(3);
  const res = 512, inner = 1 / (1 + (2 * SHADOW_KERNEL_MARGIN) / res);
  for (let i = 0; i < 500; i++) {
    const x = rng() * 2 - 1, y = rng() * 2 - 1, z = rng() * 2 - 1;
    const f = cubeFace(x, y, z);
    pointFaceMatrix(m, 3, 1, -2, f, 0.05, res);
    const p = project(m, 3 + x * 4, 1 + y * 4, -2 + z * 4);
    assert.ok(Math.abs(p[0]) <= inner + 1e-5 && Math.abs(p[1]) <= inner + 1e-5, `face ${f}: ${p}`);
    assert.ok(p[2] > 0 && p[2] <= 1);
  }
});

test('atlasTransform maps the projection square onto the tile rectangle of the page', () => {
  const vp = orthoReverseZ(new Float32Array(16), -1, 1, -1, 1, 0, 10);
  const m = atlasTransform(new Float32Array(16), vp, 512, 1024, 256, 2048);
  const tl = project(m, -1, 1, -2), br = project(m, 1, -1, -2);
  near(tl[0], 512 / 2048); near(tl[1], 1024 / 2048);
  near(br[0], 768 / 2048); near(br[1], 1280 / 2048);
  near(tl[2], project(vp, -1, 1, -2)[2]);
});

test('cascade splits: increasing, end at the shadow distance, lambda picks uniform or logarithmic', () => {
  const s = cascadeSplits(new Float32Array(4), 0.1, 100, 4, 0.7);
  for (let i = 1; i < 4; i++) assert.ok(s[i] > s[i - 1]);
  near(s[3], 100);
  const u = cascadeSplits(new Float32Array(4), 0, 80, 4, 0);
  near(u[0], 20, 1e-3); near(u[1], 40, 1e-3);
  const l = cascadeSplits(new Float32Array(4), 1, 10000, 4, 1);
  near(l[0], 10); near(l[1], 100); near(l[2], 1000);
});

function camBasis(yaw: number, pitch: number): [number, number, number] {
  return [Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
}

test('cascade fit: the whole camera slice is inside the box, and casters back to the scene bounds are too', () => {
  const fit = createCascadeFit();
  const L = [0.4, -0.8, 0.3], ll = Math.hypot(...L);
  const lx = L[0] / ll, ly = L[1] / ll, lz = L[2] / ll;
  const tanHalf = Math.tan(0.4), aspect = 16 / 9, res = 1024;
  const rng = createRng(11);
  for (let k = 0; k < 50; k++) {
    const cam = [rng() * 100 - 50, rng() * 10 + 1, rng() * 100 - 50];
    const f = camBasis(rng() * 6.28, rng() * 0.8 - 0.4);
    const d0 = 2 + rng() * 5, d1 = d0 + 5 + rng() * 30;
    fitCascade(fit, cam[0], cam[1], cam[2], f[0], f[1], f[2], tanHalf, aspect, d0, d1, lx, ly, lz, res, -500);
    // Camera basis: right = normalize(cross(f, worldUp)), up = cross(right, f)
    let rx = f[1] * 0 - f[2] * 1, ry = f[2] * 0 - f[0] * 0, rz = f[0] * 1 - f[1] * 0;
    const rl = Math.hypot(rx, ry, rz); rx /= rl; ry /= rl; rz /= rl;
    const ux = ry * f[2] - rz * f[1], uy = rz * f[0] - rx * f[2], uz = rx * f[1] - ry * f[0];
    for (const d of [d0, d1]) for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      const h = d * tanHalf, w = h * aspect;
      const p = [cam[0] + f[0] * d + rx * w * sx + ux * h * sy, cam[1] + f[1] * d + ry * w * sx + uy * h * sy, cam[2] + f[2] * d + rz * w * sx + uz * h * sy];
      const q = project(fit.viewProj, p[0], p[1], p[2]);
      assert.ok(Math.abs(q[0]) <= 1 && Math.abs(q[1]) <= 1 && q[2] >= 0 && q[2] <= 1, `corner outside: ${q}`);
    }
    // A caster far back along the light, inside the scene bounds, is in front of the near plane.
    const back = project(fit.viewProj, cam[0] - lx * 400, cam[1] - ly * 400, cam[2] - lz * 400);
    assert.ok(back[2] <= 1 + 1e-6);
  }
});

test('cascade fit, orthographic: the slice box (the same cross-section at every depth) is inside, and the sphere is no wider than it needs', () => {
  const fit = createCascadeFit();
  const L = [-0.3, -0.9, 0.2], ll = Math.hypot(...L);
  const lx = L[0] / ll, ly = L[1] / ll, lz = L[2] / ll;
  const aspect = 1.6, res = 2048;
  const rng = createRng(12);
  for (let k = 0; k < 50; k++) {
    const cam = [rng() * 100 - 50, rng() * 40 + 20, rng() * 100 - 50];
    const f = camBasis(rng() * 6.28, -0.3 - rng() * 0.9);
    const hh = 3 + rng() * 20, d0 = 10 + rng() * 50, d1 = d0 + 5 + rng() * 60;
    // tanHalfFovY is a perspective value the orthographic fit must ignore.
    fitCascade(fit, cam[0], cam[1], cam[2], f[0], f[1], f[2], 0.7, aspect, d0, d1, lx, ly, lz, res, -500, true, hh);
    let rx = -f[2], ry = 0, rz = f[0];
    const rl = Math.hypot(rx, ry, rz); rx /= rl; ry /= rl; rz /= rl;
    const ux = ry * f[2] - rz * f[1], uy = rz * f[0] - rx * f[2], uz = rx * f[1] - ry * f[0];
    for (const d of [d0, (d0 + d1) / 2, d1]) for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      const w = hh * aspect;
      const p = [cam[0] + f[0] * d + rx * w * sx + ux * hh * sy, cam[1] + f[1] * d + ry * w * sx + uy * hh * sy, cam[2] + f[2] * d + rz * w * sx + uz * hh * sy];
      const q = project(fit.viewProj, p[0], p[1], p[2]);
      assert.ok(Math.abs(q[0]) <= 1 && Math.abs(q[1]) <= 1 && q[2] >= 0 && q[2] <= 1, `corner outside: ${q}`);
    }
    // The bounding sphere of the box: half its diagonal.
    near(fit.radius, Math.hypot((d1 - d0) / 2, hh, hh * aspect), 1e-9);
  }
  // The perspective fit with the same arguments and no half height is the one it always was.
  const a = createCascadeFit(), b = createCascadeFit();
  fitCascade(a, 1, 2, 3, 0, 0, -1, 0.4, aspect, 0.1, 12, lx, ly, lz, res, -100);
  fitCascade(b, 1, 2, 3, 0, 0, -1, 0.4, aspect, 0.1, 12, lx, ly, lz, res, -100, true, 0);
  assert.deepEqual([...b.viewProj], [...a.viewProj]);
});

test('orthoBoxDepths: every view depth at which a point of the box is in the view is inside the range', () => {
  const out = new Float64Array(2);
  const rng = createRng(31);
  let inView = 0;
  for (let k = 0; k < 200; k++) {
    const b0 = [rng() * 40 - 20, rng() * 20 - 10, rng() * 40 - 20];
    // Every fifth box is flat (a ground plane).
    const size = [rng() * 30, k % 5 === 0 ? 0 : rng() * 15, rng() * 30];
    const b = [b0[0], b0[1], b0[2], b0[0] + size[0], b0[1] + size[1], b0[2] + size[2]];
    const cam = [rng() * 100 - 50, rng() * 60 - 10, rng() * 100 - 50];
    const f = camBasis(rng() * 6.28, rng() * 2.8 - 1.4);
    let rx = -f[2], ry = 0, rz = f[0];
    const rl = Math.hypot(rx, ry, rz); rx /= rl; ry /= rl; rz /= rl;
    const ux = ry * f[2] - rz * f[1], uy = rz * f[0] - rx * f[2], uz = rx * f[1] - ry * f[0];
    const hh = 1 + rng() * 20, hw = hh * (0.5 + rng());
    orthoBoxDepths(out, b, cam[0], cam[1], cam[2], f[0], f[1], f[2], rx, ry, rz, ux, uy, uz, hw, hh);
    for (let i = 0; i < 300; i++) {
      const q = [b[0] + rng() * size[0] - cam[0], b[1] + rng() * size[1] - cam[1], b[2] + rng() * size[2] - cam[2]];
      if (Math.abs(q[0] * rx + q[1] * ry + q[2] * rz) > hw || Math.abs(q[0] * ux + q[1] * uy + q[2] * uz) > hh) continue;
      const d = q[0] * f[0] + q[1] * f[1] + q[2] * f[2];
      assert.ok(d >= out[0] - 1e-9 && d <= out[1] + 1e-9, `box ${k}: depth ${d} outside [${out[0]}, ${out[1]}]`);
      inView++;
    }
  }
  assert.ok(inView > 2000, `only ${inView} points in view`);
  // A 2 km ground slab under a 45° view: exactly the depths where the slab is in the view's height (none from its width).
  const s = Math.SQRT1_2, hh = 10;
  orthoBoxDepths(out, [-1000, -1, -1000, 1000, 0, 1000], 3, 30, 4, 0, -s, -s, 1, 0, 0, 0, s, -s, 17.8, hh);
  near(out[0], (30 - hh * s) / s, 1e-12);
  near(out[1], (30 + 1 + hh * s) / s, 1e-12);
  // Looking straight down: the axes across the view constrain only through the view's own extents there.
  orthoBoxDepths(out, [-10, 0, -10, 10, 2, 10], 0, 50, 0, 0, -1, 0, 1, 0, 0, 0, 0, -1, 5, 5);
  assert.deepEqual([...out], [48, 50]);
  orthoBoxDepths(out, [-10, 0, -10, 10, 2, 10], 30, 50, 0, 0, -1, 0, 1, 0, 0, 0, 0, -1, 5, 5);
  assert.ok(out[0] > out[1], 'a box beside the view is not met');
  orthoBoxDepths(out, [-10, 0, -10, 10, 2, 10], 30, 50, 0, 0, -1, 0, 1, 0, 0, 0, 0, -1, 25, 5);
  assert.deepEqual([...out], [48, 50]);
});

test('cascade fit is stable: texel-aligned box, same width under rotation, identical matrix for small moves', () => {
  const fit = createCascadeFit(), prev = createCascadeFit();
  const lx = 0, ly = -0.8, lz = -0.6;
  const res = 2048, tanHalf = Math.tan(0.45), aspect = 1.5;
  fitCascade(fit, 3, 2, 1, 0, 0, -1, tanHalf, aspect, 0.1, 12, lx, ly, lz, res, -100);
  const width = fit.width;
  // The box origin sits on the texel grid of its own width.
  const left = (fit.key[0] - width / 2) / fit.texel, bottom = (fit.key[1] - width / 2) / fit.texel;
  near(left, Math.round(left), 1e-6); near(bottom, Math.round(bottom), 1e-6);
  // Rotation does not change the box size (no resolution swimming).
  for (const yaw of [0.3, 1.7, 2.9]) {
    const f = camBasis(yaw, 0.2);
    fitCascade(fit, 3, 2, 1, f[0], f[1], f[2], tanHalf, aspect, 0.1, 12, lx, ly, lz, res, -100);
    near(fit.width, width, 1e-9);
  }
  // Walking in 1 mm steps changes the matrix rarely, and only by whole snap cells (whole texels).
  fitCascade(prev, 0, 2, 0, 0, 0, -1, tanHalf, aspect, 0.1, 12, lx, ly, lz, res, -100);
  let changes = 0;
  const g = width / SNAP_CELLS;
  for (let i = 1; i <= 2000; i++) {
    fitCascade(fit, i * 0.001, 2, 0, 0, 0, -1, tanHalf, aspect, 0.1, 12, lx, ly, lz, res, -100);
    let same = true;
    for (let k = 0; k < 16; k++) if (fit.viewProj[k] !== prev.viewProj[k]) same = false;
    if (!same) {
      changes++;
      const step = (fit.key[0] - prev.key[0]) / g;
      near(step, Math.round(step), 1e-6);
      near(((fit.key[0] - prev.key[0]) / fit.texel) % 1, 0, 1e-6);
    }
    prev.viewProj.set(fit.viewProj); prev.key.set(fit.key);
  }
  // 2 m of movement against cells of width/8: a handful of re-fits, not one per step.
  assert.ok(changes >= 1 && changes <= Math.ceil(2 / g) + 1, `changes ${changes}, cell ${g}`);
});

test('atlas allocation: power-of-two tiles, no overlaps, inside their page, gap-free packing', () => {
  assert.equal(tileSide(1000, 2048), 512);
  assert.equal(tileSide(1024, 2048), 1024);
  assert.equal(tileSide(10, 2048), MIN_TILE);
  assert.equal(tileSide(8192, 2048), 2048);
  const one = allocateAtlas([1024, 1024, 1024, 1024], 2048);
  assert.equal(one.pages, 1);
  const mixed = [512, 2048, 256, 1024, 256, 512, 1024, 256, 256, 512, 512, 128];
  const a = allocateAtlas(mixed, 2048);
  let area = 0;
  for (const s of mixed) area += tileSide(s, 2048) ** 2;
  assert.equal(a.pages, Math.ceil(area / 2048 ** 2));
  for (let i = 0; i < mixed.length; i++) {
    assert.ok(a.x[i] >= 0 && a.y[i] >= 0 && a.x[i] + a.size[i] <= 2048 && a.y[i] + a.size[i] <= 2048);
    assert.equal(a.x[i] % a.size[i], 0); assert.equal(a.y[i] % a.size[i], 0);
    for (let j = 0; j < i; j++) {
      if (a.page[i] !== a.page[j]) continue;
      const overlap = a.x[i] < a.x[j] + a.size[j] && a.x[j] < a.x[i] + a.size[i] && a.y[i] < a.y[j] + a.size[j] && a.y[j] < a.y[i] + a.size[i];
      assert.ok(!overlap, `tiles ${i} and ${j} overlap`);
    }
  }
  // Deterministic.
  assert.deepEqual(allocateAtlas(mixed, 2048), a);
  // Six point-light faces at a quarter page fit in two pages with room left.
  assert.equal(allocateAtlas([512, 512, 512, 512, 512, 512, 1024, 1024], 2048).pages, 1);
});

test('shadow comparison convention: lit when receiver depth ≥ stored depth (greater-equal, reverse-Z)', () => {
  const fit = createCascadeFit();
  fitCascade(fit, 0, 1, 0, 0, 0, -1, Math.tan(0.4), 1, 0.1, 20, 0, -1, 0, 1024, -50);
  const occluder = project(fit.viewProj, 0, 3, -5)[2], receiver = project(fit.viewProj, 0, 0, -5)[2];
  assert.ok(occluder > receiver, 'occluder above the receiver stores a larger depth');
  assert.ok(!(receiver >= occluder), 'receiver under the occluder fails greater-equal: shadowed');
  assert.ok(receiver >= receiver, 'a surface compared with itself passes: lit');
  void mat4;
});
