// Scene edits (RFC 22) on WebGPU, materials: an added material takes a slot within the room an editable scene's
// material set has (src/render/edit-webgpu.ts). A fresh build of the same content is the oracle for its blocks and
// entries; no block of another material moves and no bundle is recorded again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, TextureDesc } from '../../src/render/content-types.ts';
import { MATERIAL_FLOATS } from '../../src/render/material-layout.ts';
import { EDITABLE_MATERIALS, type RenderScene } from '../../src/render/renderer.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});
const pixels = (name: string, size: number): TextureDesc => ({ name, usage: 'baseColor', image: { width: size, height: size, data: new Uint8Array(size * size * 4).fill(120) } });
const BASE: MaterialDesc = { name: 'unlit', unlit: true, baseColorTexture: 0 };
const content = (textures: TextureDesc[], materials: MaterialDesc[]): SceneContent => ({ meshes: [panel], textures, materials, statics: [{ mesh: 0 }] });

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

/** Material i's blocks in every parameter region of a set of `count` slots. */
function blocks(gpu: RenderScene, i: number): number[][] {
  const m = gpu.materials, regions = m.data.length / (MATERIAL_FLOATS * m.count);
  return Array.from({ length: regions }, (_, k) => [...m.data.subarray((k * m.count + i) * MATERIAL_FLOATS, (k * m.count + i + 1) * MATERIAL_FLOATS)]);
}

test('webgpu: an added material takes its slot in the room, as a fresh build would make it, and moves nothing else', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content([pixels('base', 2)], [BASE]), { editable: true, keepMergedSources: true });
    const gpu = scene.internal;
    assert.equal(gpu.materials.count, EDITABLE_MATERIALS);
    engine.frame(scene, camera, 16);
    const bundles = fake.created.bundle ?? 0, before = blocks(gpu, 0);
    // A texture and the material that uses it, in one edit, as streaming stages a level.
    const red: MaterialDesc = { name: 'red', unlit: true, baseColorTexture: 1, baseColorFactor: [1, 0.2, 0.1, 1], alphaMode: 'mask', alphaCutoff: 0.3 };
    const edit = scene.edit();
    edit.addTextures([pixels('added', 4)]);
    assert.equal(edit.addMaterials([red]), 1);
    const done = edit.commit();
    await settle();
    assert.equal(edit.state, 'ready');
    assert.equal(gpu.materials.names[1], '', 'not in the set before the publish point');
    engine.frame(scene, camera, 32);
    const report = await done;
    assert.equal((fake.created.bundle ?? 0) - bundles, 0, 'no bundle recorded again');
    // The fresh build of the same content: its material 1, at its own stride.
    const fresh = await engine.createScene(content([pixels('base', 2), pixels('added', 4)], [BASE, red]));
    const want = fresh.internal;
    assert.deepEqual(blocks(gpu, 1), blocks(want, 1));
    assert.deepEqual(blocks(gpu, 0), before, 'material 0 kept its blocks');
    assert.deepEqual([gpu.materials.featuresOf[1], gpu.materials.alphaOf[1], gpu.materials.names[1]], [want.materials.featuresOf[1], want.materials.alphaOf[1], 'red']);
    assert.notEqual(gpu.materials.bindGroupOf[1], gpu.materials.bindGroupOf[0], 'another texture: a group of its own');
    fresh.destroy();
    // The base level of the texture and the material's blocks.
    assert.equal(report.uploadBytes, 4 * 4 * 4 + blocks(gpu, 1).length * MATERIAL_FLOATS * 4);
    // An instance drawn with it.
    scene.spawn(0, { materials: [1] });
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a material that would change how the others draw, glass, or past the room is refused by name', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene(content([pixels('base', 2)], [BASE]), { editable: true });
    const refused = async (materials: MaterialDesc[], message: RegExp): Promise<void> => {
      const edit = scene.edit();
      edit.addMaterials(materials);
      await assert.rejects(edit.commit(), message);
      edit.abort();
    };
    await refused([{ name: 'shiny', specular: { factor: 0.5 } }], /material \d+ \(shiny\) needs parameter regions or shadow groups the scene was built without/);
    await refused([{ name: 'pane', glass: { transmissionFactor: 1 } }], /material \d+ \(pane\) is glass/);
    await refused(Array.from({ length: EDITABLE_MATERIALS }, (_, k) => ({ name: `m${k}` })), /the scene's materials are full \(64\); growing their table is not applied yet/);
    assert.equal(scene.internal.materials.names.filter((n) => n !== '').length, 1);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
