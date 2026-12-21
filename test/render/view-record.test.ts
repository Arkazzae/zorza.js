// The per-view record (view-record.ts): what it keeps of this frame and the last, when each history stops being
// usable and why, the widened culling planes, and views that agree interleaved and isolated on both renderers.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { createEngine, lookAt, type Camera, type SceneContent, type ViewList, type ViewRecord } from '../../src/engine.ts';
import { createViewRecord } from '../../src/render/view-record.ts';
import { createCamera, updateCamera } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const scene = {};

function camera(projection: 'perspective' | 'orthographic' = 'perspective'): Camera {
  const c = createCamera({ projection, position: [1, 2, 6], target: [0, 0.5, 0], height: 7, near: 0.1, far: 50 });
  updateCamera(c, 101, 57);
  return c;
}

/** A write of a camera view's 101 × 57 raster at (3, 5). */
function view(r: ReturnType<typeof createViewRecord>, c: Camera, frame: number, resolve = true, width = 101, x = 3, s: object = scene): void {
  r.write(s, c, frame, width, 57, x, 5, width, 57, resolve, true);
}

const state = (r: ViewRecord) => [r.colorValid, r.visibilityValid, r.colorAge, r.visibilityAge, r.reason];

test('the record keeps the last frame and invalidates each history with its reason', () => {
  const r = createViewRecord(), c = camera();
  view(r, c, 7);
  assert.deepEqual(state(r), [false, false, 0, 0, 'first']);
  assert.deepEqual([...r.raster, ...r.output], [0, 0, 101, 57, 3, 5, 101, 57]);
  assert.deepEqual(r.previousViewProj, r.viewProj);
  const first = r.viewProj.slice(), firstView = r.view.slice();
  r.setJitter(0.25, -0.125);
  lookAt(c, 2, 2, 6, 0, 0.5, 0);
  updateCamera(c, 101, 57);
  // The rectangle moved without changing size: the history is the view's own targets, so it holds.
  view(r, c, 8, true, 101, 9);
  assert.deepEqual(state(r), [true, true, 1, 1, 'first']);
  assert.deepEqual(r.previousViewProj, first);
  assert.deepEqual(r.previousView, firstView);
  assert.notDeepEqual(r.viewProj, first);
  assert.deepEqual([...r.previousOutput, ...r.output], [3, 5, 101, 57, 9, 5, 101, 57]);
  assert.deepEqual([...r.previousJitter, ...r.jitter], [0.25, -0.125, 0, 0]);

  view(r, c, 9, true, 99, 9);
  assert.deepEqual(state(r), [false, false, 0, 0, 'resize']);
  assert.deepEqual(r.previousRaster, r.raster);
  view(r, c, 10, true, 99, 9);
  assert.deepEqual(state(r), [true, true, 1, 1, 'resize']);

  r.invalidate('cut');
  view(r, c, 11, true, 99, 9);
  assert.deepEqual(state(r), [false, false, 0, 0, 'cut']);
  view(r, c, 12, true, 99, 9);
  view(r, c, 14, true, 99, 9);
  assert.deepEqual(state(r), [false, false, 0, 0, 'continuity']);
  view(r, camera(), 15, true, 99, 9);
  assert.deepEqual(state(r), [false, false, 0, 0, 'camera']);
  const other = camera();
  view(r, other, 16, true, 99, 9);
  view(r, other, 17, true, 99, 9, {});
  assert.deepEqual(state(r), [false, false, 0, 0, 'scene']);

  // A changed lens ends the colour history only; turning into an orthographic camera ends both.
  view(r, other, 18, true, 99, 9);
  view(r, other, 19, true, 99, 9);
  other.fovY *= 0.9;
  updateCamera(other, 99, 57);
  view(r, other, 20, true, 99, 9);
  assert.deepEqual(state(r), [false, true, 0, 2, 'projection']);
  other.projection = 'orthographic';
  updateCamera(other, 99, 57);
  view(r, other, 21, true, 99, 9);
  assert.deepEqual(state(r), [false, false, 0, 0, 'projection']);

  // Without a resolve there is no colour history, and turning one on starts it.
  view(r, other, 22, false, 99, 9);
  assert.deepEqual(state(r).slice(0, 2), [false, true]);
  view(r, other, 23, true, 99, 9);
  assert.deepEqual(state(r).slice(0, 2), [false, true]);
  assert.equal(r.reason, 'resolve');
  view(r, other, 24, true, 99, 9);
  assert.equal(r.colorValid, true);
  r.dropColor();
  assert.deepEqual(state(r).slice(0, 3), [false, true, 0]);
  r.invalidate('released');
  assert.deepEqual(state(r), [false, false, 0, 0, 'released']);
});

