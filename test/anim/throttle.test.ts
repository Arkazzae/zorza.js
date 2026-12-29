import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip } from '../../src/anim/clip.ts';
import { compileGraph } from '../../src/anim/graph.ts';
import { createAnimThrottle } from '../../src/anim/throttle.ts';
import { createAnimWorld, type AnimWorld } from '../../src/anim/world.ts';
import { createCamera, lookAt } from '../../src/scene-contract/camera.ts';
import { humanoid40, humanoidClip, skeletonData, testSink } from './fixtures.ts';

const spec = humanoid40();
const skel = createSkeleton(skeletonData(spec));
const n = skel.jointCount;
const clip = createClip(skel, humanoidClip(spec, 'A', 2, 30, 0));
const graph = compileGraph({
  params: { rate: { type: 'float', value: 1 } },
  layers: [{ states: { a: { motion: 'A', speed: 'rate' } } }],
  events: [{ clip: 'A', time: 0.5, name: 'step' }],
  rootMotion: { joint: 'Hips', axes: 'xz' },
}, skel, [clip]);
const DT = 1 / 60;

function crowd(count: number, interval: number) {
  const world = createAnimWorld(), sink = testSink(count * n);
  const all = Array.from({ length: count }, () => world.add(skel, { graph, sink }));
  for (const inst of all) world.setInterval(inst, interval);
  const rows = (i: number): number[] => [...sink.joints.subarray(i * n * 12, (i + 1) * n * 12)];
  return { world, sink, all, rows };
}

const events = (world: AnimWorld): string =>
  Array.from({ length: world.events.count }, (_, i) => `${world.events.instance[i]}:${world.events.id[i]}:${world.events.time[i]}`).join(' ');

test('a held pose writes nothing; a posed one equals the full-rate pose of the same update', () => {
  const full = crowd(8, 1), held = crowd(8, 4);
  const posed: number[][] = held.all.map(() => []);
  for (let f = 0; f < 60; f++) {
    const before = held.all.map((inst, i) => ({ version: inst.version, rows: held.rows(i), model: [...inst.model] }));
    held.sink.marks.length = 0;
    full.world.update(DT);
    held.world.update(DT);
    let count = 0;
    for (let i = 0; i < 8; i++) {
      const inst = held.all[i];
      if (inst.version !== before[i].version) {
        posed[i].push(f);
        count++;
        assert.deepEqual(held.rows(i), full.rows(i), `update ${f} instance ${i}`);
        assert.deepEqual([...inst.model], [...full.all[i].model]);
      } else {
        assert.deepEqual(held.rows(i), before[i].rows);
        assert.deepEqual([...inst.model], before[i].model);
        assert.equal(inst.written, 0);
      }
    }
    // The renderer copies last frame's joints before the upload: unmarked joints give no motion vector.
    assert.equal(held.sink.marks.length, count, 'only posed instances are marked');
    if (f > 0) {
      assert.equal(count, 2, 'eight instances at interval 4: two a frame');
      assert.equal(held.world.stats.evaluated, 2);
      assert.equal(held.world.stats.held, 6);
      assert.equal(held.world.stats.jointsWritten, 2 * n);
    }
  }
  for (const at of posed) for (let k = 2; k < at.length; k++) assert.equal(at[k] - at[k - 1], 4);
});

test('graph time, events and root motion advance on every update at any interval', () => {
  const full = crowd(3, 1), held = crowd(3, 4);
  const move = new Float32Array(3), want = new Float32Array(3);
  let sent = 0, travelled = 0;
  for (let f = 0; f < 300; f++) {
    full.world.update(DT);
    held.world.update(DT);
    assert.equal(events(held.world), events(full.world), `update ${f}`);
    sent += held.world.events.count;
    for (let i = 0; i < 3; i++) {
      assert.equal(held.all[i].graph!.layers[0].phase, full.all[i].graph!.layers[0].phase);
      held.world.rootMotionWorld(held.all[i], move);
      full.world.rootMotionWorld(full.all[i], want);
      assert.deepEqual([...move], [...want]);
      travelled += Math.abs(move[0]) + Math.abs(move[2]);
    }
  }
  assert.ok(sent >= 6, `events ${sent}`);
  assert.ok(travelled > 0, 'the clip has root motion');
});

