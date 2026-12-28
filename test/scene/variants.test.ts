// zorzajs/variants: listing, selecting and resetting material variants of imported models on the fake devices. What
// each part draws is read from the instance records; the expected materials are the fixture's table, written by hand.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAuthoredModel } from '../../src/asset/authored-visibility.ts';
import { loadModel } from '../../src/asset/load-model.ts';
import type { LoadedModel } from '../../src/asset/loaded-model.ts';
import { openPack, type Pack } from '../../src/asset/pack-reader.ts';
import { EngineError } from '../../src/core/assert.ts';
import type { ModelInstance } from '../../src/engine-models.ts';
import { addMany, createEngine, type Scene } from '../../src/index.ts';
import { INSTANCE_FLOATS, I_MATERIAL } from '../../src/render/dynamic-draws.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { createPrefab } from '../../src/scene/prefabs.ts';
import { activeVariant, linkVariants, selectVariant, variantNames, withVariants } from '../../src/scene/variants.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { engineWith } from './engine-with.ts';
import { glbs, mapped, NAMES, packBytes, type Parts } from './variants-fixture.ts';

// The fake devices decode no image: every one is an 8 × 8 bitmap.
(globalThis as Record<string, unknown>).createImageBitmap = async () => ({ width: 8, height: 8, close() {} });

const refuses = (re: RegExp) => (e: unknown): boolean => e instanceof EngineError && re.test(e.message);
const loaded = (pack: Pack, name: string): LoadedModel => ({ name, pack, warnings: [], events: [] });
const models = async (bytes = packBytes()) => {
  const pack = await openPack(bytes);
  return { chair: loaded(pack, 'chair'), lamp: loaded(pack, 'lamp') };
};
const both = async (bytes?: Uint8Array) => {
  const m = await models(bytes);
  return { chair: withVariants(m.chair), lamp: withVariants(m.lamp) };
};
const parts = (o: Instance): Instance[] => (o as unknown as { _modelParts: Instance[] })._modelParts;

/** The materials of each submesh of an instance, by name without the model key, from its records. */
function drawn(scene: Scene, part: Instance): string[] {
  const s = scene as unknown as { internal: any };
  const set = s.internal.dynamic, names: string[] = s.internal.materials.names, out: string[] = [];
  for (let i = 0, item = set.firstItem[part.slot]; i < set.itemCount[part.slot]; i++, item = set.itemNext[item]) {
    out.push(names[set.recordsU32[item * INSTANCE_FLOATS + I_MATERIAL]].replace(/^.*\//, ''));
  }
  return out;
}
const chairDraws = (scene: Scene, o: ModelInstance): string[] => parts(o).flatMap((p) => drawn(scene, p));

// Submeshes of 'chair' in order: seat, legs, cushion.
const DEFAULT = ['wood', 'wood', 'cloth'];
const NIGHT = ['ink', 'wood', 'cloth'];
const GOLD = ['brass', 'brass', 'cloth'];

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`two copies keep their own choice; reset, removal and re-adding give the defaults (${backend})`, async () => {
    const content = await both();
    await engineWith(backend, async (engine, frame) => {
      const scene = await engine.createScene({ models: content }, { maxInstances: 16 });
      const a = scene.add('chair'), b = scene.add('chair', { position: [3, 0, 0] }), lamp = scene.add('lamp');
      assert.deepEqual(variantNames(a), NAMES);
      assert.equal(activeVariant(a), null);
      assert.deepEqual(chairDraws(scene, a), DEFAULT);

      selectVariant(a, 'night');
      selectVariant(b, 'gold');
      frame(scene);
      assert.deepEqual(chairDraws(scene, a), NIGHT);
      assert.deepEqual(chairDraws(scene, b), GOLD);
      assert.deepEqual(chairDraws(scene, lamp), ['wood2'], 'another model is untouched');
      assert.deepEqual([activeVariant(a), activeVariant(b), activeVariant(lamp)], ['night', 'gold', null]);

      // From one variant to another: what the new one does not map returns to its default.
      selectVariant(b, 'night');
      assert.deepEqual(chairDraws(scene, b), NIGHT);
      selectVariant(b, 'oak');
      assert.deepEqual(chairDraws(scene, b), DEFAULT, 'oak maps nothing');
      assert.equal(activeVariant(b), 'oak');
      selectVariant(lamp, 'night');
      assert.deepEqual(chairDraws(scene, lamp), ['glow']);

      selectVariant(b, 'gold');
      selectVariant(a, null);
      frame(scene);
      assert.deepEqual(chairDraws(scene, a), DEFAULT);
      assert.equal(activeVariant(a), null);
      assert.deepEqual(chairDraws(scene, b), GOLD);

      b.remove();
      assert.throws(() => selectVariant(b, 'night'), EngineError);
      assert.throws(() => variantNames(b), EngineError);
      const c = scene.add('chair');
      frame(scene);
      assert.deepEqual([activeVariant(c), ...chairDraws(scene, c)], [null, ...DEFAULT]);

      assert.throws(() => selectVariant(c, 'nigth'), refuses(/no material variant named 'nigth'.*Did you mean night/));
      assert.deepEqual(chairDraws(scene, c), DEFAULT);
    });
  });
}