test('a single camera keeps its histories across frames drawn without it and across a changed lens', () => {
  const r = createViewRecord(), c = camera();
  r.write(scene, c, 1, 101, 57, 0, 0, 101, 57, true, false);
  c.fovY *= 0.9;
  updateCamera(c, 101, 57);
  r.write(scene, c, 5, 101, 57, 0, 0, 101, 57, true, false);
  assert.deepEqual(state(r).slice(0, 2), [true, true]);
});

/** The signed distance of the world point drawn at NDC (x, y), at middle depth, from the nearest of the planes. */
function margin(planes: Float32Array, c: Camera, x: number, y: number): number {
  const m = mat4.create();
  assert.ok(mat4.invert(m, c.viewProj));
  const z = c.projection === 'orthographic' ? 0.5 : c.near / 5;
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const p = [0, 1, 2].map((i) => (m[i] * x + m[4 + i] * y + m[8 + i] * z + m[12 + i]) / w);
  let least = Infinity;
  for (let i = 0; i < 24; i += 4) least = Math.min(least, planes[i] * p[0] + planes[i + 1] * p[1] + planes[i + 2] * p[2] + planes[i + 3]);
  return least;
}

test('culling planes are the camera\'s without a resolve, and widened by half a raster pixel with one', () => {
  const mirrored = camera();
  // A reflected projection (negative determinant), as a mirror's view has.
  mirrored.proj[0] = -mirrored.proj[0];
  mat4.mul(mirrored.viewProj, mirrored.proj, mirrored.view);
  mat4.frustumPlanes(mirrored.planes, mirrored.viewProj);
  const offCentre = createCamera({ position: [1, 2, 6], safeArea: { x: 0, y: 0, width: 60, height: 57 } });
  updateCamera(offCentre, 101, 57);
  for (const c of [camera(), camera('orthographic'), mirrored, offCentre]) {
    const r = createViewRecord();
    r.write(scene, c, 1, 101, 57, 3, 5, 101, 57, false, true);
    assert.deepEqual(r.planes, c.planes);
    r.write(scene, c, 2, 101, 57, 3, 5, 101, 57, true, true);
    // Half a pixel of a 101 × 57 raster is 1 / 101 and 1 / 57 of NDC.
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      assert.ok(margin(r.planes, c, sx * (1 + 0.95 / 101), 0) > 0, 'x inside the envelope');
      assert.ok(margin(r.planes, c, 0, sy * (1 + 0.95 / 57)) > 0, 'y inside the envelope');
      assert.ok(margin(r.planes, c, sx * (1 + 0.95 / 101), sy * (1 + 0.95 / 57)) > 0, 'corner');
      assert.ok(margin(r.planes, c, sx * (1 + 1.1 / 101), 0) < 0, 'x past the envelope');
      assert.ok(margin(r.planes, c, 0, sy * (1 + 1.1 / 57)) < 0, 'y past the envelope');
      assert.ok(margin(c.planes, c, sx * (1 + 0.5 / 101), 0) < 0, 'the camera itself is not widened');
    }
  }
});

const content = (): SceneContent => ({
  textures: [{ usage: 'color', target: { width: 65, height: 33 } }],
  meshes: [buildMesh({ name: 'speck', positions: [-1e-4, -1e-4, 0, 1e-4, -1e-4, 0, 0, 1e-4, 0], indices: [0, 1, 2] })],
  materials: [{ unlit: true }],
});

function device(backend: 'webgpu' | 'webgl2') {
  const fake = backend === 'webgpu' ? installFakeWebGpu({ width: 97, height: 61 }) : null;
  return { fake, canvas: fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 97, 61).canvas };
}

