// Scene edits (RFC 22) on WebGPU, materials: an added material takes a slot within the room an editable scene's
// material set has (src/render/edit-webgpu.ts). A fresh build of the same content is the oracle for its blocks and
// entries; no block of another material moves and no bundle is recorded again.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { MATERIAL_FLOATS, REGION_HOOK } from '../../src/render/material-layout.ts';
import { EDITABLE_MATERIALS, type RenderScene } from '../../src/render/renderer.ts';
import type { SceneEdit } from '../../src/scene/edits.ts';
import { countDynamicReferences } from '../../src/scene/edit-references.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { installFakeWebGpu } from './fakes.ts';
import { holdEditTimer } from '../support/edit-timer.ts';

// Each test publishes its edits at frames of its own and looks between the prepare and that frame.
beforeEach(holdEditTimer);

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});
const pixels = (name: string, size: number): TextureDesc => ({ name, usage: 'color', image: { width: size, height: size, data: new Uint8Array(size * size * 4).fill(120) } });
const BASE: MaterialDesc = { name: 'unlit', unlit: true, colorTexture: 0 };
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
    const red: MaterialDesc = { name: 'red', unlit: true, colorTexture: 1, color: [1, 0.2, 0.1], alphaMode: 'mask', alphaCutoff: 0.3 };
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
    scene.add(0, { materials: [1] });
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a material that would change how the others draw, or glass, is refused by name', async () => {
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
    await refused([{ name: 'shiny', specular: { strength: 0.5 } }], /material \d+ \(shiny\) needs parameter regions or shadow groups the scene was built without/);
    await refused([{ name: 'pane', glass: { transmission: 1 } }], /material \d+ \(pane\) is glass/);
    // A coat over glass in a scene without one: refused for its glass, before any coat-over-glass code is needed.
    await refused([{ name: 'coated pane', glass: { transmission: 1 }, clearcoat: { strength: 1 } }], /material \d+ \(coated pane\) is glass/);
    assert.equal(scene.internal.materials.names.filter((n) => n !== '').length, 1);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

/** The scene's dynamic instances' items per material slot. */
function itemsBySlot(gpu: RenderScene): number[] {
  const bySlot = new Uint32Array(gpu.materials.count);
  countDynamicReferences(gpu.dynamic, gpu.dynamic.staticSlot, new Uint32Array(gpu.arena.submeshCount.length), bySlot);
  return [...bySlot];
}

