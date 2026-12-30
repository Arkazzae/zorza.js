// The texels a `mask` material cuts its shadow from change by a scene edit (replaceTexture, writeTextureRegion): the
// cached shadow views are drawn again, on both backends, those of a lamp no camera sees once one does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene } from '../../src/engine.ts';
import type { TextureDesc } from '../../src/scene-contract/content-types.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createVideoTexture } from '../../src/video/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const card = buildMesh({ name: 'card', positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
const picture = (name: string, alpha: number): TextureDesc => {
  const data = new Uint8Array(16 * 16 * 4).fill(255);
  for (let i = 3; i < data.length; i += 4) data[i] = alpha;
  // `editable` is read by writeTextureRegion alone, and is not of TextureDesc's type.
  return { name, usage: 'color', image: { width: 16, height: 16, data }, editable: true } as unknown as TextureDesc;
};
const holes = new Uint8Array(16 * 16 * 4);
type SceneEdit = ReturnType<Scene['edit']>;


/** Changes the picture while the camera looks at `from`, then looks at the card again. Returns the views drawn since. */
async function drawnAfter(backend: 'webgl2' | 'webgpu', change: ((edit: SceneEdit) => void) | { video: number }, from: 'card' | 'away'): Promise<number> {
  const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
  const canvas = gpu === null ? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 64).canvas : gpu.canvas;
  const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
  try {
    const scene: Scene = await engine.createScene({
      meshes: [card],
      textures: [picture('leaf', 255), picture('bark', 255)],
      materials: [{ name: 'leaf', alphaMode: 'mask', alphaCutoff: 0.5, colorTexture: 0, doubleSided: true }, { name: 'crate', colorTexture: 1 }],
      statics: [{ mesh: 0, position: [-1.5, 1, 0], merge: false }],
      lights: [{ kind: 'spot', position: [0, 6, 0], direction: [0, -1, 0], range: 8, innerAngle: 0.6, outerAngle: 0.8, intensity: 30, castShadows: true }],
    }, { maxInstances: 8, editable: typeof change === 'function' });
    scene.add(0, { position: [1.5, 1, 0] });
    const camera = engine.createCamera();
    let time = 0, views = 0;
    const draw = (): void => {
      engine.frame(scene, camera, time += 1000 / 60);
      views += engine.stats.shadowViewsUpdated;
    };
    lookAt(camera, 0, 5, 5, 0, 0, 0);
    for (let i = 0; i < 5; i++) draw();
    if (from === 'away') lookAt(camera, 0, 5, 40, 0, 5, 80);
    for (let i = 0; i < 2; i++) draw();
    views = 0;
    if (typeof change === 'function') {
      const edit = scene.edit();
      change(edit);
      let done = false;
      const committed = edit.commit().then(() => { done = true; });
      for (let i = 0; i < 400 && !done; i++) {
        await new Promise((r) => setImmediate(r));
        draw();
      }
      await committed;
    } else {
      const video = createVideoTexture(engine, scene, change.video, 'frames');
      video.push({ displayWidth: 16, displayHeight: 16, close() {} } as VideoFrame);
      draw();
      assert.equal(video.uploads, 1);
      video.destroy();
    }
    draw();
    if (from === 'away') {
      assert.equal(views, 0, 'nothing is drawn for a lamp out of sight');
      lookAt(camera, 0, 5, 5, 0, 0, 0);
    }
    for (let i = 0; i < 3; i++) draw();
    return views;
  } finally {
    engine.destroy();
    gpu?.restore();
  }
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  const replace = (edit: SceneEdit): void => edit.replaceTexture(0, picture('leaf', 0));
  const write = (texture: number) => (edit: SceneEdit): void => edit.writeTextureRegion(texture, { x: 0, y: 0, width: 16, height: 16 }, holes);
  test(`${backend}: a replaced or written cut-out draws its cached shadow again`, async () => {
    assert.ok(await drawnAfter(backend, replace, 'card') > 0, 'replaceTexture');
    assert.ok(await drawnAfter(backend, write(0), 'card') > 0, 'writeTextureRegion');
    assert.equal(await drawnAfter(backend, write(1), 'card'), 0, 'a texture no mask material reads');
  });
  test(`${backend}: a lamp out of sight while its cut-out changed is drawn when it is seen`, async () => {
    assert.ok(await drawnAfter(backend, replace, 'away') > 0, 'replaceTexture');
    assert.ok(await drawnAfter(backend, write(0), 'away') > 0, 'writeTextureRegion');
  });
  test(`${backend}: video updates redraw cached shadows only for a mask texture`, async () => {
    assert.ok(await drawnAfter(backend, { video: 0 }, 'card') > 0);
    assert.equal(await drawnAfter(backend, { video: 1 }, 'card'), 0);
  });
}