/** The record's fields that do not depend on which list drew the view. */
const snapshot = (r: ViewRecord) => ({
  raster: [...r.raster], previousRaster: [...r.previousRaster], output: [...r.output], viewProj: [...r.viewProj],
  previousViewProj: [...r.previousViewProj], jitter: [...r.jitter], previousJitter: [...r.previousJitter], state: state(r),
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': two interleaved views have the records isolated runs have, cuts independent, odd sizes at non-zero origins', async () => {
    const run = async (which: readonly number[]) => {
      const { fake, canvas } = device(backend);
      const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60 });
      try {
        const s = await engine.createScene(content());
        s.add(0);
        const portal = engine.createCamera(), map = engine.createCamera();
        map.projection = 'orthographic';
        const specs = [
          { camera: portal, rect: { x: 3, y: 5, width: 45, height: 33 }, temporalScale: 1 },
          { camera: map, rect: { x: 50, y: 7, width: 37, height: 41 }, temporalScale: 1 },
          { camera: portal, destination: 0, mask: 2, temporalScale: 0.75 },
        ];
        const list = await engine.prepareViews(s, which.map((i) => specs[i]!));
        const seen: ReturnType<typeof snapshot>[][] = which.map(() => []);
        for (let frame = 0; frame < 6; frame++) {
          lookAt(portal, frame * 0.1, 1, 5, 0, 0, 0);
          lookAt(map, 0, 8, 0.01 + frame * 0.1, 0, 0, 0);
          // Only the portal view cuts, at frame 3.
          if (frame === 3 && which.includes(0)) list.cut(which.indexOf(0));
          engine.frameViews(s, list, frame * 16);
          which.forEach((_, k) => seen[k]!.push(snapshot(list.record(k))));
        }
        const record = list.record(0);
        assert.throws(() => list.record(which.length), /out of range/);
        list.release();
        assert.deepEqual([record.reason, record.colorValid, record.visibilityValid], ['released', false, false]);
        assert.equal(engine.stats.lateCompiles, 0);
        assert.equal(engine.stats.gpuErrors, 0);
        return seen;
      } finally { engine.destroy(); fake?.restore(); }
    };
    const together = await run([0, 1, 2]);
    for (const i of [0, 1, 2]) assert.deepEqual(together[i], (await run([i]))[0], 'view ' + i);
    assert.deepEqual(together[0]!.map((r) => r.state[2]), [0, 1, 2, 0, 1, 2]);
    assert.deepEqual(together[1]!.map((r) => r.state[2]), [0, 1, 2, 3, 4, 5]);
    assert.equal(together[0]![3]!.state[4], 'cut');
    assert.deepEqual(together[0]![5]!.output, [3, 5, 45, 33]);
    // 0.75 of the 65 × 33 target.
    assert.deepEqual(together[2]![5]!.raster.slice(2), [49, 25]);
  });

  test(backend + ': a speck within half a raster pixel outside the frustum is drawn by a temporal view only', async () => {
    const { fake, canvas } = device(backend);
    const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60 });
    try {
      const s = await engine.createScene(content());
      const speck = s.add(0);
      const c = engine.createCamera({ position: [0, 0, 4], target: [0, 0, 0], fovY: Math.PI / 2 });
      // At distance 4 with a 90 degree field the frustum is 4 up and down and 4 × 97 / 61 to each side.
      const half = 4 * 97 / 61, pixel = 2 * half / 97;
      const plain = await engine.prepareViews(s, [{ camera: c }]);
      const temporal = await engine.prepareViews(s, [{ camera: c, temporalScale: 1 }]);
      const visible = (list: ViewList) => { engine.frameViews(s, list, 16); return engine.stats.dynamicVisible; };
      speck.position.set(half + 0.35 * pixel, 0, 0);
      assert.equal(visible(plain), 0);
      assert.equal(visible(temporal), 1);
      speck.position.set(half + 0.8 * pixel, 0, 0);
      assert.equal(visible(temporal), 0);
    } finally { engine.destroy(); fake?.restore(); }
  });
}
