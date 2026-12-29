// Scene edits (RFC 22) on the CPU: the ledger's references and ownership, staging, and the engine's serial queue with a
// fake backend whose prepares the tests settle by hand.

import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { MaterialDesc, MeshDesc, SceneContent, TextureDesc } from '../../src/scene-contract/content-types.ts';
import {
  addMeshes, addStatics, cloneLedger, countReferences, ledgerFromContent, release, releaseGroup, replaceMesh, SCENE_OWNER,
  type EditLedger,
} from '../../src/scene/edit-ledger.ts';
import { mapMaterialTextures } from '../../src/scene/material-slots.ts';
import type { EditPlan, EditStaticDesc, EditTextureDesc } from '../../src/scene-contract/edit-plan.ts';
import { countDynamicReferences } from '../../src/scene/edit-references.ts';
import {
  createEditQueue, createSceneEditor, publishEdits, frameClock, PUBLISH_WITHOUT_FRAME_MS, type EditApplier, type EditQueue, type SceneEditor, type SceneEditorOptions,
} from '../../src/scene/edits.ts';
import { INSTANCE_FLOATS, I_MATERIAL } from '../../src/render/instance-layout.ts';
import { holdEditTimer } from '../support/edit-timer.ts';

function mesh(name: string, materials: readonly number[], extra: Partial<MeshDesc> = {}): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 0, vertices: new Uint8Array(0), indices: new Uint8Array(0), indexFormat: 'uint16',
    aabbMin: [0, 0, 0], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1],
    submeshes: materials.map(material => ({ firstIndex: 0, indexCount: 0, material })),
    ...extra,
  };
}

function texture(name: string, usage: TextureDesc['usage'] = 'color'): TextureDesc {
  return { name, usage, image: { width: 1, height: 1, data: new Uint8Array(4) } };
}

function material(name: string, slots: Partial<MaterialDesc> = {}): MaterialDesc {
  return { name, ...slots };
}

/** Textures 0 (colour) and 1 (normal); materials 0 (both) and 1 (none); meshes 0 'floor' (material 0) and 1 'crate' (1). */
function content(statics: readonly EditStaticDesc[] = []): SceneContent {
  return {
    textures: [texture('bricks'), texture('bricks-n', 'normal')],
    materials: [material('brick', { colorTexture: 0, normalTexture: 1 }), material('plain')],
    meshes: [mesh('floor', [0]), mesh('crate', [1])],
    statics,
  };
}

function sameCounts(l: EditLedger): void {
  const fresh = countReferences(l);
  assert.deepEqual(l.meshRefs, fresh.meshRefs, 'mesh references');
  assert.deepEqual(l.materialRefs, fresh.materialRefs, 'material references');
  assert.deepEqual(l.textureRefs, fresh.textureRefs, 'texture references');
}

/** Lets queued microtasks and settled promises run. */
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

interface Deferred { readonly plan: EditPlan; resolve(value: string): void; reject(error: Error): void }

/** A backend whose prepares wait for the test, recording what it is asked. */
function fakeApplier(): EditApplier<string> & { prepares: Deferred[]; published: string[]; discarded: string[] } {
  const prepares: Deferred[] = [], published: string[] = [], discarded: string[] = [];
  return {
    prepares, published, discarded,
    prepare(plan) {
      return new Promise<string>((resolve, reject) => { prepares.push({ plan, resolve, reject }); });
    },
    publish(prepared) { published.push(prepared); },
    discard(prepared) { discarded.push(prepared); },
  };
}

interface Rig { queue: EditQueue; editor: SceneEditor; applier: ReturnType<typeof fakeApplier>; live: { meshes: number[]; materials: number[] } }

function rig(statics: readonly EditStaticDesc[] = [], queue = createEditQueue(), options: SceneEditorOptions = {}): Rig {
  const applier = fakeApplier(), live = { meshes: [] as number[], materials: [] as number[] };
  const editor = createSceneEditor(queue, ledgerFromContent(content(statics)), applier, {
    countLive(meshes, materials) {
      for (const [i, n] of live.meshes.entries()) if (n) meshes[i] += n;
      for (const [i, n] of live.materials.entries()) if (n) materials[i] += n;
    },
    ...options,
  });
  return { queue, editor, applier, live };
}

/** Prepares the head edit with `value` and publishes it. */
async function prepareAndPublish(r: Rig, value: string): Promise<void> {
  await flush();
  const d = r.applier.prepares.at(-1)!;
  d.resolve(value);
  await flush();
  publishEdits(r.queue);
  await flush();
}

// ---------------------------------------------------------------------------
// The ledger

test('a ledger counts what the built content refers to, with the default material when none is given', () => {
  const l = ledgerFromContent(content([{ mesh: 0 }, { mesh: 1, materials: [0], group: 2 }, { mesh: 0, materials: [undefined as unknown as number] }]));
  assert.deepEqual(l.meshRefs, [2, 1]);
  assert.deepEqual(l.materialRefs, [2, 1], 'floor holds brick, crate holds plain, one static overrides with brick');
  assert.deepEqual(l.textureRefs, [1, 1]);
  assert.deepEqual([...l.groups.get(0)!], [0, 2]);
  assert.deepEqual([...l.groups.get(2)!], [1]);
  const bare = ledgerFromContent({ meshes: [mesh('m', [0])] });
  assert.equal(bare.materials.length, 1, 'material 0 is the default one');
  assert.deepEqual(bare.materialRefs, [1]);
  sameCounts(l);
});

test('an add that fails changes nothing, and names the object and the cause', () => {
  const l = ledgerFromContent(content());
  const before = cloneLedger(l);
  assert.throws(() => addMeshes(l, 2, [mesh('ok', [1]), mesh('bad', [7])], [], {}), /mesh 3 \('bad'\) submesh 0: material 7 does not exist; the scene has 2 material indices/);
  assert.deepEqual(l, before);
  const seen: number[][] = [];
  addMeshes(l, 2, [mesh('a', [0]), mesh('b', [1])], [], { checks: { mesh: (_d, i, n) => { seen.push([i, n]); } } });
  assert.deepEqual(seen, [[2, 2], [3, 2]], 'the renderer\'s checks see each index and the material count');
  sameCounts(l);
});

