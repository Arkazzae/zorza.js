import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCamera, updateCamera, type CameraProjection } from '../../src/scene/camera.ts';
import { frameBounds } from '../../src/scene/camera-framing.ts';
import { createOrbit, applyOrbit } from '../../src/scene/orbit.ts';
import { A_X, A_Y, addWorldAnchor, anchorOffset, createAnchors, projectAnchors } from '../../src/ui/anchors.ts';
import { rayFromCss } from '../../src/input/picking.ts';
import * as ray from '../../src/core/math/ray.ts';
import { createCascadeFit, fitCascade } from '../../src/render/shadow-math.ts';
import { taaBeginFrame, taaEndFrame, type TaaClock } from '../../src/render/taa-math.ts';

const projections: CameraProjection[] = ['perspective', 'orthographic'];

function ndc(m: Float32Array, p: ArrayLike<number>): number[] {
  const product = (i: number) => m[i] * p[0] + m[i + 4] * p[1] + m[i + 8] * p[2] + m[i + 12];
  const w = product(3);
  return [product(0) / w, product(1) / w, product(2) / w];
}

function pixel(m: Float32Array, p: ArrayLike<number>, w: number, h: number): number[] {
  const [x, y] = ndc(m, p);
  return [(x + 1) * w * 0.5, (1 - y) * h * 0.5];
}

test('the safe area moves an orbit centre and its CSS anchor through resize and fractional DPR', () => {
  const orbit = createOrbit(0.7, 0.35, 18);
  const a = createAnchors(1);
  const offset = anchorOffset(a, addWorldAnchor(a, 0, 0, 0));
  const instances = { transforms: new Float32Array(0), handles: new Int32Array(0), slotMask: 0 };
  for (const projection of projections) {
    const safeArea = { x: 0, y: 0, width: 0, height: 0 };
    const camera = createCamera({ projection, near: 0.1, far: 100, safeArea });
    for (let frame = 0; frame < 60; frame++) {
      const dpr = frame < 30 ? 1.25 : 1.5;
      const cssWidth = frame < 30 ? 960 : 680, cssHeight = frame < 30 ? 512 : 800;
      const width = cssWidth * dpr, height = cssHeight * dpr;
      safeArea.y = frame * 2; safeArea.width = width - frame * 5; safeArea.height = height - safeArea.y;
      orbit.yaw += 0.03;
      applyOrbit(orbit, camera);
      updateCamera(camera, width, height);
      projectAnchors(a, camera, instances, cssWidth, cssHeight);
      const targetX = (safeArea.x + safeArea.width / 2) / dpr, targetY = (safeArea.y + safeArea.height / 2) / dpr;
      assert.ok(Math.hypot(a.out[offset + A_X] - targetX, a.out[offset + A_Y] - targetY) < 0.25);

      const point = [1.5, 0.3, 0];
      const [x, y] = pixel(camera.viewProj, point, cssWidth, cssHeight);
      const r = ray.create();
      rayFromCss(r, x, y, cssWidth, cssHeight, camera.invViewProj);
      assert.ok(ray.intersectSphere(r, point[0], point[1], point[2], 0.001) >= 0);
    }
  }
});

test('each safe-area projection equals a crop of a larger centred projection at the same scale', () => {
  const width = 1024, height = 768;
  const safeArea = { x: 48, y: 192, width: 500, height: 430 };
  for (const projection of projections) {
    const camera = createCamera({ projection, safeArea, position: [1, 2, 8] });
    const large = createCamera({ projection, position: [1, 2, 8] });
    const largeW = 1536, largeH = 1024;
    large.fovY = 2 * Math.atan(Math.tan(camera.fovY * 0.5) * largeH / height);
    large.height = camera.height * largeH / height;
    updateCamera(camera, width, height);
    updateCamera(large, largeW, largeH);
    const cropX = largeW / 2 - safeArea.x - safeArea.width / 2;
    const cropY = largeH / 2 - safeArea.y - safeArea.height / 2;
    for (const point of [[0, 0, 0], [1, 2, 3], [-3, -4, -5]]) {
      const a = pixel(camera.viewProj, point, width, height);
      const b = pixel(large.viewProj, point, largeW, largeH);
      assert.ok(Math.hypot(a[0] + cropX - b[0], a[1] + cropY - b[1]) < 0.001);
    }
    const centred = createCamera({ projection, position: [1, 2, 8] });
    updateCamera(centred, width, height);
    camera.safeArea = undefined;
    updateCamera(camera, width, height);
    assert.deepEqual(camera.proj, centred.proj);
    assert.deepEqual(camera.viewProj, centred.viewProj);
  }
});

