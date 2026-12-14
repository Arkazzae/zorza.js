// The controller skips measuring a chunk of edges while a bound on how far their projected lengths can have moved
// stays below their slack, so the bound must hold for every edge, view pair and viewport. Random boxes, edges and
// cameras, moved by translations, rotations, zooms and arbitrary small changes of all 16 numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundChange } from '../../src/asset/tessellate.ts';
import { create, fromTRS, lookAt, mul, orthographicReverseZ, perspectiveReverseZ } from '../../src/core/math/mat4.ts';

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Projected length in pixels with neither end clipped, clamped to the viewport diagonal like the controller's. */
function pixels(m: ArrayLike<number>, a: number[], b: number[], width: number, height: number): number {
  const s = (p: number[]) => {
    const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    return [0.5 * width * (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w, 0.5 * height * (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w];
  };
  const [ax, ay] = s(a), [bx, by] = s(b);
  return Math.min(Math.hypot(bx - ax, by - ay), Math.hypot(width, height));
}

function depthOk(m: ArrayLike<number>, p: number[]): boolean {
  const z = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14], w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  return z > 0 && w - z > 0;
}

test('the bound on a change of projected length holds for every edge in the box', () => {
  const rand = random(7);
  const out = new Float64Array(1);
  let finite = 0, edges = 0, worst = 0;
  const tight: number[] = [];
  for (let trial = 0; trial < 3000; trial++) {
    const center = [0, 1, 2].map(() => (rand() - 0.5) * 10);
    const half = [0, 1, 2].map(() => (rand() < 0.2 ? 0 : 0.01 + rand() * 2));
    const box = Float64Array.from([...center.map((c, i) => c - half[i]), ...center.map((c, i) => c + half[i])]);
    // Local to world: a rotation, uniform scale and offset, then a camera looking near the box.
    const local = create(), q = [rand() - 0.5, rand() - 0.5, rand() - 0.5, rand() - 0.5];
    const norm = Math.hypot(...q);
    fromTRS(local, [(rand() - 0.5) * 4, (rand() - 0.5) * 4, (rand() - 0.5) * 4], q.map(v => v / norm), 0.2 + rand() * 3);
    const width = 100 + Math.floor(rand() * 3900), height = 100 + Math.floor(rand() * 3900);
    const orthographic = rand() < 0.25;
    const camera = (eye: number[], target: number[], fov: number, extent: number) => {
      const view = lookAt(create(), eye, target, [0, 1, 0]), projection = create();
      if (orthographic) orthographicReverseZ(projection, -extent * width / height, extent * width / height, -extent, extent, 0.1, 200);
      else perspectiveReverseZ(projection, fov, width / height, 0.1);
      return mul(create(), mul(create(), projection, view), local);
    };
    const distance = 1 + rand() * 30, direction = [rand() - 0.5, rand() - 0.5, rand() - 0.5];
    const length = Math.hypot(...direction);
    const target = [(rand() - 0.5) * 6, (rand() - 0.5) * 6, (rand() - 0.5) * 6];
    const eye = target.map((t, i) => t + distance * direction[i] / length);
    const fov = 0.3 + rand() * 1.6, extent = 1 + rand() * 10;
    const from = camera(eye, target, fov, extent);
    // Moves from a hair to a large step: of the eye, the target, the field of view, of every number at once, or of
    // the linear part of row w alone.
    const scale = 10 ** (-5 + rand() * 4.5), kind = Math.floor(rand() * 5);
    let to: Float32Array;
    if (kind === 0) to = camera(eye.map(v => v + (rand() - 0.5) * scale * distance), target, fov, extent);
    else if (kind === 1) to = camera(eye, target.map(v => v + (rand() - 0.5) * scale * distance), fov, extent);
    else if (kind === 2) to = camera(eye, target, fov * (1 + (rand() - 0.5) * scale), extent * (1 + (rand() - 0.5) * scale));
    else if (kind === 3) to = from.map(v => v + (rand() - 0.5) * scale * (Math.abs(v) + 0.1));
    // The linear part of row w alone: a change of perspective that moves no point's depth at the origin.
    else to = from.map((v, i) => i === 3 || i === 7 || i === 11 ? v + (rand() - 0.5) * scale * (Math.abs(v) + 0.1) : v);
    boundChange(out, 0, from, 0, to, width, height, box, 0);
    const bound = out[0];
    if (bound === Infinity) continue;
    finite++;
    assert.ok(bound >= 0, `bound ${bound}`);
    const point = () => [0, 1, 2].map(i => box[i] + rand() * (box[i + 3] - box[i]));
    let most = 0;
    for (let e = 0; e < 40; e++) {
      const a = e < 8 ? [0, 1, 2].map(i => ((e >> i) & 1 ? box[i + 3] : box[i])) : point();
      const b = e % 3 ? point() : a.map((v, i) => Math.min(box[i + 3], Math.max(box[i], v + (rand() - 0.5) * 1e-3)));
      const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      if (!d) continue;
      assert.ok(depthOk(from, a) && depthOk(from, b) && depthOk(to, a) && depthOk(to, b), `trial ${trial}: an edge is clipped`);
      const change = Math.abs(pixels(to, a, b, width, height) - pixels(from, a, b, width, height));
      assert.ok(change <= bound * d * (1 + 1e-6) + 1e-9,
        `trial ${trial}: an edge of ${d} moved ${change} pixels, the bound allows ${bound * d}`);
      most = Math.max(most, change / (bound * d));
      edges++;
    }
    worst = Math.max(worst, most);
    if (scale < 1e-2 && bound > 0) tight.push(most);
  }
  assert.ok(finite > 1000 && edges > 40_000, `${finite} trials with a finite bound, ${edges} edges`);
  // Not vacuous: for small moves the bound is within a factor of 50 of the largest change seen in the median trial.
  tight.sort((a, b) => a - b);
  assert.ok(tight[tight.length >> 1] > 0.02, `median tightness ${tight[tight.length >> 1]}, worst ${worst}`);
});

test('a depth plane meeting the box under either view gives no bound', () => {
  const out = new Float64Array(1);
  const from = perspectiveReverseZ(create(), 1, 1, 0.1);
  // A box straddling the near plane at z = -0.1, and one wholly in front of it.
  boundChange(out, 0, from, 0, from, 100, 100, Float64Array.of(-1, -1, -0.5, 1, 1, -0.05), 0);
  assert.equal(out[0], Infinity);
  boundChange(out, 0, from, 0, from, 100, 100, Float64Array.of(-1, -1, -3, 1, 1, -1), 0);
  assert.equal(out[0], 0);
  const behind = Float32Array.from(from);
  behind[14] = -0.1;
  boundChange(out, 0, from, 0, behind, 100, 100, Float64Array.of(-1, -1, -3, 1, 1, -1), 0);
  assert.equal(out[0], Infinity);
});
