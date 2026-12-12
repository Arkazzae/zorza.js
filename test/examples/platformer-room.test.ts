// The platformer room's game (examples/platformer-room/room.ts) under Node, on the fake WebGPU device: it imports
// the public entries only; a scripted walk takes the hero through the doorway into the second room while the crate
// falls from its ledge and lands; the follow camera's arm shortens where the wall stands between it and the hero
// and never leaves the camera behind a wall; both rooms stream in; and a replay of the same input gives the same
// poses, frame for frame.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createEngine, type Camera, type Engine, type Scene } from '../../src/engine.ts';
import { headless } from '../input/fake-dom.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { loadModelAnimations, nodeJoint } from '../../src/anim/index.ts';
import { doorPack } from '../../bench/gen/platformer-door.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import {
  ASIDE_AT, baseContent, clothMesh, createRoom, CRATE_AT, CUTOUT, DOOR_HALF, DOOR_OPEN, DROP_Z, HERO_R, hingePose, MARK, OPEN_Z, PLATFORM_AT, PLATFORM_SIZE,
  PLATFORM_TOP, resetRoom, SCENE_OPTIONS, scriptedWalk, START, wallBetween, WALK_SECONDS, WALL_T, WALL_Z, type Room,
} from '../../examples/platformer-room/room.ts';

const FPS = 60;

test('the room imports the public package entries only', () => {
  const text = readFileSync(new URL('../../examples/platformer-room/room.ts', import.meta.url), 'utf8');
  const specs = [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  const allowed = ['../../src/index.ts', '../../src/physics/index.ts', '../../src/input/index.ts', '../../src/asset/geometry.ts', '../../src/asset/pack-reader.ts', '../../src/anim/index.ts', '../../src/core/index.ts'];
  assert.ok(specs.length > 0);
  for (const s of specs) assert.ok(allowed.includes(s), `room.ts imports ${s}, which is not a package entry`);
});

interface Trace { hero: number[][]; crate: number[][]; arm: number[]; camera: number[][]; drawn: number[][]; door: number[]; hinge: number[][] }

/** Runs the replayed walk `passes` times in one scene, resetRoom between them; per pass its trace and, at its end, the scene's GPU bytes. */
async function run(passes = 1): Promise<{ trace: Trace[]; bytes: number[]; room: Room }> {
  const fake = installFakeWebGpu();
  const engine: Engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / FPS });
  try {
    const pack = await openPack(doorPack());
    const { skeleton, nodes } = await loadModelAnimations(pack, 'door');
    const scene: Scene = await engine.createScene(baseContent(await pack.content()), SCENE_OPTIONS);
    const camera: Camera = engine.createCamera();
    const input = headless();
    const room = createRoom(scene, camera, input, () => 720, { skeleton, hinge: nodeJoint(nodes, 'DoorHinge') });
    const recording = scriptedWalk(WALK_SECONDS, FPS);
    const traces: Trace[] = [], bytes: number[] = [];
    const pose = new Float64Array(7);
    let f = 0;
    for (let pass = 0; pass < passes; pass++) {
      if (pass > 0) resetRoom(room, scene);
      input.replay(recording);
      const trace: Trace = { hero: [], crate: [], arm: [], camera: [], drawn: [], door: [], hinge: [] };
      for (let k = 0; k < Math.round(WALK_SECONDS * FPS); k++, f++) {
        engine.frame(scene, camera, (f * 1000) / FPS, room.update);
        // Let the streamer's loads and the scene's edits run between frames.
        await new Promise((r) => setImmediate(r));
        trace.hero.push([...room.hero.position]);
        room.world.writePose(room.crateBody, pose);
        trace.crate.push([...pose]);
        trace.arm.push(room.arm);
        trace.camera.push([...camera.position]);
        trace.drawn.push([room.streamer.drawn(0), room.streamer.drawn(1)]);
        trace.door.push(room.world.getJointValue(room.door!.joint));
        trace.hinge.push([...hingePose(room, scene)!]);
      }
      traces.push(trace);
      bytes.push(engine.stats.textureBytes + engine.stats.bufferBytes);
    }
    assert.deepEqual(fake.misuse, []);
    return { trace: traces, bytes, room };
  } finally {
    engine.destroy();
    fake.restore();
  }
}

