// createSimulationUpdate (src/scene/simulation-update.ts) under the fake WebGPU of test/render/fakes.ts, with
// zorzajs/physics and replayed zorzajs/input: three platformer rooms (a doorway in a wall of boxes, the same wall as a
// triangle mesh, a heightfield hillside) and a top-down puzzle on a heightfield floor under a roof, each replaying the
// same keys at 30, 60 and 120 frames per second, once through the helper and once through a hand-written loop of
// world.writePose calls. The game reacts to the step's events: a pressure plate spawns and binds a crate, and the
// crate's body goes when it lands. Per frame both loops show the same simulation ticks, state hash, instance
// transforms and camera. At every rate the camera keeps its line of sight, closes in at the wall and grows back; the
// world never sees the camera; the outcome is the same. The per-frame path allocates nothing
// (simulation-alloc-probe.ts).

import { test } from 'node:test';
import type { Instance } from '../../src/scene/instance.ts';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { Scene } from '../../src/engine.ts';
import { createBodyBindings } from '../../src/scene/body-bindings.ts';
import { createFollowCamera, updateFollowCamera, type FollowCamera } from '../../src/scene/follow-camera.ts';
import { createSimulationUpdate } from '../../src/scene/simulation-update.ts';
import {
  EVENT_CONTACT_BEGIN, EVENT_SENSOR_ENTER, LOCK_RX, LOCK_RY, LOCK_RZ, RayHit, QueryFilter, World,
  boxShape, cameraObstruction, heightfield, triangleMesh,
} from '../../src/physics/index.ts';
import { InputScript, type Input } from '../../src/input/index.ts';
import { headless } from '../input/fake-dom.ts';
import { transformOf, withEngine } from './scene-rig.ts';
import { H } from '../physics/helpers.ts';
import { runProbe } from '../support/probe-process.ts';

type Room = 'doorway of boxes' | 'doorway of triangles' | 'heightfield hillside' | 'top-down under a roof';
const ROOMS: Room[] = ['doorway of boxes', 'doorway of triangles', 'heightfield hillside', 'top-down under a roof'];

interface RoomPlan {
  seconds: number;
  /** Key edges: time in seconds (a multiple of 1/30, so a frame time at every rate), key code, down. */
  keys: [number, string, boolean][];
  anchor: [number, number, number];
  offset: [number, number, number];
  /** Where the run has to take the player. */
  through(x: number, z: number): boolean;
}

const PLANS: Record<Room, RoomPlan> = {
  // Walk −z through a doorway 2 m wide and 2.4 m tall: the arm behind meets the lintel, then clears the wall.
  'doorway of boxes': { seconds: 6, keys: [[0.2, 'KeyW', true], [4, 'KeyW', false]], anchor: [0, 1, 0], offset: [0, 2, 6], through: (_x, z) => z < -8 },
  'doorway of triangles': { seconds: 6, keys: [[0.2, 'KeyW', true], [4, 'KeyW', false]], anchor: [0, 1, 0], offset: [0, 2, 6], through: (_x, z) => z < -8 },
  // Walk +x past a 4 m bank of the ground standing behind the player.
  'heightfield hillside': { seconds: 6.5, keys: [[0.2, 'KeyD', true], [5, 'KeyD', false]], anchor: [0, 1, 0], offset: [0, 2, 6], through: x => x > 6 },
  // Walk −z under a roof, pushing a crate, then +x onto the plate; the camera looks down from 10 m.
  'top-down under a roof': {
    seconds: 5.5, keys: [[0.2, 'KeyW', true], [3, 'KeyW', false], [3, 'KeyD', true], [4, 'KeyD', false]],
    anchor: [0, 0.5, 0], offset: [0, 10, 2], through: x => x > 3,
  },
};

function script(plan: RoomPlan, fps: number): Uint8Array {
  const s = new InputScript();
  for (let f = 0; f <= Math.round(plan.seconds * fps); f++) {
    s.frame((f * 1000) / fps);
    for (const [time, code, down] of plan.keys) if (Math.round(time * fps) === f) { if (down) s.keyDown(code); else s.keyUp(code); }
  }
  return s.finish();
}

const quad = (v: number[], i: number[], x0: number, y0: number, x1: number, y1: number): void => {
  const n = v.length / 3;
  v.push(x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y1, 0);
  i.push(n, n + 1, n + 2, n, n + 2, n + 3);
};

/** A 41 × 41 m heightfield centred on the origin; height(x, z) at each vertex. */
const ground = (height: (x: number, z: number) => number) => {
  const h = new Float64Array(41 * 41);
  for (let k = 0; k < 41; k++) for (let i = 0; i < 41; i++) h[k * 41 + i] = height(i - 20, k - 20);
  return heightfield(41, 41, h, 1, 1);
};

