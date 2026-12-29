// CameraView.clip (src/render/view-clip.ts): the tilted near plane's arithmetic, what is refused, and that a frame
// leaves the camera as it found it. The picture is checked on a GPU (examples/view-clip-check).

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, updateCamera, type Camera, type SceneContent } from '../../src/engine.ts';
import { clipProjection } from '../../src/render/view-clip.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const triangle = buildMesh({ name: 'a', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
const content = (): SceneContent => ({
  meshes: [triangle], textures: [{ name: 'map', usage: 'color', target: { width: 64, height: 32 } }],
  materials: [{ unlit: true }, { unlit: true, colorTexture: 0 }], statics: [{ mesh: 0, position: [0, 1, 0], materials: [0] }],
});

/** NDC depth and the clip w of a world point under the camera's view and `proj`. */
function project(camera: Camera, proj: Float32Array, p: readonly number[]): { x: number; y: number; z: number; w: number } {
  const v = camera.view, e = [0, 1, 2].map(i => v[i] * p[0] + v[4 + i] * p[1] + v[8 + i] * p[2] + v[12 + i]);
  const c = [0, 1, 2, 3].map(i => proj[i] * e[0] + proj[4 + i] * e[1] + proj[8 + i] * e[2] + proj[12 + i]);
  return { x: c[0] / c[3], y: c[1] / c[3], z: c[2] / c[3], w: c[3] };
}

test('the near plane lies on the clip plane, and what is in view beyond it has a depth in (0, 1]', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu' });
  try {
    // A mirror camera below the floor, looking up; and one straight down from above a ceiling plane.
    for (const [eye, target, plane] of [
      [[0, -1.5, 4], [0, 0.5, 0], [0, 1, 0, 0]],
      [[0.3, -0.05, 2], [0, 0.4, -3], [0, 1, 0, 0]],
      [[0, -3, 0.001], [0, 0, 0], [0, 1, 0, 0]],
      [[0, 4, 3], [0, 0, 0], [0, -1, 0, 2]],
    ] as const) {
      const camera = engine.createCamera({ near: 0.05 });
      lookAt(camera, eye[0], eye[1], eye[2], target[0], target[1], target[2]);
      updateCamera(camera, 16 / 9);
      const proj = camera.proj.slice();
      assert.equal(clipProjection(proj, camera.view, plane), true);
      for (const k of [0, 1, 3, 4, 5, 7, 8, 9, 11, 12, 13, 15]) assert.equal(proj[k], camera.proj[k], `proj[${k}] unchanged`);
      assert.ok(proj[10] < 0, 'the shaders tell a clipped view by it');
      let kept = 0, cut = 0;
      for (let x = -6; x <= 6; x += 0.5) for (let y = -4; y <= 4; y += 0.25) for (let z = -40; z <= 4; z += 1) {
        const side = plane[0] * x + plane[1] * y + plane[2] * z + plane[3];
        const at = project(camera, proj, [x, y, z]);
        if (at.w <= 0 || Math.abs(at.x) > 1 || Math.abs(at.y) > 1 || Math.abs(side) < 1e-3) continue;
        if (side > 0) { kept++; assert.ok(at.z > 0 && at.z <= 1, `kept ${x} ${y} ${z}: z ${at.z}`); }
        else { cut++; assert.ok(at.z > 1, `cut ${x} ${y} ${z}: z ${at.z}`); }
      }
      assert.ok(kept > 0 && cut > 0, `${kept} kept, ${cut} cut`);
      // An eye on the kept side: nothing changes.
      const other = camera.proj.slice();
      assert.equal(clipProjection(other, camera.view, plane.map(n => -n)), false);
      assert.deepEqual(other, camera.proj);
    }
  } finally { engine.destroy(); fake.restore(); }
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a clipped view draws with the tilted plane and leaves the camera's lens; what cannot be is refused`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (text: string) => { warned.push(text); };
    try {
      const scene = await engine.createScene(content(), { mergeStatics: false });
      const camera = engine.createCamera(), main = engine.createCamera();
      lookAt(camera, 0, -1.5, 4, 0, 0.5, 0);
      const lens = (proj: Float32Array): void => { proj[0] *= 1.5; };
      camera.lens = lens;
      const clip = [0, 1, 0, 0];
      const to = { camera, destination: 0, clip };
      const views = await engine.prepareViews(scene, [to, { camera: main, mask: 1 }]);
      engine.frameViews(scene, views, 16);
      assert.ok(camera.proj[10] < 0 && camera.proj[0] !== 0, 'clipped, after the camera\'s own lens');
      assert.equal(camera.lens, lens);
      assert.equal(main.proj[10], 0);
      assert.equal(warned.length, 0);
      // The plane is read every frame; with the camera on the kept side the view is drawn unclipped, said once.
      const compiles = engine.stats.lateCompiles;
      clip[3] = 5;
      engine.frameViews(scene, views, 32);
      engine.frameViews(scene, views, 48);
      assert.equal(camera.proj[10], 0);
      assert.equal(warned.length, 1);
      assert.match(warned[0], /view 0: clip: the camera is on the side that is kept/);
      clip[3] = -0.5;
      engine.frameViews(scene, views, 64);
      assert.ok(camera.proj[10] < 0);
      assert.equal(engine.stats.lateCompiles, compiles);
      camera.projection = 'orthographic';
      assert.throws(() => engine.frameViews(scene, views, 80), /view 0: clip needs a perspective camera/);
      assert.equal(camera.lens, lens);
      camera.projection = 'perspective';
      views.release();
      for (const [view, message] of [
        [{ camera, clip }, /clip needs a view target/],
        [{ ...to, temporalScale: 1 }, /clip has no temporal resolve/],
        [{ ...to, clip: [0, 0, 0, 1] }, /clip needs a finite plane/],
        [{ ...to, clip: [0, 1, 0] }, /clip needs a finite plane/],
        [{ ...to, clip: [0, NaN, 0, 1] }, /clip needs a finite plane/],
        [{ ...to, camera: engine.createCamera({ projection: 'orthographic' }) }, /clip needs a perspective camera/],
      ] as const) await assert.rejects(engine.prepareViews(scene, [view]), message);
      if (fake) assert.deepEqual(fake.misuse, []);
    } finally { console.warn = warn; engine.destroy(); fake?.restore(); }
  });
}