test('webgpu: a released material gives its slot back, so a hundred loads and releases never fill the room', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    // A material that places its texture in the fragment stage: the scene has the parameter region one needs.
    const spin: MaterialDesc = { ...BASE, name: 'spin', animatedUv: ['color'] };
    const scene = await engine.createScene(content([pixels('base', 2)], [BASE, spin]), { editable: true, keepMergedSources: true });
    const gpu = scene.internal, params = gpu.materials.params, made = new Set<unknown>();
    assert.equal(gpu.materials.bindGroups.length, 2);
    let t = 0;
    const publish = async (edit: SceneEdit): Promise<void> => {
      const done = edit.commit();
      await settle();
      engine.frame(scene, camera, t += 16);
      await done;
    };
    for (let k = 0; k < 100; k++) {
      // A level: its texture, its material, a mesh drawn with it and a placement of that mesh, in group 1.
      const load = scene.edit();
      const texture = load.addTextures([pixels(`t${k}`, 2)], { group: 1 });
      const material = load.addMaterials([{ ...spin, name: `m${k}`, colorTexture: texture, color: [k / 100, 0.5, 0.5], alpha: 1 }], { group: 1 });
      const mesh = load.addMeshes([{ ...panel, name: `p${k}`, submeshes: [{ ...panel.submeshes[0], material }] }], { group: 1 });
      load.addStatics([{ mesh, position: [k, 0, 0], group: 1 }]);
      await publish(load);
      assert.equal(material, k + 2, 'content indices are never reused');
      assert.equal(gpu.materialSlot![material], 2, 'the slot the last level gave back');
      assert.equal(gpu.materials.names[2], `m${k}`);
      // Its texture is new, so its group is too, at the index the last level's gave back.
      assert.equal(gpu.materials.bindGroupOf[2], 2);
      made.add(gpu.materials.bindGroups[2]);
      // Its mesh's rows name the slot.
      assert.equal(gpu.arena.geometry.material[gpu.arena.firstGeometry[gpu.meshArena![mesh]]], 2);
      // An instance names it by its content index, past the room from k = 62 on; setMaterial does too.
      const h = scene.add(0, { materials: [material] });
      assert.deepEqual(itemsBySlot(gpu).slice(0, 3), [0, 0, 1]);
      h.material = 1;
      assert.deepEqual(itemsBySlot(gpu).slice(0, 3), [0, 1, 0]);
      h.material = material;
      scene.materials[material].setTextureTransform('color', 0.5, 0, 0, 1, 1);
      engine.frame(scene, camera, t += 16);
      h.remove();
      const release = scene.edit();
      release.releaseGroup(1);
      await publish(release);
      assert.equal(gpu.materialSlot![material], -1);
      assert.throws(() => scene.add(0, { materials: [material] }), new RegExp(`spawn: material ${material} is not in the scene`));
    }
    assert.equal(gpu.materials.params, params, 'the parameter buffer was never made again');
    assert.deepEqual(gpu.edits!.freeMaterialSlots, [2]);
    assert.equal(made.size, 100);
    assert.equal(gpu.materials.bindGroups.length, 3, 'a released level\'s group index is taken again');
    assert.deepEqual(gpu.edits!.freeGroups, [2]);
    assert.equal(gpu.materials.keys!.size, 2);
    assert.equal(gpu.edits!.materials.filter((m) => m !== undefined).length, 2);
    const h = scene.add(0);
    assert.throws(() => { h.material = 50; }, /material: material 50 is not in the scene/);
    assert.throws(() => scene.materials[50].params.x = 1, /material 50 is not in the scene/);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: the room counts live materials, and an edit that fails keeps the slots it would have taken free', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content([pixels('base', 2)], [BASE]), { editable: true });
    const gpu = scene.internal;
    const many = (from: number, n: number): MaterialDesc[] => Array.from({ length: n }, (_, k) => ({ name: `m${from + k}`, unlit: true }));
    const fill = scene.edit();
    const first = fill.addMaterials(many(1, EDITABLE_MATERIALS - 1));
    let done = fill.commit();
    await settle();
    engine.frame(scene, camera, 16);
    await done;
    const removed = scene.materials.m5;
    assert.equal(removed, scene.materials[first + 4]);
    const out = scene.edit();
    out.release({ materials: [first + 4, first + 9] });
    done = out.commit();
    await settle();
    engine.frame(scene, camera, 32);
    await done;
    assert.deepEqual([...gpu.edits!.freeMaterialSlots].sort((a, b) => a - b), [5, 10]);
    assert.throws(() => scene.materials[first + 4], /material 5 is not in the scene/);
    // The added materials share one group, which the rest of them still draw with.
    assert.deepEqual([gpu.materials.bindGroups.length, gpu.edits!.groupUsers[1], gpu.edits!.freeGroups.length], [2, EDITABLE_MATERIALS - 3, 0]);
    // Fails after its materials took their slots: a static the edit does not place yet.
    const failing = scene.edit();
    const two = failing.addMaterials(many(100, 2));
    failing.addStatics([{ mesh: 0, scale: [1, 2, 1], materials: [two] }]);
    await assert.rejects(failing.commit(), /static \d+ has a per-axis scale/);
    failing.abort();
    assert.deepEqual([...gpu.edits!.freeMaterialSlots].sort((a, b) => a - b), [5, 10], 'the failed edit took nothing');
    assert.equal(gpu.materialSlot![two], undefined);
    // Two fit again; a third does not.
    const refill = scene.edit();
    const again = refill.addMaterials([{ name: 'then', unlit: true }, { name: 'toJSON', unlit: true }]);
    done = refill.commit();
    await settle();
    engine.frame(scene, camera, 48);
    await done;
    assert.deepEqual([gpu.materialSlot![again], gpu.materialSlot![again + 1]], [5, 10]);
    assert.equal(scene.materials.then, scene.materials[again]);
    assert.equal(scene.materials.toJSON, scene.materials[again + 1]);
    assert.throws(() => removed.params, /material 5 is not in the scene/);
    assert.equal(gpu.materials.count, EDITABLE_MATERIALS, 'the refill fit');
    const over = scene.edit();
    over.addMaterials(many(300, 1));
    done = over.commit();
    await settle();
    engine.frame(scene, camera, 56);
    await done;
    assert.equal(gpu.materials.count, 2 * EDITABLE_MATERIALS, 'one more grows the set');
    // Every added material released: their group is free, its key gone.
    const all = scene.edit();
    all.release({ materials: gpu.materialSlot!.flatMap((slot, c) => (slot > 0 ? [c] : [])) });
    done = all.commit();
    await settle();
    engine.frame(scene, camera, 64);
    await done;
    assert.deepEqual([gpu.edits!.freeGroups, gpu.edits!.groupUsers.slice(0, 2), gpu.materials.keys!.size], [[1], [1, 0], 1]);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a spawn into a released instance slot does not keep items drawn with a material whose slot another took', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(content([pixels('base', 2)], [BASE]), { editable: true, keepMergedSources: true });
    const gpu = scene.internal;
    let t = 0;
    const publish = async (edit: SceneEdit): Promise<void> => {
      const done = edit.commit();
      await settle();
      engine.frame(scene, camera, t += 16);
      await done;
    };
    /** The sort key and blend flag of the first item of instance `h`. */
    const item = (h: Instance): [number, number] => {
      const it = gpu.dynamic.firstItem[h.slot];
      return [gpu.dynamic.itemKey[it], gpu.dynamic.itemBlend[it]];
    };
    // An opaque material in slot 1, drawn by an instance that goes, and then released.
    const a = scene.edit();
    const opaque = a.addMaterials([{ name: 'opaque', unlit: true, colorTexture: 0 }]);
    await publish(a);
    scene.add(0, { materials: [opaque] }).remove();
    engine.frame(scene, camera, t += 16);
    const r = scene.edit();
    r.release({ materials: [opaque] });
    await publish(r);
    // A blended one takes slot 1; a spawn of the same mesh with it gets the released instance slot back.
    const b = scene.edit();
    const blend = b.addMaterials([{ name: 'glaze', unlit: true, alphaMode: 'blend', color: [1, 1, 1], alpha: 0.5 }]);
    await publish(b);
    assert.equal(gpu.materialSlot![blend], 1);
    const h = scene.add(0, { materials: [blend] });
    // What a fresh scene's spawn of it gives.
    const fresh = await engine.createScene(content([pixels('base', 2)], [BASE, { name: 'glaze', unlit: true, alphaMode: 'blend', color: [1, 1, 1], alpha: 0.5 }]), { keepMergedSources: true });
    const want = fresh.add(0, { materials: [1] });
    const it = fresh.internal.dynamic.firstItem[want.slot];
    assert.deepEqual(item(h), [fresh.internal.dynamic.itemKey[it], fresh.internal.dynamic.itemBlend[it]]);
    fresh.destroy();
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

/** Content for growth: a lit scene with shadows whose statics fill three chunks, one of them blended. */
function grownContent(materials: MaterialDesc[]): SceneContent {
  return {
    meshes: [panel], textures: [pixels('base', 2)], materials,
    statics: [{ mesh: 0 }, { mesh: 0, position: [300, 0, 0], materials: [1] }, { mesh: 0, position: [600, 0, 0], materials: [2] }],
    lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], color: [1, 1, 1], intensity: 2, castShadows: true }],
  };
}
const SPIN: MaterialDesc = { ...BASE, name: 'spin', animatedUv: ['color'] };
const GLAZE: MaterialDesc = { name: 'glaze', unlit: true, alphaMode: 'blend', color: [1, 1, 1], alpha: 0.5 };
const tinted = (n: number): MaterialDesc[] => Array.from({ length: n }, (_, k) => ({ name: `tint${k}`, unlit: true, color: [k / n, 0.5, 1 - k / n] }));
const sizeOf = (b: unknown): number => (b as { size: number }).size;

