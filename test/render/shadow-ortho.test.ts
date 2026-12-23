// Cascades under an orthographic camera (src/render/shadow-maps.ts, updateCascades). Every slice of the view
// volume has the same cross-section and the camera's distance from the scene changes nothing on screen, so the
// cascades cover the camera's own [near, far] narrowed to the depths where the static bounds can be in view,
// not [near, cascadeDistance] from the camera position. Driven through prepareShadows on a fake device, read
// as cascadeShadow (shaders/shadow-sample.wgsl.ts) reads the frame: each static point in view lands inside the
// tile of every cascade the shader samples for it, and none fades out to lit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareDynamic } from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { writeLight } from '../../src/render/lights.ts';
import { createLightList } from '../../src/render/lights-webgpu.ts';
import * as shadowFrame from '../../src/render/shadow-pass.ts';
import { bindShadowScene, prepareShadows } from '../../src/render/shadow-pass.ts';
import { createShadowSystem } from '../../src/render/shadow-maps.ts';
import type { ShadowPipelines } from '../../src/render/shadow-pipelines.ts';
import type { StaticWorld } from '../../src/render/static-world.ts';
import { F_CASCADE_INFO, F_CASCADE_SPLITS, F_SHADOW_MATRICES, F_SHADOW_RECTS, FRAME_FLOATS } from '../../src/render/material-layout.ts';
import { TIERS } from '../../src/render/quality.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { countingDevice, fakeContent } from './fakes.ts';

const BOUNDS = [-50, -2, -50, 50, 6, 50];

function rig(shadow: { cascades: number; blend?: number } = { cascades: 3 }, bounds = BOUNDS): { render(camera: Camera): Float32Array } {
  const { device } = countingDevice();
  const { arena, materials } = fakeContent([1]);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 16, 16);
  const lights = createLightList(device, createMemory(), 2);
  writeLight(lights, 0, {
    kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, layer: 0, castShadows: true, shadow: { distance: 60, ...shadow },
  });
  const pipelines = { viewLayout: {}, depth: [], clear: {} } as unknown as ShadowPipelines;
  const sys = createShadowSystem(device, createMemory(), pipelines, TIERS.high, lights, {} as GPUTextureView, undefined, shadowFrame);
  const world = { chunkCount: 0, chunkAabb: new Float32Array(0), bounds: new Float32Array(bounds), shadowBundles: [], shadowDraws: new Uint32Array(0) } as unknown as StaticWorld;
  bindShadowScene(sys, world, set, arena, materials.bindGroups, {} as GPUBindGroupLayout);
  const layers = new Float32Array(8).fill(1), f = new Float32Array(FRAME_FLOATS);
  return {
    render(camera) {
      prepareDynamic(set, arena, camera.planes, camera.position[0], camera.position[1], camera.position[2]);
      prepareShadows(sys, lights, camera, layers, false, f);
      return f;
    },
  };
}

/** Whether world point p maps inside the tile of shadow view v, at a depth inside its range. */
function inTile(f: Float32Array, v: number, p: number[]): boolean {
  const m = F_SHADOW_MATRICES + v * 16, r = F_SHADOW_RECTS + v * 4;
  const u = f[m] * p[0] + f[m + 4] * p[1] + f[m + 8] * p[2] + f[m + 12];
  const w = f[m + 1] * p[0] + f[m + 5] * p[1] + f[m + 9] * p[2] + f[m + 13];
  const d = f[m + 2] * p[0] + f[m + 6] * p[1] + f[m + 10] * p[2] + f[m + 14];
  return u >= f[r] && u <= f[r + 2] && w >= f[r + 1] && w <= f[r + 3] && d >= 0 && d <= 1;
}

/**
 * What cascadeShadow does at view depth d: the cascade it samples and the weight of what it fades into (the next
 * cascade, or lit after the last); null past the last split (lit).
 */
function cascadeAt(f: Float32Array, d: number): { c: number; w: number } | null {
  const n = f[F_CASCADE_INFO];
  let c = 0;
  while (c < n && !(d < f[F_CASCADE_SPLITS + c])) c++;
  if (c === n) return null;
  const start = c > 0 ? f[F_CASCADE_SPLITS + c - 1] : f[F_CASCADE_INFO + 2];
  const end = f[F_CASCADE_SPLITS + c];
  const band = Math.max((end - start) * f[F_CASCADE_INFO + 1], 1e-4);
  return { c, w: (d - (end - band)) / band };
}

