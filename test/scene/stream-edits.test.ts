// World streaming through scene edits: the streamer (streaming.ts) and its edit target (stream-edits.ts) on the scene
// editor (edits.ts) with a backend whose prepares the tests delay, fail or let through, published between frames as the
// engine would. Every frame each region that draws a level has exactly that level's statics in the published scene.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { bakeScaledStatics } from '../../src/render/scaled-statics.ts';
import type { MaterialDesc, MeshDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';
import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { countReferences, ledgerFromContent } from '../../src/scene/edit-ledger.ts';
import type { EditPlan } from '../../src/scene-contract/edit-plan.ts';
import { createEditQueue, createSceneEditor, publishEdits, type EditApplier } from '../../src/scene/edits.ts';
import { createEditStreamTarget, type EditStreamTarget, type StreamLevelContent } from '../../src/scene/stream-edits.ts';
import { createWorldStreamer, distancePolicy, heightPolicy, type StreamPolicy, type StreamRegionDesc, type WorldStreamer } from '../../src/scene/streaming.ts';

function mesh(name: string, materials: readonly number[]): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 0, vertices: new Uint8Array(0), indices: new Uint8Array(0), indexFormat: 'uint16',
    aabbMin: [0, 0, 0], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: materials.map((material) => ({ firstIndex: 0, indexCount: 0, material })),
  };
}
const texture = (name: string): TextureDesc => ({ name, usage: 'color', image: { width: 1, height: 1, data: new Uint8Array(4) } });

/**
 * Level `level` of region `r`: its own texture, and the shared texture of each boundary it touches (key 'edge:<a>-<b>'),
 * one material on them, one mesh, two statics.
 */
function levelContent(r: number, level: number, edges: readonly string[] = []): StreamLevelContent {
  const textures = [texture(`r${r}.l${level}`), ...edges.map((e) => texture(e))];
  return {
    textures,
    textureKeys: [null, ...edges],
    materials: [{ name: `r${r}.l${level}`, colorTexture: 0, ...(edges.length > 0 ? { emissiveTexture: 1 } : {}) } as MaterialDesc],
    meshes: [mesh(`r${r}.l${level}`, [0])],
    statics: [{ mesh: 0, position: [r * 10, 0, 0] }, { mesh: 0, position: [r * 10 + 5, 0, 0] }],
  };
}

interface Held { plan: EditPlan; resolve(): void; reject(e: Error): void }

/** The scene: a ground the game built; the editor over it; a backend whose prepares settle as the test says. */
function scene() {
  const queue = createEditQueue();
  const initial = ledgerFromContent({ textures: [], materials: [{ name: 'ground' }], meshes: [mesh('ground', [0])], statics: [{ mesh: 0 }] });
  const held: Held[] = [];
  const published: EditPlan[] = [], discarded: EditPlan[] = [];
  let hold: ((plan: EditPlan) => 'hold' | 'fail' | 'pass') = () => 'pass';
  const live = { meshes: [] as number[], materials: [] as number[] };
  const applier: EditApplier<EditPlan> = {
    prepare(plan) {
      const how = hold(plan);
      if (how === 'fail') return Promise.reject(new Error(`upload of revision ${plan.revision} failed`));
      if (how === 'pass') return Promise.resolve(plan);
      return new Promise<EditPlan>((resolve, reject) => held.push({ plan, resolve: () => resolve(plan), reject }));
    },
    publish(prepared) { published.push(prepared); },
    discard(prepared) { discarded.push(prepared); },
  };
  const editor = createSceneEditor(queue, initial, applier, {
    countLive(meshes, materials) {
      live.meshes.forEach((n, i) => { if (n) meshes[i] += n; });
      live.materials.forEach((n, i) => { if (n) materials[i] += n; });
    },
  });
  return { queue, editor, held, published, discarded, live, setHold: (f: typeof hold) => { hold = f; } };
}

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Rooms 10 m long down −Z, each with the boundary to the next. */
const ROOMS: StreamRegionDesc[] = Array.from({ length: 6 }, (_, k) => ({ name: `room${k}`, min: [-2, 0, -10 * (k + 1)], max: [2, 4, -10 * k], levels: 2 }));
const roomEdges = (k: number): string[] => [...(k > 0 ? [`edge:${k - 1}-${k}`] : []), ...(k < ROOMS.length - 1 ? [`edge:${k}-${k + 1}`] : [])];