test('dirty, a return to view and procedural layers give a fresh pose whatever the interval', () => {
  const full = crowd(4, 1), held = crowd(4, 4);
  const step = (): void => { full.world.update(DT); held.world.update(DT); };
  const fresh = (i: number): void => assert.deepEqual(held.rows(i), full.rows(i), `instance ${i}`);
  for (let f = 0; f < 6; f++) step();
  // Every offset of the interval: at most one of these frames is the instance's own due one.
  for (let k = 0; k < 4; k++) {
    held.all[0].dirty = true;
    step();
    fresh(0);
  }
  for (let k = 0; k < 4; k++) {
    held.all[1].visible = false;
    for (let f = 0; f < 3; f++) step();
    held.all[1].visible = true;
    step();
    fresh(1);
  }
  for (const c of [full, held]) c.world.addTwoBoneIK(c.all[2], { root: 'UpperArm.L', mid: 'Forearm.L', end: 'Hand.L' }).target.set([0.3, 1, 0.3]);
  for (let f = 0; f < 8; f++) { step(); fresh(2); }
});

test('a change that falls on a held update is posed at the next due one', () => {
  const held = crowd(1, 4), full = crowd(1, 1);
  const rate = graph.param('rate');
  const step = (): void => { full.world.update(DT); held.world.update(DT); };
  // Updates 0 to 4: the slot's due ones are those where (updates + slot 1) is a multiple of 4, so 3 and 7.
  for (let f = 0; f < 5; f++) step();
  assert.notDeepEqual(held.rows(0), full.rows(0), 'holding');
  for (const c of [full, held]) c.world.setParam(c.all[0], rate, 0);
  for (let f = 0; f < 4; f++) step();
  assert.deepEqual(held.rows(0), full.rows(0), 'the paused pose arrived');
  step();
  assert.equal(held.world.stats.held, 0);
  assert.equal(held.world.stats.unchanged, 1);
  // Back at interval 1 nothing stays pending.
  for (const c of [full, held]) c.world.setParam(c.all[0], rate, 1);
  step();
  held.world.setInterval(held.all[0], 1);
  step();
  assert.deepEqual(held.rows(0), full.rows(0));
});

test('morph weights and graph-less instances', () => {
  const morphSkel = createSkeleton({ ...skeletonData(spec), morphWeights: [0] });
  const world = createAnimWorld();
  const hand = world.add(morphSkel);
  world.setInterval(hand, 4);
  let calls = 0;
  world.bindMorph(hand, { alive: true, setMorphWeights: () => { calls++; } }, 0);
  for (let f = 0; f < 8; f++) { hand.dirty = true; world.update(DT); assert.equal(world.stats.evaluated, 1); }
  assert.equal(calls, 8, 'a game that writes the pose sets dirty, and is never held');
  const walker = world.add(morphSkel, { graph: compileGraph({ layers: [{ states: { a: 'A' } }] }, morphSkel, [createClip(morphSkel, humanoidClip(spec, 'A', 2, 30, 0))]) });
  world.setInterval(walker, 4);
  let held = 0;
  world.bindMorph(walker, { alive: true, setMorphWeights: () => { held++; } }, 0);
  for (let f = 0; f < 9; f++) world.update(DT);
  assert.equal(held, 3, 'the first update and each fourth one after');
});

test('setInterval refuses a bad interval and does nothing to a removed instance', () => {
  const world = createAnimWorld(), inst = world.add(skel);
  assert.equal(inst.interval, 1);
  for (const bad of [0, -1, 1.5, Number.NaN, Infinity]) assert.throws(() => world.setInterval(inst, bad), /interval/);
  world.remove(inst);
  world.setInterval(inst, 3);
  assert.equal(inst.interval, 1);
});

// The throttle. fovY 90 degrees: at distance d a view is 2 d high, so an instance h tall covers h / (2 d) of it.
const camera = (z = 0, aspect = 1) => {
  const cam = createCamera({ fovY: Math.PI / 2 });
  cam.aspect = aspect;
  lookAt(cam, 0, 1, z, 0, 1, z - 10);
  return cam;
};

/** The rig's largest side at rest, from the fixture's offsets (independent of the throttle). */
const HEIGHT = (() => {
  const at = spec.names.map(() => [0, 0, 0]);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  spec.names.forEach((_, j) => {
    for (let a = 0; a < 3; a++) {
      at[j][a] = (spec.parents[j] < 0 ? 0 : at[spec.parents[j]][a]) + spec.offsets[j][a];
      lo[a] = Math.min(lo[a], at[j][a]); hi[a] = Math.max(hi[a], at[j][a]);
    }
  });
  return Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
})();

/** An instance standing so far ahead of a view at the origin that it covers `share` of its height. */
function standing(world: AnimWorld, share: number, scale = 1) {
  const inst = world.add(skel, { graph });
  world.setWorldTransform(inst, 0, 0, -HEIGHT * scale / (2 * share), 0, 0, 0, 1, scale);
  return inst;
}

