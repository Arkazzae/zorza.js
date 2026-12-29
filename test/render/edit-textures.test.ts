// Scene edits (RFC 22) on WebGPU, first slice: textures added and released (src/render/edit-webgpu.ts), through the
// engine on the fake WebGPU of fakes.ts. Also the engine's side of the publish path, which no test reached while both
// backends refused every edit: an edit publishes on the frame after its prepare and not before; destroying the scene
// discards a prepared edit; the report counts the bytes the prepare uploaded. A fresh build of the edited content is
// the oracle for the resident bytes.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { blockLevelBytes } from '../../src/gpu/block-formats.ts';
import type { SceneCore } from '../../src/render/backend.ts';
import type { TextureDesc } from '../../src/scene-contract/content-types.ts';
import { checkApplied } from '../../src/render/edit-apply.ts';
import { WEBGPU_EDIT_FIELDS } from '../../src/render/edit-webgpu.ts';
import type { EditPlan } from '../../src/scene-contract/edit-plan.ts';

/** A plan with nothing in it. */
const emptyPlan = (): EditPlan => ({
  cancellation: new AbortController(), revision: 1, budgetMs: 4, nextFrame: () => {}, noLoop: false, addMeshes: { first: 0, descs: [] }, replaceMeshes: [], updateMeshes: [], addTextures: { first: 0, descs: [] },
  replaceTextures: [], addMaterials: { first: 0, descs: [] }, writeTextures: [], addStatics: { first: 0, descs: [] }, removeStatics: [],
  release: { meshes: [], textures: [], materials: [] },
});
import type { RenderScene } from '../../src/render/renderer.ts';
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';
import { holdEditTimer } from '../support/edit-timer.ts';

// Each test publishes its edits at frames of its own and looks between the prepare and that frame.
beforeEach(holdEditTimer);

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});

const pixels = (name: string, size: number, usage: TextureDesc['usage'] = 'color'): TextureDesc =>
  ({ name, usage, image: { width: size, height: size, data: new Uint8Array(size * size * 4).fill(90) } });

function content(textures: TextureDesc[] = [pixels('base', 2)]): SceneContent {
  return { meshes: [panel], textures, materials: [{ name: 'unlit', unlit: true, colorTexture: 0 }], statics: [{ mesh: 0 }] };
}

/** A BC7 sRGB texture of 8 × 8 texels and its four levels (8, 4, 2, 1), of zeroed blocks. */
function bc7(name: string): TextureDesc {
  const levels = [8, 4, 2, 1].map((s) => new Uint8Array(blockLevelBytes('bc7-rgba-unorm-srgb', s, s)));
  return { name, usage: 'color', compressed: { format: 'bc7-rgba-unorm-srgb', width: 8, height: 8, levels } };
}

/** Lets promises and the macrotasks a texture upload awaits run. */
async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

/** Textures alive on the fake device. */
const alive = (fake: FakeWebGpu): number => (fake.created.texture ?? 0) - (fake.destroyed.texture ?? 0);

async function rig(features: string[] = []): Promise<{ fake: FakeWebGpu; engine: Engine; scene: Scene; gpu: RenderScene; engineTextures: number }> {
  const fake = installFakeWebGpu({ features });
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  const engineTextures = alive(fake);
  const scene = await engine.createScene(content(), { editable: true });
  return { fake, engine, scene, gpu: scene.internal, engineTextures };
}

