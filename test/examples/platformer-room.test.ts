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
import { installFakeWebGpu } from '../render/fakes.ts';
import { baseContent, createRoom, CRATE_AT, DOOR_HALF, DROP_Z, scriptedWalk, START, wallBetween, WALL_T, WALL_Z, type Room } from '../../examples/platformer-room/room.ts';

const FPS = 60;

test('the room imports the public package entries only', () => {
  const text = readFileSync(new URL('../../examples/platformer-room/room.ts', import.meta.url), 'utf8');
  const specs = [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  const allowed = ['../../src/index.ts', '../../src/physics/index.ts', '../../src/input/index.ts', '../../src/asset/geometry.ts'];
  assert.ok(specs.length > 0);
  for (const s of specs) assert.ok(allowed.includes(s), `room.ts imports ${s}, which is not a package entry`);
});

interface Trace { hero: number[][]; crate: number[][]; arm: number[]; camera: number[][]; drawn: number[][] }

/** Runs the room for `total` seconds of the replayed walk; the engine at a fixed 1/60 s, the loop yielded between frames. */
async function run(total: number): Promise<{ trace: Trace; room: Room }> {
  const fake = installFakeWebGpu();
  const engine: Engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / FPS });
  try {
    const scene: Scene = await engine.createScene(baseContent(), { editable: true });
    const camera: Camera = engine.createCamera();
    const input = headless();
    input.replay(scriptedWalk(total, FPS));
    const room = createRoom(scene, camera, input, () => 720);
    const trace: Trace = { hero: [], crate: [], arm: [], camera: [], drawn: [] };
    const pose = new Float64Array(7);
    for (let f = 0; f < Math.round(total * FPS); f++) {
      engine.frame(scene, camera, (f * 1000) / FPS, room.update);
      // Let the streamer's loads and the scene's edits run between frames.
      await new Promise((r) => setImmediate(r));
      trace.hero.push([...room.hero.position]);
      room.world.writePose(room.crateBody, pose);
      trace.crate.push([...pose]);
      trace.arm.push(room.arm);
      trace.camera.push([...camera.position]);
      trace.drawn.push([room.streamer.drawn(0), room.streamer.drawn(1)]);
    }
    assert.deepEqual(fake.misuse, []);
    return { trace, room };
  } finally {
    engine.destroy();
    fake.restore();
  }
}

test('a scripted walk: through the doorway, the crate falls and lands, the camera clears the wall, both rooms stream in', async () => {
  const { trace, room } = await run(7);
  const last = trace.hero.at(-1)!;
  // Through the doorway (its half width plus the capsule's radius fits) and into the second room.
  assert.ok(last[2] < WALL_Z - WALL_T, `the hero ends at z ${last[2].toFixed(2)}, past the wall at ${WALL_Z}`);
  const through = trace.hero.findIndex((h) => h[2] < WALL_Z - WALL_T);
  assert.ok(Math.abs(trace.hero[through][0]) < DOOR_HALF, `through the doorway: x ${trace.hero[through][0].toFixed(3)}`);
  assert.ok(last[0] > DOOR_HALF + 0.5, `then aside, behind the wall: x ${last[0].toFixed(2)}`);
  assert.ok(Math.abs(last[1] - START[1]) < 0.05, `on the floor: y ${last[1].toFixed(3)}`);
  // The crate hung until the hero passed DROP_Z, then fell to the floor (its half size above it) and rests there.
  const dropAt = trace.hero.findIndex((h) => h[2] < DROP_Z);
  assert.ok(dropAt > 0, 'the hero passed the drop line');
  assert.ok(Math.abs(trace.crate[dropAt - 1][1] - CRATE_AT[1]) < 1e-9, 'the crate hung until then');
  const crate = trace.crate.at(-1)!;
  assert.ok(Math.abs(crate[1] - 0.3) < 0.02, `the crate rests on the floor: y ${crate[1].toFixed(3)}`);
  // Clearance, every frame: the segment from the camera to the hero's middle crosses no wall (the room's solids as
  // boxes, floors aside), so the camera never looks at the hero through a wall.
  for (let f = 0; f < trace.hero.length; f++) {
    const wall = wallBetween(trace.camera[f], trace.hero[f]);
    assert.equal(wall, null, `frame ${f}: the wall at z ${wall} stands between the camera and the hero`);
  }
  // The arm: full in the open, shorter while the wall stood between the camera and the hero, never past the wall.
  const shortest = Math.min(...trace.arm);
  assert.ok(shortest < room.fullArm - 0.5, `the arm shortened to ${shortest.toFixed(2)} of ${room.fullArm.toFixed(2)}`);
  // Both rooms drew by the end (the second streamed in as the hero neared it).
  assert.deepEqual(trace.drawn.at(-1), [0, 0]);
  assert.ok(trace.drawn.some((d) => d[1] < 0), 'the second room was not drawn at the start');
});

test('the same input gives the same poses, frame for frame', async () => {
  const a = await run(5), b = await run(5);
  assert.deepEqual(a.trace.hero, b.trace.hero);
  assert.deepEqual(a.trace.crate, b.trace.crate);
  assert.deepEqual(a.trace.arm, b.trace.arm);
});