test('webgpu: an edit past the room grows the set: blocks as a fresh build has them, every chunk recorded again, the old buffer freed', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(grownContent([BASE, SPIN, GLAZE]), { editable: true, keepMergedSources: true });
    const gpu = scene.internal;
    engine.frame(scene, camera, 16);
    const old = gpu.materials.params, bundles = [...gpu.world.opaqueBundles, ...gpu.world.blendBundles, ...gpu.world.shadowBundles];
    assert.ok(gpu.world.blendBundles.some((b) => b !== null) && gpu.world.shadowBundles.some((b) => b !== null));
    // Seventy materials, three live already: past the room of 64, so the set grows to 128. A static of one of them
    // takes a fourth chunk in the same edit.
    const edit = scene.edit();
    const first = edit.addMaterials(tinted(70));
    edit.addStatics([{ mesh: 0, position: [900, 0, 0], materials: [first + 5] }]);
    // A mesh drawn with one past the old room, and a placement of it.
    const mesh = edit.addMeshes([{ ...panel, name: 'late', submeshes: [{ ...panel.submeshes[0], material: first + 69 }] }]);
    edit.addStatics([{ mesh, position: [902, 0, 0] }]);
    const done = edit.commit();
    await settle();
    assert.equal(edit.state, 'ready');
    // A frame's write between the prepare and the publish point: the grown set takes it.
    scene.materials[1].setTextureTransform('color', 0.25, 0.5, 0, 2, 2);
    const moved = blocks(gpu, 1);
    engine.frame(scene, camera, 32);
    const report = await done;
    assert.equal(gpu.materials.count, 128);
    assert.notEqual(gpu.materials.params, old);
    assert.equal((old as unknown as { destroyed: boolean }).destroyed, true, 'the old buffer freed');
    assert.ok(report.uploadBytes >= sizeOf(gpu.materials.params), 'the whole grown buffer counts');
    assert.deepEqual(blocks(gpu, 1), moved);
    // Every chunk's bundles are new: they bind the groups made again on the new buffer.
    for (const b of [...gpu.world.opaqueBundles, ...gpu.world.blendBundles, ...gpu.world.shadowBundles]) if (b !== null) assert.ok(!bundles.includes(b));
    assert.equal(gpu.world.chunkCount, 4);
    assert.equal(gpu.arena.geometry.material[gpu.arena.firstGeometry[gpu.meshArena![mesh]]], gpu.materialSlot![first + 69]);
    // The fresh build of the same materials, given the same placement as a write after the growth: every block the
    // same, at its own stride.
    scene.materials[1].setTextureTransform('color', 0.1, 0.2, 0.3, 1.5, 1.5);
    const fresh = await engine.createScene(grownContent([BASE, SPIN, GLAZE, ...tinted(70)]));
    fresh.materials[1].setTextureTransform('color', 0.1, 0.2, 0.3, 1.5, 1.5);
    for (let i = 0; i < 73; i++) assert.deepEqual(blocks(gpu, i), blocks(fresh.internal, i), `material ${i}`);
    fresh.destroy();
    // Frames draw every chunk and an instance of an added material (the fake checks no destroyed buffer is bound).
    scene.add(0, { materials: [first + 69] });
    lookAt(camera, 450, 40, 60, 450, 0, 0);
    engine.frame(scene, camera, 48);
    engine.frame(scene, camera, 64);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: an edit that would grow the set and fails changes nothing, and frees the buffer it made', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(grownContent([BASE, SPIN, GLAZE]), { editable: true });
    const gpu = scene.internal;
    engine.frame(scene, camera, 16);
    const old = gpu.materials.params, groups = [...gpu.materials.bindGroups], opaque = [...gpu.world.opaqueBundles];
    const buffers = fake.destroyed.buffer ?? 0;
    const edit = scene.edit();
    const first = edit.addMaterials(tinted(70));
    edit.addStatics([{ mesh: 0, scale: [1, 2, 1], materials: [first] }]);
    await assert.rejects(edit.commit(), /static \d+ has a per-axis scale/);
    edit.abort();
    assert.deepEqual([gpu.materials.count, gpu.materials.params, gpu.materials.bindGroups, gpu.world.opaqueBundles], [EDITABLE_MATERIALS, old, groups, opaque]);
    assert.equal((fake.destroyed.buffer ?? 0) - buffers, 1, 'the grown buffer');
    engine.frame(scene, camera, 32);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a set whose build has a hook sampling textures grows, its group made again with them', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const tint: HookDesc = {
      name: 'tint', castShadows: true, textures: ['colour', 'grime'],
      wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * textureSample(colour, hookSampler, s.uv).rgb * textureSample(grime, hookSampler, s.uv).r; return o; }',
    };
    const hooked: SceneContent = {
      ...grownContent([BASE, { name: 'flag', hook: 'tint', hookTextures: { colour: 0, grime: 1 } }, GLAZE]),
      textures: [pixels('base', 2), { ...pixels('grime', 2), usage: 'orm' }],
    };
    const scene = await engine.createScene(hooked, { editable: true, hooks: [tint] });
    const gpu = scene.internal;
    engine.frame(scene, camera, 16);
    const group = gpu.materials.bindGroupOf[1], before = gpu.materials.bindGroups[group];
    const edit = scene.edit();
    edit.addMaterials(tinted(70));
    const done = edit.commit();
    await settle();
    engine.frame(scene, camera, 32);
    await done;
    assert.equal(gpu.materials.count, 128);
    assert.equal(gpu.materials.bindGroupOf[1], group);
    assert.notEqual(gpu.materials.bindGroups[group], before);
    lookAt(camera, 300, 40, 60, 300, 0, 0);
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