test('the default steps give the interval by the height on screen', () => {
  const world = createAnimWorld(), throttle = createAnimThrottle();
  const shares = [0.3, 0.12, 0.07, 0.035, 0.01];
  const all = shares.map((s) => standing(world, s));
  const big = standing(world, 0.07, 3);
  for (const inst of [...all, big]) throttle.add(inst);
  throttle.add(all[0]);
  assert.equal(throttle.count, 6);
  throttle.update(camera());
  assert.deepEqual(all.map((i) => i.interval), [1, 1, 2, 3, 4]);
  assert.equal(big.interval, 2, 'world scale moves it and sizes it');
});

test('several views use the largest need; an orthographic view goes by its height', () => {
  const world = createAnimWorld(), throttle = createAnimThrottle();
  const inst = standing(world, 0.035);
  throttle.add(inst);
  const d = HEIGHT / (2 * 0.035);
  throttle.update(camera());
  assert.equal(inst.interval, 3);
  const close = camera(-d + 3);
  throttle.update([camera(), close]);
  assert.equal(inst.interval, 1);
  throttle.update([close, camera()]);
  assert.equal(inst.interval, 1);
  const map = createCamera({ projection: 'orthographic', height: HEIGHT / 0.07 });
  map.aspect = 1;
  lookAt(map, 0, 1, 0, 0, 1, -10);
  throttle.update(map);
  assert.equal(inst.interval, 2);
});

test('an instance keeps its interval a little under a step, and takes a shorter one at once', () => {
  const world = createAnimWorld(), throttle = createAnimThrottle();
  const inst = standing(world, 0.12);
  throttle.add(inst);
  const at = (share: number): number => {
    world.setWorldTransform(inst, 0, 0, -HEIGHT / (2 * share), 0, 0, 0, 1, 1);
    inst.dirty = false;
    throttle.update(camera());
    return inst.interval;
  };
  assert.equal(at(0.12), 1);
  assert.equal(at(0.095), 1, 'within the margin');
  assert.equal(at(0.085), 2);
  assert.equal(inst.dirty, false, 'moving away keeps the pose');
  assert.equal(at(0.095), 2);
  assert.equal(at(0.102), 1);
  assert.equal(inst.dirty, true, 'coming closer poses at once');
});

test('out of view it keeps the rate of its distance, and entering a view asks for a fresh pose', () => {
  const world = createAnimWorld(), throttle = createAnimThrottle();
  const inst = standing(world, 0.07);
  throttle.add(inst);
  const away = createCamera({ fovY: Math.PI / 2 });
  away.aspect = 1;
  lookAt(away, 0, 1, 0, 0, 1, 10);
  throttle.update(away);
  assert.equal(inst.interval, 2, 'a shadow caster behind the view is not slowed more');
  inst.dirty = false;
  throttle.update(away);
  assert.equal(inst.dirty, false);
  throttle.update(camera());
  assert.equal(inst.dirty, true, 'entered the view');
  inst.dirty = false;
  throttle.update(camera());
  assert.equal(inst.dirty, false, 'stayed in it');
  throttle.reset();
  assert.equal(inst.dirty, true, 'a cut');
});

test('remove, removed instances, models and bad options', () => {
  const world = createAnimWorld(), throttle = createAnimThrottle();
  const a = standing(world, 0.01), b = standing(world, 0.01), c = standing(world, 0.01);
  const model = { alive: true, _anim: c };
  for (const target of [a, b, model]) throttle.add(target);
  throttle.update(camera());
  assert.deepEqual([a.interval, b.interval, c.interval], [4, 4, 4]);
  throttle.remove(a);
  throttle.remove(a);
  assert.equal(a.interval, 1);
  world.remove(b);
  model.alive = false;
  throttle.update(camera());
  assert.equal(throttle.count, 0);
  assert.throws(() => throttle.add({ alive: true }), /skeleton/);
  assert.throws(() => createAnimThrottle({ steps: [{ height: 0, interval: 2 }] }), /step 0/);
  assert.throws(() => createAnimThrottle({ steps: [{ height: 0.1, interval: 1.5 }] }), /step 0/);
  assert.throws(() => createAnimThrottle({ steps: [{ height: 0.1, interval: 2 }, { height: 0.2, interval: 3 }] }), /step 1/);
  assert.throws(() => createAnimThrottle({ steps: [{ height: 0.1, interval: 3 }, { height: 0.05, interval: 3 }] }), /step 1/);
});

test('a model whose joints lie at one point has no size to go by and keeps the full rate, near and far', () => {
  const one = createSkeleton({ ...skeletonData({ names: ['fan'], parents: [-1], offsets: [[0, 0, 0]] }) });
  const world = createAnimWorld(), throttle = createAnimThrottle();
  const inst = world.add(one);
  throttle.add(inst);
  for (const z of [-3, -2000]) {
    world.setWorldTransform(inst, 0, 0, z, 0, 0, 0, 1, 1);
    throttle.update(camera());
    assert.equal(inst.interval, 1, `at ${-z} m`);
  }
});