test('a scripted walk: through the doorway and back, the crate falls and lands, the camera clears the wall, the far room streams in and out', async () => {
  const { trace: [trace], room } = await run();
  const aside = Math.round(ASIDE_AT * FPS), at = trace.hero[aside];
  // Through the doorway (its half width plus the capsule's radius fits) and into the second room.
  assert.ok(at[2] < WALL_Z - WALL_T, `the hero is at z ${at[2].toFixed(2)}, past the wall at ${WALL_Z}`);
  const through = trace.hero.findIndex((h) => h[2] < WALL_Z - WALL_T);
  assert.ok(Math.abs(trace.hero[through][0]) < DOOR_HALF, `through the doorway: x ${trace.hero[through][0].toFixed(3)}`);
  assert.ok(at[0] > DOOR_HALF + 0.5, `then aside, behind the wall: x ${at[0].toFixed(2)}`);
  assert.ok(Math.abs(at[1] - START[1]) < 0.05, `on the floor: y ${at[1].toFixed(3)}`);
  // The crate hung until the hero passed DROP_Z, then fell and rests on the platform...
  const dropAt = trace.hero.findIndex((h) => h[2] < DROP_Z);
  assert.ok(dropAt > 0, 'the hero passed the drop line');
  assert.ok(Math.abs(trace.crate[dropAt - 1][1] - CRATE_AT[1]) < 1e-9, 'the crate hung until then');
  const crate = trace.crate.at(-1)!;
  assert.ok(Math.abs(crate[1] - (PLATFORM_TOP + 0.3)) < 0.02, `the crate rests on the platform: y ${crate[1].toFixed(3)}`);
  // ...and painted its landing mark on the platform's texture: one write of MARK × MARK texels, published.
  assert.ok(room.mark !== null && room.mark.published, 'the landing mark was written and published');
  assert.equal(room.mark!.bytes, MARK * MARK * 4);
  // Clearance, every frame: the segment from the camera to the hero's middle crosses no wall (the room's solids as
  // boxes, floors aside), so the camera never looks at the hero through a wall.
  for (let f = 0; f < trace.hero.length; f++) {
    const wall = wallBetween(trace.camera[f], trace.hero[f]);
    assert.equal(wall, null, `frame ${f}: the wall at z ${wall} stands between the camera and the hero`);
  }
  // The arm: full in the open, shorter while the wall stood between the camera and the hero.
  const shortest = Math.min(...trace.arm);
  assert.ok(shortest < room.fullArm - 0.5, `the arm shortened to ${shortest.toFixed(2)} of ${room.fullArm.toFixed(2)}`);
  // The far room: not drawn at the start, drawn while the hero is in it, evicted once the walk took the camera away.
  assert.ok(trace.drawn[0][1] < 0, 'the second room was not drawn at the start');
  assert.deepEqual(trace.drawn[aside], [0, 0]);
  const last = trace.hero.at(-1)!;
  assert.ok(last[2] > WALL_Z + 6, `the hero walked back out: z ${last[2].toFixed(2)}`);
  assert.deepEqual(trace.drawn.at(-1), [0, -1], 'the second room was evicted');
  // The door: shut until the hero passed OPEN_Z, open (at its limit) before the hero reached the wall; its hinge node,
  // posed from the joint's angle, stays at the left jamb and turns about y by that angle, so the leaf swings into the
  // second room.
  const opensAt = trace.hero.findIndex((h) => h[2] < OPEN_Z);
  assert.ok(opensAt > 0 && Math.abs(trace.door[opensAt - 1]) < 1e-3, `shut until the hero passed OPEN_Z: ${trace.door[opensAt - 1]}`);
  const reach = trace.hero.findIndex((h) => h[2] < WALL_Z + WALL_T / 2 + HERO_R);
  assert.ok(trace.door[reach] > DOOR_OPEN - 0.05, `open before the hero reached the wall: ${trace.door[reach].toFixed(3)} rad`);
  for (const f of [opensAt - 1, reach, trace.hero.length - 1]) {
    const pose = trace.hinge[f], a = trace.door[f];
    assert.ok(Math.hypot(pose[0] + DOOR_HALF, pose[1], pose[2] - WALL_Z) < 1e-4, `frame ${f}: the hinge at the jamb: ${pose.slice(0, 3)}`);
    const q = [0, Math.sin(a / 2), 0, Math.cos(a / 2)], dot = Math.abs(q[0] * pose[4] + q[1] * pose[5] + q[2] * pose[6] + q[3] * pose[7]);
    assert.ok(dot > 1 - 1e-6, `frame ${f}: the hinge turned by the joint's ${a.toFixed(3)} rad: ${pose.slice(4)}`);
  }
  assert.ok(Math.sin(trace.door[reach]) * 2 * DOOR_HALF > 1, 'the leaf swung into the second room');
});

