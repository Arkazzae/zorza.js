// GPU check of the 8-bit dither (PostSettings.dither) on both ways a frame reaches the canvas: the HDR way's output
// pass (shaders/output.wgsl.ts) and the direct way's fragments (src/render/forward-frame.ts FRAME_DIRECT). A slow ramp
// in the darks, where 8-bit sRGB bands most, fills the canvas: an unlit quad whose vertex colours go from 3/255 to
// 8/255 linear across it, tone mapper 'none', so the display value rises by about 18 steps over the 960 px measured and
// without dither it is a staircase of 66–72 px plateaus. Each way is drawn with the default dither and with dither 0
// (the control), and measured on the canvas:
//   - run: the longest run of equal values along a row (the widest band a viewer can see), and the median of the
//     rows' longest runs;
//   - steps: jumps of more than half a step in the row-averaged profile against a smooth fit of it (the staircase's
//     risers; a dither that hides the bands leaves none);
//   - residual: the largest error of the 8×8 box-filtered image against that fit, in steps (what is left of the
//     staircase to an eye that averages a few pixels).
// Each is taken on the last frame and on the mean of the last two (what an eye integrates of a dither that changes
// from frame to frame). Bounds, pinned at about twice what the dither measured on Apple M5 (WebGPU on Metal): with
// dither on, both ways show no steps, a longest run of at most 12 px (measured 6) and a
// residual of at most 0.2 steps (measured 0.08 direct, 0.12 HDR). The controls must band, so the check sees banding
// when there is some: at least 12 steps (measured 17–18) and a run of at least 48 px (measured 66–72). A dither in
// 4×4 blocks (residual 0.55) or a temporal one with ±0.5-step offsets (17 steps in each frame and in their mean) fails.
// stats.ramps has the numbers; with ?images=1, stats.images holds the raw pixels of each frame (ramp and a lit scene,
// both ways), to compare dither patterns between builds. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/dither-check/index.html --frames 3

import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const RW = 1024, RH = 192, SW = 320, SH = 240, FRAMES = 3;
/** The pinned bounds (see the header). */
const DITHERED = { run: 12, residual: 0.2 }, CONTROL = { steps: 12, run: 48 };
const IMAGES = new URLSearchParams(location.search).get('images') === '1';
const LO = 3, HI = 8;

const ramp = (): SceneContent => {
  const c = (v: number): number[] => [v, v, v, 255];
  const mesh = buildMesh({
    name: 'ramp', positions: [-6, -1.5, 0, 6, -1.5, 0, 6, 1.5, 0, -6, 1.5, 0], indices: [0, 1, 2, 0, 2, 3],
    colors: new Uint8Array([...c(LO), ...c(HI), ...c(HI), ...c(LO)]),
  });
  return { meshes: [mesh], textures: [], materials: [{ name: 'ramp', unlit: true, baseColorFactor: [1, 1, 1, 1] }], statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [] } as unknown as SceneContent;
};

const geometryMesh = (name: string, g: ReturnType<typeof box>, material: number): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });
const SCENE = {
  textures: [],
  meshes: [
    buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] }),
    geometryMesh('box', box(1, 1, 1), 1), geometryMesh('ball', sphere(0.6, 24, 16), 2), geometryMesh('lamp', box(0.4, 0.4, 0.4), 3),
  ],
  materials: [
    { name: 'ground', baseColorFactor: [0.6, 0.6, 0.6, 1], roughnessFactor: 0.8 },
    { name: 'red', baseColorFactor: [0.8, 0.2, 0.15, 1], roughnessFactor: 0.5 },
    { name: 'blue', baseColorFactor: [0.15, 0.3, 0.85, 1], roughnessFactor: 0.3, metallicFactor: 0.5 },
    { name: 'lamp', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [1, 0.8, 0.4], emissiveStrength: 8 },
  ],
  statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1.2, 0.5, 0] }, { mesh: 2, position: [0.9, 0.6, -0.5] }, { mesh: 3, position: [0.2, 1.6, 0.6] }],
  lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
} as unknown as SceneContent;

interface Frame { pixels: Uint8ClampedArray; previous: Uint8ClampedArray; direct: boolean; late: number }