/** A surface hook that casts no shadow: its materials' statics go in chunks without shadows (static-world.ts). */
const GHOST: HookDesc = { name: 'ghost', castShadows: false, wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' };
/** A vertex hook that casts and reads a parameter: the shadow views then read the parameters at the set's stride. */
const LIFT: HookDesc = {
  name: 'lift', castShadows: true, maxDisplacement: 1, params: { k: 'f32' },
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.params.k, 0.0), v.normal, v.tangent); }',
};
const painted = buildMesh({
  name: 'painted', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
  colors: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 1, 1],
});
/** A scene with a hooked material that casts no shadow (material 1), placed apart from the ground. */
const ghostly = (materials: MaterialDesc[] = []): SceneContent => ({
  meshes: [panel, { ...panel, name: 'veil', submeshes: [{ ...panel.submeshes[0], material: 1 }] }], textures: [pixels('base', 2)],
  materials: [BASE, { name: 'ghost', unlit: true, hook: 'ghost' }, ...materials],
  statics: [{ mesh: 0 }, { mesh: 1, position: [300, 0, 0] }],
  lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], color: [1, 1, 1], intensity: 2, castShadows: true }],
});
/** The chunk static `i` of the scene's edit state is in, and whether it casts. */
function casts(gpu: RenderScene, i: number): number {
  return gpu.world.chunkCasts[gpu.edits!.statics.chunks.chunkOf[i]];
}

