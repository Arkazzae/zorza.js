// A static drawn from the dynamic set has its baked lightmap's place in its records. Once an edit removes it, the next
// instance to take its slot keeps those records, and must not keep the lightmap. WebGL 2 draws every static of an
// editable scene from that set; WebGPU draws a glass one from it.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { INSTANCE_FLOATS, I_FLAGS, I_LIGHTMAP } from '../../src/render/instance-layout.ts';
import type { SceneEdit } from '../../src/scene/edits.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

beforeEach(holdEditTimer);

const wall = buildMesh({ name: 'wall', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
  indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0], lightmapUvs: [0, 1, 1, 1, 1, 0, 0, 0] });
const content = (glass: boolean): SceneContent => ({
  meshes: [wall], materials: [{ name: 'm', ...(glass ? { glass: { transmission: 1 } } : {}) }],
  lightmaps: { width: 8, height: 8, layersPerAtlas: 1, atlasCount: 2, data: new Uint16Array(8 * 8 * 4 * 2) },
  statics: [{ mesh: 0, position: [0, 0, -5], group: 1, lightmap: { atlas: 1, scale: [0.25, 0.25], offset: [0.5, 0.125] } }],
} as unknown as SceneContent);

async function webgpu() {
  const fake = installFakeWebGpu();
  return { engine: await createEngine(fake.canvas, { tier: 'high' }), restore: () => fake.restore() };
}

async function webgl2() {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  return { engine: await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} }), restore: () => {} };
}

/** The lightmap flags and place in the record of every live instance. */
function records(scene: Scene): { flags: number; place: number[] }[] {
  const set = scene.internal.dynamic, out: { flags: number; place: number[] }[] = [];
  for (let slot = 1; slot < set.count; slot++) {
    if (set.handles[slot] === 0) continue;
    const o = set.firstItem[slot] * INSTANCE_FLOATS;
    out.push({ flags: set.recordsU32[o + I_FLAGS], place: [...set.records.subarray(o + I_LIGHTMAP, o + I_LIGHTMAP + 4)] });
  }
  return out;
}

const none = { flags: 0, place: [1, 1, 0, 0] };
const takers = [
  ['an instance spawned', null],
  ['a static an edit adds without a lightmap', (e: SceneEdit) => e.addStatics([{ mesh: 0, position: [3, 0, -5] }])],
] as const;

for (const [backend, start, glass] of [['webgl2', webgl2, false], ['webgpu', webgpu, true]] as const) {
  for (const [name, add] of takers) {
    test(`${backend}: ${name} on a removed static's slot has no lightmap`, async () => {
      const { engine, restore } = await start();
      try {
        const camera = engine.createCamera(), scene = await engine.createScene(content(glass), { editable: true } as SceneOptions);
        let time = 0;
        const frame = (): void => engine.frame(scene, camera, time += 16);
        const commit = async (fill: (e: SceneEdit) => void): Promise<void> => {
          const edit = scene.edit();
          fill(edit);
          const done = edit.commit();
          for (let k = 0; k < 50 && edit.state !== 'ready' && edit.state !== 'failed' && edit.state !== 'published'; k++) await new Promise((r) => setImmediate(r));
          frame();
          await done;
        };
        frame();
        const [lit] = records(scene), slots = scene.internal.dynamic.count;
        assert.notEqual(lit.flags, 0, 'the static has its lightmap');
        await commit((e) => e.removeStatics(1));
        frame();
        frame();
        if (add === null) scene.add(0, { position: [3, 0, -5] });
        else await commit(add);
        frame();
        assert.equal(scene.internal.dynamic.count, slots, 'the slot is taken again');
        assert.deepEqual(records(scene), [none]);
        engine.destroy();
      } finally {
        restore();
      }
    });
  }
}