function cameraAt(z: number, x = 0): Camera {
  const cam = createCamera({ fovY: 1.2, near: 0.1 });
  lookAt(cam, x, 2, z, x, 2, z - 1);
  updateCamera(cam, 16 / 9);
  return cam;
}

function world(policy: StreamPolicy, regions = ROOMS, edges = roomEdges) {
  const s = scene();
  // Every edit the target opens, to check that none is left failed (holding its reserved indices).
  const edits: ReturnType<typeof s.editor.edit>[] = [];
  const open = s.editor.edit.bind(s.editor);
  const editor = Object.assign(Object.create(s.editor), { edit: () => { const e = open(); edits.push(e); return e; } }) as typeof s.editor;
  const target = createEditStreamTarget(editor);
  const streamer = createWorldStreamer<StreamLevelContent>({
    regions, policy, target, startsPerUpdate: 4, maxLoads: 8,
    source: { load: async (r, level) => levelContent(r, level, edges(r)), uploadBytes: (c) => c.textures.length * 4 },
    retryDelay: 0.05, retryMax: 0.2,
  });
  /** One frame: the game's update, the load phase's turns, then the publish point between frames. */
  const frame = async (camera: Camera): Promise<void> => {
    streamer.update(camera, 1080, 1 / 60);
    await flush();
    await flush();
    publishEdits(s.queue);
    await flush();
    check(s.editor, streamer, target, regions.length);
  };
  return { ...s, target, streamer, frame, edits };
}

/** Each region drawing a level has that level's two statics in the published scene, and nothing else of its own. */
function check(editor: ReturnType<typeof scene>['editor'], streamer: WorldStreamer, target: EditStreamTarget, n: number): void {
  const l = editor.published;
  for (let r = 0; r < n; r++) {
    const level = streamer.drawn(r), p = target.placement(r);
    if (level < 0) { assert.equal(p, null, `region ${r} draws nothing`); continue; }
    assert.ok(p, `region ${r} has a placement`);
    const statics = [...(l.groups.get(p.group) ?? [])].map((i) => l.statics.get(i)!);
    assert.equal(statics.length, 2, `region ${r} level ${level}: its statics`);
    for (const s of statics) assert.equal(l.meshes[s.desc.mesh]!.desc.name, `r${r}.l${level}`, `region ${r}: the statics place level ${level}`);
    // Its mesh draws with its own material, which samples its own texture first.
    const m = l.meshes[p.meshes[0]]!.desc, material = l.materials[m.submeshes[0].material]!.desc;
    assert.deepEqual([m.submeshes[0].material, material.name, material.colorTexture], [p.materials[0], `r${r}.l${level}`, p.textures[0]], `region ${r}: its records`);
  }
  const fresh = countReferences(l);
  assert.deepEqual([l.meshRefs, l.materialRefs, l.textureRefs], [fresh.meshRefs, fresh.materialRefs, fresh.textureRefs], 'reference counts');
}

/** Groups of statics the target placed (the ground's group 0 aside). */
const regionGroups = (w: ReturnType<typeof world>): number[] => [...w.editor.published.groups.keys()].filter((g) => g !== 0);