test('webgpu: a material in the slot a released hooked one held draws and casts as its own, its variants compiled', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const scene = await engine.createScene(ghostly(), { editable: true, hooks: [GHOST], keepMergedSources: true });
    const gpu = scene.internal;
    let t = 0;
    const publish = async (stage: (e: SceneEdit) => void): Promise<void> => {
      const edit = scene.edit();
      stage(edit);
      const done = edit.commit();
      await settle();
      engine.frame(scene, camera, t += 16);
      await done;
    };
    engine.frame(scene, camera, t += 16);
    assert.equal(casts(gpu, 1), 0, 'the hook casts no shadow');
    await publish((e) => e.removeStatics(0));
    await publish((e) => e.release({ meshes: [1], materials: [1] }));
    // A mask, double-sided material no live one matches takes slot 1, on a vertex-colour mesh the scene had none of.
    let mesh = -1, first = -1;
    await publish((e) => {
      first = e.addMaterials([{ name: 'leaf', unlit: true, alphaMode: 'mask', doubleSided: true, colorTexture: 0 }]);
      mesh = e.addMeshes([{ ...painted, submeshes: [{ ...painted.submeshes[0], material: first }] }]);
      e.addStatics([{ mesh, position: [600, 0, 0] }]);
    });
    assert.equal(gpu.materialSlot![first], 1);
    const s = gpu.edits!.statics.chunks.statics.length - 1;
    assert.equal(casts(gpu, s), 1, 'its chunk casts');
    lookAt(camera, 600, 20, 30, 600, 0, 0);
    engine.frame(scene, camera, t += 16);
    scene.add(mesh);
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: the edit that grows the set: a static past the old room casts, the shadow views read the new stride', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const lifted = ghostly([{ name: 'lifted', unlit: true, hook: 'lift', hookParams: { k: 0.5 } }]);
    const scene = await engine.createScene({ ...lifted, statics: [...(lifted.statics ?? []), { mesh: 0, position: [0, 0, 300], materials: [2] }] }, { editable: true, hooks: [GHOST, LIFT] });
    const gpu = scene.internal;
    engine.frame(scene, camera, 16);
    assert.equal(gpu.shadows.materialStride, EDITABLE_MATERIALS);
    const edit = scene.edit();
    const first = edit.addMaterials(tinted(70));
    edit.addStatics([{ mesh: 0, position: [600, 0, 0], materials: [first + 69] }]);
    const done = edit.commit();
    await settle();
    engine.frame(scene, camera, 32);
    await done;
    assert.ok(gpu.materialSlot![first + 69] >= EDITABLE_MATERIALS);
    assert.equal(casts(gpu, gpu.edits!.statics.chunks.statics.length - 1), 1);
    // The shadow views read the parameters at the grown stride, and a hook parameter written after lands there.
    assert.equal(gpu.shadows.materialStride, 128);
    scene.materials[2].params.k = 0.75;
    assert.equal(gpu.materials.data[(REGION_HOOK * 128 + 2) * MATERIAL_FLOATS], 0.75);
    engine.frame(scene, camera, 48);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
