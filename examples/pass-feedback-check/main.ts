// Screen passes that feed each other on a GPU: a small smoke solver (passes.ts) moves, pushes, measures, solves the
// pressure in twenty rounds and corrects, each frame from what the last one left. The divergence before and after the
// rounds is read off the canvas and compared with the CPU twin (solver.ts), before and after a camera cut.
// node tools/build.ts && node tools/gpu-pass.ts --only pass-feedback-check --frames 3
import { createEngine, type Camera, type Engine, type SceneContent } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { createPassTimes } from '../../src/pass-times/index.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { solverPasses } from './passes.ts';
import { ATLAS, createTwin, rms, type Twin } from './solver.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 320, height = 200, frames = 10;
const source: SceneContent = {
  meshes: [buildMesh({ name: 'dot', positions: [0, 0, 0, 0.01, 0, 0, 0, 0.01, 0], indices: [0, 1, 2] })],
  materials: [{ name: 'dot', unlit: true }], statics: [{ mesh: 0 }],
};

/** The slice atlas of the divergence before (side 0) or after (side 1) the rounds, decoded from the canvas. */
function divergence(pixels: Uint8ClampedArray, side: number): Float64Array {
  const out = new Float64Array(ATLAS ** 2);
  for (let y = 0; y < ATLAS; y++) for (let x = 0; x < ATLAS; x++) {
    const at = (y * width + side * ATLAS + x) * 4;
    out[y * ATLAS + x] = ((pixels[at] + pixels[at + 1] / 255) / 255 - 0.5) * 2;
  }
  return out;
}

/** The twin's field in the atlas's order: SIDE = 16 slices, 4 to a row. */
function atlas(field: Float64Array): Float64Array {
  const out = new Float64Array(ATLAS ** 2);
  for (let y = 0; y < ATLAS; y++) for (let x = 0; x < ATLAS; x++) {
    out[y * ATLAS + x] = field[x % 16 + 16 * (y % 16) + 256 * (Math.floor(x / 16) + 4 * Math.floor(y / 16))];
  }
  return out;
}

function compare(name: string, engine: Engine, pixels: Uint8ClampedArray, twin: Twin): void {
  const before = divergence(pixels, 0), after = divergence(pixels, 1), wantBefore = atlas(twin.before), wantAfter = atlas(twin.after);
  let off = 0;
  for (let i = 0; i < before.length; i++) off = Math.max(off, Math.abs(before[i] - wantBefore[i]), Math.abs(after[i] - wantAfter[i]));
  const got = { before: rms(before), after: rms(after), twinBefore: rms(twin.before), twinAfter: rms(twin.after), largestDifference: off };
  // The GPU may round a stored value down where the twin rounds to the nearest; twenty rounds keep that small.
  const same = off < 0.004 && Math.abs(got.before - got.twinBefore) < 0.05 * got.twinBefore;
  check(name, same && got.twinBefore > 0.001 && got.after < 0.35 * got.before && engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0, got);
}

/** zorzajs/pass-times on the same list under two views: a time for the screen passes, and on WebGPU for the engine's. */
async function passTimes(engine: Engine, camera: Camera): Promise<void> {
  const scene = await engine.createScene(source, { screen: solverPasses() });
  const times = await createPassTimes(scene);
  const half = width / 2;
  const views = await engine.prepareViews(scene, [0, half].map((x) => ({ camera, rect: { x, y: 0, width: half, height } })));
  let time = 0;
  for (let i = 0; i < 200 && times.samples < 4; i++) {
    engine.frameViews(scene, views, time += 16);
    await new Promise(requestAnimationFrame);
  }
  const screen = Object.values(times.screen).reduce((a, b) => a + b, 0), total = Object.values(times.engine).reduce((a, b) => a + b, 0);
  // A browser without the timer queries says so; there is then nothing to measure.
  check('pass times arrive under a view list', times.available
    ? times.samples >= 4 && screen > 0 && (engine.backend === 'webgl2' || total > 0) && engine.stats.gpuErrors === 0
    : times.samples === 0, { available: times.available, samples: times.samples, screen, total });
  times.remove();
  scene.destroy();
}

async function run(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'low', backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
  harness.stats.backend = engine.backend;
  const camera = engine.createCamera({ position: [0, 0, 3], target: [0, 0, 0] });
  let time = 0;
  for (const keep of [true, false]) {
    const scene = await engine.createScene(source, { screen: solverPasses(keep) });
    let twin = createTwin();
    const step = (): Uint8ClampedArray => { engine.frame(scene, camera, time += 16); twin.step(); return readCanvas(canvas); };
    let pixels!: Uint8ClampedArray;
    for (let i = 0; i < frames; i++) pixels = step();
    if (keep) compare(`${frames} frames of the solver`, engine, pixels, twin);
    engine.cut();
    // Kept outputs go on over the cut; without keep the solver starts from nothing.
    if (!keep) twin = createTwin();
    compare(keep ? 'a kept state goes on over a cut' : 'without keep a cut empties the state', engine, step(), twin);
    if (keep) {
      const show = document.body.appendChild(document.createElement('canvas'));
      show.width = width; show.height = height;
      show.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
    }
    scene.destroy();
  }
  await passTimes(engine, camera);
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch((error: unknown) => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