test('walking through the rooms, every frame shows each streamed room at its level, swapped in one step', async () => {
  const w = world(distancePolicy([8, 25]));
  for (let z = 1; z > -55; z -= 0.75) await w.frame(cameraAt(z));
  for (let z = -55; z < 1; z += 1.5) await w.frame(cameraAt(z));
  assert.ok(w.streamer.stats.published > 10, `${w.streamer.stats.published} published`);
  // No publish ever showed two levels of a room, or none while the other loaded: check() ran after each one.
  for (const plan of w.published) assert.ok(plan.addStatics.descs.length % 2 === 0);
  assert.deepEqual(w.discarded, []);
  assert.equal(w.streamer.stats.failures, 0);
});

test('a finer level whose upload takes several frames: the coarser level draws until the swap publishes', async () => {
  const w = world(distancePolicy([5, 30], 1.1), ROOMS.slice(0, 1), () => []);
  await w.frame(cameraAt(20));
  await w.frame(cameraAt(20));
  assert.equal(w.streamer.drawn(0), 1);
  const before = w.target.placement(0)!;
  w.setHold((plan) => (plan.addMeshes.descs.some((m) => m.name === 'r0.l0') ? 'hold' : 'pass'));
  for (let f = 0; f < 8; f++) {
    await w.frame(cameraAt(4));
    assert.equal(w.streamer.drawn(0), 1, `frame ${f}`);
  }
  assert.equal(w.held.length, 1);
  // The swap's plan releases level 1 and adds level 0 together.
  const plan = w.held[0].plan;
  assert.deepEqual([plan.release.meshes, plan.addMeshes.descs.map((m) => m.name)], [before.meshes, ['r0.l0']]);
  w.held[0].resolve();
  await w.frame(cameraAt(4));
  assert.equal(w.streamer.drawn(0), 0);
  assert.equal(w.editor.published.meshes[before.meshes[0]], null, 'level 1 is gone');
  assert.deepEqual(regionGroups(w), [w.target.placement(0)!.group]);
});

test('turning back aborts the finer level\'s edit: its prepare is discarded and it never publishes', async () => {
  const w = world(distancePolicy([5, 30], 1.1), ROOMS.slice(0, 1), () => []);
  await w.frame(cameraAt(20));
  await w.frame(cameraAt(20));
  w.setHold(() => 'hold');
  await w.frame(cameraAt(4));
  await w.frame(cameraAt(4));
  assert.equal(w.held.length, 1);
  await w.frame(cameraAt(8));
  assert.equal(w.streamer.stats.publishesCancelled, 1);
  // The prepare finishes after all: it is discarded, never published.
  w.held[0].resolve();
  await w.frame(cameraAt(8));
  await w.frame(cameraAt(8));
  assert.deepEqual(w.discarded.map((p) => p.addMeshes.descs.map((m) => m.name)), [['r0.l0']]);
  assert.ok(!w.published.some((p) => p.addMeshes.descs.some((m) => m.name === 'r0.l0')));
  assert.equal(w.streamer.drawn(0), 1);
});

test('a failed upload keeps the drawn level, gives the edit up, and is tried again until it succeeds', async () => {
  const w = world(distancePolicy([5, 30], 1.1), ROOMS.slice(0, 1), () => []);
  await w.frame(cameraAt(20));
  await w.frame(cameraAt(20));
  let failures = 2;
  w.setHold((plan) => (plan.addMeshes.descs.some((m) => m.name === 'r0.l0') && failures-- > 0 ? 'fail' : 'pass'));
  for (let f = 0; f < 40 && w.streamer.drawn(0) !== 0; f++) await w.frame(cameraAt(4));
  assert.equal(w.streamer.drawn(0), 0);
  assert.equal(w.streamer.stats.failures, 2);
  // The failed edits were given up, not left failed with their indices reserved.
  assert.deepEqual(w.edits.map((e) => e.state), ['published', 'aborted', 'aborted', 'published']);
  assert.deepEqual(regionGroups(w), [w.target.placement(0)!.group]);
});

