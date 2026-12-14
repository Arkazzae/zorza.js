import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seeded } from '../../bench/cluster-lod/gpu/cameras.ts';
import {
  cornerFactor, cutSwitches, pixelsAtDepthOne, visibleDisplacement, type SwitchPromise, type SwitchView,
} from '../../bench/cluster-lod/gpu/switch.ts';
import { createLodPolicy, createLodState, selectLevels } from '../../src/scene/lod.ts';
import { createCamera, lookAt } from '../../src/scene-contract/camera.ts';

// What each conversion promises, checked where it matters: at points of the object that the camera sees. A
// displacement e of a point at view-space p = (x, y, z) moves its image by at most e · P · |p| / z² output pixels,
// the largest singular value of the projection's Jacobian. Over the frustum, 1 / cos²θ = |p|² / z² is at most
// K = 1 + tan²(fovY/2) · (1 + aspect²), and every point of the object's sphere is at least d − r from the eye, so the
// cut lod.ts draws at centre distance d moves no visible point by more than K · e · P / (d − r).
//   whole view    switch distances D_k = r + max(K e_k P / τ, near): at most τ at every visible point;
//   view centre   the on-axis form: τ at the centre of the view, at most K · τ elsewhere.
// Random views, spheres, error lists and τ; the sphere sits at a switch distance or anywhere, in the view's corner or
// anywhere in it; lod.ts picks its level coming from far and from near, so both ends of the hysteresis band are
// drawn; points of the sphere inside the frustum, on its surface and inside it, are checked against the promise.

const TRIALS = 3000, POINTS = 48;

interface Basis { forward: number[]; right: number[]; up: number[] }
const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const normalize = (a: readonly number[]) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: readonly number[], b: readonly number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** lod.ts's level for a sphere of radius r moved along `dir` from `from` to `to` (centre distances), one step at a time. */
function levelAlong(policy: ReturnType<typeof createLodPolicy>, view: SwitchView, eye: Float32Array, dir: readonly number[],
  r: number, from: number, to: number, centre: Float32Array): number {
  const camera = createCamera({ fovY: view.fovY, near: view.near }), state = createLodState(1), changed = new Int32Array(1);
  lookAt(camera, eye[0], eye[1], eye[2], eye[0] + dir[0], eye[1] + dir[1], eye[2] + dir[2]);
  const at = new Float32Array(3), radius = new Float32Array([r]), steps = 16;
  for (let s = 0; s <= steps; s++) {
    if (s === steps) at.set(centre);
    else { const d = from * (to / from) ** (s / steps); for (let a = 0; a < 3; a++) at[a] = eye[a] + d * dir[a]; }
    selectLevels(policy, camera, view.height, at, radius, 1, state, changed);
  }
  return state.level[0];
}

interface Outcome { trials: number; samples: number; worst: number; over: number; firstOver: string }

