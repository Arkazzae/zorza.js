import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCamera, updateCamera, type CameraProjection } from '../../src/scene-contract/camera.ts';
import { frameBounds } from '../../src/scene/camera-framing.ts';
import { createOrbit } from '../../src/scene/orbit.ts';
import { A_X, A_Y, addWorldAnchor, anchorOffset, createAnchors, projectAnchors } from '../../src/ui/anchors.ts';
import { rayFromCss } from '../../src/input/picking.ts';
import * as ray from '../../src/core/math/ray.ts';
import { createCascadeFit, fitCascade } from '../../src/render/shadow-math.ts';
import { taaBeginFrame, type TaaClock } from '../../src/render/taa-math.ts';
import { createViewRecord } from '../../src/render/view-record.ts';
import { createEngine } from '../../src/engine.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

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
  let yaw = 0.7;
  const a = createAnchors(1);
  const offset = anchorOffset(a, addWorldAnchor(a, 0, 0, 0));
  const instances = { transforms: new Float32Array(0), handles: new Int32Array(0), slotMask: 0 };
  for (const projection of projections) {
    const safeArea = { x: 0, y: 0, width: 0, height: 0 };
    const camera = createCamera({ projection, near: 0.1, far: 100, safeArea });
    const orbit = createOrbit(camera, null, { yaw, pitch: 0.35, distance: 18 });
    for (let frame = 0; frame < 60; frame++) {
      const dpr = frame < 30 ? 1.25 : 1.5;
      const cssWidth = frame < 30 ? 960 : 680, cssHeight = frame < 30 ? 512 : 800;
      const width = cssWidth * dpr, height = cssHeight * dpr;
      safeArea.y = frame * 2; safeArea.width = width - frame * 5; safeArea.height = height - safeArea.y;
      orbit.yaw += 0.03;
      orbit.update(0);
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
    const input = Float64Array.of(0, 0, 0, 0, 0, -1, Math.tan(camera.fovY * 0.5), camera.aspect,
      1, 40, 0, -1, 0, Infinity, ortho ? camera.height / 2 : 0);
    fitCascade(fit, input, 1024, true, camera);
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
      frames: 0, reset: true,
      jitter: new Float32Array(2), jitterX: 0, jitterY: 0, proj: new Float32Array(16), viewProj: new Float32Array(16),
      invViewProj: new Float32Array(16), scratch: new Float32Array(16), prevViewProj: new Float32Array(16), reproject: new Float32Array(16),
    };
    const record = createViewRecord();
    safeArea.x = 0;
    updateCamera(camera, width, height);
    record.write(scene, camera, 1, width, height, 0, 0, width, height, true, false);
    taaBeginFrame(clock, record, camera);
    const point = [1, 0.5, -2];
    const previous = ndc(camera.viewProj, point);
    safeArea.x = 180;
    updateCamera(camera, width, height);
    clock.frames = 4;
    clock.reset = false;
    record.write(scene, camera, 2, width, height, 0, 0, width, height, true, false);
    taaBeginFrame(clock, record, camera);
    assert.equal(clock.reset, false);
    const [x, y] = pixel(camera.viewProj, point, width, height);
    const [jx, jy] = pixel(clock.viewProj, point, width, height);
    assert.ok(Math.hypot(jx - x - clock.jitterX, jy - y - clock.jitterY) < 0.001);
    const reconstructed = ndc(clock.reproject, ndc(camera.viewProj, point));
    assert.ok(Math.hypot(reconstructed[0] - previous[0], reconstructed[1] - previous[1], reconstructed[2] - previous[2]) < 1e-5);
  }
});