test('a teleport during an upload: the edit is aborted, and its late prepare cannot publish the region again', async () => {
  const w = world(distancePolicy([12, 30]));
  for (let f = 0; f < 4; f++) await w.frame(cameraAt(1));
  assert.ok(w.streamer.drawn(0) >= 0 && w.streamer.drawn(1) >= 0);
  // Walking on, the next uploads hang (a load, then its swap the frame after); meanwhile the camera jumps 1 km away.
  w.setHold(() => 'hold');
  await w.frame(cameraAt(-11));
  await w.frame(cameraAt(-11));
  const pending = w.held.length;
  assert.ok(pending > 0);
  w.setHold(() => 'pass');
  for (let f = 0; f < 6; f++) await w.frame(cameraAt(1, 1000));
  for (const h of w.held) h.resolve();
  for (let f = 0; f < 6; f++) await w.frame(cameraAt(1, 1000));
  for (let r = 0; r < ROOMS.length; r++) assert.equal(w.streamer.drawn(r), -1);
  assert.deepEqual(regionGroups(w), [], 'nothing of the rooms is left');
  assert.equal(w.discarded.length, pending, 'the hung uploads were discarded when they finished');
  // Back to the baseline: the ground alone.
  const l = w.editor.published;
  assert.deepEqual([l.meshes.filter(Boolean).length, l.materials.filter(Boolean).length, l.textures.filter(Boolean).length, l.statics.size], [1, 1, 0, 1]);
});

test('a texture shared across a boundary is uploaded once, outlives the room that brought it, and goes with the last', async () => {
  // Two rooms: room 0 within reach first, then room 1; both use 'edge:0-1'.
  const regions = ROOMS.slice(0, 2);
  const edges = (k: number): string[] => ['edge:0-1'].concat(k === 0 ? [] : []);
  let wanted = [0, -1];
  const w = world((v) => wanted[v.region], regions, edges);
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  const edge = w.target.shared.get('edge:0-1')!;
  assert.ok(edge >= 0);
  wanted = [0, 0];
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  const added = w.published.flatMap((p) => p.addTextures.descs.map((t) => t.name));
  assert.deepEqual(added.filter((n) => n === 'edge:0-1'), ['edge:0-1'], 'uploaded once');
  assert.equal(w.target.placement(1)!.textures[1], edge, 'room 1 uses the same texture');
  // Room 0 goes: the edge texture stays for room 1.
  wanted = [-1, 0];
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  assert.equal(w.streamer.drawn(0), -1);
  assert.ok(w.editor.published.textures[edge], 'the edge texture outlives room 0');
  assert.equal(w.target.shared.get('edge:0-1'), edge);
  // Room 1 swaps to its coarser level, which shares the edge too: it is claimed again, not uploaded again.
  wanted = [-1, 1];
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  assert.equal(w.streamer.drawn(1), 1);
  assert.equal(w.target.placement(1)!.textures[1], edge);
  // The last room goes: so does the edge.
  wanted = [-1, -1];
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  assert.equal(w.editor.published.textures[edge], null);
  assert.equal(w.target.shared.has('edge:0-1'), false);
});

test('dynamic instances the game keeps hold their assets past a release; releaseRetained frees them once despawned', async () => {
  let wanted = 0;
  const w = world(() => wanted, ROOMS.slice(0, 1), () => []);
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  const p = w.target.placement(0)!;
  // The game spawned an instance of the room's mesh and keeps it.
  w.live.meshes[p.meshes[0]] = 1;
  w.live.materials[p.materials[0]] = 1;
  wanted = -1;
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  assert.equal(w.streamer.drawn(0), -1);
  // The material the instance holds keeps its texture too.
  assert.deepEqual(w.target.retained, { meshes: p.meshes, textures: p.textures, materials: p.materials });
  assert.ok(w.editor.published.meshes[p.meshes[0]], 'kept for the instance');
  // Still in use: nothing to free (the edit would fail at the head); despawned: freed, its texture too.
  w.live.meshes.length = 0;
  w.live.materials.length = 0;
  const freed = w.target.releaseRetained();
  publishEdits(w.queue);
  await flush();
  publishEdits(w.queue);
  assert.equal(await freed, 3);
  assert.equal(w.editor.published.meshes[p.meshes[0]], null);
  assert.deepEqual(w.target.retained, { meshes: [], textures: [], materials: [] });
});

