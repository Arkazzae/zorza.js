// The reader, projection, sort and limits of examples/gaussian-splats-experiment. Expected values are worked out by
// hand or by a method that shares no code with the module under test.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alphaAt, createProjected, projectSplat } from '../../examples/gaussian-splats-experiment/project.ts';
import { readSplatPly } from '../../examples/gaussian-splats-experiment/ply.ts';
import { packSplats } from '../../examples/gaussian-splats-experiment/data.ts';
import { DepthSorter, needsSort } from '../../examples/gaussian-splats-experiment/sort.ts';
import { createSource, syntheticScene, writeSplatPly } from '../../examples/gaussian-splats-experiment/synthetic.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

const LIMITS = { maxSplats: 100000 };
const close = (actual: number, expected: number, tolerance: number, what: string): void =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual}, expected ${expected} +- ${tolerance}`);

/** A file built here, independently of synthetic.ts: one float property per name, one row per splat. */
function ply(rows: readonly Readonly<Record<string, number>>[], names: readonly string[], header: Partial<{ count: string; format: string; extra: string; type: string }> = {}): Uint8Array {
  const text = `ply\nformat ${header.format ?? 'binary_little_endian'} 1.0\nelement vertex ${header.count ?? rows.length}\n`
    + names.map((n) => `property ${header.type ?? 'float'} ${n}\n`).join('') + `${header.extra ?? ''}end_header\n`;
  const head = new TextEncoder().encode(text), bytes = new Uint8Array(head.length + rows.length * names.length * 4);
  bytes.set(head);
  const view = new DataView(bytes.buffer);
  rows.forEach((row, i) => names.forEach((n, p) => view.setFloat32(head.length + (i * names.length + p) * 4, row[n] ?? 0, true)));
  return bytes;
}
const NAMES = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
const ROW = { x: 1, y: 2, z: 3, f_dc_0: 0, f_dc_1: 1, f_dc_2: -5, opacity: 0, scale_0: Math.log(2), scale_1: Math.log(0.5), scale_2: 0, rot_0: 1 };

test('reads centre, colour, opacity and covariance', () => {
  // A quarter turn about z (w = z = cos 45, quaternion not normalised) moves the x axis onto y.
  const s = readSplatPly(ply([ROW, { ...ROW, rot_0: 3, rot_3: 3 }], NAMES), LIMITS);
  assert.equal(s.count, 2);
  assert.deepEqual([...s.positions.subarray(0, 3)], [1, 2, 3]);
  // 0.5 + 0.28209479 * f_dc, clamped: 0.5 -> 128, 0.782 -> 199, below 0 -> 0. sigmoid(0) = 0.5 -> 128.
  assert.deepEqual([...s.colors.subarray(0, 4)], [128, 199, 0, 128]);
  const expected = [[4, 0, 0, 0.25, 0, 1], [0.25, 0, 0, 4, 0, 1]];
  for (let i = 0; i < 2; i++) expected[i].forEach((v, k) => close(s.covariances[i * 6 + k], v, 1e-6, `splat ${i} term ${k}`));
});

test('a turned splat has the covariance R S S R^T', () => {
  // 30 degrees about z, scales (2, 0.5, 1): xx = 4 c^2 + 0.25 s^2, xy = (4 - 0.25) c s.
  const half = Math.PI / 12, c = Math.cos(Math.PI / 6), sn = Math.sin(Math.PI / 6);
  const s = readSplatPly(ply([{ ...ROW, rot_0: Math.cos(half), rot_3: Math.sin(half) }], NAMES), LIMITS);
  [4 * c * c + 0.25 * sn * sn, 3.75 * c * sn, 0, 4 * sn * sn + 0.25 * c * c, 0, 1]
    .forEach((v, k) => close(s.covariances[k], v, 1e-6, `term ${k}`));
});

test('counts and skips the higher spherical harmonics', () => {
  for (const [rest, degree] of [[0, 0], [9, 1], [24, 2], [45, 3]]) {
    const names = [...NAMES, ...Array.from({ length: rest }, (_, i) => `f_rest_${i}`)];
    const s = readSplatPly(ply([ROW], names), LIMITS);
    assert.equal(s.fileDegree, degree);
    assert.deepEqual([...s.positions], [1, 2, 3]);
  }
  assert.throws(() => readSplatPly(ply([ROW], [...NAMES, 'f_rest_0']), LIMITS), /1 f_rest properties/);
});

test('refuses bad files with a message', () => {
  assert.throws(() => readSplatPly(ply([ROW], NAMES.filter((n) => n !== 'opacity')), LIMITS), /'opacity' is missing/);
  assert.throws(() => readSplatPly(ply([ROW], NAMES, { format: 'ascii' }), LIMITS), /format 'ascii'/);
  assert.throws(() => readSplatPly(ply([ROW], NAMES, { type: 'int' }), LIMITS), /'x' is int/);
  assert.throws(() => readSplatPly(ply([ROW], NAMES, { count: '2' }), LIMITS), /need 112 bytes of data, the file has 56/);
  assert.throws(() => readSplatPly(ply([ROW], NAMES, { count: '-1' }), LIMITS), /bad count '-1'/);
  assert.throws(() => readSplatPly(ply([ROW], NAMES, { count: '1.5' }), LIMITS), /bad count/);
  assert.throws(() => readSplatPly(ply([ROW], NAMES, { extra: 'element face 1\n' }), LIMITS), /found 'face'/);
  assert.throws(() => readSplatPly(ply([ROW], NAMES, { extra: 'property float x\n' }), LIMITS), /appears twice/);
  assert.throws(() => readSplatPly(new TextEncoder().encode('solid x'), LIMITS), /not a PLY file/);
  assert.throws(() => readSplatPly(ply([ROW, { ...ROW, y: NaN }], NAMES), LIMITS), /splat 1: 'y' is not finite/);
  assert.throws(() => readSplatPly(ply([{ ...ROW, opacity: Infinity }], NAMES), LIMITS), /'opacity' is not finite/);
  assert.throws(() => readSplatPly(ply([{ ...ROW, scale_1: 100 }], NAMES), LIMITS), /a scale is too large/);
  assert.throws(() => readSplatPly(ply([{ ...ROW, rot_0: 0 }], NAMES), LIMITS), /quaternion is zero/);
});

test('holds the caller to the splat limit before reading the data', () => {
  assert.throws(() => readSplatPly(ply([ROW, ROW], NAMES), { maxSplats: 1 }), /2 splats, more than the limit of 1/);
  assert.throws(() => readSplatPly(ply([ROW], NAMES, { count: '4000000000' }), LIMITS), /more than the limit/);
  assert.throws(() => readSplatPly(ply([ROW], NAMES), { maxSplats: 0 }), /maxSplats/);
  assert.equal(readSplatPly(ply([ROW, ROW], NAMES), { maxSplats: 2 }).count, 2);
});

test('the writer and the reader agree on a synthetic scene of a known size', () => {
  const source = syntheticScene(500, 7);
  const scene = readSplatPly(writeSplatPly(source, 45), LIMITS);
  assert.equal(scene.count, 500);
  assert.equal(scene.fileDegree, 3);
  assert.deepEqual(scene.positions, source.positions);
  for (let i = 0; i < 500; i++) {
    close(scene.colors[i * 4] / 255, source.colors[i * 3], 1 / 255, `red ${i}`);
    close(scene.colors[i * 4 + 3] / 255, source.opacities[i], 1 / 255, `opacity ${i}`);
    // The trace of the covariance is the sum of the squared scales, whatever the rotation.
    const trace = scene.covariances[i * 6] + scene.covariances[i * 6 + 3] + scene.covariances[i * 6 + 5];
    const squares = source.scales[i * 3] ** 2 + source.scales[i * 3 + 1] ** 2 + source.scales[i * 3 + 2] ** 2;
    close(trace / squares, 1, 1e-5, `trace ${i}`);
  }
  assert.deepEqual(syntheticScene(500, 7).positions, source.positions);
});

test('packs 48 bytes a splat', () => {
  const s = readSplatPly(ply([ROW], NAMES), LIMITS), packed = packSplats(s);
  assert.equal(packed.byteLength, 48);
  assert.deepEqual([...packed.subarray(0, 3)], [1, 2, 3]);
  assert.deepEqual([...new Uint8Array(packed.buffer, 12, 4)], [128, 199, 0, 128]);
  assert.deepEqual([...packed.subarray(4, 10)], [...s.covariances]);
});

const W = 640, H = 360, FOV = 0.9, NEAR = 0.05;

function view(): { viewProj: Float32Array; eye: number[] } {
  const camera = createCamera({ fovY: FOV, near: NEAR });
  lookAt(camera, 2, 1.5, 4, 0.2, -0.1, 0);
  updateCamera(camera, W / H);
  return { viewProj: camera.viewProj as Float32Array, eye: [2, 1.5, 4] };
}

/** Pixel position of a world point, origin top left. */
function pixel(m: Float32Array, p: readonly number[]): [number, number] {
  const row = (r: number): number => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r];
  return [(row(0) / row(3) + 1) * W / 2, (1 - row(1) / row(3)) * H / 2];
}

test('an isotropic splat on the view axis is a circle of sigma * focal / depth', () => {
  const camera = createCamera({ fovY: FOV, near: NEAR });
  lookAt(camera, 0, 0, 4, 0, 0, 0);
  updateCamera(camera, W / H);
  const out = createProjected(), sigma = 0.05;
  assert.ok(projectSplat(camera.viewProj, W, H, NEAR, [0, 0, 0], [sigma ** 2, 0, 0, sigma ** 2, 0, sigma ** 2], 0, 0, out));
  const pixels = sigma * (H / 2 / Math.tan(FOV / 2)) / 4;
  close(out.x, W / 2, 1e-4, 'x'); close(out.y, H / 2, 1e-4, 'y'); close(out.depth, 4, 1e-5, 'depth');
  close(out.xx, pixels ** 2, 1e-3, 'xx'); close(out.yy, pixels ** 2, 1e-3, 'yy'); close(out.xy, 0, 1e-6, 'xy');
  // Opacity at the centre, exp(-1/2) of it at one sigma, nothing past three.
  close(alphaAt(out, 0.8, out.x, out.y), 0.8, 1e-9, 'centre');
  close(alphaAt(out, 0.8, out.x + Math.sqrt(out.xx), out.y), 0.8 * Math.exp(-0.5), 1e-6, 'one sigma');
  assert.equal(alphaAt(out, 0.8, out.x + 3.01 * Math.sqrt(out.xx), out.y), 0);
  assert.equal(projectSplat(camera.viewProj, W, H, NEAR, [0, 0, 5], [1, 0, 0, 1, 0, 1], 0, 0, out), false);
});

test('the screen covariance matches finite differences of the projection, off axis and turned', () => {
  const { viewProj } = view(), random = createRng(3), out = createProjected();
  for (let n = 0; n < 20; n++) {
    const p = [random() * 2 - 1, random() * 2 - 1, random() * 2 - 1];
    // A random factor M gives a positive definite covariance M M^T.
    const m = Array.from({ length: 9 }, () => (random() - 0.5) * 0.1);
    const dot = (i: number, j: number): number => m[i * 3] * m[j * 3] + m[i * 3 + 1] * m[j * 3 + 1] + m[i * 3 + 2] * m[j * 3 + 2];
    const cov = [dot(0, 0), dot(0, 1), dot(0, 2), dot(1, 1), dot(1, 2), dot(2, 2)];
    // J M by central differences along M's columns, then J S J^T = (J M)(J M)^T.
    let xx = 0, xy = 0, yy = 0;
    for (let c = 0; c < 3; c++) {
      const h = 1e-2, step = [m[c], m[3 + c], m[6 + c]];
      const hi = pixel(viewProj, p.map((v, k) => v + h * step[k])), lo = pixel(viewProj, p.map((v, k) => v - h * step[k]));
      const du = (hi[0] - lo[0]) / (2 * h), dv = (hi[1] - lo[1]) / (2 * h);
      xx += du * du; xy += du * dv; yy += dv * dv;
    }
    assert.ok(projectSplat(viewProj, W, H, NEAR, p, cov, 0, 0, out));
    const scale = out.xx + out.yy;
    close(out.xx, xx, scale * 1e-3, 'xx'); close(out.xy, xy, scale * 1e-3, 'xy'); close(out.yy, yy, scale * 1e-3, 'yy');
  }
});

test('the affine footprint matches the spread of projected samples of a small Gaussian', () => {
  const { viewProj } = view(), random = createRng(11), out = createProjected();
  const sigma = [0.06, 0.015, 0.03], p = [0.4, -0.3, 0.2];
  assert.ok(projectSplat(viewProj, W, H, NEAR, p, [sigma[0] ** 2, 0, 0, sigma[1] ** 2, 0, sigma[2] ** 2], 0, 0, out));
  const normal = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const n = 100000;
  let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const [x, y] = pixel(viewProj, p.map((v, k) => v + sigma[k] * normal()));
    sx += x; sy += y; sxx += x * x; sxy += x * y; syy += y * y;
  }
  const xx = sxx / n - (sx / n) ** 2, xy = sxy / n - (sx / n) * (sy / n), yy = syy / n - (sy / n) ** 2;
  const scale = out.xx + out.yy;
  close(sx / n, out.x, 0.1, 'x'); close(sy / n, out.y, 0.1, 'y');
  close(out.xx, xx, scale * 0.02, 'xx'); close(out.xy, xy, scale * 0.02, 'xy'); close(out.yy, yy, scale * 0.02, 'yy');
});

test('sorts back to front to the step of 16-bit depth, the same after the camera moves', () => {
  const n = 5000, random = createRng(5);
  const positions = Float32Array.from({ length: n * 3 }, () => random() * 20 - 10);
  const f = [0.48, -0.6, -0.64], sorter = new DepthSorter(n), order = new Uint32Array(n);
  sorter.sort(positions, f[0], f[1], f[2], order);
  assert.equal(new Set(order).size, n);
  const depth = (i: number): number => f[0] * positions[i * 3] + f[1] * positions[i * 3 + 1] + f[2] * positions[i * 3 + 2];
  const all = Array.from({ length: n }, (_, i) => depth(i)), step = (Math.max(...all) - Math.min(...all)) / 65535;
  for (let k = 1; k < n; k++) assert.ok(depth(order[k]) <= depth(order[k - 1]) + step * 1.01, `place ${k}`);
  // A translation adds one constant to every key, so the order holds apart from splats within a step of each other.
  const moved = positions.map((v, i) => v + [3, -2, 1][i % 3]), again = new Uint32Array(n);
  sorter.sort(moved, f[0], f[1], f[2], again);
  for (let k = 1; k < n; k++) assert.ok(depth(again[k]) <= depth(again[k - 1]) + step * 2.02, `moved place ${k}`);
});

test('keeps file order among equal depths and sorts one splat', () => {
  const order = new Uint32Array(3);
  new DepthSorter(3).sort(new Float32Array([1, 0, 0, 2, 0, 0, 3, 0, 0]), 0, 0, -1, order);
  assert.deepEqual([...order], [0, 1, 2]);
  const one = new Uint32Array(1);
  new DepthSorter(1).sort(new Float32Array(3), 0, 0, -1, one);
  assert.deepEqual([...one], [0]);
});

test('asks for a new order once the view has turned past the limit', () => {
  const at = (degrees: number): number[] => [Math.sin(degrees * Math.PI / 180), 0, -Math.cos(degrees * Math.PI / 180)];
  assert.equal(needsSort(at(0), at(0.9)), false);
  assert.equal(needsSort(at(0), at(1.1)), true);
  assert.equal(needsSort(at(0), at(1.1), 2), false);
  assert.equal(needsSort([0, 0, 0], at(0)), true);
});

