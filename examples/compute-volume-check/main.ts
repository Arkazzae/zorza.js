// Compute passes that write 3D textures, on a GPU: a 32³ smoke solver (passes.ts) runs thirty fixed steps, a screen pass
// draws the textures it wrote, and the divergence before and after the twenty pressure rounds is compared with the CPU
// twin (examples/pass-feedback-check/solver.ts). WebGL 2 has no compute shaders: createCompute refuses there, and with
// compat 'skip' the textures stay zero.
// node tools/build.ts && node tools/gpu-pass.ts --only compute-volume-check --frames 3
import { createEngine, type SceneContent } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { createCompute } from '../../src/compute/index.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { createTwin, rms } from '../pass-feedback-check/solver.ts';
import { COLUMNS, HEIGHT, SIDE, solver, WIDTH } from './passes.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 2 * WIDTH + 28, height = HEIGHT + 256, steps = 30;
const source: SceneContent = {
  meshes: [buildMesh({ name: 'dot', positions: [0, 0, 0, 0.01, 0, 0, 0, 0.01, 0], indices: [0, 1, 2] })],
  materials: [{ name: 'dot', unlit: true }], statics: [{ mesh: 0 }],
};

/** The slice atlas of the divergence before (side 0) or after (side 1) the rounds, decoded from the canvas. */
function divergence(pixels: Uint8ClampedArray, side: number): Float64Array {
  const out = new Float64Array(WIDTH * HEIGHT);
  for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
    const at = (y * width + side * WIDTH + x) * 4;
    out[y * WIDTH + x] = ((pixels[at] + pixels[at + 1] / 255) / 255 - 0.5) * 2;
  }
  return out;
}

/** The twin's field in the atlas's order. */
function atlas(field: Float64Array): Float64Array {
  const out = new Float64Array(WIDTH * HEIGHT);
  for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
    out[y * WIDTH + x] = field[x % SIDE + SIDE * (y % SIDE) + SIDE * SIDE * (Math.floor(x / SIDE) + COLUMNS * Math.floor(y / SIDE))];
  }
  return out;
}

async function run(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'low', backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
  harness.stats.backend = engine.backend;
  const camera = engine.createCamera({ position: [0, 0, 3], target: [0, 0, 0] });
  const made = solver(backend === 'webgl2' ? 'skip' : 'refuse');
  const scene = await engine.createScene(source, { screen: made.screen });
  if (backend === 'webgl2') {
    const refused = await createCompute(scene, solver().compute).then(() => '', (error: unknown) => String(error));
    check('WebGL 2 refuses the passes by name', /compute pass move: WebGL 2 has no compute shaders/.test(refused), { refused });
  }
  await createCompute(scene, made.compute);
  let time = 0;
  for (let i = 0; i < steps; i++) engine.frame(scene, camera, time += 16);
  const pixels = readCanvas(canvas);
  if (backend === 'webgl2') {
    const before = rms(divergence(pixels, 0)), after = rms(divergence(pixels, 1));
    // Zero is the middle of the encoding, half an 8-bit step at the most from what a channel pair holds.
    check('skipped passes leave the textures zero', before < 1e-4 && after < 1e-4 && engine.stats.gpuErrors === 0, { before, after });
  } else {
    const twin = createTwin(SIDE, true);
    for (let i = 0; i < steps; i++) twin.step();
    const before = divergence(pixels, 0), after = divergence(pixels, 1), wantBefore = atlas(twin.before), wantAfter = atlas(twin.after);
    let off = 0;
    for (let i = 0; i < before.length; i++) off = Math.max(off, Math.abs(before[i] - wantBefore[i]), Math.abs(after[i] - wantAfter[i]));
    const got = { before: rms(before), after: rms(after), twinBefore: rms(twin.before), twinAfter: rms(twin.after), largestDifference: off };
    // The GPU may round a stored value down where the twin rounds to the nearest; over thirty steps that stays under
    // 0.02 cells a step in any cell and under a twentieth of the field's root mean square.
    const close = off < 0.02 && Math.abs(got.before - got.twinBefore) < 0.05 * got.twinBefore && Math.abs(got.after - got.twinAfter) < 0.05 * got.twinAfter;
    check(`${steps} steps of the solver are the twin's`, close && got.twinBefore > 0.001 && got.after < 0.6 * got.before
      && engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0, got);
  }
  scene.destroy();
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch((error: unknown) => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