test('hundreds of load and evict cycles return the scene to its baseline; only dead indices grow', async () => {
  const regions: StreamRegionDesc[] = Array.from({ length: 4 }, (_, k) => ({ name: `tile${k}`, min: [k * 10, 0, -10], max: [k * 10 + 10, 4, 0], levels: 2 }));
  const edges = (k: number): string[] => [`edge:${Math.min(k, 2)}`];
  let phase = 0;
  const w = world((v) => (phase % 3 === 2 ? -1 : (v.region + phase) % 2), regions, edges);
  for (let cycle = 0; cycle < 300; cycle++) {
    phase = cycle;
    await w.frame(cameraAt(1, 15));
    await w.frame(cameraAt(1, 15));
  }
  phase = 2;
  for (let f = 0; f < 3; f++) await w.frame(cameraAt(1, 15));
  const l = w.editor.published;
  assert.deepEqual([l.meshes.filter(Boolean).length, l.materials.filter(Boolean).length, l.textures.filter(Boolean).length, l.statics.size], [1, 1, 0, 1]);
  assert.equal(w.target.shared.size, 0);
  // The edit queue publishes one edit a frame: 2 frames a cycle, so at most 600 here.
  assert.ok(w.streamer.stats.published >= 250, `${w.streamer.stats.published} swaps and releases`);
  // Indices are never reused: the ledger's lists grow by what each swap added (a level: 1 mesh, 1 material, 2 textures).
  assert.ok(l.meshes.length > 300 && l.meshes.length < 1300, `${l.meshes.length} mesh indices`);
});

test('the swaps of one update go in one edit, and a key one of them adds is shared with the rest of the batch', async () => {
  // Three rooms appear at once; all use the edge between rooms 0 and 1, and none of it is in the scene yet.
  const regions = ROOMS.slice(0, 3);
  const w = world(() => 0, regions, () => ['edge:shared']);
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  assert.deepEqual([0, 1, 2].map((r) => w.streamer.drawn(r)), [0, 0, 0]);
  assert.equal(w.published.length, 1, 'one edit for three swaps');
  assert.deepEqual(w.published[0].addTextures.descs.filter((t) => t.name === 'edge:shared').length, 1, 'the shared texture added once');
  const edge = w.target.shared.get('edge:shared')!;
  for (let r = 0; r < 3; r++) assert.equal(w.target.placement(r)!.textures[1], edge);
});

test('a room released in the same batch as another claims its shared texture: the texture stays', async () => {
  const s = scene();
  const target = createEditStreamTarget(s.editor);
  const never = new AbortController().signal;
  const room0 = target.show(0, 0, levelContent(0, 0, ['edge:0-1']), -1, never);
  await flush();
  publishEdits(s.queue);
  await room0;
  const edge = target.shared.get('edge:0-1')!;
  // In one tick: room 0 goes, room 1 comes with the same edge. One edit; the claim comes before the release.
  const gone = target.hide(0, 0, never), room1 = target.show(1, 0, levelContent(1, 0, ['edge:0-1']), -1, never);
  await flush();
  publishEdits(s.queue);
  await Promise.all([gone, room1]);
  assert.equal(s.published.length, 2);
  const plan = s.published[1];
  assert.deepEqual([plan.removeStatics.length, plan.addStatics.descs.length, plan.addTextures.descs.map((t) => t.name)], [2, 2, ['r1.l0']]);
  assert.equal(target.placement(1)!.textures[1], edge);
  assert.ok(s.editor.published.textures[edge]);
  assert.equal(target.placement(0), null);
});

