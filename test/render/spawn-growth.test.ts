// Scene.spawn when the spawn grows instance storage, under the fake WebGPU of
// fakes.ts: every handle it returns is a live handle of the instance that
// spawn made (its mesh and its tint), distinct from every other live one, and
// setTransform, despawn and attach through it act on that instance. Storage
// starts as small as it can be (dynamicCapacity 1 or 2, jointCapacity 4), so
// spawns grow it again and again: with nothing removed, with removals still
// pending at the spawn (their slots are not free before the flush), with
// removals flushed by a frame (free slots reused first, then growth), for
// opaque, blended, two-submesh and skinned meshes, and for attachment
// parents and children (beyond the 64 rows the attachment table starts with).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import { World, boxShape } from '../../src/physics/index.ts';
import { H } from '../physics/helpers.ts';

function mesh(name: string, layout: 'static' | 'skinned', materials: number[]): MeshDesc {
  const stride = layout === 'skinned' ? 32 : 24;
  // One triangle per submesh: indices [3s, 3s + 3).
  return {
    name, layout, vertexCount: 4, vertices: new Uint8Array(4 * stride),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-0.5, 0, -0.5], aabbMax: [0.5, 1, 0.5], uvMin: [0, 0], uvMax: [1, 1],
    submeshes: materials.map((material, s) => ({ firstIndex: 3 * s, indexCount: 3, material })),
  };
}

function material(name: string, m: Partial<MaterialDesc> = {}): MaterialDesc {
  return {
    name, roughnessFactor: 0.5, ...m,
  };
}

/** Opaque, blended, two-submesh (opaque + blended) and skinned (mask) meshes, a floor and a shadowed light. */
function content(): SceneContent {
  return {
    meshes: [mesh('floor', 'static', [0]), mesh('crate', 'static', [0]), mesh('glass', 'static', [1]), mesh('pair', 'static', [0, 1]), mesh('figure', 'skinned', [2])],
    textures: [],
    materials: [material('stone'), material('glass', { alphaMode: 'blend', baseColorFactor: [1, 1, 1, 0.4] }), material('cloth', { alphaMode: 'mask', doubleSided: true })],
    statics: [{ mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }],
    lights: [{ kind: 'spot', position: [0, 6, 2], direction: [0, -1, -0.2], color: [1, 1, 1], intensity: 50, range: 30, layer: 0, innerAngle: (Math.PI / 4) * 0.8, outerAngle: Math.PI / 4, castShadows: true }],
  };
}

interface Rig { fake: FakeWebGpu; engine: Engine; camera: Camera }

async function rig(): Promise<Rig> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  const camera = engine.createCamera();
  lookAt(camera, 0, 6, 14, 0, 0, 0);
  return { fake, engine, camera };
}

async function withScene(options: Parameters<Engine['createScene']>[1], body: (r: Rig, scene: Scene) => void): Promise<void> {
  const r = await rig();
  try {
    const scene = await r.engine.createScene(content(), options);
    body(r, scene);
    assert.deepEqual(r.fake.misuse, []);
  } finally {
    r.engine.destroy();
    r.fake.restore();
  }
}

let now = 0;
const frame = (r: Rig, scene: Scene): void => r.engine.frame(scene, r.camera, (now += 16.7));

test('setRotation replaces only the orientation, including after storage grows or a slot is reused', async () => {
  await withScene({ dynamicCapacity: 1, stretch: ['crate'] }, (r, scene) => {
    const crate = scene.spawn('crate');
    scene.setPosition(crate, 2, 3, 4);
    scene.setScale(crate, -1, 2, 4);
    scene.spawn('glass');
    const slot = scene.slotOf(crate);
    const transform = scene.transforms.subarray(slot * 8, (slot + 1) * 8);
    const ratios = scene.stretch.subarray(slot * 4, (slot + 1) * 4);
    const quarterTurnComponent = Math.fround(Math.SQRT1_2);
    for (const [component, axis] of (['x', 'y', 'z'] as const).entries()) {
      frame(r, scene);
      assert.equal(scene.internal.dynamic.dirty[slot], 0);
      scene.setRotation(crate, axis, -Math.PI / 2);
      const expected = [2, 3, 4, 4, 0, 0, 0, quarterTurnComponent];
      expected[4 + component] = -quarterTurnComponent;
      assert.deepEqual([...transform], expected);
      assert.deepEqual([...ratios], [-0.25, 0.5, 1, 0]);
      assert.equal(scene.internal.dynamic.dirty[slot], 1);
    }

    scene.despawn(crate);
    frame(r, scene);
    const next = scene.spawn('crate');
    assert.equal(scene.slotOf(next), slot);
    scene.setRotation(crate, 'y', Math.PI);
    assert.deepEqual([...transform], [0, 0, 0, 1, 0, 0, 0, 1]);
  });
});