test('a replacement keeps what the draws and batches depend on', () => {
  const l = ledgerFromContent(content());
  const ctx = {};
  assert.throws(() => replaceMesh(l, 0, mesh('other', [0]), ctx), /keeps the mesh's name/);
  assert.throws(() => replaceMesh(l, 0, mesh('floor', [0], { layout: 'skinned' }), ctx), /keeps the layout/);
  assert.throws(() => replaceMesh(l, 0, mesh('floor', [0, 0]), ctx), /2 submeshes, the mesh 1; a replacement keeps the submesh count/);
  assert.throws(() => replaceMesh(l, 0, mesh('floor', [1]), ctx), /submesh 0 has material 1, the mesh 0; a replacement keeps the materials/);
  assert.throws(() => replaceMesh(l, 0, mesh('floor', [0], { vertexColors: true }), ctx), /has vertex colours .* the mesh has no vertex colours/);
  const morph = { targetCount: 1, attributes: 1, deltas: new Uint8Array(0), scales: [1, 1, 1] };
  assert.throws(() => replaceMesh(l, 0, mesh('floor', [0], { morph }), ctx), /morph targets cannot be replaced yet/);
  const next = mesh('floor', [0], { vertexCount: 3 });
  replaceMesh(l, 0, next, ctx);
  assert.equal(l.meshes[0]!.desc, next);
  sameCounts(l);
});

test('mapMaterialTextures maps every texture slot the ledger checks, and nothing else', () => {
  const d: MaterialDesc = {
    name: 'lamp', colorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 3, roughness: 0.5,
    specular: { strength: 1, color: [1, 1, 1], strengthTexture: 4, colorTexture: 5 },
    glass: { transmission: 1, thickness: 0, attenuationColor: [1, 1, 1], transmissionTexture: 6, thicknessTexture: 7 },
  };
  const mapped = mapMaterialTextures(d, (i) => i + 10);
  assert.deepEqual(
    [mapped.colorTexture, mapped.normalTexture, mapped.ormTexture, mapped.emissiveTexture, mapped.specular?.strengthTexture, mapped.specular?.colorTexture,
      mapped.glass?.transmissionTexture, mapped.glass?.thicknessTexture],
    [10, 11, 12, 13, 14, 15, 16, 17],
  );
  assert.equal(mapped.roughness, 0.5);
  assert.deepEqual(mapped.glass?.attenuationColor, [1, 1, 1]);
  assert.equal(d.colorTexture, 0, 'the given material is left as it was');
  assert.equal(d.specular?.strengthTexture, 4);
  // A material without textures maps to an equal one; absent slots stay absent.
  assert.deepEqual(mapMaterialTextures({ name: 'plain', specular: { strength: 0.5, color: [1, 1, 1] } }, (i) => i + 1), { name: 'plain', specular: { strength: 0.5, color: [1, 1, 1] } });
});

/** Every texture a material can name outside its hook, written out from content-types.ts, one material for each. */
const SLOTS: readonly (readonly [string, (t: number) => Partial<MaterialDesc>])[] = [
  ['colorTexture', (t) => ({ colorTexture: t })], ['normalTexture', (t) => ({ normalTexture: t })],
  ['ormTexture', (t) => ({ ormTexture: t })], ['emissiveTexture', (t) => ({ emissiveTexture: t })],
  ['specular.strengthTexture', (t) => ({ specular: { strengthTexture: t } })], ['specular.colorTexture', (t) => ({ specular: { colorTexture: t } })],
  ['glass.transmissionTexture', (t) => ({ glass: { transmission: 1, transmissionTexture: t } })],
  ['glass.thicknessTexture', (t) => ({ glass: { transmission: 1, thicknessTexture: t } })],
  ['clearcoat.strengthTexture', (t) => ({ clearcoat: { strengthTexture: t } })],
  ['clearcoat.roughnessTexture', (t) => ({ clearcoat: { roughnessTexture: t } })],
  ['clearcoat.normalTexture', (t) => ({ clearcoat: { normalTexture: t } })],
  ['sheen.colorTexture', (t) => ({ sheen: { colorTexture: t } })], ['sheen.roughnessTexture', (t) => ({ sheen: { roughnessTexture: t } })],
  ['diffuseRoughness.texture', (t) => ({ diffuseRoughness: { texture: t } })], ['anisotropy.texture', (t) => ({ anisotropy: { texture: t } })],
  ['iridescence.strengthTexture', (t) => ({ iridescence: { strengthTexture: t } })],
  ['iridescence.thicknessTexture', (t) => ({ iridescence: { thicknessTexture: t } })],
  ['occlusion.texture', (t) => ({ occlusion: { texture: t } })], ['bump.texture', (t) => ({ bump: { texture: t, factor: 0.01 } })],
];
const namedBy = (m: MaterialDesc, slot: string): unknown => {
  const [record, field] = slot.split('.');
  const value = (m as Record<string, unknown>)[record!];
  return field === undefined ? value : (value as Record<string, unknown>)[field];
};

test('a level\'s texture indices are mapped in every slot, and each slot holds its texture in the ledger', () => {
  const ctx = { textureSize: () => null };
  for (const [slot, with_] of SLOTS) {
    const d = material('level', with_(1));
    const mapped = mapMaterialTextures(d, (i) => i + 10);
    assert.equal(namedBy(mapped, slot), 11, slot);
    assert.equal(namedBy(d, slot), 1, `${slot}: the given material is left as it was`);
    const family = slot.startsWith('normal') ? 'normal' : slot.startsWith('orm') ? 'orm' : 'color';
    const l = ledgerFromContent({ meshes: [mesh('floor', [0])], textures: [texture('other'), texture('map', family)], materials: [d], statics: [] });
    assert.throws(() => release(l, { textures: [1] }, null, ctx), /texture 1 \('map'\).*material 0/, slot);
  }
});

test('a material slot takes a texture of its format family only', () => {
  const r = rig();
  const e = r.editor.edit();
  assert.throws(() => e.addMaterials([material('m', { normalTexture: 0 })]), /normalTexture is texture 0 \('bricks', usage color\); the slot takes a normal texture/);
  assert.throws(() => e.addMaterials([material('m', { specular: { strengthTexture: 5 } })]), /specular.strengthTexture: texture 5 does not exist/);
  assert.equal(e.addMaterials([material('m', { emissiveTexture: 0, ormTexture: undefined })]), 2);
});

test('an explicit release is refused while anything refers to the object, and names it', () => {
  const l = ledgerFromContent(content([{ mesh: 0, group: 3 }]));
  const ctx = {};
  assert.throws(() => release(l, { meshes: [0] }, null, ctx), /mesh 0 \('floor'\) is placed by 1 static \(static 0 in group 3\); remove them first/);
  assert.throws(() => release(l, { materials: [1] }, null, ctx), /material 1 \('plain'\) is used by mesh 1; release or remove them first/);
  assert.throws(() => release(l, { textures: [1] }, null, ctx), /texture 1 \('bricks-n'\) is used by material 0; release them first/);
  assert.throws(() => release(l, { meshes: [1] }, { meshes: [0, 2], materials: [] }, ctx), /mesh 1 \('crate'\) is drawn by 2 dynamic instances; despawn them first/);
  assert.throws(() => release(l, { meshes: [1, 1] }, null, ctx), /mesh 1 is named twice/);
  // A mesh, its material and that material's textures go together.
  const out = release(l, { meshes: [1], materials: [1] }, null, ctx);
  assert.deepEqual(out, { meshes: [1], textures: [], materials: [1] });
  assert.equal(l.meshes[1], null);
  assert.throws(() => release(l, { meshes: [1] }, null, ctx), /mesh 1 was released/);
  sameCounts(l);
});

test('releasing a group frees what only it owned and nothing uses, and retains what is still used', () => {
  const l = ledgerFromContent(content());
  const ctx = {};
  // Group 5 brings two meshes and owns the crate too; its statics place both new meshes, and group 6 places the lamp.
  addMeshes(l, 2, [mesh('room', [1]), mesh('lamp', [1])], [5], ctx);
  l.meshes[1] = { ...l.meshes[1]!, owners: [5] };
  addStatics(l, 0, [{ mesh: 2, group: 5 }, { mesh: 3, group: 5 }, { mesh: 3, group: 6 }], ctx);
  const out = releaseGroup(l, 5, { meshes: [0, 4], materials: [] });
  assert.deepEqual(out.removedStatics, [0, 1]);
  assert.deepEqual(out.released, { meshes: [2], textures: [], materials: [] }, 'the room: owned by 5 alone, used by nothing else');
  assert.deepEqual(out.retained, { meshes: [1, 3], textures: [], materials: [] }, 'the crate has dynamic instances, the lamp a static of group 6');
  assert.deepEqual(l.meshes[3]!.owners, [SCENE_OWNER], 'a retained asset belongs to the scene from then on');
  assert.notEqual(l.materials[1], null, 'material 1 is the scene\'s: no group release frees it');
  assert.equal(l.groups.has(5), false);
  sameCounts(l);
});

test('a texture two groups claimed outlives the first group\'s release (a shared boundary texture)', async () => {
  const r = rig();
  const a = r.editor.edit();
  const tex = a.addTextures([texture('boundary')], { group: 1 });
  const matA = a.addMaterials([material('a', { colorTexture: tex })], { group: 1 });
  const meshA = a.addMeshes([mesh('a', [matA])], { group: 1 });
  a.addStatics([{ mesh: meshA, group: 1 }]);
  const doneA = a.commit();
  await prepareAndPublish(r, 'a');
  await doneA;
  const b = r.editor.edit();
  b.claim(2, { textures: [tex] });
  const matB = b.addMaterials([material('b', { colorTexture: tex })], { group: 2 });
  b.addStatics([{ mesh: b.addMeshes([mesh('b', [matB])], { group: 2 }), group: 2 }]);
  const doneB = b.commit();
  await prepareAndPublish(r, 'b');
  await doneB;
  const evictA = r.editor.edit();
  evictA.releaseGroup(1);
  const reportA = evictA.commit();
  await prepareAndPublish(r, 'evict-a');
  assert.deepEqual((await reportA).released, { meshes: [meshA], textures: [], materials: [matA] });
  assert.notEqual(r.editor.published.textures[tex], null, 'group 2 still owns the boundary texture');
  const evictB = r.editor.edit();
  evictB.releaseGroup(2);
  const reportB = evictB.commit();
  await prepareAndPublish(r, 'evict-b');
  assert.deepEqual((await reportB).released.textures, [tex]);
  assert.equal(r.editor.published.statics.size, 0);
  sameCounts(r.editor.published);
});

// ---------------------------------------------------------------------------
// Staging and the queue

test('an edit publishes between frames: the plan, the revision, the ledger and listeners change together', async (context) => {
  holdEditTimer(context);
  const r = rig([{ mesh: 0, group: 1 }, { mesh: 1, group: 1 }, { mesh: 1, group: 2 }]);
  const heard: EditPlan[] = [];
  r.editor.onPublished(plan => heard.push(plan));
  const e = r.editor.edit();
  const t = e.addTextures([texture('moss')]);
  const m = e.addMaterials([material('moss', { colorTexture: t })]);
  const first = e.addMeshes([mesh('rock', [m]), mesh('log', [m])]);
  const floor = mesh('floor', [0], { vertexCount: 9 });
  e.replaceMesh(0, floor);
  e.removeStatics(1);
  const s = e.addStatics([{ mesh: first + 1, group: 1, merge: false }]);
  assert.deepEqual([t, m, first, s], [2, 2, 2, 3]);
  const done = e.commit({ budgetMs: 2 });
  assert.equal(e.state, 'queued');
  await flush();
  assert.equal(e.state, 'preparing');
  const plan = r.applier.prepares[0].plan;
  assert.equal(plan.revision, 1);
  assert.equal(plan.budgetMs, 2);
  assert.deepEqual(plan.addTextures.first, 2);
  assert.deepEqual(plan.addMeshes.descs.map(d => d.name), ['rock', 'log']);
  assert.deepEqual(plan.replaceMeshes, [{ index: 0, desc: floor }]);
  assert.deepEqual(plan.removeStatics, [0, 1]);
  assert.deepEqual(plan.addStatics, { first: 3, descs: [{ mesh: 3, group: 1, merge: false }] });
  r.applier.prepares[0].resolve('p1');
  await flush();
  assert.equal(e.state, 'ready');
  assert.equal(r.editor.revision, 0, 'nothing is published before the publish point');
  assert.equal(r.editor.published.meshes.length, 2);
  publishEdits(r.queue);
  assert.deepEqual(r.applier.published, ['p1']);
  assert.equal(r.editor.revision, 1);
  assert.equal(r.editor.published.meshes[0]!.desc, floor);
  assert.deepEqual([...r.editor.published.statics.keys()], [2, 3]);
  assert.deepEqual(heard, [plan]);
  assert.deepEqual(await done, { revision: 1, uploadBytes: 0, slices: 1, longestSliceMs: 0, removedStatics: 2, released: { meshes: [], textures: [], materials: [] }, retained: { meshes: [], textures: [], materials: [] } });
  sameCounts(r.editor.published);
});

test('a staging error throws at once and leaves the edit and its reservations as they were', async () => {
  const r = rig();
  const e = r.editor.edit();
  assert.throws(() => e.addMeshes([mesh('a', [0]), mesh('b', [9])]), /mesh 3 \('b'\) submesh 0: material 9 does not exist/);
  assert.equal(e.addMeshes([mesh('a', [0])]), 2, 'the failed call reserved nothing');
  assert.throws(() => r.editor.edit(), /edit 1 of this scene is still open; commit or abort it first/);
  assert.throws(() => e.release({ meshes: [2] }), /mesh 2 is added by this edit; leave it out of the edit instead/);
  e.addStatics([{ mesh: 2, group: 4 }]);
  assert.throws(() => e.removeStatics(4), /group 4 gains statics or assets earlier in this edit; remove or release a group before adding to it/);
  assert.throws(() => e.releaseGroup(4), /group 4 gains statics/);
  assert.throws(() => e.addStatics([{ mesh: 0, group: -1 }]), /static 1 group: group -1 is not an integer/);
  const done = e.commit();
  assert.throws(() => e.addMeshes([]), /edit 1 is queued; stage changes in a new edit/);
  assert.throws(() => e.commit(), /commit: edit 1 is queued/);
  await prepareAndPublish(r, 'p');
  assert.equal((await done).revision, 1);
});

test('removing a group before adding to it in the same edit replaces the group\'s statics', async () => {
  const r = rig([{ mesh: 0, group: 7 }]);
  const e = r.editor.edit();
  e.removeStatics(7);
  e.addStatics([{ mesh: 1, group: 7 }]);
  const done = e.commit();
  await flush();
  assert.deepEqual(r.applier.prepares[0].plan.removeStatics, [0]);
  assert.deepEqual(r.applier.prepares[0].plan.addStatics.first, 1);
  await prepareAndPublish(r, 'p');
  await done;
  assert.deepEqual([...r.editor.published.groups.get(7)!], [1]);
});

test('a replacement of a mesh the edit adds is folded into the addition', async () => {
  const r = rig();
  const e = r.editor.edit();
  const m = e.addMeshes([mesh('a', [0]), mesh('b', [1])]);
  const b2 = mesh('b', [1], { vertexCount: 6 });
  e.replaceMesh(m + 1, b2);
  e.commit();
  await flush();
  const plan = r.applier.prepares[0].plan;
  assert.equal(plan.addMeshes.descs[1], b2);
  assert.deepEqual(plan.replaceMeshes, []);
});

test('edits queue: the second prepares only after the first published, and stages on what the first adds', async (t) => {
  holdEditTimer(t);
  const r = rig();
  const a = r.editor.edit();
  const rock = a.addMeshes([mesh('rock', [0])]);
  const doneA = a.commit();
  const b = r.editor.edit();
  b.addStatics([{ mesh: rock }]);
  const doneB = b.commit();
  await flush();
  assert.equal(r.applier.prepares.length, 1);
  r.applier.prepares[0].resolve('a');
  await flush();
  assert.equal(r.applier.prepares.length, 1, 'b waits for a to publish');
  publishEdits(r.queue);
  await flush();
  assert.equal(r.applier.prepares.length, 2);
  assert.equal(r.applier.prepares[1].plan.revision, 2);
  r.applier.prepares[1].resolve('b');
  await flush();
  publishEdits(r.queue);
  assert.deepEqual([(await doneA).revision, (await doneB).revision], [1, 2]);
  assert.deepEqual(r.applier.published, ['a', 'b']);
});

test('a failed prepare rejects its commit, fails what depends on it, and retries with the same indices', async () => {
  const r = rig();
  const a = r.editor.edit();
  const rock = a.addMeshes([mesh('rock', [0])]);
  const doneA = a.commit();
  const b = r.editor.edit();
  b.addStatics([{ mesh: rock }]);
  const doneB = b.commit();
  await flush();
  r.applier.prepares[0].reject(new Error('upload failed'));
  await assert.rejects(doneA, /upload failed/);
  assert.equal(a.state, 'failed');
  await assert.rejects(doneB, /static 0 mesh: mesh 2 is reserved by edit 1, which failed; retry or abort it first/);
  assert.equal(r.editor.revision, 0);
  assert.equal(r.applier.prepares.length, 1, 'b never reached the backend');
  // An independent edit publishes meanwhile, above a's reservation.
  const c = r.editor.edit();
  assert.equal(c.addMeshes([mesh('tree', [1])]), 3);
  const doneC = c.commit();
  await prepareAndPublish(r, 'c');
  await doneC;
  // The retry lands below c's index, in the hole a reserved.
  const retryA = a.commit();
  await flush();
  assert.deepEqual(r.applier.prepares.at(-1)!.plan.addMeshes.first, rock);
  await prepareAndPublish(r, 'a');
  assert.equal((await retryA).revision, 2);
  const retryB = b.commit();
  await prepareAndPublish(r, 'b');
  assert.equal((await retryB).revision, 3);
  assert.deepEqual(r.editor.published.meshes.map(m => m?.desc.name), ['floor', 'crate', 'rock', 'tree']);
  sameCounts(r.editor.published);
});

test('an aborted edit\'s indices stay unused and are named when something refers to them', async () => {
  const r = rig();
  const a = r.editor.edit();
  const rock = a.addMeshes([mesh('rock', [0])]);
  a.abort();
  assert.throws(() => a.commit(), /commit: edit 1 is aborted/);
  const b = r.editor.edit();
  assert.equal(b.addMeshes([mesh('tree', [0])]), rock + 1);
  assert.throws(() => b.addStatics([{ mesh: rock }]), /mesh 2 was reserved by edit 1, which was aborted/);
  const done = b.commit();
  await prepareAndPublish(r, 'b');
  await done;
  assert.equal(r.editor.published.meshes[rock], null);
  assert.equal(r.applier.prepares[0].plan.addMeshes.first, 3);
});

test('abort cancels a committed edit until it publishes: queued, preparing or prepared; what builds on it fails, naming it', async (t) => {
  holdEditTimer(t);
  const r = rig();
  // Preparing: the commit rejects at once, and the prepare is discarded when it settles.
  const a = r.editor.edit();
  const rock = a.addMeshes([mesh('rock', [0])]);
  const doneA = a.commit();
  // Queued behind it, and building on it.
  const b = r.editor.edit();
  b.addStatics([{ mesh: rock }]);
  const doneB = b.commit();
  // Queued, independent: cancelled before it reaches the head.
  const c = r.editor.edit();
  c.addMeshes([mesh('tree', [1])]);
  const doneC = c.commit();
  const d = r.editor.edit();
  const bush = d.addMeshes([mesh('bush', [0])]);
  const doneD = d.commit();
  await flush();
  assert.equal(a.state, 'preparing');
  a.abort();
  c.abort();
  await assert.rejects(doneA, /edit 1 was aborted before it was published/);
  await assert.rejects(doneC, /edit 3 was aborted before it was published/);
  await assert.rejects(doneB, /static 0 mesh: mesh 2 was reserved by edit 1, which was aborted/);
  assert.equal(b.state, 'failed');
  await flush();
  assert.equal(r.applier.prepares.length, 2, 'the queue moves on to d while a still prepares');
  assert.equal(r.applier.prepares[1].plan.addMeshes.first, bush);
  r.applier.prepares[0].resolve('late a');
  await flush();
  assert.deepEqual(r.applier.discarded, ['late a']);
  // Prepared: discarded at once, and the publish point publishes nothing.
  r.applier.prepares[1].resolve('d');
  await flush();
  assert.equal(d.state, 'ready');
  d.abort();
  await assert.rejects(doneD, /edit 4 was aborted/);
  assert.deepEqual(r.applier.discarded, ['late a', 'd']);
  publishEdits(r.queue);
  assert.deepEqual(r.applier.published, []);
  assert.equal(r.editor.revision, 0);
  assert.throws(() => d.abort(), /abort: edit 4 is aborted/);
  assert.throws(() => d.commit(), /commit: edit 4 is aborted/);
  // The failed dependant can be given up too; a new edit publishes above every reservation.
  b.abort();
  const e = r.editor.edit();
  assert.equal(e.addMeshes([mesh('stone', [0])]), bush + 1);
  const doneE = e.commit();
  await prepareAndPublish(r, 'e');
  assert.equal((await doneE).revision, 1);
  assert.throws(() => e.abort(), /abort: edit 5 is published/);
  assert.deepEqual(r.editor.published.meshes.map(m => m?.desc.name ?? null), ['floor', 'crate', null, null, null, 'stone']);
  sameCounts(r.editor.published);
});

test('destroying the scene during preparation fails its edits and discards the prepare when it settles', async () => {
  const queue = createEditQueue();
  const x = rig([], queue), y = rig([], queue);
  const ex = x.editor.edit();
  ex.addMeshes([mesh('a', [0])]);
  const doneX = ex.commit();
  const ex2 = x.editor.edit();
  const doneX2 = ex2.commit();
  const ey = y.editor.edit();
  ey.addMeshes([mesh('b', [0])]);
  const doneY = ey.commit();
  await flush();
  assert.equal(x.applier.prepares.length, 1);
  assert.equal(y.applier.prepares.length, 0, 'one edit of the engine prepares at a time');
  x.editor.destroy();
  await assert.rejects(doneX, /edit 1: the scene was destroyed before the edit was published/);
  await assert.rejects(doneX2, /edit 2: the scene was destroyed/);
  await flush();
  assert.equal(y.applier.prepares.length, 1, 'the queue moves on');
  x.applier.prepares[0].resolve('late');
  await flush();
  assert.deepEqual(x.applier.discarded, ['late']);
  assert.deepEqual(x.applier.published, []);
  assert.throws(() => x.editor.edit(), /the scene was destroyed/);
  y.applier.prepares[0].resolve('y');
  await flush();
  publishEdits(queue);
  assert.equal((await doneY).revision, 1);
});

test('destroying the scene with a prepared edit discards it at once', async (t) => {
  holdEditTimer(t);
  const r = rig();
  const e = r.editor.edit();
  const done = e.commit();
  await flush();
  r.applier.prepares[0].resolve('ready');
  await flush();
  r.editor.destroy();
  await assert.rejects(done, /destroyed/);
  assert.deepEqual(r.applier.discarded, ['ready']);
  publishEdits(r.queue);
  assert.deepEqual(r.applier.published, []);
});

test('a release that a dynamic instance takes up while preparing fails the edit; a retry after the despawn publishes', async (t) => {
  holdEditTimer(t);
  const r = rig();
  const e = r.editor.edit();
  e.release({ meshes: [1] });
  const done = e.commit();
  await flush();
  assert.deepEqual(r.applier.prepares[0].plan.release.meshes, [1]);
  r.applier.prepares[0].resolve('p');
  await flush();
  r.live.meshes[1] = 1;
  publishEdits(r.queue);
  await assert.rejects(done, /edit 1: mesh 1 is drawn by 1 dynamic instance spawned while the edit was prepared; it was not published/);
  assert.deepEqual(r.applier.discarded, ['p']);
  assert.notEqual(r.editor.published.meshes[1], null);
  // At the head of the queue the same count refuses the release outright.
  const again = e.commit();
  await assert.rejects(again, /release: mesh 1 \('crate'\) is drawn by 1 dynamic instance; despawn them first/);
  r.live.meshes[1] = 0;
  const last = e.commit();
  await prepareAndPublish(r, 'p2');
  assert.deepEqual((await last).released.meshes, [1]);
  assert.equal(r.editor.published.meshes[1], null);
});

test('a group release retains an asset a dynamic instance uses at the head of the queue', async () => {
  const r = rig();
  const a = r.editor.edit();
  const m = a.addMeshes([mesh('bolt', [1])], { group: 3 });
  a.addStatics([{ mesh: m, group: 3 }]);
  const doneA = a.commit();
  await prepareAndPublish(r, 'a');
  await doneA;
  r.live.meshes[m] = 2;
  const b = r.editor.edit();
  b.releaseGroup(3);
  const doneB = b.commit();
  await flush();
  assert.deepEqual(r.applier.prepares[1].plan.release.meshes, []);
  assert.deepEqual(r.applier.prepares[1].plan.removeStatics, [0]);
  await prepareAndPublish(r, 'b');
  const report = await doneB;
  assert.deepEqual(report.retained.meshes, [m]);
  assert.deepEqual(r.editor.published.meshes[m]!.owners, [SCENE_OWNER]);
});

test('an edit staged while a group release is prepared builds on what that release retains', async () => {
  const r = rig();
  const a = r.editor.edit();
  const m = a.addMeshes([mesh('bolt', [1])], { group: 3 });
  a.addStatics([{ mesh: m, group: 3 }]);
  const doneA = a.commit();
  await prepareAndPublish(r, 'a');
  await doneA;
  r.live.meshes[m] = 1;
  const b = r.editor.edit();
  b.releaseGroup(3);
  const doneB = b.commit();
  await flush();
  assert.equal(b.state, 'preparing');
  // The bolt stays (a dynamic instance draws it), so a static of it can be staged now.
  const c = r.editor.edit();
  c.addStatics([{ mesh: m }]);
  const doneC = c.commit();
  await prepareAndPublish(r, 'b');
  assert.deepEqual((await doneB).retained.meshes, [m]);
  await prepareAndPublish(r, 'c');
  assert.equal((await doneC).revision, 3);
  sameCounts(r.editor.published);
});

test('a group that claims scene content becomes one more owner: its release leaves the content, material 0 included', async () => {
  const r = rig();
  const a = r.editor.edit();
  a.claim(4, { meshes: [0, 1], materials: [0], textures: [0] });
  const doneA = a.commit();
  await prepareAndPublish(r, 'a');
  await doneA;
  assert.deepEqual(r.editor.published.meshes[1]!.owners, [SCENE_OWNER, 4]);
  const b = r.editor.edit();
  b.releaseGroup(4);
  const doneB = b.commit();
  await prepareAndPublish(r, 'b');
  const report = await doneB;
  assert.deepEqual(report.released, { meshes: [], textures: [], materials: [] });
  assert.deepEqual(r.editor.published.materials[0]!.owners, [SCENE_OWNER]);
  sameCounts(r.editor.published);
});

test('releasing an index nothing reserved says it does not exist', () => {
  const e = rig().editor.edit();
  e.addMeshes([mesh('rock', [0])]);
  assert.throws(() => e.release({ meshes: [2] }), /release: mesh 2 is added by this edit/);
  assert.throws(() => e.release({ meshes: [999] }), /release: mesh 999 does not exist; the scene has 3 mesh indices/);
});

test('an error from countLive at the publish point fails the edit, discards it and moves the queue on', async (t) => {
  holdEditTimer(t);
  let boom = false;
  const queue = createEditQueue(), applier = fakeApplier();
  const editor = createSceneEditor(queue, ledgerFromContent(content()), applier, { countLive() { if (boom) throw new Error('countLive'); } });
  const a = editor.edit();
  a.release({ meshes: [1] });
  const doneA = a.commit();
  const b = editor.edit();
  b.addMeshes([mesh('b', [0])]);
  const doneB = b.commit();
  await flush();
  applier.prepares[0].resolve('a');
  await flush();
  boom = true;
  assert.throws(() => publishEdits(queue), /countLive/);
  boom = false;
  await assert.rejects(doneA, /countLive/);
  assert.equal(a.state, 'failed');
  assert.deepEqual(applier.discarded, ['a']);
  await flush();
  assert.equal(applier.prepares.length, 2, 'the next edit prepares');
  assert.equal(b.state, 'preparing');
  a.abort();
  assert.equal(b.state, 'preparing', 'aborting the failed edit leaves the head alone');
  assert.notEqual(queue.head, null);
  applier.prepares[1].resolve('b');
  await flush();
  publishEdits(queue);
  assert.equal((await doneB).revision, 1);
});

test('incremental reference counts match a fresh count over a long run of edits', async () => {
  const r = rig();
  let seed = 7, released = 0, retained = 0, removed = 0;
  const rand = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % n; };
  for (let round = 0; round < 40; round++) {
    const e = r.editor.edit(), group = rand(4), other = (group + 1 + rand(3)) % 4;
    const l = r.editor.published;
    const alive = (list: readonly unknown[]): number[] => list.flatMap((x, i) => x !== null ? [i] : []);
    const meshes = alive(l.meshes), materials = alive(l.materials), textures = alive(l.textures);
    const t = e.addTextures([texture(`t${round}`)], { group });
    const k = e.addMaterials([material(`m${round}`, { colorTexture: rand(2) ? t : undefined })], { group });
    const mats = [k, materials[rand(materials.length)]];
    const m = e.addMeshes([mesh(`m${round}`, [mats[rand(2)]])], { group });
    e.addStatics([{ mesh: rand(3) === 0 ? meshes[rand(meshes.length)] : m, group, materials: rand(2) ? [mats[rand(2)]] : undefined }]);
    if (rand(3) === 0) e.claim(group, { textures: [textures[rand(textures.length)]] });
    if (rand(2) === 0) e.releaseGroup(other);
    const done = e.commit();
    await prepareAndPublish(r, `p${round}`);
    const report = await done;
    released += report.released.meshes.length + report.released.materials.length + report.released.textures.length;
    retained += report.retained.meshes.length + report.retained.materials.length + report.retained.textures.length;
    removed += report.removedStatics;
    sameCounts(r.editor.published);
  }
  assert.ok(released > 10 && retained > 3 && removed > 5, `the run releases (${released}), retains (${retained}) and removes statics (${removed})`);
  assert.equal(r.editor.revision, 40);
});

