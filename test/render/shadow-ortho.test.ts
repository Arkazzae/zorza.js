// Cascades under an orthographic camera (src/render/shadow-maps.ts, updateCascades). Every slice of the view
// volume has the same cross-section and the camera's distance from the scene changes nothing on screen, so the
// cascades cover the camera's own [near, far] narrowed to the static bounds, not [near, cascadeDistance] from
// the camera position. Driven through prepareShadows on a fake device: at every distance along the view axis,
// each ground point in view lands inside the tile of the cascade its view depth selects.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDynamicSet, prepareDynamic } from '../../src/render/dynamic-draws.ts';
import { createLightList, writeLight } from '../../src/render/lights.ts';
import { bindShadowScene, createShadowSystem, prepareShadows } from '../../src/render/shadow-maps.ts';
import type { ShadowPipelines } from '../../src/render/shadow-pipelines.ts';
import type { StaticWorld } from '../../src/render/static-world.ts';
import { F_CASCADE_INFO, F_CASCADE_SPLITS, F_SHADOW_MATRICES, F_SHADOW_RECTS, FRAME_FLOATS } from '../../src/render/frame-uniforms.ts';
import { TIERS } from '../../src/render/quality.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene/camera.ts';
import { countingDevice, fakeContent } from './fakes.ts';

const BOUNDS = [-50, -2, -50, 50, 6, 50];

function rig(): { render(camera: Camera): Float32Array } {
  const { device } = countingDevice();
  const { arena, materials } = fakeContent([1]);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 16, 16);
  const lights = createLightList(device, createMemory(), 2);
  writeLight(lights, 0, {
    kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, layer: 0, castShadows: true, shadow: { cascades: 3, distance: 60 },
  });
  const pipelines = { viewLayout: {}, depth: [], clear: {} } as unknown as ShadowPipelines;
  const sys = createShadowSystem(device, createMemory(), pipelines, TIERS.high, lights, {} as GPUTextureView, undefined);
  const world = { chunkCount: 0, chunkAabb: new Float32Array(0), bounds: new Float32Array(BOUNDS), shadowBundles: [], shadowDraws: new Uint32Array(0) } as unknown as StaticWorld;
  bindShadowScene(sys, world, set, arena, materials.bindGroups, {} as GPUBindGroupLayout);
  const layers = new Float32Array(8).fill(1), f = new Float32Array(FRAME_FLOATS);
  return {
    render(camera) {
      prepareDynamic(device, set, arena, camera.planes, camera.position[0], camera.position[1], camera.position[2]);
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

test('orthographic cascades: every ground point in view is inside its cascade, wherever the camera sits along its view axis', () => {
  const r = rig();
  const dir = [0.55, 0.62, 0.56], dl = Math.hypot(...dir);
  for (const distance of [20, 80, 150, 290]) {
    const cam = createCamera({ projection: 'orthographic', height: 24, near: 1, far: 300 });
    lookAt(cam, 5 + dir[0] / dl * distance, dir[1] / dl * distance, -3 + dir[2] / dl * distance, 5, 0, -3);
    updateCamera(cam, 16 / 9);
    const f = r.render(cam);
    const count = f[F_CASCADE_INFO];
    assert.equal(count, 3);
    let checked = 0;
    for (let k = 0; k < 400; k++) {
      // Ground points (y in the bounds) under pixels spread over the view.
      const nx = ((k % 20) + 0.5) / 10 - 1, ny = (Math.floor(k / 20) + 0.5) / 10 - 1;
      const o = [0, 1, 2].map((i) => cam.invViewProj[i] * nx + cam.invViewProj[4 + i] * ny + cam.invViewProj[8 + i] + cam.invViewProj[12 + i]);
      const fw = [0, 1, 2].map((i) => -cam.view[2 + i * 4]);
      const t = (0 - o[1]) / fw[1];
      const p = [o[0] + fw[0] * t, 0, o[2] + fw[2] * t];
      if (Math.abs(p[0]) > 50 || Math.abs(p[2]) > 50) continue;
      const depth = (p[0] - cam.position[0]) * fw[0] + (p[1] - cam.position[1]) * fw[1] + (p[2] - cam.position[2]) * fw[2];
      if (depth < cam.near || depth > cam.far) continue;
      let c = 0;
      while (c < count && !(depth < f[F_CASCADE_SPLITS + c])) c++;
      assert.ok(c < count, `distance ${distance}: depth ${depth} beyond the last split ${f[F_CASCADE_SPLITS + count - 1]}`);
      assert.ok(inTile(f, c, p), `distance ${distance}: ground point ${p} outside cascade ${c}`);
      checked++;
    }
    assert.ok(checked > 200, `distance ${distance}: only ${checked} points`);
    // The cascades end inside the camera's range and where the static bounds end along the view axis.
    assert.ok(f[F_CASCADE_SPLITS + count - 1] <= cam.far + 1e-3);
  }
  // Perspective keeps [near, cascadeDistance] from the camera position.
  const persp = createCamera({ fovY: 0.8, near: 0.5 });
  lookAt(persp, 30, 30, 30, 0, 0, 0);
  updateCamera(persp, 16 / 9);
  const f = r.render(persp);
  assert.equal(f[F_CASCADE_SPLITS + 2], 60);
});
