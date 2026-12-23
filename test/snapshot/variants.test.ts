// A material variant chosen with zorzajs/variants survives saveScene and restoreScene with no adapter of the game's.
// Two doors with different finishes, one reset after the restore, and choices the restored model does not have.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAuthoredModel } from '../../src/asset/authored-visibility.ts';
import type { LoadedModel } from '../../src/asset/loaded-model.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import type { Scene } from '../../src/index.ts';
import { INSTANCE_FLOATS, I_MATERIAL } from '../../src/render/dynamic-draws.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { activeVariant, linkVariants, selectVariant, withVariants } from '../../src/scene/variants.ts';
import { addSubtree, restoreScene, saveScene, snapshotToJson } from '../../src/snapshot/index.ts';
import { packBytes, type Parts } from '../scene/variants-fixture.ts';
import { rig } from './world.ts';

// The fake devices decode no image: every one is an 8 × 8 bitmap.
(globalThis as Record<string, unknown>).createImageBitmap = async () => ({ width: 8, height: 8, close() {} });

/** 'chair' is the door: seat, legs and cushion. night: seat 'ink'; gold: seat and legs 'brass'. */
const DEFAULT = ['wood', 'wood', 'cloth'], NIGHT = ['ink', 'wood', 'cloth'], GOLD = ['brass', 'brass', 'cloth'];

async function door(wrap = true, edit?: (p: Parts) => void, authored = false): Promise<LoadedModel> {
  const model: LoadedModel = { name: 'chair', pack: await openPack(packBytes(edit, { authored })), warnings: [], events: [] };
  return wrap ? withVariants(model) : model;
}

/** The materials of an object's submeshes, by name without the model key, from the instance records. */
function drawn(scene: Scene, o: Instance): string[] {
  const { dynamic: set, materials } = (scene as unknown as { internal: any }).internal, out: string[] = [];
  for (const part of (o as unknown as { _modelParts?: Instance[] })._modelParts ?? [o]) {
    for (let i = 0, item = set.firstItem[part.slot]; i < set.itemCount[part.slot]; i++, item = set.itemNext[item]) {
      out.push((materials.names[set.recordsU32[item * INSTANCE_FLOATS + I_MATERIAL]] as string).replace(/^.*\//, ''));
    }
  }
  return out;
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`two doors keep their finishes through a restore, and one is reset alone (${backend})`, async (t) => {
    const b = await rig(backend);
    t.after(b.close);
    const model = await door();
    const scene = await b.engine.createScene({ models: { door: model } }, { maxInstances: 8 });
    const east = scene.add('door'), west = scene.add('door', { position: [4, 0, 0] }), plain = scene.add('door', { position: [8, 0, 0] });
    selectVariant(east, 'night');
    selectVariant(west, 'gold');
    const json = snapshotToJson(saveScene(scene));
    assert.deepEqual(JSON.parse(json).nodes.map((n: any) => n.variant ?? null), ['night', 'gold', null]);

    const resolve = () => ({ content: { models: { door: model } }, options: { maxInstances: 8 } });
    const r = await restoreScene(b.engine, json, { resolve });
    assert.deepEqual(r.missing, []);
    const [e, w, p] = [...r.instances.values()];
    assert.deepEqual([e, w, p].map((o) => activeVariant(o as never)), ['night', 'gold', null]);
    assert.deepEqual([drawn(r.scene, e), drawn(r.scene, w), drawn(r.scene, p)], [NIGHT, GOLD, DEFAULT]);
    selectVariant(w as never, null);
    assert.deepEqual([drawn(r.scene, e), drawn(r.scene, w)], [NIGHT, DEFAULT]);
    assert.equal(activeVariant(e as never), 'night');
    void [east, plain];
  });
}

test('a choice the restored model does not have is reported and the authored default is used', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene({ models: { door: await door() } }, { maxInstances: 8 });
  const east = scene.add('door'), west = scene.add('door');
  selectVariant(east, 'night');
  selectVariant(west, 'gold');
  const saved = saveScene(scene);
  const restore = async (model: LoadedModel) => {
    const r = await restoreScene(b.engine, saved, { resolve: () => ({ content: { models: { door: model } }, options: { maxInstances: 8 } }) });
    const [e, w] = [...r.instances.values()];
    return { missing: r.missing, drawn: [drawn(r.scene, e), drawn(r.scene, w)] };
  };
  // The file renamed 'gold'.
  const renamed = await door(true, ({ g }) => { g.json.extensions.KHR_materials_variants.variants[2].name = 'silver'; });
  assert.deepEqual(await restore(renamed), { missing: [{ id: saved.nodes[1].id, variant: 'gold' }], drawn: [NIGHT, DEFAULT] });
  // Loaded without withVariants: the variant materials are not in the scene, and their saved values are skipped.
  assert.ok(saved.materials.some((m) => m.variantOnly));
  assert.deepEqual(await restore(await door(false)), {
    missing: [{ id: saved.nodes[0].id, variant: 'night' }, { id: saved.nodes[1].id, variant: 'gold' }], drawn: [DEFAULT, DEFAULT],
  });
  // A material no variant owns is still refused by name.
  const wrong = structuredClone(saved) as any;
  wrong.materials.find((m: any) => !m.variantOnly).material = 'door/nothing';
  await assert.rejects(restoreScene(b.engine, wrong, { resolve: () => ({ content: { models: { door: renamed } } }) }), /no material named 'door\/nothing'/);
});