test('the game\'s references are counted over live dynamic slots and their items, without the engine\'s static slots', () => {
  // Slot 1: mesh 0 with two items (materials 0, then an override with 2); slot 2: despawned; slot 3: a static's slot;
  // slot 4: mesh 1 with one item, material 1.
  const recordsU32 = new Uint32Array(5 * INSTANCE_FLOATS);
  const items: [number, number][] = [[0, 0], [1, 2], [2, 1], [3, 0], [4, 1]];
  for (const [it, m] of items) recordsU32[it * INSTANCE_FLOATS + I_MATERIAL] = m;
  const set = {
    count: 5,
    handles: new Int32Array([0, 1 << 12 | 1, 0, 1 << 12 | 3, 2 << 12 | 4]),
    mesh: new Int32Array([-1, 0, 1, 0, 1]),
    firstItem: new Uint32Array([0, 0, 2, 3, 4]),
    itemCount: new Uint8Array([0, 2, 1, 1, 1]),
    itemNext: new Int32Array([1, -1, -1, -1, -1]),
    recordsU32,
  };
  const meshes = new Uint32Array(2), materials = new Uint32Array(3);
  countDynamicReferences(set, new Uint8Array([0, 0, 0, 1, 0]), meshes, materials);
  assert.deepEqual([...meshes], [1, 1]);
  assert.deepEqual([...materials], [1, 1, 1]);
  meshes.fill(0); materials.fill(0);
  countDynamicReferences(set, null, meshes, materials);
  assert.deepEqual([...meshes], [2, 1], 'without the mask a static\'s slot counts too');
  assert.deepEqual([...materials], [2, 1, 1]);
});