test('giving up one swap of a batch aborts the batch, and the others publish in the next', async () => {
  const wanted = [0, 0];
  const w = world((v) => wanted[v.region], ROOMS.slice(0, 2), () => []);
  w.setHold(() => 'hold');
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  assert.equal(w.held.length, 1, 'one batch for both');
  // Room 1 is no longer wanted: its swap is given up, the batch aborted, room 0 staged again.
  wanted[1] = -1;
  w.setHold(() => 'pass');
  await w.frame(cameraAt(1));
  await w.frame(cameraAt(1));
  w.held[0].resolve();
  await w.frame(cameraAt(1));
  assert.deepEqual([w.streamer.drawn(0), w.streamer.drawn(1)], [0, -1]);
  assert.deepEqual(w.published.map((p) => p.addMeshes.descs.map((m) => m.name)), [['r0.l0']]);
  assert.equal(w.discarded.length, 1, 'the first batch was discarded');
  assert.equal(w.streamer.stats.publishesCancelled, 1);
});

test('a level that cannot be staged fails alone; the rest of its batch publishes', async () => {
  const s = scene();
  const target = createEditStreamTarget(s.editor);
  const never = new AbortController().signal;
  const bad: StreamLevelContent = { ...levelContent(1, 0), statics: [{ mesh: 5 }] };
  const shown = target.show(0, 0, levelContent(0, 0), -1, never), refused = target.show(1, 0, bad, -1, never);
  await assert.rejects(refused, /mesh/);
  await flush();
  publishEdits(s.queue);
  await shown;
  assert.ok(target.placement(0));
  assert.equal(target.placement(1), null);
  assert.deepEqual(s.published.map((p) => p.addMeshes.descs.map((m) => m.name)), [['r0.l0']]);
});

test('one batch is in flight at a time: steps asked for meanwhile wait for it, then go together', async () => {
  const s = scene();
  const target = createEditStreamTarget(s.editor);
  const never = new AbortController().signal;
  s.setHold(() => 'hold');
  const first = target.show(0, 0, levelContent(0, 0), -1, never);
  await flush();
  assert.equal(s.held.length, 1);
  const later = [target.show(1, 0, levelContent(1, 0), -1, never), target.show(2, 0, levelContent(2, 0), -1, never)];
  await flush();
  await flush();
  assert.equal(s.held.length, 1, 'the others wait');
  s.setHold(() => 'pass');
  s.held[0].resolve();
  await flush();
  publishEdits(s.queue);
  await first;
  await flush();
  publishEdits(s.queue);
  await Promise.all(later);
  assert.deepEqual(s.published.map((p) => p.addMeshes.descs.map((m) => m.name)), [['r0.l0'], ['r1.l0', 'r2.l0']]);
});

test('beforeRelease once per swap however often it is staged; onKept when the swap then fails or is given up', async () => {
  const s = scene();
  const calls: string[] = [];
  const target = createEditStreamTarget(s.editor, {
    beforeRelease: (r, l) => calls.push(`before ${r}.${l}`), onKept: (r, l) => calls.push(`kept ${r}.${l}`), onShown: (r, l) => calls.push(`shown ${r}.${l}`),
  });
  const never = new AbortController().signal;
  const a = target.show(0, 1, levelContent(0, 1), -1, never), b = target.show(1, 1, levelContent(1, 1), -1, never);
  await flush();
  publishEdits(s.queue);
  await Promise.all([a, b]);
  // Room 0 swaps to level 0 with room 1, whose swap is given up: the batch goes again without it.
  s.setHold(() => 'hold');
  const give = new AbortController();
  const swap0 = target.show(0, 0, levelContent(0, 0), 1, never), swap1 = target.show(1, 0, levelContent(1, 0), 1, give.signal);
  await flush();
  s.setHold(() => 'pass');
  give.abort();
  await assert.rejects(swap1, /given up/);
  s.held[0].resolve();
  await flush();
  publishEdits(s.queue);
  await swap0;
  // An upload that fails keeps the level drawn.
  s.setHold(() => 'fail');
  await assert.rejects(target.hide(0, 0, never), /failed/);
  assert.deepEqual(calls, ['shown 0.1', 'shown 1.1', 'before 0.1', 'before 1.1', 'kept 1.1', 'shown 0.0', 'before 0.0', 'kept 0.0']);
  assert.ok(target.placement(0) && target.placement(1));
});