async function draw(kind: 'ramp' | 'scene', direct: boolean, dither: number): Promise<Frame> {
  const [w, h] = kind === 'ramp' ? [RW, RH] : [SW, SH];
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend: 'webgpu', tier: 'high', fixedDt: 0.5, maxDpr: 1 } as Parameters<typeof createEngine>[1]);
  try {
    if (engine.backend !== 'webgpu') throw new Error(`dither-check: the engine started ${engine.backend}, not WebGPU`);
    Object.assign(engine.post, { directOutput: direct, dither, toneMapper: kind === 'ramp' ? 'none' : 'neutral' });
    const scene = await engine.createScene(kind === 'ramp' ? ramp() : SCENE, { mergeStatics: false });
    const camera = kind === 'ramp'
      ? engine.createCamera({ projection: 'orthographic', height: 2, position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 20 })
      : engine.createCamera();
    if (kind === 'scene') lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    let pixels: Uint8ClampedArray | null = null, previous: Uint8ClampedArray | null = null, used = true;
    for (let f = 0; f < FRAMES; f++) {
      engine.frame(scene, camera, f * 500);
      used &&= engine.stats.direct === direct;
      if (f === FRAMES - 2) previous = readCanvas(canvas);
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
    }
    const late = engine.stats.lateCompiles;
    scene.destroy();
    if (!used) throw new Error(`dither-check: a ${kind} frame did not take the ${direct ? 'direct' : 'HDR'} way`);
    return { pixels: pixels!, previous: previous!, direct, late };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** Least-squares cubic through (x, y): the smooth ramp the profile should follow. */
function cubicFit(ys: number[]): (x: number) => number {
  const n = ys.length, m = 4, A = Array.from({ length: m }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1), pw = [1, t, t * t, t * t * t];
    for (let r = 0; r < m; r++) { for (let c = 0; c < m; c++) A[r][c] += pw[r] * pw[c]; A[r][m] += pw[r] * ys[i]; }
  }
  for (let c = 0; c < m; c++) {
    let p = c; for (let r = c + 1; r < m; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < m; r++) if (r !== c) { const k = A[r][c] / A[c][c]; for (let q = c; q <= m; q++) A[r][q] -= k * A[c][q]; }
  }
  const k = A.map((row, i) => row[m] / row[i]);
  return (x: number) => { const t = x / (n - 1); return k[0] + k[1] * t + k[2] * t * t + k[3] * t * t * t; };
}

/** The ramp's banding measures over its central 960 × 160 px (the red channel: the ramp is grey). */
function bands(px: ArrayLike<number>) {
  const x0 = 32, x1 = RW - 32, y0 = 16, y1 = RH - 16, v = (x: number, y: number): number => px[(y * RW + x) * 4];
  const runs: number[] = [];
  for (let y = y0; y < y1; y++) {
    let best = 1, cur = 1;
    for (let x = x0 + 1; x < x1; x++) { cur = v(x, y) === v(x - 1, y) ? cur + 1 : 1; if (cur > best) best = cur; }
    runs.push(best);
  }
  runs.sort((a, b) => a - b);
  const profile: number[] = [];
  for (let x = x0; x < x1; x++) { let s = 0; for (let y = y0; y < y1; y++) s += v(x, y); profile.push(s / (y1 - y0)); }
  const fit = cubicFit(profile);
  let steps = 0;
  for (let i = 1; i < profile.length; i++) if (Math.abs((profile[i] - fit(i)) - (profile[i - 1] - fit(i - 1))) > 0.5) steps++;
  let residual = 0;
  for (let y = y0; y + 8 <= y1; y += 4) for (let x = x0; x + 8 <= x1; x += 4) {
    let s = 0; for (let dy = 0; dy < 8; dy++) for (let dx = 0; dx < 8; dx++) s += v(x + dx, y + dy);
    residual = Math.max(residual, Math.abs(s / 64 - fit(x - x0 + 3.5)));
  }
  return { run: runs[runs.length - 1], medianRun: runs[runs.length >> 1], steps, residual: +residual.toFixed(3), span: +(fit(profile.length - 1) - fit(0)).toFixed(2) };
}

function base64(px: Uint8ClampedArray): string {
  let s = '';
  for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
  return btoa(s);
}

async function main(): Promise<void> {
  const stats = (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza.stats;
  const ramps: Record<string, unknown>[] = [], images: Record<string, string> = {};
  stats.ramps = ramps; stats.images = images;
  for (const direct of [true, false]) {
    const way = direct ? 'direct' : 'HDR';
    const on = await draw('ramp', direct, 1), off = await draw('ramp', direct, 0);
    const b = bands(on.pixels), c = bands(off.pixels);
    const mean = new Float32Array(on.pixels.length);
    for (let i = 0; i < mean.length; i++) mean[i] = (on.pixels[i] + on.previous[i]) / 2;
    const t = bands(mean);
    let changed = 0;
    for (let i = 0; i < on.pixels.length; i += 4) if (on.pixels[i] !== on.previous[i]) changed++;
    ramps.push({ way, dither: 1, ...b }, { way, dither: 1, frames: 'mean of 2', ...t, changedPx: changed }, { way, dither: 0, ...c });
    if (IMAGES) images[`ramp-${way}`] = base64(on.pixels);
    check(`${way}: dither hides the bands`, b.steps === 0 && b.run <= DITHERED.run && b.residual <= DITHERED.residual && on.late === 0,
      { ...b, late: on.late, meanOf2Run: t.run, meanOf2Steps: t.steps, meanOf2Residual: t.residual, changedPx: changed });
    check(`${way}: without dither the ramp bands (the measure sees banding)`, c.steps >= CONTROL.steps && c.run >= CONTROL.run, c);
    if (IMAGES) images[`scene-${way}`] = base64((await draw('scene', direct, 1)).pixels);
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