// ---------------------------------------------------------------------------
// Publishing without frames (an application that draws on demand)

test('an application that draws no frame: a committed edit that adds a mesh and a static still publishes', async () => {
  const r = rig();
  const e = r.editor.edit();
  const rock = e.addMeshes([mesh('rock', [0])]);
  e.addStatics([{ mesh: rock }]);
  const done = e.commit();
  await flush();
  r.applier.prepares[0].resolve('p');
  // No publishEdits: nothing draws. The commit must not wait for a frame that never comes.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timed out'>((resolve) => { timer = setTimeout(() => resolve('timed out'), 1000); });
  const won = await Promise.race([done.then((report) => report.revision), timeout]);
  clearTimeout(timer);
  assert.equal(won, 1);
  assert.deepEqual(r.applier.published, ['p']);
  assert.equal(r.editor.published.meshes[rock]!.desc.name, 'rock');
});

test('the timer that publishes a prepared edit without a frame does not keep the process alive', async (t) => {
  holdEditTimer(t);
  const r = rig();
  const e = r.editor.edit();
  e.addMeshes([mesh('rock', [0])]);
  const done = e.commit();
  await flush();
  assert.equal(r.queue.timer, null, 'nothing armed while the edit prepares');
  r.applier.prepares[0].resolve('p');
  await flush();
  assert.equal(e.state, 'ready');
  assert.equal((r.queue.timer as unknown as NodeJS.Timeout).hasRef(), false);
  publishEdits(r.queue);
  assert.equal(r.queue.timer, null);
  await done;
});

