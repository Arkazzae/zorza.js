import { createEngine2D } from '../../src/2d/index.ts';
import { Stepper } from '../../src/core/index.ts';
import { cameraSweepSteps, createCameraSweep } from '../../examples/2d-check/camera-timing.ts';
import { fail, harness } from '../../examples/lifecycle/harness.ts';

const query = new URLSearchParams(location.search);
const canvas = document.querySelector('canvas')!;

async function cameraUpdates() {
  const backend = query.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  const engine = await createEngine2D(canvas, { backend, timestamps: false, onError: fail });
  if (engine.backend !== backend) throw new Error('Expected the requested camera backend');
  const { anchors, engineStep, zooms } = createCameraSweep(engine, canvas);
  const counters = { backend, anchors: anchors.alive, updates: 0, fits: 0, visible: 0, probeX: 0 };
  harness.stats.camera = counters;
  if (counters.anchors !== 500 || zooms.length !== cameraSweepSteps) throw new Error('Incomplete camera fixture');
  return function cameraBatch() {
    for (let step = 0; step < cameraSweepSteps; step++) engineStep(step);
    counters.updates += cameraSweepSteps;
    counters.fits++;
    let visible = 0;
    for (let i = 0; i < anchors.count; i++) visible += anchors.visible[i];
    counters.visible = visible;
    counters.probeX = anchors.x[0];
  };
}

function stepperUpdates() {
  const elapsed = [0.0125, 0.0125, 0.5, 0.0125, 0.0125, 0.025, 0.025, 0.05];
  const sim = new Uint8Array(256);
  const snapshot = new Uint8Array(sim.length), timing = new Float64Array(3);
  const framesPerBatch = elapsed.length * 8;
  const counters = { framesPerBatch, frames: 0, ticks: 0, discardedFrames: 0, droppedSeconds: 0, snapshotByte: 0, steps: 0, fraction: 0 };
  const budgeted = query.has('budgeted');
  let timeMs = 0;
  const stepper = new Stepper({ rate: 40, maxSteps: 16, ...(budgeted ? { budgetMs: 2, now: () => timeMs } : {}) }, () => {
    sim[counters.ticks & 255]++;
    counters.ticks++;
    timeMs++;
  });
  harness.stats.stepper = counters;
  return function stepperBatch() {
    for (let i = 0; i < framesPerBatch; i++) {
      stepper.advance(elapsed[i & 7]);
      snapshot.set(sim);
      timing[0] = stepper.steps;
      timing[1] = stepper.droppedTime;
      timing[2] = stepper.fraction;
      if (timing[1] > 0) counters.discardedFrames++;
      counters.droppedSeconds += timing[1];
      counters.snapshotByte = snapshot[(counters.frames + i) & 255];
    }
    counters.frames += framesPerBatch;
    counters.steps = timing[0];
    counters.fraction = timing[2];
  };
}

void (async () => {
  const update = query.has('stepper') ? stepperUpdates() : await cameraUpdates();
  harness.ready = true;
  function tick() {
    update();
    harness.frame++;
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})().catch(error => fail(error instanceof Error ? error.message : String(error)));