interface Game {
  player: number;
  playerInstance: Instance;
  spawned: number;
  landed: number;
  /** The crate added this frame, or null, and its body id (0 when absent). */
  freshInstance: Instance | null;
  freshBody: number;
  update(): void;
  afterStep(): void;
}

/**
 * The room's bodies and instances, and the game's logic: keys set the player's velocity; a pressure plate spawns
 * a crate 3 m up beside it and binds it; a spawned crate's body is destroyed and its instance despawned as it lands.
 */
function makeGame(room: Room, world: World, scene: Scene, input: Input, bind: (instance: Instance, body: number) => void): Game {
  const box = (size: [number, number, number], position: [number, number, number]) => world._createBody({ type: 'static', shape: boxShape(...size), position });
  let floor: number, plateAt: [number, number, number], start: [number, number, number], propAt: [number, number, number];
  if (room === 'doorway of boxes' || room === 'doorway of triangles') {
    floor = box([40, 1, 40], [0, -0.5, 0]);
    if (room === 'doorway of boxes') {
      box([5, 4, 0.4], [-3.5, 2, 0]); box([5, 4, 0.4], [3.5, 2, 0]); box([2, 1.6, 0.4], [0, 3.2, 0]);
    } else {
      const v: number[] = [], i: number[] = [];
      quad(v, i, -6, 0, -1, 4); quad(v, i, 1, 0, 6, 4); quad(v, i, -1, 2.4, 1, 4);
      world._createBody({ type: 'static', shape: triangleMesh(v, i) });
    }
    start = [0, 0.4, 4]; plateAt = [0, 0.1, -9]; propAt = [3, 4, 2];
  } else if (room === 'heightfield hillside') {
    floor = world._createBody({ type: 'static', shape: ground((x, z) => (Math.abs(x) <= 4 && z >= 2 && z <= 8 ? 4 : 0)), position: [-20, 0, -20] });
    start = [-10, 0.4, 0]; plateAt = [6, 0.1, 0]; propAt = [-6, 4, -2];
  } else {
    floor = world._createBody({ type: 'static', shape: ground(() => 0), position: [-20, 0, -20] });
    box([4, 0.2, 4], [0, 3, -6]);
    start = [0, 0.4, 0]; plateAt = [4, 0.1, -11]; propAt = [0, 0.3, -10];
  }
  const plate = world._createBody({ type: 'static', shape: boxShape(2, 0.2, 2), position: plateAt, sensor: true });
  // Frictionless, so the velocity the keys set holds between frames at every rate.
  const player = world._createBody({ shape: boxShape(0.8, 0.8, 0.8), position: start, locks: LOCK_RX | LOCK_RY | LOCK_RZ, allowSleep: false, friction: 0 });
  const playerInstance = scene.add('player', { position: start });
  bind(playerInstance, player);
  const prop = world._createBody({ shape: boxShape(0.6, 0.6, 0.6), position: propAt });
  bind(scene.add('crate', { position: propAt }), prop);

  const crates: { instance: Instance; body: number }[] = [];
  const velocity = new Float64Array(3);
  const game: Game = {
    player, playerInstance, spawned: 0, landed: 0, freshInstance: null, freshBody: 0,
    update() {
      const k = input.keyboard;
      const x = (k.held('KeyD') ? 1 : 0) - (k.held('KeyA') ? 1 : 0), z = (k.held('KeyS') ? 1 : 0) - (k.held('KeyW') ? 1 : 0);
      H(world).getLinearVelocity(player, velocity);
      H(world).setLinearVelocity(player, 4 * x, velocity[1], 4 * z);
    },
    afterStep() {
      game.freshInstance = null; game.freshBody = 0;
      const ev = world.events;
      for (let k = 0; k < ev.count; k++) {
        const a = ev.bodyA[k], b = ev.bodyB[k];
        if (ev.type[k] === EVENT_SENSOR_ENTER && (a === plate || b === plate) && game.spawned === 0) {
          const at: [number, number, number] = [plateAt[0] + 2, 3, plateAt[2]];
          const crate = { body: world._createBody({ shape: boxShape(0.6, 0.6, 0.6), position: at }), instance: scene.add('crate', { position: at }) };
          bind(crate.instance, crate.body);
          crates.push(crate);
          game.freshInstance = crate.instance; game.freshBody = crate.body;
          game.spawned++;
        } else if (ev.type[k] === EVENT_CONTACT_BEGIN) {
          for (const crate of crates) {
            if (crate.body !== 0 && ((a === crate.body && b === floor) || (b === crate.body && a === floor))) {
              H(world).destroyBody(crate.body);
              crate.instance.remove();
              crate.body = 0;
              game.landed++;
            }
          }
        }
      }
    },
  };
  return game;
}