/** The largest visible displacement of the drawn cut over the promise (τ, or K · τ for 'viewCentre'), over every trial. */
function measure(promise: SwitchPromise, seed: number): Outcome {
  const random = seeded(seed), u = (a: number, b: number) => a + (b - a) * random();
  const logu = (a: number, b: number) => Math.exp(u(Math.log(a), Math.log(b)));
  const out: Outcome = { trials: 0, samples: 0, worst: 0, over: 0, firstOver: '' };
  for (let t = 0; t < TRIALS; t++) {
    const height = Math.round(u(360, 2160)), width = Math.round(height * u(0.5, 2.6)), fovY = u(0.35, 1.6);
    const r = logu(0.01, 100), view: SwitchView = { width, height, fovY, near: r * logu(1e-4, 0.2) };
    const levels = 2 + Math.floor(7 * random()), errors = [0];
    for (let k = 1; k < levels; k++) errors.push(k === 1 ? r * logu(1e-6, 0.05) : errors[k - 1] * u(1.3, 3));
    const tau = logu(0.25, 100), sw = cutSwitches(errors, r, view, tau, promise);
    const policy = createLodPolicy({ switchDown: sw.switchDown, switchUp: sw.switchUp });

    // A random camera; the sphere at a switch distance (just beyond it) or anywhere, in a corner or anywhere.
    const forward = normalize([u(-1, 1), u(-1, 1), u(-1, 1)]), right = normalize(cross(forward, [0, 1, 0])), up = cross(right, forward);
    const b: Basis = { forward, right, up }, tanY = Math.tan(fovY / 2), tanX = tanY * width / height;
    const k = 1 + Math.floor((levels - 1) * random());
    const d = random() < 0.6 ? sw.distances[k] * (1 + logu(1e-6, 0.05)) : logu(r * (1 + 1e-4), 4 * sw.distances[levels - 1]);
    const corner = random() < 0.5, sx = random() < 0.5 ? -1 : 1, sy = random() < 0.5 ? -1 : 1;
    const nx = corner ? sx * u(0.97, 1) : u(-1, 1), ny = corner ? sy * u(0.97, 1) : u(-1, 1);
    const dir = normalize([0, 1, 2].map(a => forward[a] + nx * tanX * right[a] + ny * tanY * up[a]));
    const eye = Float32Array.from([u(-50, 50), u(-50, 50), u(-50, 50)]);
    const centre = Float32Array.from([0, 1, 2].map(a => eye[a] + d * dir[a]));
    const toCentre = [0, 1, 2].map(a => centre[a] - eye[a]), dist = Math.hypot(toCentre[0], toCentre[1], toCentre[2]);
    const reach = Math.max(10 * d, 10 * sw.distances[levels - 1]);
    const fromFar = levelAlong(policy, view, eye, dir, r, reach, d, centre);
    const fromNear = levelAlong(policy, view, eye, dir, r, r * (1 + 1e-6), d, centre);

    // Points of the sphere: on the surface and inside it, the one nearest the eye, and where the corner rays enter it.
    const points: number[][] = [];
    for (let i = 0; i < POINTS; i++) {
      const v = normalize([u(-1, 1), u(-1, 1), u(-1, 1)]), s = i % 2 === 0 ? r : r * Math.cbrt(random());
      points.push([0, 1, 2].map(a => toCentre[a] + s * v[a]));
    }
    points.push(toCentre.map(v => v * (dist - r) / dist));
    for (const [cx, cy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const ray = normalize([0, 1, 2].map(a => forward[a] + cx * tanX * (1 - 1e-9) * right[a] + cy * tanY * (1 - 1e-9) * up[a]));
      const along = dot(ray, toCentre), gap = along * along - (dist * dist - r * r);
      if (gap >= 0 && along - Math.sqrt(gap) > 0) points.push(ray.map(v => v * (along - Math.sqrt(gap))));
    }
    const limit = promise === 'wholeView' ? tau : cornerFactor(fovY, width / height) * tau;
    out.trials++;
    for (const p of points) {
      const z = dot(p, b.forward), x = dot(p, b.right), y = dot(p, b.up);
      if (!(z > view.near && Math.abs(x) <= tanX * z && Math.abs(y) <= tanY * z)) continue;
      for (const level of [fromFar, fromNear]) {
        const moved = visibleDisplacement(errors[level], [x, y, z], pixelsAtDepthOne(height, fovY)) / limit;
        out.samples++;
        out.worst = Math.max(out.worst, moved);
        if (moved > 1 + 1e-9) {
          if (out.over++ === 0) out.firstOver = `trial ${t}: level ${level} of ${levels} at ${round(d / r)} radii moves a point ${round(moved)} × the promise`;
        }
      }
    }
  }
  return out;
}

const round = (x: number) => +x.toFixed(4);

test('whole view: no visible point of the cut lod.ts draws moves more than τ, and some come within 0.9 of it', () => {
  const o = measure('wholeView', 0x5e1);
  assert.equal(o.over, 0, o.firstOver);
  assert.ok(o.samples > 50 * TRIALS, `only ${o.samples} visible samples`);
  assert.ok(o.worst >= 0.9 && o.worst <= 1 + 1e-9, `the largest displacement is ${o.worst} τ`);
});

test('view centre: no visible point moves more than K · τ, and some come within 0.9 of it', () => {
  const o = measure('viewCentre', 0x5e2);
  assert.equal(o.over, 0, o.firstOver);
  assert.ok(o.worst >= 0.9 && o.worst <= 1 + 1e-9, `the largest displacement is ${o.worst} K τ`);
});

test('the view-centre conversion does not hold the whole-view promise: at the corner it exceeds τ', () => {
  // Its switch distances are nearer: at them, a point of the sphere on the corner ray moves about K · τ.
  const r = 1, view: SwitchView = { width: 1920, height: 1080, fovY: 1, near: 0.01 }, errors = [0, 0.01, 0.04], tau = 1;
  const centre = cutSwitches(errors, r, view, tau, 'viewCentre'), whole = cutSwitches(errors, r, view, tau, 'wholeView');
  const K = cornerFactor(view.fovY, view.width / view.height);
  for (let k = 1; k < errors.length; k++) {
    assert.ok(whole.distances[k] > centre.distances[k], `cut ${k}: ${whole.distances[k]} against ${centre.distances[k]}`);
    // The nearest point of a sphere at the view-centre switch distance, on the corner ray.
    const c = centre.distances[k] - r;
    assert.ok(K * errors[k] * pixelsAtDepthOne(view.height, view.fovY) / c > 1.9 * tau);
  }
});

test('the corner factor is 1 + tan²(fovY/2) · (1 + aspect²), 2.24 at 16:9 and 1 rad', () => {
  assert.ok(Math.abs(cornerFactor(1, 16 / 9) - 2.2416844) < 1e-6);
  assert.equal(cornerFactor(1, 1), 1 + 2 * Math.tan(0.5) ** 2);
});