test('webgpu: an added texture publishes on the frame after its prepare, not before, and the report counts its upload', async () => {
  const { fake, engine, scene, gpu } = await rig();
  try {
    const camera = engine.createCamera();
    const textures = fake.created.texture ?? 0;
    const edit = scene.edit();
    assert.equal(edit.addTextures([pixels('added', 4)]), 1);
    const done = edit.commit();
    await settle();
    // Prepared: uploaded in a child scope of the scene's, and not yet at its index.
    assert.equal(edit.state, 'ready');
    assert.equal((fake.created.texture ?? 0) - textures, 1);
    assert.equal(gpu.textures[1], undefined);
    engine.frame(scene, camera, 16);
    assert.equal(edit.state, 'published');
    const report = await done;
    // The base level of 4 × 4 RGBA8; the GPU generated the mips.
    assert.equal(report.uploadBytes, 4 * 4 * 4);
    assert.equal((gpu.textures as (GPUTexture | undefined)[])[1]?.width, 4);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: textures added and released leave the bytes a fresh build of the same content holds', async () => {
  const { fake, engine, scene, gpu } = await rig(['texture-compression-bc']);
  try {
    const camera = engine.createCamera();
    const mem = (gpu as unknown as SceneCore).mem;
    const built = mem.textureBytes;
    const edit = scene.edit();
    edit.addTextures([pixels('detail', 16), bc7('blocks'), pixels('normals', 8, 'normal')]);
    const done = edit.commit();
    await settle();
    engine.frame(scene, camera, 16);
    const report = await done;
    // A variant's every level; an image's base level (a normal map's R and G only).
    assert.equal(report.uploadBytes, 16 * 16 * 4 + (64 + 16 + 16 + 16) + 8 * 8 * 2);
    const fresh = await engine.createScene(content([pixels('base', 2), pixels('detail', 16), bc7('blocks'), pixels('normals', 8, 'normal')]));
    assert.equal(mem.textureBytes, (fresh.internal as unknown as SceneCore).mem.textureBytes);
    fresh.destroy();
    // Released: destroyed at the publish point, its index left empty, its bytes gone.
    const destroyed = fake.destroyed.texture ?? 0;
    const free = scene.edit();
    free.release({ textures: [1, 3] });
    const freed = free.commit();
    await settle();
    assert.equal(fake.destroyed.texture ?? 0, destroyed, 'nothing is freed before the publish point');
    engine.frame(scene, camera, 32);
    await freed;
    assert.equal((fake.destroyed.texture ?? 0) - destroyed, 2);
    assert.deepEqual([gpu.textures[1], gpu.textures[3]], [undefined, undefined]);
    const kept = await engine.createScene(content([pixels('base', 2), bc7('blocks')]));
    assert.equal(mem.textureBytes, (kept.internal as unknown as SceneCore).mem.textureBytes);
    kept.destroy();
    assert.ok(mem.textureBytes < built + 16 * 16 * 4);
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: destroying the scene with a prepared edit discards what it made', async () => {
  const { fake, engine, scene, engineTextures } = await rig();
  try {
    const edit = scene.edit();
    edit.addTextures([pixels('added', 4)]);
    const done = edit.commit();
    await settle();
    assert.equal(edit.state, 'ready');
    scene.destroy();
    await assert.rejects(done, /destroyed/);
    // The prepared texture went with the discard, and the scene's own with the scene: the engine's alone are left.
    assert.equal(alive(fake), engineTextures);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: the backend applies every field of RFC 22\'s plans; a backend that does not refuses one by name', () => {
  const fields = ['addTextures', 'replaceTextures', 'release.textures', 'writeTextures', 'addMaterials', 'release.materials', 'addMeshes',
    'replaceMeshes', 'release.meshes', 'updateMeshes', 'addStatics', 'removeStatics'];
  assert.deepEqual([...WEBGPU_EDIT_FIELDS].sort(), fields.sort());
  assert.throws(() => checkApplied({ ...emptyPlan(), replaceMeshes: [{ index: 0, desc: panel }] }, ['addTextures'], 'Test'), /scene edit: Test does not apply replaceMeshes yet/);
});

test('webgpu: a replaced texture is a new one at its index: the groups that bind it made again, every chunk recorded again', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene({
      ...content([pixels('base', 2)]), statics: [{ mesh: 0 }, { mesh: 0, position: [300, 0, 0] }],
      lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], color: [1, 1, 1], intensity: 2, castShadows: true }],
    }, { editable: true, keepMergedSources: true });
    const gpu = scene.internal;
    scene.add(0);
    engine.frame(scene, camera, 16);
    const old = gpu.textures[0], params = gpu.materials.params, g = gpu.materials.bindGroupOf[0], group = gpu.materials.bindGroups[g];
    const bundles = [...gpu.world.opaqueBundles, ...gpu.world.shadowBundles].filter((b) => b !== null);
    const destroyed = fake.destroyed.texture ?? 0;
    const edit = scene.edit();
    edit.replaceTexture(0, { ...pixels('repainted', 8), editable: true } as unknown as TextureDesc);
    // A rectangle written after the replacement goes into the new texture, in the prepare.
    edit.writeTextureRegion(0, { x: 4, y: 4, width: 4, height: 4 }, new Uint8Array(64).fill(200));
    const done = edit.commit();
    await settle();
    assert.equal(gpu.textures[0], old, 'the old texture until the publish point');
    engine.frame(scene, camera, 32);
    const report = await done;
    assert.notEqual(gpu.textures[0], old);
    assert.deepEqual([gpu.textures[0].width, gpu.textures[0].height], [8, 8]);
    assert.equal((fake.destroyed.texture ?? 0) - destroyed, 1, 'the old texture freed');
    assert.equal(gpu.materials.params, params, 'the parameter buffer stays');
    assert.equal(gpu.materials.bindGroupOf[0], g, 'the same group index');
    assert.notEqual(gpu.materials.bindGroups[g], group, 'made again with the new texture');
    for (const b of [...gpu.world.opaqueBundles, ...gpu.world.shadowBundles]) if (b !== null) assert.ok(!bundles.includes(b), 'recorded again');
    // Its base level and the rectangle: no parameter block.
    assert.equal(report.uploadBytes, 8 * 8 * 4 + 64);
    // Frames bind only the new texture (the fake refuses a destroyed one in a submission).
    engine.frame(scene, camera, 48);
    engine.frame(scene, camera, 64);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