type Mode = 'helper' | 'manual' | 'helper, no camera';

interface Run {
  /** Per frame: simulation ticks, state hash, then (with a camera) the first instance transforms and the camera. */
  trace: number[][];
  /** Per frame: the arm's length. */
  arm: number[];
  length: number;
  recoverTime: number;
  game: Game;
  player: number[];
  bound: number;
  elapsed: number;
}

/** Runs the room at `fps` for its plan's length through the helper or the hand-written loop. */
async function runRoom(room: Room, fps: number, mode: Mode): Promise<Run> {
  const plan = PLANS[room];
  return withEngine((engine, scene, camera) => {
    const input = headless();
    input.replay(script(plan, fps));
    const world = new World();
    const bindings = createBodyBindings();
    const movers = new Map<Instance, number>();
    const bind = mode === 'manual' ? (instance: Instance, body: number) => { movers.set(instance, body); } : (instance: Instance, body: number) => bindings.bind(instance, body);
    const game = makeGame(room, world, scene, input, bind);
    const rig: FollowCamera = createFollowCamera({ anchor: plan.anchor, offset: plan.offset });
    const probe = cameraObstruction(world, { filter: { excludeBody: world.body(game.player) } });
    const pose = new Float64Array(7);
    const update = mode === 'manual'
      ? (dt: number) => {
        // What a game owning its loop writes, with a pose read per body.
        input.beginFrame();
        game.update();
        world.step(dt);
        for (const [instance, body] of movers) {
          if (!instance.alive || !world.writePose(body, pose, true)) { movers.delete(instance); continue; }
          instance.position.set(pose[0], pose[1], pose[2]);
          instance.quaternion.set(pose[3], pose[4], pose[5], pose[6]);
        }
        game.afterStep();
        if (world.writePose(game.player, pose, true)) updateFollowCamera(rig, camera, pose, dt, probe);
      }
      : createSimulationUpdate({
        scene, world, input, bindings, update: game.update, afterStep: game.afterStep,
        follow: mode === 'helper' ? { rig, camera, target: game.player, obstruction: probe } : undefined,
      });
    const frames = Math.round(plan.seconds * fps);
    const trace: number[][] = [], arm: number[] = [];
    const sight = new RayHit(), others = new QueryFilter();
    others.excludeBody = world.body(game.player);
    let elapsed = 0;
    for (let f = 0; f <= frames; f++) {
      engine.frame(scene, camera, (f * 1000) / fps, update);
      if (f > 0) elapsed += Math.min(1 / fps, 0.1);
      if (mode === 'helper, no camera') { trace.push([world.stepCount, world.hash()]); continue; }
      trace.push([world.stepCount, world.hash(), ...scene.transforms.subarray(0, 32), ...camera.position, ...camera.target]);
      arm.push(rig.distance);
      // Line of sight: nothing but the player between the target and the camera.
      const t = camera.target, p = camera.position;
      const along = [p[0] - t[0], p[1] - t[1], p[2] - t[2]];
      assert.ok(!world.rayCast(t[0], t[1], t[2], along[0], along[1], along[2], Math.hypot(...along), sight, others), `${room} at ${fps} frames/s, frame ${f}: line of sight blocked ${sight.distance} m out`);
      // A crate spawned and bound after this frame's step is drawn where its body is.
      if (game.freshInstance !== null) {
        world.writePose(game.freshBody, pose, true);
        assert.deepEqual(transformOf(scene, game.freshInstance).slice(0, 3), Array.from(pose.subarray(0, 3), Math.fround));
      }
    }
    assert.equal(input.replayFrame, frames + 1, 'one recorded frame per rendered frame');
    world.writePose(game.player, pose, false);
    return {
      trace, arm, length: Math.hypot(...plan.offset), recoverTime: rig.options.recoverTime, game, player: Array.from(pose.subarray(0, 3)),
      bound: mode === 'manual' ? movers.size : bindings.count, elapsed,
    };
  });
}