const sub = (a: ArrayLike<number>, b: ArrayLike<number>): number[] => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** The camera's forward axis and the point on its near plane under NDC (nx, ny). */
function viewRay(cam: Camera, nx: number, ny: number): { o: number[]; fw: number[] } {
  const m = cam.invViewProj;
  return { o: [0, 1, 2].map((i) => m[i] * nx + m[4 + i] * ny + m[8 + i] + m[12 + i]), fw: [0, 1, 2].map((i) => -cam.view[2 + i * 4]) };
}

/** Asserts that the cascades the shader samples at world point p cover it; `lit` allows the fade out after the last. */
function assertCovered(f: Float32Array, cam: Camera, p: number[], what: string, lit = false): void {
  const d = dot(sub(p, cam.position), viewRay(cam, 0, 0).fw);
  const at = cascadeAt(f, d);
  assert.ok(at, `${what}: depth ${d} past the last split ${f[F_CASCADE_SPLITS + f[F_CASCADE_INFO] - 1]}`);
  assert.ok(inTile(f, at.c, p), `${what}: ${p} outside cascade ${at.c}`);
  if (at.w <= 0) return;
  if (at.c + 1 < f[F_CASCADE_INFO]) assert.ok(inTile(f, at.c + 1, p), `${what}: ${p} fades into cascade ${at.c + 1} outside it`);
  else assert.ok(lit || at.w < 1e-4, `${what}: depth ${d} fades out to lit (weight ${at.w})`);
}

/**
 * Asserts coverage of points of the static bounds in view: on rays through a grid of pixels, at depths spread
 * through where each ray is inside the bounds. Returns how many it checked.
 */
function checkStatic(f: Float32Array, cam: Camera, bounds: number[], what: string): number {
  let checked = 0;
  for (let k = 0; k < 400; k++) {
    const nx = ((k % 20) + 0.5) / 10 - 1, ny = (Math.floor(k / 20) + 0.5) / 10 - 1;
    const { o, fw } = viewRay(cam, nx, ny);
    let t0 = 0, t1 = cam.far - cam.near;
    for (let i = 0; i < 3; i++) {
      if (fw[i] === 0) { if (o[i] < bounds[i] || o[i] > bounds[i + 3]) t1 = -1; continue; }
      const a = (bounds[i] - o[i]) / fw[i], b = (bounds[i + 3] - o[i]) / fw[i];
      t0 = Math.max(t0, Math.min(a, b)); t1 = Math.min(t1, Math.max(a, b));
    }
    if (!(t1 >= t0)) continue;
    for (const s of [0, 0.25, 0.5, 0.75, 1]) {
      const t = t0 + (t1 - t0) * s;
      assertCovered(f, cam, [o[0] + fw[0] * t, o[1] + fw[1] * t, o[2] + fw[2] * t], `${what} (${nx}, ${ny}) at ${t}`);
      checked++;
    }
  }
  return checked;
}

function orthoCamera(height: number, near: number, far: number, eye: number[], target: number[]): Camera {
  const cam = createCamera({ projection: 'orthographic', height, near, far });
  lookAt(cam, eye[0], eye[1], eye[2], target[0], target[1], target[2]);
  updateCamera(cam, 16 / 9);
  return cam;
}

test('orthographic cascades: every static point in view is inside the cascades the shader reads, wherever the camera sits along its view axis', () => {
  const dir = [0.55, 0.62, 0.56], dl = Math.hypot(...dir);
  for (const shadow of [{ cascades: 1 }, { cascades: 3 }, { cascades: 4 }, { cascades: 4, blend: 0.5 }, { cascades: 2, blend: 0 }]) {
    const r = rig(shadow);
    for (const distance of [20, 80, 150, 290]) {
      const cam = orthoCamera(24, 1, 300, [5 + dir[0] / dl * distance, dir[1] / dl * distance, -3 + dir[2] / dl * distance], [5, 0, -3]);
      const f = r.render(cam);
      const n = f[F_CASCADE_INFO], what = `${JSON.stringify(shadow)} at ${distance}`;
      assert.equal(n, shadow.cascades);
      assert.ok(checkStatic(f, cam, BOUNDS, what) > 300, what);
      // The first cascade starts where the range does: its fade is `blend` of its own depth, not of the depth from the camera.
      const z = f[F_CASCADE_INFO + 2];
      assert.ok(z >= cam.near && z < f[F_CASCADE_SPLITS], `${what}: first cascade from ${z}`);
      const blend = shadow.blend ?? 0.15;
      const at = cascadeAt(f, z + (f[F_CASCADE_SPLITS] - z) * (1 - blend) * 0.99);
      assert.ok(at !== null && at.c === 0 && at.w < 0, `${what}: cascade 0 fades from its start`);
    }
  }
});