const KINDS = ['crate', 'glass', 'pair', 'figure'] as const;

test('spawn validates the initial pose before allocating and applies it to new or reused slots', async () => {
  await withScene({ dynamicCapacity: 1, stretch: ['crate'] }, (r, scene) => {
    const first = scene.spawn('crate', { position: [2, 3, 4], euler: [0, Math.PI / 2, 0], scale: [-2, 4, 1] });
    const q = Math.fround(Math.SQRT1_2);
    const slot = scene.slotOf(first);
    const pose = (h: number) => Array.from(scene.transforms.subarray(scene.slotOf(h) * 8, scene.slotOf(h) * 8 + 8));
    assert.deepEqual(pose(first), [2, 3, 4, 4, 0, q, 0, q]);
    assert.deepEqual(Array.from(scene.stretch.subarray(slot * 4, slot * 4 + 3)), [-0.5, 1, 0.25]);
    assert.throws(() => scene.spawn('glass', { scale: [1, 2, 1] }), /stretch/);
    assert.throws(() => scene.spawn('crate', { position: [1, NaN, 0] }), /finite/);
    assert.equal(scene.instancesAlive, 1);
    const second = scene.spawn('glass', { quaternion: [0, 0, 1, 0], scale: 2 });
    assert.deepEqual(pose(second), [0, 0, 0, 2, 0, 0, 1, 0]);
    scene.despawn(first);
    frame(r, scene);
    const reused = scene.spawn('crate', { position: [0, 5, 0] });
    assert.equal(scene.slotOf(reused), slot);
    assert.deepEqual(pose(reused), [0, 5, 0, 1, 0, 0, 0, 1]);
  });
});

test('named transforms and interpolated body poses preserve omitted fields and respect handle generations', async () => {
  await withScene({ stretch: ['crate'] }, (r, scene) => {
    const crate = scene.spawn('crate');
    const slot = scene.slotOf(crate), o = slot * 8;
    const xf = scene.transforms.subarray(o, o + 8);
    scene.setTransform(crate, { position: [1, 2, 3], euler: [0, Math.PI / 2, 0], scale: [-2, 4, 1] });
    const q = Math.fround(Math.SQRT1_2);
    assert.deepEqual([...xf], [1, 2, 3, 4, 0, q, 0, q]);
    scene.setTransform(crate, { quaternion: [1, 0, 0, 0] });
    assert.deepEqual([...xf], [1, 2, 3, 4, 1, 0, 0, 0]);
    assert.throws(() => scene.setTransform(crate, { position: [9, 8, 7], scale: [1, NaN, 1] }), /scale/);
    assert.deepEqual([...xf], [1, 2, 3, 4, 1, 0, 0, 0]);

    const world = new World({ gravity: [0, 0, 0] });
    const body = world._createBody({ shape: boxShape(1, 1, 1), position: [7, 0, 0], centerOfMass: [1, 0, 0], velocity: [3, 0, 0] });
    world.step(1.5 * world.config.timestep);
    frame(r, scene);
    assert.equal(scene.syncBody(crate, world, body), true);
    assert.equal(scene.internal.dynamic.dirty[slot], 1);
    const blendedX = xf[0];
    scene.syncBody(crate, world, body, false);
    assert.ok(7 < blendedX && blendedX < xf[0]);
    assert.deepEqual([...xf.subarray(1)], [0, 0, 4, 0, 0, 0, 1]);
    assert.deepEqual([...scene.stretch.subarray(slot * 4, slot * 4 + 3)], [-0.5, 1, 0.25]);
    H(world).destroyBody(body);
    const replacement = world._createBody({ position: [99, 99, 99] });
    const before = xf.slice();
    assert.equal(scene.syncBody(crate, world, body), false);
    assert.deepEqual(xf, before);
    scene.despawn(crate);
    assert.equal(scene.syncBody(crate, world, replacement), false);
  });
});

/** What the test expects of one instance it spawned. */
interface Expected { handle: number; mesh: number; tint: number; xf: number[] }

/**
 * The game's side: spawns (each with a tint of its own), moves, despawns, and checks every
 * instance it holds against what it did to it.
 */
