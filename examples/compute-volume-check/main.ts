// Compute passes that write 3D textures, on a GPU: a 32³ smoke solver (passes.ts) runs thirty fixed steps, a screen pass
// draws the textures it wrote, and the divergence before and after the twenty pressure rounds is compared with the CPU
// twin (examples/pass-feedback-check/solver.ts). A second scene samples the smoke through a material's hookTextures and
// through zorzajs/volume-hooks, beside the same draws over a texture holding the twin's field. WebGL 2 has no compute
// shaders: createCompute refuses there, and with compat 'skip' the textures stay zero.
// node tools/build.ts && node tools/gpu-pass.ts --only compute-volume-check --frames 3
import { createEngine, type Engine, type SceneContent } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { createCompute } from '../../src/compute/index.ts';
import { texelTexture } from '../../src/texels/index.ts';
import { volumeHook } from '../../src/volume-hooks/index.ts';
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

/**
 * The smoke read by the two other things that sample a 3D texture: a material's hook (the middle slice, the upper
 * quads) and a volume's hook (the lower boxes). Left of each pair the storage texture the passes write, right a typed
 * texture of the twin's field, so the two sides of the picture are the same or the storage texture was not read.
 */
async function sampled(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const twin = createTwin(SIDE, true);
  for (let i = 0; i < steps; i++) twin.step();
  const made = solver(backend === 'webgl2' ? 'skip' : 'refuse');
  const known = texelTexture({ name: 'known', dimension: '3d', format: 'rgba16float', width: SIDE, height: SIDE, depth: SIDE, data: Float32Array.from(twin.state) });
  const slice = `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
    var o = s;
    o.base = vec3f(clamp(textureSampleLevel(smoke, hookSampler, vec3f(s.uv, 0.5), 0.0).w * 0.5, 0.0, 1.0));
    return o;
  }`;
  const medium = volumeHook({
    name: 'smoke', textures: { field: 0 }, textureTypes: { field: '3d' },
    wgsl: `fn medium(c: MediumIn) -> Medium {
      let d = max(textureSampleLevel(field, fieldSampler, c.uvw, 0.0).w, 0.0);
      return Medium(0.0, vec3f(0.0), vec3f(0.6 * d));
    }`,
  });
  // The second box of the same hook reads the second texture: a hook of its own, as textures belong to the hook.
  const twinMedium = volumeHook({
    name: 'known-smoke', textures: { field: 1 }, textureTypes: { field: '3d' },
    wgsl: `fn medium(c: MediumIn) -> Medium {
      let d = max(textureSampleLevel(field, fieldSampler, c.uvw, 0.0).w, 0.0);
      return Medium(0.0, vec3f(0.0), vec3f(0.6 * d));
    }`,
  });
  const quad = buildMesh({ name: 'quad', positions: [-0.8, -0.8, 0, 0.8, -0.8, 0, 0.8, 0.8, 0, -0.8, 0.8, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3] });
  const scene = await engine.createScene({
    textures: [made.compute.textures!.u, known],
    meshes: [quad],
    materials: [0, 1].map((t) => ({ name: `slice${t}`, unlit: true, hook: 'slice', hookTextures: { smoke: t } })),
    statics: [{ mesh: 0, materials: [0], position: [-2, 1, 0] }, { mesh: 0, materials: [1], position: [2, 1, 0] }],
  }, {
    hooks: [{ name: 'slice', textures: ['smoke'], textureTypes: { smoke: '3d' }, wgsl: slice }],
    volumes: [medium, twinMedium].map((hook, k) => hook.volume({ position: [k === 0 ? -2 : 2, -1, 0], halfSize: [0.8, 0.8, 0.8], stepLength: 0.025, maxSteps: 128 })),
  });
  await createCompute(scene, made.compute);
  // 8 world units across 400 pixels: the right side is the left moved by 200 whole pixels.
  const camera = engine.createCamera({ projection: 'orthographic', height: 4, position: [0, 0, 5], target: [0, 0, 0] });
  let time = 0;
  for (let i = 0; i < steps; i++) engine.frame(scene, camera, time += 16);
  const pixels = readCanvas(canvas);
  for (const [what, top] of [['a material hook', 0], ['a volume hook', 100]] as const) {
    // Block means: a volume's march starts anywhere within its first step by the pixel's place, so the same field
    // differs pixel by pixel between the two sides.
    const block = 8;
    let largest = 0, far = 0, lit = 0, stored = 0;
    for (let y = top; y + block <= top + 100; y += block) for (let x = 0; x < 200; x += block) for (let c = 0; c < 3; c++) {
      let a = 0, b = 0;
      for (let j = 0; j < block; j++) for (let k = 0; k < block; k++) {
        const i = ((y + j) * 400 + x + k) * 4 + c;
        a += pixels[i]; b += pixels[i + 200 * 4];
      }
      a /= block * block; b /= block * block;
      const d = Math.abs(a - b);
      largest = Math.max(largest, d);
      if (d > 16) far++; // an unread texture is over 40 off
      if (b > 40) lit++;
      if (a > 40) stored++;
    }
    const measured = { largest, far, lit, stored };
    if (backend === 'webgl2') check(`${what} samples zeros where no pass runs`, stored === 0 && lit > 10, measured);
    else check(`${what} samples what the passes wrote`, lit > 10 && far <= 0.02 * lit && engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0, measured);
  }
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
  canvas.width = 400; canvas.height = 200;
  await sampled(engine, canvas);
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch((error: unknown) => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