/** Frames are taken to be coming, so that a prepared edit waits for one and the timer is what publishes without it. */
function framesStopped(t: TestContext): void {
  t.mock.method(frameClock, 'quiet', () => false);
}

test('a frame that comes before the timer publishes the edit at its publish point, and clears the timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  framesStopped(t);
  const r = rig();
  const e = r.editor.edit();
  e.addMeshes([mesh('rock', [0])]);
  const done = e.commit();
  await flush();
  r.applier.prepares[0].resolve('p');
  await flush();
  assert.equal(e.state, 'ready');
  assert.notEqual(r.queue.timer, null, 'armed once prepared');
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS - 1);
  assert.equal(e.state, 'ready', 'the timer has not fired');
  assert.equal(r.editor.revision, 0);
  // The frame's publish point.
  publishEdits(r.queue);
  assert.equal(e.state, 'published');
  assert.equal(r.queue.timer, null);
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS * 4);
  assert.deepEqual(r.applier.published, ['p'], 'published once');
  assert.equal((await done).revision, 1);
});

test('frames that stop: queued edits publish one at a time in commit order, each its delay after its own prepare', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  framesStopped(t);
  const queue = createEditQueue();
  const x = rig([], queue), y = rig([], queue);
  const a = x.editor.edit();
  const rock = a.addMeshes([mesh('rock', [0])]);
  const doneA = a.commit();
  const b = y.editor.edit();
  b.addMeshes([mesh('tree', [1])]);
  const doneB = b.commit();
  const c = x.editor.edit();
  c.addStatics([{ mesh: rock }]);
  const doneC = c.commit();
  await flush();
  x.applier.prepares[0].resolve('a');
  await flush();
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS - 1);
  assert.equal(a.state, 'ready');
  t.mock.timers.tick(1);
  assert.equal(a.state, 'published');
  assert.equal(queue.timer, null);
  await flush();
  // The next edit prepares; no timer runs for it until it is prepared.
  assert.equal(b.state, 'preparing');
  assert.equal(queue.timer, null);
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS * 3);
  assert.equal(b.state, 'preparing');
  y.applier.prepares[0].resolve('b');
  await flush();
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS - 1);
  assert.equal(b.state, 'ready');
  assert.equal(c.state, 'queued', 'c waits behind b');
  t.mock.timers.tick(1);
  assert.equal(b.state, 'published');
  await flush();
  x.applier.prepares[1].resolve('c');
  await flush();
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS);
  assert.deepEqual([...x.applier.published, ...y.applier.published], ['a', 'c', 'b']);
  assert.deepEqual([(await doneA).revision, (await doneB).revision, (await doneC).revision], [1, 1, 2]);
  assert.equal(queue.timer, null);
});