test('frameBounds fits every box corner and touches a padded edge in either projection', () => {
  const safeArea = { x: 42, y: 79, width: 537, height: 378 };
  const options = { width: 1024, height: 620, padding: 17 };
  const bounds = { min: [-1, -3, -5], max: [5, 7, 9] };
  for (const projection of projections) {
    const camera = createCamera({ projection, safeArea, position: [8, 12, 14], near: 0.2, far: 90 });
    updateCamera(camera, options.width, options.height);
    const direction = [camera.view[2], camera.view[6], camera.view[10]];
    assert.ok(frameBounds(camera, bounds, options) > 0);
    assert.deepEqual([...camera.target], [2, 2, 2]);
    assert.ok(Math.hypot(direction[0] - camera.view[2], direction[1] - camera.view[6], direction[2] - camera.view[10]) < 1e-6);
    let closest = Infinity;
    for (const x of [bounds.min[0], bounds.max[0]]) {
      for (const y of [bounds.min[1], bounds.max[1]]) {
        for (const z of [bounds.min[2], bounds.max[2]]) {
          const [sx, sy] = pixel(camera.viewProj, [x, y, z], options.width, options.height);
          closest = Math.min(closest, sx - safeArea.x - options.padding, safeArea.x + safeArea.width - options.padding - sx,
            sy - safeArea.y - options.padding, safeArea.y + safeArea.height - options.padding - sy);
        }
      }
    }
    assert.ok(closest >= 0 && closest <= 1, `closest corner lies ${closest}px inside its padded edge`);
    frameBounds(camera, { center: [4, -2, 1], radius: 2 }, options);
    for (let k = 0; k < 128; k++) {
      const lat = k * 0.31, lon = k * 0.71;
      const p = [4 + 2 * Math.cos(lat) * Math.cos(lon), -2 + 2 * Math.cos(lat) * Math.sin(lon), 1 + 2 * Math.sin(lat)];
      const [sx, sy] = pixel(camera.viewProj, p, options.width, options.height);
      assert.ok(sx >= safeArea.x + options.padding && sx <= safeArea.x + safeArea.width - options.padding);
      assert.ok(sy >= safeArea.y + options.padding && sy <= safeArea.y + safeArea.height - options.padding);
    }
  }
});

test('shifted frustum culling and shadow cascade cover the camera slice', () => {
  const safeArea = { x: 0, y: 200, width: 400, height: 200 };
  for (const projection of projections) {
    const camera = createCamera({ projection, safeArea, position: [0, 0, 0], target: [0, 0, -1], near: 0.1, far: 100 });
    updateCamera(camera, 1000, 600);
    const fit = createCascadeFit(), p = camera.proj;
    const ortho = projection === 'orthographic';
    fitCascade(fit, 0, 0, 0, 0, 0, -1, Math.tan(camera.fovY * 0.5), camera.aspect,
      1, 40, 0, -1, 0, 1024, Infinity, true, ortho ? camera.height / 2 : 0, camera);
    for (const depth of [1, 40]) {
      for (const x of [-0.999, 0.999]) {
        for (const y of [-0.999, 0.999]) {
          const point = ortho ? [(x - p[12]) / p[0], (y - p[13]) / p[5], -depth]
            : [(x + p[8]) * depth / p[0], (y + p[9]) * depth / p[5], -depth];
          const [a, b, z] = ndc(fit.viewProj, point);
          assert.ok(Math.abs(a) <= 1 && Math.abs(b) <= 1 && z >= 0 && z <= 1);
          for (let plane = 0; plane < 6; plane++) {
            const i = plane * 4, f = camera.planes;
            assert.ok(f[i] * point[0] + f[i + 1] * point[1] + f[i + 2] * point[2] + f[i + 3] >= 0);
          }
        }
      }
    }
    const right = camera.planes.subarray(4, 8);
    assert.ok(right[0] * 100 - right[2] + right[3] < 0);
  }
});

test('TAA adds pixel jitter and reprojects across an animated safe-area change', () => {
  const safeArea = { x: 0, y: 0, width: 600, height: 400 };
  const width = 800, height = 600, scene = {};
  for (const projection of projections) {
    const camera = createCamera({ projection, safeArea, position: [0, 0, 10] });
    const clock: TaaClock = {
      frames: 0, reset: true, scene: null, camera: null, ortho: false, renderWidth: 0, renderHeight: 0,
      jitter: new Float32Array(2), jitterX: 0, jitterY: 0, proj: new Float32Array(16), viewProj: new Float32Array(16),
      invViewProj: new Float32Array(16), scratch: new Float32Array(16), prevViewProj: new Float32Array(16), reproject: new Float32Array(16),
    };
    safeArea.x = 0;
    updateCamera(camera, width, height);
    taaBeginFrame(clock, scene, camera, width, height);
    taaEndFrame(clock, camera);
    const point = [1, 0.5, -2];
    const previous = ndc(camera.viewProj, point);
    safeArea.x = 180;
    updateCamera(camera, width, height);
    clock.frames = 4;
    clock.reset = false;
    taaBeginFrame(clock, scene, camera, width, height);
    assert.equal(clock.reset, false);
    const [x, y] = pixel(camera.viewProj, point, width, height);
    const [jx, jy] = pixel(clock.viewProj, point, width, height);
    assert.ok(Math.hypot(jx - x - clock.jitterX, jy - y - clock.jitterY) < 0.001);
    const reconstructed = ndc(clock.reproject, ndc(camera.viewProj, point));
    assert.ok(Math.hypot(reconstructed[0] - previous[0], reconstructed[1] - previous[1], reconstructed[2] - previous[2]) < 1e-5);
  }
});