for (const room of ROOMS) {
  test(`${room}: the helper matches a hand-written loop at 30, 60 and 120 frames per second`, async () => {
    const ends: number[][] = [];
    for (const fps of [30, 60, 120]) {
      const where = `${room} at ${fps} frames/s`;
      const helper = await runRoom(room, fps, 'helper');
      const manual = await runRoom(room, fps, 'manual');
      // Frame by frame: the same ticks, hash, instance transforms and camera.
      assert.equal(helper.trace.length, manual.trace.length);
      for (let f = 0; f < helper.trace.length; f++) assert.deepEqual(helper.trace[f], manual.trace[f], `${where}: frame ${f}`);
      // The camera never feeds back: without it, the same ticks and hashes.
      const blind = await runRoom(room, fps, 'helper, no camera');
      assert.deepEqual(blind.trace, helper.trace.map(row => row.slice(0, 2)), `${where}: the camera changed the simulation`);

      const { game, arm, length, recoverTime } = helper;
      // One fixed tick per 1/60 s of clamped frame time, whatever the rate.
      const ticks = helper.trace.at(-1)![0];
      assert.ok(Math.abs(ticks - helper.elapsed * 60) <= 1, `${where}: ${ticks} ticks in ${helper.elapsed} s`);
      assert.ok(PLANS[room].through(helper.player[0], helper.player[2]), `${where}: the player ended at ${helper.player}`);
      assert.equal(game.spawned, 1, `${where}: crates spawned`);
      assert.equal(game.landed, 1, `${where}: crates landed`);
      assert.equal(helper.bound, 2, `${where}: the landed crate's binding was dropped, the player's and the prop's kept`);
      // The camera closes in at the wall, then grows back without jumps to the full arm.
      assert.ok(Math.abs(arm[0] - length) < 1e-12, `${where}: ${arm[0]} at the start, not the full ${length}`);
      const shortest = Math.min(...arm);
      assert.ok(shortest < 0.6 * length, `${where}: the arm only came down to ${shortest}`);
      for (let f = 1; f < arm.length; f++) {
        const step = arm[f] - arm[f - 1];
        if (step > 0) assert.ok(step <= (length - arm[f - 1]) * (1 / fps / recoverTime) + 1e-9, `${where}: frame ${f} jumped ${step}`);
      }
      assert.ok(arm.at(-1)! > 0.99 * length, `${where}: ended at ${arm.at(-1)} of ${length}`);
      ends.push(helper.player);
    }
    // The same outcome at every rate.
    for (const end of ends) assert.ok(Math.hypot(end[0] - ends[1][0], end[2] - ends[1][2]) < 0.1, `${room}: ends ${JSON.stringify(ends)}`);
  });
}

test('the helper follows a pose function or a body, copies poses as of the last step on request, and checks its options', async () => {
  await withEngine((_engine, scene, camera) => {
    const world = new World({ gravity: [0, 0, 0] });
    const body = world._createBody({ shape: boxShape(1, 1, 1), velocity: [6, 0, 0] });
    const bindings = createBodyBindings();
    const crate = scene.add('crate');
    bindings.bind(crate, body);
    const rig = createFollowCamera({ anchor: [0, 0, 0], offset: [0, 0, 5] });
    // A pose function: false leaves the camera where it is.
    let hold = false;
    const target = (out: Float64Array): boolean => {
      out.set(hold ? [-9, -9, -9, 0, 0, 0, 1] : [10, 0, 0, 0, 0, 0, 1]);
      return !hold;
    };
    createSimulationUpdate({ scene, world, bindings, follow: { rig, camera, target } })(0, 0);
    assert.deepEqual([...camera.target, ...camera.position], [10, 0, 0, 10, 0, 5]);
    hold = true;
    createSimulationUpdate({ scene, world, follow: { rig, camera, target } })(0, 0);
    assert.deepEqual([...camera.target, ...camera.position], [10, 0, 0, 10, 0, 5]);

    // interpolate: false copies the pose as of the last fixed step, to the instance and to the camera.
    const update = createSimulationUpdate({ scene, world, bindings, interpolate: false, follow: { rig, camera, target: body } });
    update(1.5 / 60, 0);
    const stepped = new Float64Array(7), blended = new Float64Array(7);
    world.writePose(body, stepped, false);
    world.writePose(body, blended, true);
    assert.notEqual(stepped[0], blended[0], 'half a step is left to interpolate');
    assert.equal(transformOf(scene, crate)[0], Math.fround(stepped[0]));
    assert.equal(camera.target[0], Math.fround(stepped[0]));

    const fails = (f: () => unknown, re: RegExp): void => { assert.throws(f, (e: Error) => e.name === 'EngineError' && re.test(e.message), re.source); };
    fails(() => createSimulationUpdate({ scene, world: {} as World }), /^createSimulationUpdate: world has no step and writePose$/);
    fails(() => createSimulationUpdate({ scene: {} as Scene, world }), /^createSimulationUpdate: expected a scene$/);
    fails(() => createSimulationUpdate({ scene, world, follow: { rig, camera, target: 0 } }), /^createSimulationUpdate: follow.target is neither a body handle nor a function$/);
  });
});

test('a frame through the helper allocates nothing: input, step, pose copies, follow camera and its probe', async () => {
  // In a process of its own with synchronous V8 tiering, so warmup does not race background compilation and the
  // fixtures above have not shaped the code it measures.
  const script = fileURLToPath(new URL('./simulation-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = await runProbe([...flags, script]);
  assert.equal(run.status, 0, run.stderr || run.signal || 'simulation allocation probe failed');
});