test('abort and destroy clear the timer of a prepared edit, and nothing publishes later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  framesStopped(t);
  const r = rig();
  const e = r.editor.edit();
  e.addMeshes([mesh('rock', [0])]);
  const aborted = assert.rejects(e.commit(), /edit 1 was aborted before it was published/);
  await flush();
  r.applier.prepares[0].resolve('aborted');
  await flush();
  assert.notEqual(r.queue.timer, null);
  e.abort();
  assert.equal(r.queue.timer, null);
  await aborted;
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS * 4);
  assert.deepEqual(r.applier.published, []);
  assert.deepEqual(r.applier.discarded, ['aborted']);
  const f = r.editor.edit();
  f.addMeshes([mesh('tree', [1])]);
  const destroyed = assert.rejects(f.commit(), /the scene was destroyed before the edit was published/);
  await flush();
  r.applier.prepares[1].resolve('destroyed');
  await flush();
  assert.notEqual(r.queue.timer, null);
  r.editor.destroy();
  assert.equal(r.queue.timer, null);
  await destroyed;
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS * 4);
  assert.deepEqual(r.applier.published, []);
  assert.deepEqual(r.applier.discarded, ['aborted', 'destroyed']);
  assert.equal(r.editor.revision, 0);
});

test('an edit that fails at a publication without a frame rejects its commit, throws nowhere, and the queue moves on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  framesStopped(t);
  let boom = false;
  const queue = createEditQueue(), applier = fakeApplier(), errors: unknown[] = [];
  const editor = createSceneEditor(queue, ledgerFromContent(content()), applier, {
    countLive() { if (boom) throw new Error('countLive'); },
    onError: (e) => { errors.push(e); },
  });
  // A release a dynamic instance takes up while it is prepared.
  const r = rig([], queue);
  const taken = r.editor.edit();
  taken.release({ meshes: [1] });
  const takenDone = assert.rejects(taken.commit(), /edit 1: mesh 1 is drawn by 1 dynamic instance spawned while the edit was prepared/);
  // The game's count failing at the publish point.
  const counted = editor.edit();
  counted.release({ meshes: [1] });
  const countedDone = assert.rejects(counted.commit(), /countLive/);
  const last = editor.edit();
  last.addMeshes([mesh('rock', [0])]);
  const lastDone = last.commit();
  await flush();
  r.applier.prepares[0].resolve('taken');
  await flush();
  r.live.meshes[1] = 1;
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS);
  await takenDone;
  assert.equal(queue.timer, null);
  assert.deepEqual(r.applier.discarded, ['taken']);
  await flush();
  applier.prepares[0].resolve('counted');
  await flush();
  boom = true;
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS);
  boom = false;
  await countedDone;
  assert.equal(queue.timer, null);
  assert.deepEqual(applier.discarded, ['counted']);
  await flush();
  applier.prepares[1].resolve('last');
  await flush();
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS);
  assert.equal((await lastDone).revision, 1);
  assert.deepEqual(errors, [], 'each failure reached its commit');
});

test('a listener that throws at a publication without a frame: onError hears it, the commit resolves, the next edit publishes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  framesStopped(t);
  const errors: unknown[] = [];
  const r = rig([], createEditQueue(), { onError: (e) => { errors.push(e); } });
  r.editor.onPublished(() => { throw new Error('listener'); });
  const doneA = r.editor.edit().commit();
  const doneB = r.editor.edit().commit();
  await flush();
  r.applier.prepares[0].resolve('a');
  await flush();
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS);
  assert.equal((await doneA).revision, 1);
  assert.deepEqual(errors.map((e) => (e as Error).message), ['listener']);
  await flush();
  r.applier.prepares[1].resolve('b');
  await flush();
  t.mock.timers.tick(PUBLISH_WITHOUT_FRAME_MS);
  assert.equal((await doneB).revision, 2);
  assert.equal(errors.length, 2);
});

test('a listener that throws does not stall the queue or keep the plan from the others', async (t) => {
  holdEditTimer(t);
  const r = rig(), heard: number[] = [];
  r.editor.onPublished(() => { throw new Error('listener'); });
  r.editor.onPublished(plan => { heard.push(plan.revision); });
  const a = r.editor.edit();
  const doneA = a.commit();
  const doneB = r.editor.edit().commit();
  await flush();
  r.applier.prepares[0].resolve('a');
  await flush();
  assert.throws(() => publishEdits(r.queue), /listener/);
  assert.equal((await doneA).revision, 1);
  await flush();
  assert.equal(r.applier.prepares.length, 2, 'the next edit prepares');
  r.applier.prepares[1].resolve('b');
  await flush();
  assert.throws(() => publishEdits(r.queue), /listener/);
  assert.equal((await doneB).revision, 2);
  assert.deepEqual(heard, [1, 2]);
});

// ---------------------------------------------------------------------------
// Rectangles written to editable textures

function image(name: string, width: number, height: number, extra: Partial<EditTextureDesc> = {}): EditTextureDesc {
  return { name, usage: 'color', image: { width, height, data: new Uint8Array(width * height * 4) }, editable: true, ...extra } as EditTextureDesc;
}

/** A scene whose texture 0 is an editable 2048 × 2048 floor, 1 a fixed one, 2 an editable normal map, 3 editable bytes. */
function paintRig(textureSize?: (i: number) => { width: number; height: number } | null): Rig {
  const queue = createEditQueue(), applier = fakeApplier();
  const textures = [
    image('floor', 2048, 2048), image('fixed', 64, 64, { editable: false }), image('normals', 64, 64, { usage: 'normal' }),
    { name: 'png', usage: 'color', bytes: new Uint8Array(8), mime: 'image/png', editable: true } as EditTextureDesc,
  ];
  const editor = createSceneEditor(queue, ledgerFromContent({ textures, materials: [material('floor', { colorTexture: 0 })], meshes: [mesh('floor', [0])] }), applier, { textureSize });
  return { queue, editor, applier, live: { meshes: [], materials: [] } };
}

test('a scene description may name a texture editable, for the edits that write to it later', () => {
  // Written as a literal of the public type: the compiler refuses a field the type does not name.
  const scene: SceneContent = {
    meshes: [], textures: [{ name: 'floor', usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64) }, editable: true }],
  };
  assert.equal(ledgerFromContent(scene).textures[0]?.editable, true);
});

test('a 32 × 32 patch from padded source rows is captured tightly packed: 4096 bytes', async () => {
  const r = paintRig();
  const e = r.editor.edit();
  // The patch sits at (16, 8) of a 40-texel-wide source surface whose rows are padded to 256 bytes, after a 12-byte header.
  const stride = 256, offset = 12 + 8 * stride + 16 * 4, src = new Uint8Array(12 + 64 * stride);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) src.set([x, y, 7, 255], offset + y * stride + x * 4);
  e.writeTextureRegion(0, { x: 100, y: 200, width: 32, height: 32 }, src, { offset, bytesPerRow: stride });
  src.fill(0);
  const done = e.commit();
  await flush();
  const [w] = r.applier.prepares[0].plan.writeTextures;
  assert.deepEqual({ ...w, data: w.data.byteLength }, { texture: 0, x: 100, y: 200, width: 32, height: 32, data: 4096 });
  assert.deepEqual([...w.data.subarray(0, 4)], [0, 0, 7, 255]);
  assert.deepEqual([...w.data.subarray((31 * 32 + 5) * 4, (31 * 32 + 5) * 4 + 4)], [5, 31, 7, 255], 'row 31, texel 5: the source was copied when staged');
  await prepareAndPublish(r, 'p');
  assert.equal((await done).revision, 1);
});