function model(scene: Scene) {
  const live = new Map<number, Expected>();
  const dead: number[] = [];
  let made = 0;
  const transformOf = (k: number): number[] => {
    const a = k * 0.37, qy = Math.sin(a / 2), qw = Math.cos(a / 2);
    // px py pz scale | qx qy qz qw (the transforms layout).
    return [k % 17 - 8, 0.5 + (k % 5) * 0.25, 0 - (k % 13), 0.5 + (k % 7) / 8, 0, qy, 0, qw];
  };
  const spawn = (kind: (typeof KINDS)[number]): number => {
    const k = made++;
    // An exact float32 per spawn, so the slot's tint names the spawn that filled it.
    const tint = (k + 1) / 4096;
    const opts = kind === 'figure' ? { jointOffset: scene.allocateJoints(24), tint: [tint, 1, 1, 1] } : { tint: [tint, 1, 1, 1] };
    const h = scene.spawn(kind, opts);
    assert.ok(Number.isInteger(h) && h > 0, `spawn ${k} (${kind}) returned ${h}`);
    assert.ok(scene.isAlive(h), `spawn ${k} (${kind}): handle ${h} is alive`);
    assert.ok(!live.has(h), `spawn ${k} (${kind}): handle ${h} is already held by a live instance`);
    const xf = transformOf(k);
    scene.setTransform(h, xf[0], xf[1], xf[2], xf[4], xf[5], xf[6], xf[7], xf[3]);
    live.set(h, { handle: h, mesh: scene.meshIndex(kind), tint, xf: xf.map(Math.fround) });
    return h;
  };
  const despawn = (h: number): void => {
    assert.ok(scene.despawn(h), `despawn ${h}`);
    assert.ok(!scene.isAlive(h));
    live.delete(h);
    dead.push(h);
  };
  /** Every held handle names its own instance: alive, its own slot, its mesh, its tint, its transform; every despawned one is dead. */
  const check = (where: string): void => {
    const dyn = scene.internal.dynamic, transforms = scene.transforms, slots = new Set<number>();
    for (const e of live.values()) {
      const slot = scene.slotOf(e.handle);
      assert.ok(slot > 0, `${where}: handle ${e.handle} has a slot`);
      assert.ok(!slots.has(slot), `${where}: slot ${slot} named by two live handles`);
      slots.add(slot);
      assert.equal(dyn.mesh[slot], e.mesh, `${where}: handle ${e.handle} draws its own mesh`);
      assert.equal(dyn.tint[slot * 4], e.tint, `${where}: handle ${e.handle} is the instance spawned with its tint`);
      assert.deepEqual([...transforms.subarray(slot * 8, slot * 8 + 8)], e.xf, `${where}: handle ${e.handle} holds the transform written through it`);
    }
    for (const h of dead) assert.ok(!scene.isAlive(h), `${where}: despawned handle ${h} stays dead`);
    assert.equal(scene.instancesAlive, live.size, `${where}: instances alive`);
  };
  return { live, spawn, despawn, check, get made() { return made; } };
}

test('every spawn that grows instance storage returns a live handle of its own instance (opaque, blended, two-submesh, skinned)', async () => {
  await withScene({ dynamicCapacity: 1, jointCapacity: 4 }, (r, scene) => {
    const m = model(scene), dyn = scene.internal.dynamic;
    const capacities = new Set<number>([dyn.capacity]);
    for (let i = 0; i < 300; i++) {
      m.spawn(KINDS[i % KINDS.length]);
      capacities.add(dyn.capacity);
    }
    assert.ok(capacities.size >= 8, `instance storage grew ${capacities.size - 1} times`);
    m.check('after the spawns');
    frame(r, scene);
    m.check('after a frame');
    // despawn through every third handle: exactly those go.
    const handles = [...m.live.keys()];
    for (let i = 0; i < handles.length; i += 3) m.despawn(handles[i]);
    m.check('after despawns');
    frame(r, scene);
    m.check('after the flush');
  });
});