test('a safe area at a fractional DPR, a fraction past the rounded canvas, is clamped into it and never throws', () => {
  for (const projection of projections) {
    for (const dpr of [1.25, 1.5, 1.75, 2.625]) {
      // A panel 92 CSS pixels wide on the left of a 333 × 250 CSS view: x and width as CSS × DPR, the canvas rounded,
      // and the area's CSS size a fraction past the view's (a layout's sub-pixel width), so it always ends past the canvas.
      const width = Math.round(333 * dpr), height = Math.round(250 * dpr);
      const safeArea = { x: 92 * dpr, y: 0, width: (333.6 - 92) * dpr, height: 250.6 * dpr };
      const camera = createCamera({ projection, safeArea, position: [1, 2, 8] });
      assert.doesNotThrow(() => updateCamera(camera, width, height), `${projection} at ${dpr}`);
      // The target sits at the centre of the area as the output holds it: its right and bottom edges at the canvas's.
      const [x, y] = pixel(camera.viewProj, camera.target, width, height);
      assert.ok(Math.abs(x - (safeArea.x + width) / 2) < 1e-3, `${projection} at ${dpr}: x ${x}`);
      assert.ok(Math.abs(y - height / 2) < 1e-3, `${projection} at ${dpr}: y ${y}`);
      // frameBounds fits the same area.
      assert.ok(frameBounds(camera, { center: [0, 0, 0], radius: 1 }, { width, height, padding: 4 }) > 0);
    }
  }
});

test('a zero-width or off-view safe area becomes a pixel at its edge, and the aspect form centres the view', () => {
  const width = 800, height = 600;
  for (const projection of projections) {
    // A panel that opens over the whole view narrows the area to nothing at x 640: a pixel there, the centre at 640.5.
    const safeArea = { x: 640, y: 100, width: 0, height: 0 };
    const camera = createCamera({ projection, safeArea, position: [0, 3, 9] });
    assert.doesNotThrow(() => updateCamera(camera, width, height));
    const [x, y] = pixel(camera.viewProj, camera.target, width, height);
    assert.ok(Math.abs(x - 640.5) < 1e-3 && Math.abs(y - 100.5) < 1e-3, `${projection}: ${x}, ${y}`);
    // Past the right edge: the last column.
    safeArea.x = 900; safeArea.width = 50;
    updateCamera(camera, width, height);
    assert.ok(Math.abs(pixel(camera.viewProj, camera.target, width, height)[0] - 799.5) < 1e-3);
    // A value assigned after createCamera that is not a number counts as the near edge, and nothing becomes NaN.
    safeArea.x = Number.NaN;
    updateCamera(camera, width, height);
    assert.ok(camera.viewProj.every(Number.isFinite));
    // No output size: the area has nowhere to go, and the projection is a centred camera's.
    const centred = createCamera({ projection, position: [0, 3, 9] });
    updateCamera(centred, width / height);
    assert.doesNotThrow(() => updateCamera(camera, width / height));
    assert.deepEqual(camera.proj, centred.proj);
  }
});

test('createCamera refuses a safe area whose fields are negative or not finite', () => {
  for (const bad of [{ x: -1, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: Number.NaN, height: 10 }, { x: 0, y: Infinity, width: 10, height: 10 }]) {
    assert.throws(() => createCamera({ safeArea: bad }), /camera\.safeArea needs finite, non-negative x, y, width and height/);
  }
  assert.doesNotThrow(() => createCamera({ safeArea: { x: 0, y: 0, width: 0, height: 0 } }));
});

test('engine.frame draws a camera whose safe area ends past the canvas, or has no width', async () => {
  const fake = installFakeWebGpu({ width: 416, height: 313 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene({ meshes: [], materials: [{ name: 'm' }] });
    const safeArea = { x: 0, y: 0, width: 333 * 1.25, height: 250 * 1.25 };
    const camera = engine.createCamera({ safeArea });
    assert.doesNotThrow(() => engine.frame(scene, camera, 16));
    safeArea.x = 200; safeArea.width = 0;
    assert.doesNotThrow(() => engine.frame(scene, camera, 32));
    assert.ok(camera.viewProj.every(Number.isFinite));
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