test('the recorded input replayed after a reset gives the same poses, frame for frame; memory after eviction is the same', async () => {
  const { trace: [a, b], bytes } = await run(2);
  assert.deepEqual(b.hero, a.hero);
  assert.deepEqual(b.crate, a.crate);
  assert.deepEqual(b.arm, a.arm);
  assert.deepEqual(b.camera, a.camera);
  assert.deepEqual(b.door, a.door);
  assert.deepEqual(b.hinge, a.hinge);
  // The far room streamed in and out again; the scene holds the same bytes after each eviction.
  assert.deepEqual(b.drawn[Math.round(ASIDE_AT * FPS)], [0, 0]);
  assert.deepEqual(b.drawn.at(-1), [0, -1]);
  assert.equal(bytes[1], bytes[0], `bytes after the second eviction ${bytes[1]}, after the first ${bytes[0]}`);
});

test('the cloth carries its bend weights; the platform has its cutout, in its mesh and in its colliders', async () => {
  // The mesh keeps each attribute as float32 bytes (MeshDesc.attributes).
  const bend = clothMesh().attributes?.find((a) => a.name === 'bend');
  assert.ok(bend !== undefined && bend.size === 1);
  const values = new Float32Array(bend!.data.buffer, bend!.data.byteOffset, bend!.data.byteLength / 4);
  assert.equal(Math.min(...values), 0, 'the top row is held');
  assert.equal(Math.max(...values), 1, 'the hem swings freely');
  // A ray down through the cutout's centre reaches the floor; one beside it stops on the platform's top.
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / FPS });
  try {
    const scene = await engine.createScene(baseContent(), SCENE_OPTIONS);
    const room = createRoom(scene, engine.createCamera(), headless(), () => 720);
    const cx = PLATFORM_AT[0] + ((CUTOUT[0][0] + CUTOUT[2][0]) / 2) * PLATFORM_SIZE, cz = PLATFORM_AT[2] - ((CUTOUT[0][1] + CUTOUT[2][1]) / 2) * PLATFORM_SIZE;
    const through = room.world.rayCast({ from: [cx, 2, cz], to: [cx, -1, cz] });
    // Beside it: half way across the platform from the cutout's far edge, at the same z.
    const bx = PLATFORM_AT[0] + ((CUTOUT[2][0] + 1) / 2) * PLATFORM_SIZE;
    const beside = room.world.rayCast({ from: [bx, 2, cz], to: [bx, -1, cz] });
    assert.ok(through !== null && Math.abs(through.point[1]) < 1e-3, `through the cutout to the floor: ${through?.point[1]}`);
    assert.ok(beside !== null && Math.abs(beside.point[1] - PLATFORM_TOP) < 1e-3, `beside it, the platform's top: ${beside?.point[1]}`);
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});