test('orthographic cascades: from every side, a point in a cascade fade is inside the next cascade too', () => {
  // Thick slices and wide fades, the view axis at every angle to the light: the next cascade's fit reaches back over
  // the fade, where a fit of its own slice alone misses points at the corners of the view.
  for (const shadow of [{ cascades: 2, blend: 0.5 }, { cascades: 4, blend: 0.3 }]) {
    const r = rig(shadow);
    for (let yaw = 0; yaw < 6.28; yaw += 0.8) for (const pitch of [0.15, 0.4, 1.0]) for (const height of [8, 24]) {
      const e = [Math.sin(yaw) * Math.cos(pitch) * 120, Math.sin(pitch) * 120, Math.cos(yaw) * Math.cos(pitch) * 120];
      const cam = orthoCamera(height, 1, 300, e, [0, 0, 0]);
      checkStatic(r.render(cam), cam, BOUNDS, `${JSON.stringify(shadow)} yaw ${yaw.toFixed(1)} pitch ${pitch} height ${height}`);
    }
  }
});

test('orthographic cascades: on a large map they cover the strip in view, not the depth of the whole map', () => {
  const ground = [-1000, -1, -1000, 1000, 0, 1000];
  const r = rig({ cascades: 4 }, ground);
  for (const [height, eye] of [[20, [20, 300, 320]], [6, [-40, 200, 160]], [60, [0, 400, 380]]] as const) {
    const cam = orthoCamera(height, 1, 1000, [...eye], [eye[0], 0, eye[2] - eye[1]]);
    const f = r.render(cam);
    const what = `height ${height}`;
    assert.ok(checkStatic(f, cam, ground, what) > 300, what);
    // 45° down: the ground in view spans height / cos 45° along the axis plus its 1 m thickness, which is all the cascades cover.
    const span = f[F_CASCADE_SPLITS + 3] - f[F_CASCADE_INFO + 2];
    assert.ok(span < (height * Math.SQRT2 + 1.5) / (1 - 0.15) + 1e-3, `${what}: cascades span ${span}`);
  }
});

test('orthographic cascades: receivers above the static bounds, up to half the view height nearer, are inside cascade 0', () => {
  const r = rig({ cascades: 4 });
  for (const [height, eye] of [[24, [0, 90, 1]], [24, [60, 40, 50]], [10, [-30, 70, -20]]] as const) {
    const cam = orthoCamera(height, 1, 300, [...eye], [0, 0, 0]);
    const f = r.render(cam);
    const z = f[F_CASCADE_INFO + 2];
    assert.ok(z - height / 2 > cam.near, 'the range starts past near + height / 2');
    for (const nx of [-1, -0.5, 0, 0.5, 1]) for (const ny of [-1, 0, 1]) for (const s of [0, 0.5, 0.999]) {
      const { o, fw } = viewRay(cam, nx, ny);
      const t = z - s * height / 2 - cam.near;
      const p = [o[0] + fw[0] * t, o[1] + fw[1] * t, o[2] + fw[2] * t];
      assertCovered(f, cam, p, `height ${height} (${nx}, ${ny}) ${s * height / 2} above`);
      assert.equal(cascadeAt(f, t + cam.near)!.c, 0);
    }
  }
});

test('orthographic cascades: switching back to perspective restores [near, cascadeDistance] and the first cascade from 0', () => {
  const r = rig();
  const cam = orthoCamera(24, 1, 300, [60, 60, 60], [0, 0, 0]);
  assert.ok(r.render(cam)[F_CASCADE_INFO + 2] > 1);
  const persp = createCamera({ fovY: 0.8, near: 0.5 });
  lookAt(persp, 30, 30, 30, 0, 0, 0);
  updateCamera(persp, 16 / 9);
  const f = r.render(persp);
  assert.equal(f[F_CASCADE_SPLITS + 2], 60);
  assert.equal(f[F_CASCADE_INFO + 2], 0);
});
