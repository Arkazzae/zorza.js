// Run by simulation-update.test.ts in a process of its own: a frame through createSimulationUpdate (input snapshot,
// a fixed tick, the pose copies of bound bodies, the follow camera and its obstruction probe meeting a lintel every
// frame) allocates nothing, with a tick in the frame and without one.

import assert from 'node:assert/strict';
import { installFakeWebGpu } from '../render/fakes.ts';
import { createEngine } from '../../src/engine.ts';
import { createBodyBindings } from '../../src/scene/body-bindings.ts';
import { createFollowCamera } from '../../src/scene/follow-camera.ts';
import { createSimulationUpdate } from '../../src/scene/simulation-update.ts';
import { World, boxShape, cameraObstruction } from '../../src/physics/index.ts';
import { headless } from '../input/fake-dom.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';
import { content } from './scene-rig.ts';

const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas, { tier: 'high' });
try {
  const scene = await engine.createScene(content());
  const camera = engine.createCamera();
  const world = new World();
  world._createBody({ type: 'static', shape: boxShape(40, 1, 40), position: [0, -0.5, 0] });
  world._createBody({ type: 'static', shape: boxShape(2, 1.6, 0.4), position: [0, 3.2, 0] });
  // Past a doorway, so its lintel stands in the arm's way every frame.
  const player = world._createBody({ shape: boxShape(0.8, 0.8, 0.8), position: [0, 0.4, -4], allowSleep: false });
  const crate = world._createBody({ shape: boxShape(0.6, 0.6, 0.6), position: [2, 0.3, -4], allowSleep: false });
  const bindings = createBodyBindings();
  bindings.bind(scene.spawn('player'), player);
  bindings.bind(scene.spawn('crate'), crate);
  const rig = createFollowCamera();
  const update = createSimulationUpdate({
    scene, world, input: headless(), bindings,
    follow: { rig, camera, target: player, obstruction: cameraObstruction(world, { filter: { excludeBody: world.body(player) } }) },
  });
  update(1 / 60, 0);
  assert.ok(rig.distance < 0.9 * Math.hypot(0, 2, 6), `arm ${rig.distance}`);
  const ticks = world.stepCount;
  // Windows of 20 000 frames: 4 B/frame is 80 kB a window, which the check counts to the object. At 200 000 the four
  // runs with a physics tick a frame took 45-60 s of the probe's 120 on a loaded machine; each check settles within
  // 30 s or fails with its last window, well before the test's timeout.
  const windows = { frames: 20_000, settleMs: 30_000 };
  checkFrameAllocations('a frame with a tick', frames => { for (let f = 0; f < frames; f++) update(1 / 60, 0); }, 4, windows);
  assert.ok(world.stepCount - ticks >= 79_000, `${world.stepCount - ticks} ticks`);
  checkFrameAllocations('a frame between ticks', frames => { for (let f = 0; f < frames; f++) update(0, 0); }, 4, windows);
  assert.equal(bindings.count, 2);
} finally {
  engine.destroy();
  fake.restore();
}