test('a texture retained for the game is not shared again: a later level adds its own', async () => {
  const s = scene();
  const target = createEditStreamTarget(s.editor);
  const never = new AbortController().signal;
  const first = target.show(0, 0, levelContent(0, 0, ['edge:k']), -1, never);
  await flush();
  publishEdits(s.queue);
  await first;
  const p = target.placement(0)!;
  // The game holds the room's material: its textures stay with it when the room goes.
  s.live.materials[p.materials[0]] = 1;
  const gone = target.hide(0, 0, never);
  await flush();
  publishEdits(s.queue);
  await gone;
  assert.ok(target.retained.textures.includes(p.textures[1]));
  assert.equal(target.shared.has('edge:k'), false);
  const again = target.show(1, 0, levelContent(1, 0, ['edge:k']), -1, never);
  await flush();
  publishEdits(s.queue);
  await again;
  assert.notEqual(target.placement(1)!.textures[1], p.textures[1]);
  assert.deepEqual(s.published[2].addTextures.descs.map((t) => t.name), ['r1.l0', 'edge:k']);
});

test('a level asked for while a release of its shared texture is in flight adds the texture again once that publishes', async () => {
  const s = scene();
  const target = createEditStreamTarget(s.editor);
  const never = new AbortController().signal;
  const first = target.show(0, 0, levelContent(0, 0, ['edge:k']), -1, never);
  await flush();
  publishEdits(s.queue);
  await first;
  // Room 0's release (which frees the edge) hangs in its upload; meanwhile room 1 wants the edge.
  s.setHold(() => 'hold');
  const gone = target.hide(0, 0, never);
  await flush();
  const room1 = target.show(1, 0, levelContent(1, 0, ['edge:k']), -1, never);
  await flush();
  s.setHold(() => 'pass');
  s.held[0].resolve();
  await flush();
  publishEdits(s.queue);
  await gone;
  await flush();
  publishEdits(s.queue);
  await room1;
  assert.deepEqual(s.published[2].addTextures.descs.map((t) => t.name), ['r1.l0', 'edge:k']);
  assert.equal(target.shared.get('edge:k'), target.placement(1)!.textures[1]);
});

test('an outdoor grid walked through: each tile at its projected level, borders shared with all four neighbours', async () => {
  // 6 × 6 tiles of 20 m; each tile's level texture plus the keys of its four borders.
  const tiles: StreamRegionDesc[] = [];
  for (let z = 0; z < 6; z++) for (let x = 0; x < 6; x++) tiles.push({ name: `t${x},${z}`, min: [x * 20, 0, -20 * (z + 1)], max: [x * 20 + 20, 4, -20 * z], levels: 2 });
  const borders = (r: number): string[] => {
    const x = r % 6, z = Math.floor(r / 6), keys: string[] = [];
    if (x > 0) keys.push(`v${x - 1},${z}`);
    if (x < 5) keys.push(`v${x},${z}`);
    if (z > 0) keys.push(`h${x},${z - 1}`);
    if (z < 5) keys.push(`h${x},${z}`);
    return keys;
  };
  const w = world(heightPolicy({ switchDown: [300], switchUp: [360], releaseBelow: 60, loadAbove: 80 }), tiles, borders);
  // In the scene at every frame: each border once at most, however many tiles use it.
  const once = (): void => {
    const live = w.editor.published.textures.flatMap((t) => (t && /^[vh]\d/.test(t.desc.name ?? '') ? [t.desc.name!] : []));
    assert.equal(new Set(live).size, live.length, `a border twice: ${live.sort().join(' ')}`);
  };
  // Diagonally across and back, looking down −Z.
  for (let s = 0; s <= 60; s++) { await w.frame(cameraAt(5 - s * 2, 10 + s * 1.5)); once(); }
  for (let s = 60; s >= 0; s -= 2) { await w.frame(cameraAt(5 - s * 2, 10 + s * 1.5)); once(); }
  assert.ok(w.streamer.stats.published > 20, `${w.streamer.stats.published} published`);
  // Every shared border in the scene is held by the tiles drawn now, once.
  const l = w.editor.published;
  for (const [key, index] of w.target.shared) {
    assert.ok(l.textures[index], `${key} is in the scene`);
    const users = tiles.flatMap((_, r) => (w.target.placement(r)?.textures.includes(index) ? [r] : []));
    assert.ok(users.length > 0, `${key} is used by a drawn tile`);
  }
});