test('a patch may touch the bottom-right corner; one texel past it is refused', () => {
  const e = paintRig().editor.edit();
  const data = new Uint8Array(32 * 32 * 4);
  e.writeTextureRegion(0, { x: 2016, y: 2016, width: 32, height: 32 }, data);
  assert.throws(() => e.writeTextureRegion(0, { x: 2017, y: 2016, width: 32, height: 32 }, data),
    /texture 0 \('floor'\): the rectangle 32 × 32 at \(2017, 2016\) does not lie inside the 2048 × 2048 image/);
  assert.throws(() => e.writeTextureRegion(0, { x: 0, y: 0, width: 0, height: 32 }, data), /does not lie inside/);
  assert.throws(() => e.writeTextureRegion(0, { x: 0.5, y: 0, width: 1, height: 1 }, data), /x 0.5 is not an integer/);
});

test('a second patch with a bad stride is refused, and aborting the edit leaves the image as it was', async () => {
  const r = paintRig();
  const e = r.editor.edit();
  e.writeTextureRegion(0, { x: 0, y: 0, width: 32, height: 32 }, new Uint8Array(4096));
  assert.throws(() => e.writeTextureRegion(0, { x: 64, y: 0, width: 32, height: 32 }, new Uint8Array(8192), { bytesPerRow: 100 }),
    /bytesPerRow 100 is not an integer from 128 \(the rectangle's 32 texels × 4 bytes\) to 2\^32 − 1/);
  assert.throws(() => e.writeTextureRegion(0, { x: 64, y: 0, width: 32, height: 32 }, new Uint8Array(4095)),
    /the source layout reads 4096 bytes \(offset 0, 32 rows 128 bytes apart\) from 4095/);
  assert.throws(() => e.writeTextureRegion(0, { x: 64, y: 0, width: 32, height: 32 }, [0, 0] as unknown as Uint8Array), /must be a Uint8Array or Uint8ClampedArray/);
  e.abort();
  await flush();
  assert.equal(r.applier.prepares.length, 0, 'nothing reaches the backend');
  assert.equal(r.editor.revision, 0);
});

test('only editable RGBA8 textures take writes, and one decoded from bytes once its size is known', () => {
  const data = new Uint8Array(4);
  assert.throws(() => paintRig().editor.edit().writeTextureRegion(1, { x: 0, y: 0, width: 1, height: 1 }, data),
    /texture 1 \('fixed'\) is not editable; create it with editable: true to write to it/);
  assert.throws(() => paintRig().editor.edit().writeTextureRegion(2, { x: 0, y: 0, width: 1, height: 1 }, data),
    /texture 2 \('normals'\) is a normal texture, stored in two channels/);
  assert.throws(() => paintRig().editor.edit().writeTextureRegion(3, { x: 0, y: 0, width: 1, height: 1 }, data),
    /texture 3 \('png'\) is decoded from bytes and its size is not known yet/);
  const sized = paintRig(i => i === 3 ? { width: 16, height: 8 } : null).editor.edit();
  sized.writeTextureRegion(3, { x: 15, y: 7, width: 1, height: 1 }, data);
  assert.throws(() => sized.writeTextureRegion(3, { x: 0, y: 8, width: 1, height: 1 }, data), /inside the 16 × 8 image/);
  // The decoded size is the published image's: another image from bytes has no size until its edit publishes.
  sized.replaceTexture(3, { name: 'png', usage: 'color', bytes: new Uint8Array(16), mime: 'image/png', editable: true } as EditTextureDesc);
  assert.throws(() => sized.writeTextureRegion(3, { x: 0, y: 0, width: 1, height: 1 }, data), /texture 3 \('png'\) is decoded from bytes and its size is not known yet/);
});

test('writes keep their staging order; a replacement drops the writes staged before it and sizes the later ones', async () => {
  const r = paintRig();
  const e = r.editor.edit();
  const px = (v: number): Uint8Array => new Uint8Array(16).fill(v);
  e.writeTextureRegion(0, { x: 0, y: 0, width: 2, height: 2 }, px(1));
  e.writeTextureRegion(0, { x: 1, y: 1, width: 2, height: 2 }, px(2));
  e.replaceTexture(0, image('floor', 64, 64));
  assert.throws(() => e.writeTextureRegion(0, { x: 100, y: 0, width: 2, height: 2 }, px(3)), /inside the 64 × 64 image/);
  e.writeTextureRegion(0, { x: 62, y: 62, width: 2, height: 2 }, px(4));
  e.writeTextureRegion(0, { x: 61, y: 61, width: 2, height: 2 }, px(5));
  e.commit();
  await flush();
  const plan = r.applier.prepares[0].plan;
  assert.deepEqual(plan.writeTextures.map(w => [w.x, w.data[0]]), [[62, 4], [61, 5]]);
  assert.equal(plan.replaceTextures.length, 1);
});

test('a write staged on what a queued edit makes is refused at the head if that edit failed', async () => {
  const r = paintRig();
  const a = r.editor.edit();
  a.replaceTexture(0, image('floor', 4096, 4096));
  const doneA = a.commit();
  const b = r.editor.edit();
  b.writeTextureRegion(0, { x: 3000, y: 0, width: 1, height: 1 }, new Uint8Array(4));
  const doneB = b.commit();
  await flush();
  r.applier.prepares[0].reject(new Error('out of memory'));
  await assert.rejects(doneA, /out of memory/);
  await assert.rejects(doneB, /edit 2: writeTextureRegion: texture 0 \('floor'\): the rectangle 1 × 1 at \(3000, 0\) does not lie inside the 2048 × 2048 image/);
});

// ---------------------------------------------------------------------------
// Vertex updates of mutable meshes

function grid(n: number, height: (x: number, z: number) => number, ranges?: MeshDesc): MeshDesc {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) { positions.push(x, height(x, z), z); uvs.push(x / (n - 1), z / (n - 1)); }
  for (let z = 0; z + 1 < n; z++) {
    for (let x = 0; x + 1 < n; x++) { const a = z * n + x; indices.push(a, a + n, a + 1, a + 1, a + n, a + n + 1); }
  }
  return buildMesh({
    name: 'terrain', positions, uvs, indices, mutable: true,
    ranges: ranges ?? { aabbMin: [0, -4, 0], aabbMax: [n - 1, 4, n - 1], uvMin: [0, 0], uvMax: [1, 1] },
  });
}

function terrainRig(statics: readonly EditStaticDesc[] = [{ mesh: 0, merge: false }]): Rig {
  const queue = createEditQueue(), applier = fakeApplier();
  const editor = createSceneEditor(queue, ledgerFromContent({ meshes: [grid(64, () => 0)], statics }), applier);
  return { queue, editor, applier, live: { meshes: [], materials: [] } };
}

test('a vertex update of a 64 × 64 terrain uploads only the runs of vertices that changed', async () => {
  const r = terrainRig();
  const flat = r.editor.published.meshes[0]!.desc;
  // Raise a 3 × 3 patch at (20..22, 30..32): it and the generated normals and tangents around it change.
  const bumped = grid(64, (x, z) => x >= 20 && x <= 22 && z >= 30 && z <= 32 ? 1 : 0, flat);
  const e = r.editor.edit();
  e.updateMesh(0, bumped);
  const done = e.commit();
  await flush();
  const [u] = r.applier.prepares[0].plan.updateMeshes;
  assert.equal(u.index, 0);
  assert.equal(u.desc, bumped);
  const rows: number[] = [];
  for (let k = 0; k < u.vertices.length; k += 2) {
    const first = u.vertices[k], count = u.vertices[k + 1];
    assert.ok(count > 0 && (k === 0 || first > u.vertices[k - 2] + u.vertices[k - 1]), 'runs ascend and do not touch');
    assert.equal(Math.floor(first / 64), Math.floor((first + count - 1) / 64), 'one row of the grid per run here');
    rows.push(Math.floor(first / 64));
    for (let v = first; v < first + count; v++) {
      const x = v % 64, z = Math.floor(v / 64);
      assert.ok(x >= 19 && x <= 23 && z >= 29 && z <= 33, `vertex (${x}, ${z}) is next to the patch`);
    }
  }
  assert.deepEqual(rows, [29, 30, 31, 32, 33]);
  const bytes = (u.vertices.length > 0 ? [...u.vertices].filter((_, k) => k % 2 === 1).reduce((a, b) => a + b, 0) : 0) * 24;
  assert.ok(bytes <= 5 * 5 * 24 && bytes < flat.vertices.byteLength / 100, `${bytes} of ${flat.vertices.byteLength} vertex bytes`);
  assert.deepEqual(u.secondaryUv, new Uint32Array(0));
  await prepareAndPublish(r, 'p');
  await done;
  assert.equal(r.editor.published.meshes[0]!.desc, bumped);
});

test('an update keeps the mesh\'s vertices, triangles and ranges, and its vertices out of merged statics', () => {
  const r = terrainRig();
  const flat = r.editor.published.meshes[0]!.desc;
  const e = r.editor.edit();
  assert.throws(() => e.updateMesh(0, grid(64, () => 0, { ...flat, aabbMax: [63, 5, 63] } as MeshDesc)),
    /updateMesh: mesh 0 \('terrain'\): the update's aabbMax is \[63, 5, 63\], the mesh's \[63, 4, 63\]; build it with the mesh as its ranges/);
  assert.throws(() => e.updateMesh(0, { ...grid(64, () => 0, flat), mutable: undefined } as unknown as MeshDesc), /the update is not built with mutable: true/);
  assert.throws(() => e.updateMesh(0, grid(63, () => 0, flat)), /the update has 3969 vertices, the mesh 4096; an update keeps the vertices/);
  const flipped = grid(64, () => 0, flat), idx = new Uint16Array(flipped.indices.buffer.slice(0));
  [idx[0], idx[1]] = [idx[1], idx[0]];
  assert.throws(() => e.updateMesh(0, { ...flipped, indices: new Uint8Array(idx.buffer) }), /the update's triangles differ from the mesh's/);
  const fixed = terrainRig([{ mesh: 0, merge: false }, { mesh: 0, group: 2 }]);
  assert.throws(() => fixed.editor.edit().updateMesh(0, grid(64, () => 0, flat)),
    /updateMesh: mesh 0 \('terrain'\) is merged into static geometry \(static 1 in group 2\); place it with merge: false to update its vertices/);
  const plain = rig();
  assert.throws(() => plain.editor.edit().updateMesh(0, mesh('floor', [0])), /mesh 0 \('floor'\) was not built with mutable vertices/);
  const same = grid(64, () => 0, flat), sm = same.submeshes[0];
  assert.throws(() => e.updateMesh(0, { ...same, submeshes: [{ ...sm, indexCount: sm.indexCount - 3 }] }),
    /submesh 0 covers indices 0 \+ 23811, the mesh's 0 \+ 23814; an update keeps the submeshes/);
});

test('updates in one edit add up from the published mesh; a replacement takes them over', async () => {
  const r = terrainRig();
  const flat = r.editor.published.meshes[0]!.desc;
  const e = r.editor.edit();
  e.updateMesh(0, grid(64, (x, z) => x === 5 && z === 5 ? 2 : 0, flat));
  const back = grid(64, () => 0, flat);
  e.updateMesh(0, back);
  e.commit();
  await flush();
  const plan = r.applier.prepares[0].plan;
  assert.deepEqual(plan.updateMeshes.map(u => [u.index, u.desc === back, u.vertices.length]), [[0, true, 0]], 'raised and lowered again: nothing to upload');
  await prepareAndPublish(r, 'p');
  const e2 = r.editor.edit();
  const replaced = grid(64, () => 1, flat);
  e2.updateMesh(0, grid(64, (x) => x === 1 ? 1 : 0, flat));
  e2.replaceMesh(0, replaced);
  e2.commit();
  await flush();
  const plan2 = r.applier.prepares[1].plan;
  assert.deepEqual(plan2.updateMeshes, []);
  assert.deepEqual(plan2.replaceMeshes, [{ index: 0, desc: replaced }]);
});

test('the report carries the bytes the backend\'s prepare wrote; an applier that does not say reports 0', async () => {
  const r = rig();
  const counted: EditApplier<string> = { ...r.applier, uploadBytes: (prepared) => prepared.length * 100 };
  const editor = createSceneEditor(r.queue, ledgerFromContent(content()), counted);
  const e = editor.edit();
  e.addTextures([texture('more')]);
  const done = e.commit();
  await flush();
  r.applier.prepares[0].resolve('12345');
  await flush();
  publishEdits(r.queue);
  assert.equal((await done).uploadBytes, 500);
  const plain = r.editor.edit();
  plain.addTextures([texture('more')]);
  const plainDone = plain.commit();
  await prepareAndPublish(r, 'x');
  assert.equal((await plainDone).uploadBytes, 0);
});

test('a failed or aborted edit reports no bytes: its commit rejects, and the prepared bytes are not read', async (t) => {
  holdEditTimer(t);
  const r = rig();
  let read = 0;
  const counted: EditApplier<string> = { ...r.applier, uploadBytes: () => { read++; return 1; } };
  const editor = createSceneEditor(r.queue, ledgerFromContent(content()), counted);
  const failing = editor.edit();
  failing.addTextures([texture('a')]);
  const failed = failing.commit();
  await flush();
  r.applier.prepares[0].reject(new Error('upload failed'));
  await assert.rejects(failed, /upload failed/);
  failing.abort();
  const aborting = editor.edit();
  aborting.addTextures([texture('b')]);
  const aborted = aborting.commit();
  await flush();
  r.applier.prepares[1].resolve('prepared');
  await flush();
  aborting.abort();
  await assert.rejects(aborted);
  publishEdits(r.queue);
  assert.equal(read, 0);
  assert.deepEqual(r.applier.discarded, ['prepared']);
});

test('the textures a material\'s hook samples are its references: counted, held against a release, and mapped', () => {
  const hooked = material('swaying', { hook: 'sway', hookTextures: { noise: 0, mask: 1 } } as Partial<MaterialDesc>);
  const l = ledgerFromContent({ textures: [texture('noise'), texture('mask'), texture('spare')], materials: [hooked], meshes: [mesh('m', [0])] });
  assert.deepEqual(l.textureRefs, [1, 1, 0]);
  sameCounts(l);
  const ctx = {};
  assert.throws(() => release(l, { textures: [0] }, null, ctx), /texture 0 \('noise'\) is used by material 0; release them first/);
  assert.deepEqual(release(l, { textures: [2] }, null, ctx).textures, [2]);
  assert.deepEqual(mapMaterialTextures(hooked, (i) => i + 10).hookTextures, { noise: 10, mask: 11 });
});

test('a list of statics too long for the arguments of one call commits and publishes', async (t) => {
  holdEditTimer(t);
  const r = rig();
  const e = r.editor.edit();
  e.addStatics(Array.from({ length: 200_000 }, () => ({ mesh: 0 })));
  const done = e.commit();
  await prepareAndPublish(r, 'p');
  await done;
  assert.equal(r.editor.published.statics.size, 200_000);
  r.editor.edit().abort();
});

test('a commit that throws rejects and leaves a failed edit; the scene takes the next edit and a retry publishes', async (t) => {
  holdEditTimer(t);
  let broken = true;
  const r = rig([], createEditQueue(), { checks: { settle() { if (broken) throw new Error('thrown on purpose'); } } });
  const e = r.editor.edit();
  e.addMeshes([mesh('wall', [0], { secondaryUv: new Uint8Array(0) })]);
  await assert.rejects(e.commit(), /thrown on purpose/);
  assert.equal(e.state, 'failed');
  r.editor.edit().abort();
  await assert.rejects(e.commit(), /thrown on purpose/);
  broken = false;
  const done = e.commit();
  await prepareAndPublish(r, 'p');
  await done;
  assert.equal(e.state, 'published');
});

test('with no frame yet, 13 commits in a row each publish as soon as they are prepared, with no timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = rig();
  for (let i = 0; i < 13; i++) {
    const e = r.editor.edit();
    e.addStatics([{ mesh: 0 }]);
    const done = e.commit();
    await flush();
    r.applier.prepares[i].resolve(`p${i}`);
    await flush();
    assert.equal(e.state, 'published', `edit ${i}`);
    assert.equal(r.queue.timer, null);
    assert.equal((await done).revision, i + 1);
  }
});

test('a prepared edit waits for a frame up to 50 ms after the last one, and publishes at once after that', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 1000);
  const r = rig();
  for (const [age, state] of [[PUBLISH_WITHOUT_FRAME_MS, 'ready'], [PUBLISH_WITHOUT_FRAME_MS + 1, 'published']] as const) {
    r.queue.framed = 1000 - age;
    const e = r.editor.edit();
    e.addStatics([{ mesh: 0 }]);
    void e.commit();
    await flush();
    r.applier.prepares.at(-1)!.resolve('p');
    await flush();
    assert.equal(e.state, state, `${age} ms`);
    publishEdits(r.queue);
  }
});
