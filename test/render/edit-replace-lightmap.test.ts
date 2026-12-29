// SceneEdit.replaceMesh under a static with a baked lightmap: a static drawn from the dynamic set keeps its place in
// the atlas. WebGL 2 draws every static of an editable scene from that set; WebGPU draws a glass one from it.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { INSTANCE_FLOATS, I_FLAGS, I_LIGHTMAP } from '../../src/render/instance-layout.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

beforeEach(holdEditTimer);

const quad = (x: number): MeshDesc => buildMesh({ name: 'wall', positions: [x - 1, -1, 0, x + 1, -1, 0, x + 1, 1, 0, x - 1, 1, 0],
  indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0], lightmapUvs: [0, 1, 1, 1, 1, 0, 0, 0] });
const PLACE = [0.25, 0.25, 0.5, 0.125];
const content = (glass: boolean): SceneContent => ({
  meshes: [quad(0)], materials: [{ name: 'm', ...(glass ? { glass: { transmission: 1 } } : {}) }],
  lightmaps: { width: 8, height: 8, layersPerAtlas: 1, atlasCount: 2, data: new Uint16Array(8 * 8 * 4 * 2) },
  statics: [{ mesh: 0, position: [0, 0, -5], lightmap: { atlas: 1, scale: [0.25, 0.25], offset: [0.5, 0.125] } }],
} as SceneContent);

/** The lightmap words of every record of every live instance. */
function placed(scene: Scene): { place: number[]; flags: number }[] {
  const set = scene.internal.dynamic, out: { place: number[]; flags: number }[] = [];
  for (let slot = 1; slot < set.count; slot++) {
    if (set.handles[slot] === 0) continue;
    const o = set.firstItem[slot] * INSTANCE_FLOATS;
    out.push({ place: [...set.records.subarray(o + I_LIGHTMAP, o + I_LIGHTMAP + 4)], flags: set.recordsU32[o + I_FLAGS] });
  }
  return out;
}

async function webgpu() {
  const fake = installFakeWebGpu();
  return { engine: await createEngine(fake.canvas, { tier: 'high' }), restore: () => fake.restore() };
}

async function webgl2() {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  return { engine: await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} }), restore: () => {} };
}

for (const [backend, start, glass] of [['webgl2', webgl2, false], ['webgl2', webgl2, true], ['webgpu', webgpu, true]] as const) {
  test(`${backend}: replaceMesh keeps the lightmap place of a${glass ? ' glass' : 'n opaque'} static`, async () => {
    const { engine, restore } = await start();
    try {
      const camera = engine.createCamera(), scene = await engine.createScene(content(glass), { editable: true } as SceneOptions);
      engine.frame(scene, camera, 16);
      const before = placed(scene);
      assert.deepEqual(before.map((p) => p.place), [PLACE]);
      const edit = scene.edit();
      edit.replaceMesh(0, quad(1));
      const done = edit.commit();
      for (let k = 0; k < 50 && edit.state !== 'ready' && edit.state !== 'failed' && edit.state !== 'published'; k++) await new Promise((r) => setImmediate(r));
      engine.frame(scene, camera, 32);
      await done;
      assert.deepEqual(placed(scene), before);
      engine.destroy();
    } finally {
      restore();
    }
  });
}