test('uploadBytes: a level\'s meshes and textures, less the textures the scene already shares by key', async () => {
  const s = scene();
  const target = createEditStreamTarget(s.editor);
  const never = new AbortController().signal;
  const m: MeshDesc = { ...mesh('m', [0]), vertices: new Uint8Array(96), indices: new Uint8Array(12), attributes: [{ name: 'w', size: 1, data: new Uint8Array(32) }] };
  const rgba = (width: number, height: number) => ({ width, height, data: new Uint8Array(width * height * 4) });
  const content: StreamLevelContent = {
    textures: [
      { name: 'chain', usage: 'color', image: rgba(8, 4) },
      { name: 'base', usage: 'orm', mipmaps: false, image: rgba(8, 4) },
      { name: 'encoded', usage: 'emissive', bytes: new Uint8Array(50), mime: 'image/png' },
      { name: 'edge:0-1', usage: 'color', image: rgba(1, 1) },
      { name: 'normals', usage: 'normal', image: rgba(4, 4) },
    ],
    textureKeys: [null, null, null, 'edge:0-1', null],
    materials: [], meshes: [m], statics: [],
  };
  // Mesh 96 + 12 + 32; RGBA8 8 × 4 down to 1 × 1 (128 + 32 + 8 + 4); the base level alone; the encoded length; 1 × 1;
  // a normal map as R and G, 4 × 4 down to 1 × 1 (32 + 8 + 2).
  assert.equal(target.uploadBytes(content), 140 + 172 + 128 + 50 + 4 + 42);
  // The bytes the level gives win (packLevel gives them).
  assert.equal(target.uploadBytes({ ...content, textureBytes: [1, 2, 3, 4, 5] }), 140 + 15);
  assert.throws(() => target.uploadBytes({ ...content, textureBytes: [1] }), /uploadBytes: textureBytes must hold a byte count per texture/);
  // Once a level in the scene brought the edge, a level that shares it does not upload it again.
  const room0 = target.show(0, 0, levelContent(0, 0, ['edge:0-1']), -1, never);
  await flush();
  publishEdits(s.queue);
  await room0;
  assert.equal(target.uploadBytes(content), 140 + 172 + 128 + 50 + 42);
});

test('uploadBytes counts one baked copy per mesh and distinct non-uniform or negative scale', async () => {
  const target = createEditStreamTarget(scene().editor);
  const source = buildMesh({ name: 'plate', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  const content = {
    meshes: [source, { ...source, name: 'second' }], textures: [], materials: [{}],
    statics: [
      { mesh: 0, scale: [2, 1, 1] }, { mesh: 0, scale: [2, 1, 1] }, { mesh: 1, scale: [2, 1, 1] },
      { mesh: 0, scale: -1 }, { mesh: 0, scale: [-1, -1, -1] }, { mesh: 0, scale: [2, 2, 2] }, { mesh: 1, scale: 2 },
    ],
  };
  const estimate = target.uploadBytes(content);
  const baked = await bakeScaledStatics(content, 4, new AbortController().signal);
  assert.equal(baked.meshes.length, 5);
  assert.equal(estimate, 5 * (source.vertices.byteLength + source.indices.byteLength));
  assert.equal(estimate, target.uploadBytes(baked));
});