test('spawns that grow storage while removals are pending, and after a flush reuses the free slots', async () => {
  await withScene({ dynamicCapacity: 2, jointCapacity: 4 }, (r, scene) => {
    const m = model(scene), dyn = scene.internal.dynamic;
    let grew = 0, rng = 0x9e3779b9;
    const pick = (n: number): number => { rng ^= rng << 13; rng ^= rng >>> 17; rng ^= rng << 5; return (rng >>> 0) % n; };
    for (let round = 0; round < 12; round++) {
      // Removals queued, not flushed: their slots are not free yet, so these spawns grow storage.
      const before = dyn.capacity;
      for (let i = 0; i < 10 + round * 3; i++) m.spawn(KINDS[pick(KINDS.length)]);
      const held = [...m.live.keys()], offset = pick(3);
      for (let i = offset; i < held.length; i += 3) m.despawn(held[i]);
      for (let i = 0; i < 8 + round; i++) m.spawn(KINDS[pick(KINDS.length)]);
      m.check(`round ${round}, removals pending`);
      if (dyn.capacity !== before) grew++;
      // The flush frees the slots: the next spawns take them first, then grow storage again.
      frame(r, scene);
      m.check(`round ${round}, after the flush`);
      const free = dyn.freeCount;
      for (let i = 0; i < free + 5 + round * 2; i++) m.spawn(KINDS[pick(KINDS.length)]);
      m.check(`round ${round}, free slots reused and storage grown`);
      frame(r, scene);
      m.check(`round ${round}, after a frame`);
    }
    assert.ok(grew >= 4, `storage grew in ${grew} rounds while removals were pending`);
  });
});

test('attachment parents and children spawned while storage grows: attach, follow, parentOf and removal policies act on the right instances', async () => {
  await withScene({ dynamicCapacity: 2, jointCapacity: 4 }, (r, scene) => {
    const pairs: { parent: number; child: number; x: number; z: number }[] = [];
    // 150 pairs: past the attachment table's first 64 rows, and many spawns that grow instance storage.
    for (let i = 0; i < 150; i++) {
      const parent = scene.spawn(i % 5 === 4 ? 'figure' : 'crate', i % 5 === 4 ? { jointOffset: scene.allocateJoints(24) } : undefined);
      const child = scene.spawn(i % 2 ? 'glass' : 'pair');
      assert.ok(parent > 0 && child > 0 && scene.isAlive(parent) && scene.isAlive(child), `pair ${i}: ${parent}, ${child}`);
      const x = (i % 30) - 15, z = 0 - Math.floor(i / 30);
      scene.setPosition(parent, x, 0, z);
      assert.ok(scene.attach(child, parent, { offset: [0, 1, 0, 1, 0, 0, 0, 1], onParentRemoved: i % 2 ? 'remove' : 'detach' }), `pair ${i}: attach`);
      pairs.push({ parent, child, x, z });
    }
    assert.equal(new Set(pairs.flatMap((p) => [p.parent, p.child])).size, 300, 'every handle distinct');
    assert.equal(scene.instancesAlive, 300);
    assert.ok(scene.attachments.count === 150 && scene.attachments.capacity >= 150);
    const followed = (where: string): void => {
      const t = scene.transforms;
      for (const [i, p] of pairs.entries()) {
        if (!scene.isAlive(p.parent)) continue;
        assert.equal(scene.parentOf(p.child), p.parent, `${where}: pair ${i} parentOf`);
        const c = scene.slotOf(p.child) * 8;
        assert.deepEqual([t[c], t[c + 1], t[c + 2], t[c + 3]], [p.x, 1, p.z, 1], `${where}: pair ${i} child sits on its parent`);
      }
    };
    frame(r, scene);
    followed('first frame');
    for (const p of pairs) scene.setPosition(p.parent, p.x, 2, p.z);
    frame(r, scene);
    const t = scene.transforms;
    for (const [i, p] of pairs.entries()) assert.equal(t[scene.slotOf(p.child) * 8 + 1], 3, `pair ${i}: the child followed its moved parent`);
    // Every other parent removed: its child goes too ('remove') or stays where it is ('detach').
    for (let i = 0; i < pairs.length; i += 2) scene.despawn(pairs[i].parent);
    for (let i = 1; i < pairs.length; i += 4) scene.despawn(pairs[i].parent);
    frame(r, scene);
    for (const [i, p] of pairs.entries()) {
      const removed = i % 2 === 0 || i % 4 === 1;
      assert.equal(scene.isAlive(p.parent), !removed, `pair ${i}: parent`);
      if (!removed) { assert.ok(scene.isAlive(p.child), `pair ${i}: child of a live parent`); continue; }
      const policyRemove = i % 2 === 1;
      assert.equal(scene.isAlive(p.child), !policyRemove, `pair ${i}: child by its policy`);
      if (!policyRemove) assert.equal(scene.parentOf(p.child), 0, `pair ${i}: detached`);
    }
    assert.equal(scene.instancesAlive, 300 - 75 - 38 - 38);
  });
});