test('selecting compiles no pipeline and creates no texture or bind group (webgpu)', async () => {
  const content = await both();
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high', fixedDt: 1 / 60 });
  try {
    const scene = await engine.createScene({ models: content }, { maxInstances: 16 });
    const camera = engine.createCamera(), o = scene.add('chair');
    // The first frames start pipelines of the engine's own (bloom, exposure): draw until nothing new is made.
    const count = () => ['pipeline', 'shaderModule', 'texture', 'bindGroup'].map((k) => fake.created[k]).join();
    let t = 0, before = '';
    for (let still = 0; still < 3; still = count() === before ? still + 1 : 0) {
      before = count();
      engine.frame(scene, camera, (t += 16));
      await new Promise((done) => setTimeout(done, 20));
      assert.ok(t < 1000, 'the engine keeps creating objects');
    }
    for (const name of [...NAMES, null]) {
      selectVariant(o, name);
      engine.frame(scene, camera, (t += 16));
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.equal(count(), before);
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('withVariants loads the variant materials and textures; without it they are not loaded', async () => {
  const plain = (await models()).chair, wrapped = withVariants(plain);
  const a = await plain.pack.content([plain.name]), b = await wrapped.pack.content([wrapped.name]);
  assert.deepEqual(a.materials.map((m) => m.name).sort(), ['cloth', 'wood']);
  assert.deepEqual(a.textures.map((t) => t.name), ['wood']);
  // The defaults keep their places, the variant materials follow them.
  assert.deepEqual(b.materials.slice(0, 2).map((m) => m.name), a.materials.map((m) => m.name));
  assert.deepEqual(b.materials.map((m) => m.name).sort(), ['brass', 'cloth', 'ink', 'wood']);
  assert.deepEqual(b.textures.map((t) => t.name).sort(), ['ink', 'wood']);
  assert.deepEqual(b.meshes, a.meshes.map((m, i) => ({ ...m, submeshes: b.meshes[i].submeshes })));
  assert.deepEqual(b.meshes.map((m) => m.submeshes.length), a.meshes.map((m) => m.submeshes.length));
  assert.equal(withVariants(wrapped), wrapped);
});

test('a model of loadModel, whose pack streams in, takes variants', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(packBytes())));
  const chair = withVariants(await loadModel('chair.zpk', { name: 'chair' }));
  await engineWith('webgl2', async (engine) => {
    const scene = await engine.createScene({ models: { chair } });
    const o = scene.add('chair');
    selectVariant(o, 'gold');
    assert.deepEqual(chairDraws(scene, o), GOLD);
  });
});

test('a model loaded without the option lists its variants, and selecting says what is missing', async () => {
  const content = await models();
  await engineWith('webgpu', async (engine) => {
    const scene = await engine.createScene({ models: content });
    const o = scene.add('chair');
    assert.deepEqual(variantNames(o), NAMES);
    selectVariant(o, null);
    assert.throws(() => selectVariant(o, 'night'), refuses(/'chair' was loaded without its variant materials.*withVariants/));
    assert.throws(() => selectVariant(o, 'dusk'), refuses(/no material variant named 'dusk'/));
    assert.deepEqual(chairDraws(scene, o), DEFAULT);
  });
});

test('a model without variants lists none, refuses a name and is not wrapped', async () => {
  const bytes = buildPack([{ file: 'lamp.glb', bytes: glbs(({ g, lamp }) => {
    delete g.json.extensions;
    delete g.json.extensionsUsed;
    for (const p of (lamp ?? { primitives: [] }).primitives) delete p.extensions;
  }).lamp }], { codecs: nodeCodecs }).bytes;
  const lamp = loaded(await openPack(bytes), 'lamp');
  assert.equal(withVariants(lamp), lamp);
  await engineWith('webgl2', async (engine) => {
    const scene = await engine.createScene({ models: { lamp } });
    const o = scene.add('lamp');
    assert.deepEqual(variantNames(o), []);
    selectVariant(o, null);
    assert.throws(() => selectVariant(o, 'night'), refuses(/'lamp' has no material variants/));
    assert.throws(() => variantNames(scene.add('lamp').constructor as never), EngineError);
  });
});

test('a linked hierarchy of a model without variants lists none, and resetting it does nothing', async () => {
  const bytes = buildPack([{ file: 'lamp.glb', authored: true, bytes: glbs(({ g, lamp }) => {
    delete g.json.extensions;
    delete g.json.extensionsUsed;
    for (const p of (lamp ?? { primitives: [] }).primitives) delete p.extensions;
  }).lamp }], { codecs: nodeCodecs }).bytes;
  const lamp = withVariants(loaded(await openPack(bytes), 'lamp'));
  const content = await lamp.pack.content(['lamp']);
  await engineWith('webgl2', async (engine) => {
    const scene = await engine.createScene({ meshes: content.meshes, materials: content.materials, textures: content.textures });
    const h = linkVariants(addAuthoredModel(scene, content, 'lamp'), content, 'lamp');
    assert.deepEqual(variantNames(h), []);
    assert.equal(activeVariant(h), null);
    selectVariant(h, null);
    assert.throws(() => selectVariant(h, 'night'), refuses(/'lamp' has no material variants/));
  });
});

test('copies of a shared mesh all change, addMany draws the defaults, and a prefab copy keeps the choice', async () => {
  const bytes = packBytes(({ g, chair }) => {
    if (chair) g.json.scenes[0].nodes.push(g.node({ name: 'second', mesh: 0, translation: [2, 0, 0] }));
  }, { sharedGeometry: true });
  const content = await both(bytes);
  await engineWith('webgpu', async (engine, frame) => {
    const scene = await engine.createScene({ models: content }, { maxInstances: 32, groups: true });
    const o = scene.add('chair'), other = scene.add('chair', { position: [0, 0, 4] });
    assert.equal(parts(o).length, 3, 'a hidden handle and one part per copy');
    selectVariant(o, 'gold');
    assert.deepEqual(chairDraws(scene, o), [...GOLD, ...GOLD, ...GOLD]);
    assert.deepEqual(chairDraws(scene, other), [...DEFAULT, ...DEFAULT, ...DEFAULT]);

    const room = scene.createGroup();
    room.add(o, { name: 'chair' });
    const copy = createPrefab(room).spawn({ position: [8, 0, 0] });
    const made = copy.find('chair')!.object as ModelInstance;
    assert.equal(activeVariant(made), 'gold');
    assert.deepEqual(chairDraws(scene, made), [...GOLD, ...GOLD, ...GOLD]);
    selectVariant(made, null);
    assert.equal(activeVariant(o), 'gold');
    frame(scene);
    copy.remove();
  });
  const single = await both();
  await engineWith('webgl2', async (engine, frame) => {
    const scene = await engine.createScene({ models: single }, { maxInstances: 32 });
    addMany(scene, 'chair', 4);
    frame(scene);
    selectVariant(scene.add('chair'), 'night');
    frame(scene);
  });
});

test('picking still names the object after a variant', async () => {
  const m = await models();
  const content = { chair: withVariants({ ...m.chair, pick: true }) };
  await engineWith('webgpu', async (engine, frame) => {
    const scene = await engine.createScene({ models: content });
    const o = scene.add('chair');
    selectVariant(o, 'night');
    frame(scene);
    const hit = createMeshHit();
    assert.ok(scene.pick(new Float32Array([0, 0, 10, 0, 0, -1]), hit));
    assert.ok(hit.object === o, 'the hit names the object');
  });
});

test('an authored hierarchy changes as one, and another placement of it does not', async () => {
  const pack = await openPack(packBytes(undefined, { authored: true }));
  const chair = withVariants(loaded(pack, 'chair'));
  const content = await chair.pack.content([chair.name]);
  await engineWith('webgpu', async (engine, frame) => {
    const scene = await engine.createScene({ meshes: content.meshes, materials: content.materials, textures: content.textures }, { maxInstances: 16 });
    const a = linkVariants(addAuthoredModel(scene, content, 'chair'), content, 'chair');
    const b = linkVariants(addAuthoredModel(scene, content, 'chair'), content, 'chair');
    const draws = (h: typeof a) => h.instances(pack.toc.models[0].authored!.nodes[0].source).flatMap((p) => drawn(scene, p));
    assert.deepEqual(variantNames(a), NAMES);
    selectVariant(a, 'gold');
    frame(scene);
    assert.deepEqual(draws(a), GOLD);
    assert.deepEqual(draws(b), DEFAULT);
    assert.equal(activeVariant(a), 'gold');
    selectVariant(a, null);
    assert.deepEqual(draws(a), DEFAULT);
    a.remove();
    assert.throws(() => selectVariant(a, 'gold'), /was removed/);

    const unlinked = addAuthoredModel(scene, content, 'chair');
    assert.throws(() => selectVariant(unlinked, 'gold'), refuses(/linkVariants/));
    assert.throws(() => linkVariants(unlinked, content, 'sofa'), refuses(/'sofa' is missing/));
  });
});

const forged = async (edit: (toc: any) => void): Promise<LoadedModel> => {
  const pack = await openPack(packBytes());
  edit(pack.toc);
  return loaded(pack, 'chair');
};

test('what a material swap cannot draw is refused by withVariants, naming the variant and materials', async () => {
  const chairWith = async (edit: (p: Parts) => void) => (await models(packBytes((p) => { if (p.chair) edit(p); }))).chair;
  // A rotation cannot be a per-instance scale and offset: it is written into the vertices of one material's parts.
  const rotated = await chairWith(({ g }) => {
    g.json.materials[2].pbrMetallicRoughness.baseColorTexture.extensions = { KHR_texture_transform: { rotation: 1 } };
    g.json.extensionsUsed.push('KHR_texture_transform');
  });
  assert.throws(() => withVariants(rotated), refuses(/model 'chair': variant 'night' gives mesh 'chair' material 'ink' in place of 'wood', whose texture transform or UV set/));
  const second = await chairWith(({ g, chair }) => {
    g.json.materials[2].emissiveTexture = { index: 0, texCoord: 1 };
    for (const p of chair.primitives) p.attributes.TEXCOORD_1 = p.attributes.TEXCOORD_0;
  });
  assert.throws(() => withVariants(second), refuses(/variant 'night'.*'ink'.*second UV set/));
  const twins = await chairWith(({ g }) => { g.json.extensions.KHR_materials_variants.variants[2].name = 'night'; });
  assert.throws(() => withVariants(twins), refuses(/two variants named 'night'/));
});

test('a pack whose meshes were not built for switching is refused where it would draw wrong', async () => {
  // As 0.8.2 wrote them: parts of one default in one submesh whatever their mappings.
  const merged = await forged((toc) => {
    const mesh = toc.meshes[toc.models[0].meshes[0]];
    mesh.parts[1].submesh = 0;
  });
  assert.throws(() => withVariants(merged), refuses(/mesh 'chair' together.*repack/));
  const normal = await forged((toc) => {
    delete toc.models[0].materialVariants.prepared;
    const brass = toc.materials.find((m: any) => m.name === 'brass' && m.model === 0);
    brass.normalTexture = toc.materials.find((m: any) => m.name === 'wood').baseColorTexture;
  });
  assert.throws(() => withVariants(normal), refuses(/normal map the pack did not prepare.*repack/));
});

test('the packer splits mirrored seams for a variant normal map and draws parts with other mappings apart', async () => {
  // A fan of two triangles whose UVs mirror across their shared edge: that edge needs two tangent bases.
  const quad = (normalMapped: boolean) => (p: Parts) => {
    if (!p.lamp) return;
    const { g, lamp } = p;
    const POSITION = g.accessor([-1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0], 'VEC3', { minMax: true });
    lamp.primitives[0].attributes = { POSITION, NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'), TEXCOORD_0: g.accessor([1, 0, 0, 0, 0, 1, 1, 0], 'VEC2') };
    lamp.primitives[0].indices = g.accessor([0, 1, 2, 1, 3, 2], 'SCALAR', { componentType: 5123 });
    if (normalMapped) g.json.materials[1].normalTexture = { index: 0 };
  };
  const vertices = async (normalMapped: boolean) => {
    const { toc } = await openPack(packBytes(quad(normalMapped)));
    assert.equal(toc.models[1].materialVariants!.prepared, true);
    return toc.meshes[toc.models[1].meshes[0]].vertexCount;
  };
  assert.equal(await vertices(false), 4);
  assert.equal(await vertices(true), 6);

  const { toc } = await openPack(packBytes());
  const mesh = toc.meshes[toc.models[0].meshes[0]];
  assert.deepEqual(mesh.submeshes.map((s) => toc.materials[s.material].name), ['wood', 'wood', 'cloth']);
  // Equal mappings share a submesh, and one that maps to the default itself is none.
  const same = await openPack(packBytes(({ chair }) => {
    if (chair) chair.primitives[1].extensions.KHR_materials_variants.mappings = [mapped(0, 0), mapped(3, 2), mapped(2, 1)];
  }));
  assert.equal(same.toc.meshes[same.toc.models[0].meshes[0]].submeshes.length, 2);
});