test('a subtree with a chosen door is added to a running scene with its finish', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  const scene = await b.engine.createScene({ models: { door: await door() } }, { maxInstances: 8, groups: true });
  const room = scene.createGroup({ name: 'room' }), one = scene.add('door');
  room.add(one);
  selectVariant(one, 'gold');
  const added = addSubtree(b.engine, scene, saveScene(scene, { root: room }));
  assert.deepEqual(added.missing, []);
  const [copy] = [...added.instances.values()];
  assert.ok(copy !== one);
  assert.deepEqual([activeVariant(copy as never), drawn(scene, copy)], ['gold', GOLD]);
});

test('authored placements keep their finishes through a restore, linked for the game', async (t) => {
  const b = await rig('webgpu');
  t.after(b.close);
  const model = await door(true, undefined, true);
  const content = await model.pack.content([model.name]);
  const held = { meshes: content.meshes, materials: content.materials, textures: content.textures };
  const scene = await b.engine.createScene(held, { maxInstances: 8 });
  const place = () => linkVariants(addAuthoredModel(scene, content, 'chair'), content, 'chair');
  const east = place(), west = place();
  selectVariant(east, 'night');
  selectVariant(west, 'gold');
  const saved = saveScene(scene, { placements: { east, west } });

  const r = await restoreScene(b.engine, saved, { resolve: () => ({ content: held, pack: content, options: { maxInstances: 8 } }) });
  assert.deepEqual(r.missing, []);
  const draws = (id: string) => {
    const h = r.placements[id];
    return h.sources().flatMap((s) => h.instances(s).flatMap((o) => drawn(r.scene, o)));
  };
  assert.deepEqual([activeVariant(r.placements.east), activeVariant(r.placements.west)], ['night', 'gold']);
  assert.deepEqual([draws('east'), draws('west')], [NIGHT, GOLD]);
  selectVariant(r.placements.west, null);
  assert.deepEqual([draws('east'), draws('west'), activeVariant(r.placements.west)], [NIGHT, DEFAULT, null]);

  // The same content without the variant materials: each part that had a choice is reported.
  const bare = await door(false, undefined, true);
  const plain = await bare.pack.content([bare.name]);
  const again = await restoreScene(b.engine, saved, {
    resolve: () => ({ content: { meshes: plain.meshes, materials: plain.materials, textures: plain.textures }, pack: plain, options: { maxInstances: 8 } }),
  });
  assert.deepEqual(again.missing.map((m) => m.variant).sort(), ['gold', 'night']);
  const h = again.placements.east;
  assert.deepEqual(h.sources().flatMap((s) => h.instances(s).flatMap((o) => drawn(again.scene, o))), DEFAULT);
});
