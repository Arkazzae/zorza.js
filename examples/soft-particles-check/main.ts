// GPU check of soft particles with and without multisampling (src/fx/particle-depth.ts, src/render/scene-depth.ts).
// One particle, a white card facing the camera, crosses a black floor. Above the contact line the card shows
// clamp(gap / soft, 0, 1) of its colour, where gap is the floor's view depth behind a pixel less the card's: the page
// works that out from the camera alone and compares it with what the canvas holds. Cases: msaa 4; msaa 1; msaa 1
// after a resize and at renderScale 0.5; on WebGPU the upscaler at 1, 2/3 and 1/2 (also: a still camera does not
// flicker, and a moving card leaves no more trail than a hard one); two canvas views of different sizes; a view into
// a texture. ?backend=webgl2 runs it on WebGL 2. ?bench=1 instead reports the median GPU frame time at 1920 × 1080
// with one sample, the card hard and soft (preliminary, one machine). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/soft-particles-check/index.html [--url-params backend=webgl2]

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Camera, type Engine, type ParticleKindDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { createUpscaler, type Upscaler } from '../../src/render/upscale.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 640, H = 480, SOFT = 1.5, LEVEL = 0.8, SETTLE = 48;
/** The camera stands at (0, HEIGHT, BACK) and looks at the origin, the card's centre. */
const HEIGHT = 2, BACK = 4, DISTANCE = Math.hypot(HEIGHT, BACK);

const card: ParticleKindDesc = {
  name: 'card', capacity: 2, maxEmitters: 1, rate: 0, life: 200, size: 3, color: [LEVEL, LEVEL, LEVEL, 1], blend: 'premultiplied', texture: 0, soft: SOFT,
};
// The same card drifting to the right, soft and hard, for the trail.
const drift = { ...card, size: 1, shape: { kind: 'point' }, direction: [1, 0, 0], speed: 0.8, spread: 0 } as const;
const kinds: ParticleKindDesc[] = [card, { ...card, name: 'hard', soft: 0 }, { ...drift, name: 'drift' }, { ...drift, name: 'driftHard', soft: 0 }];

/** The rectangle of the canvas a picture fills, and the camera's vertical field of view. */
interface Frame { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
const WHOLE: Frame = { x: 0, y: 0, width: W, height: H };

async function content(): Promise<SceneContent> {
  const white = new ImageData(new Uint8ClampedArray(64).fill(255), 4, 4);
  const floor = buildMesh({ name: 'floor', positions: [-20, 0, -30, 20, 0, -30, 20, 0, 10, -20, 0, 10], indices: [0, 2, 1, 0, 3, 2], material: 0 });
  // A quad in the xy plane, one unit high, shown to the second camera of the texture case.
  const monitor = buildMesh({
    name: 'monitor', stretch: true, positions: [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 1,
  });
  return {
    textures: [
      { name: 'white', usage: 'color', colorSpace: 'srgb', image: await createImageBitmap(white) },
      { name: 'view', usage: 'color', target: { width: W, height: H } },
    ],
    meshes: [floor, monitor],
    materials: [{ name: 'floor', unlit: true, color: [0, 0, 0] }, { name: 'monitor', unlit: true, colorTexture: 1 }],
    statics: [{ mesh: 0, position: [0, 0, 0] }],
    lights: [],
  } as unknown as SceneContent;
}

interface Rig { readonly canvas: HTMLCanvasElement; readonly engine: Engine; readonly scene: Scene; readonly camera: Camera; time: number }

async function rig(msaa: 1 | 4, kind = 'card'): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  // The tier's own count is 4.
  const engine = await createEngine(canvas, { tier: 'high', ...(msaa === 1 ? { msaa } : {}), timestamps: true, fixedDt: 1 / 60, backend: BACKEND });
  engine.post.directOutput = false;
  engine.post.toneMapper = 'none';
  engine.post.dither = 0;
  engine.post.taa = false;
  engine.post.sharpen = 0;
  const scene = await engine.createScene(await content(), { particles: kinds, mergeStatics: false });
  scene.addEmitter(kind, { position: [0, 0, 0], visibility: 1 }).burst(1);
  const camera = engine.createCamera();
  lookAt(camera, 0, HEIGHT, BACK, 0, 0, 0);
  return { canvas, engine, scene, camera, time: 0 };
}

function close(r: Rig): void {
  r.scene.destroy();
  r.engine.destroy();
  r.canvas.remove();
}

function frames(r: Rig, n: number): void {
  for (let i = 0; i < n; i++) r.engine.frame(r.scene, r.camera, (r.time += 1000 / 60));
}

const linear = (v: number): number => (v <= 10.31 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);

/** The card's share of its colour at each row of `at`, from the middle columns. */
function column(pixels: Uint8ClampedArray, width: number, at: Frame): number[] {
  const out: number[] = [];
  for (let y = 0; y < at.height; y++) {
    let sum = 0;
    for (let x = -8; x < 8; x++) sum += linear(pixels[((at.y + y) * width + at.x + (at.width >> 1) + x) * 4]);
    out.push(sum / 16 / LEVEL);
  }
  return out;
}

/** The fade at row `y` of a picture `height` pixels high: the floor's view depth along that ray less the card's. */
function expected(y: number, height: number, fovY: number): number {
  const up = (1 - 2 * (y + 0.5) / height) * Math.tan(fovY / 2);
  const down = HEIGHT / DISTANCE - up * BACK / DISTANCE;
  return down <= 0 ? 1 : Math.min(1, Math.max(0, (HEIGHT / down - DISTANCE) / SOFT));
}

interface Band { readonly mean: number; readonly max: number; readonly rows: number; readonly strength: number }

/** The band above the contact line against the formula: from three rows above it to past the fade's end. */
function band(values: number[], height: number, fovY: number): Band {
  let sum = 0, max = 0, n = 0, rows = 0, strength = 0, inside = 0;
  for (let y = Math.floor(height / 2) - 3; y >= 0; y--) {
    const want = expected(y, height, fovY), d = Math.abs(values[y] - want);
    sum += d; max = Math.max(max, d); n++;
    if (values[y] > 0.1 && values[y] < 0.9) rows++;
    if (want > 0.1 && want < 0.9) { strength += values[y]; inside++; }
    // Eight rows of the whole card; its own edge is further up.
    if (want === 1 && n > rows + 8) break;
  }
  return { mean: +(sum / n).toFixed(4), max: +max.toFixed(4), rows, strength: +(strength / Math.max(1, inside)).toFixed(3) };
}

const fits = (b: Band): boolean => b.mean < 0.015 && b.max < 0.05;
const clean = (r: Rig): boolean => r.engine.stats.lateCompiles === 0 && r.engine.stats.gpuErrors === 0;

/** What the checks measured, for the runner's report: passing checks say nothing else. */
const measured: Record<string, object> = {};
Object.assign(harness.stats, { measured });

function measure(name: string, r: Rig, at: Frame = WHOLE, width = r.canvas.width): number[] {
  const values = column(readCanvas(r.canvas), width, at), b = band(values, at.height, r.camera.fovY);
  measured[name] = b;
  check(name, fits(b) && clean(r), { ...b, late: r.engine.stats.lateCompiles, gpu: r.engine.stats.gpuErrors });
  return values;
}

/** The largest difference of two profiles along the soft band (the contact line left out), in the card's share, and where. */
function apart(a: number[], b: number[], fovY: number): { share: number; row: number; here: number; there: number } {
  let row = 0;
  // Up to where the fade has ended: further up is the card's own edge, which multisampling smooths.
  let top = a.length / 2 - 3;
  while (top > 0 && expected(top, a.length, fovY) < 1) top--;
  for (let y = top; y <= a.length / 2 - 3; y++) if (row === 0 || Math.abs(a[y] - b[y]) > Math.abs(a[row] - b[row])) row = y;
  return { share: +Math.abs(a[row] - b[row]).toFixed(4), row, here: +a[row].toFixed(4), there: +b[row].toFixed(4) };
}

async function upscaled(r: Rig, scale: number): Promise<Upscaler> {
  const up = await createUpscaler(r.scene);
  r.engine.post.renderScale = scale;
  return up;
}

/**
 * The largest change of a pixel's red between eight frames of a still camera, inside the band: the middle columns from
 * three rows above the contact line up, clear of the card's own edges and of the floor's line.
 */
function flicker(r: Rig): { levels: number; x: number; y: number } {
  frames(r, 1);
  const first = readCanvas(r.canvas);
  const out = { levels: 0, x: 0, y: 0 };
  for (let f = 0; f < 8; f++) {
    frames(r, 1);
    const now = readCanvas(r.canvas);
    for (let y = H / 2 - 90; y <= H / 2 - 3; y++) {
      for (let x = W / 2 - 40; x < W / 2 + 40; x++) {
        const i = (y * W + x) * 4, d = Math.abs(now[i] - first[i]);
        if (d > out.levels) Object.assign(out, { levels: d, x, y });
      }
    }
  }
  return out;
}

/** Mean difference of the card's share over the canvas after a drift of 1.5 s, against msaa 4 at the same time. */
async function trail(kind: string, scale: number): Promise<number> {
  const shot = async (msaa: 1 | 4): Promise<Uint8ClampedArray> => {
    const r = await rig(msaa, kind);
    if (msaa === 1) await upscaled(r, scale);
    frames(r, 90);
    const pixels = readCanvas(r.canvas);
    close(r);
    return pixels;
  };
  const want = await shot(4), got = await shot(1);
  let sum = 0, n = 0;
  for (let i = 0; i < got.length; i += 4) {
    // Where either shows the card.
    if (got[i] === 0 && want[i] === 0) continue;
    sum += Math.abs(linear(got[i]) - linear(want[i])); n++;
  }
  return +(sum / Math.max(1, n) / LEVEL).toFixed(4);
}

/** The median GPU time in ms of 300 timed frames at 1920 × 1080 with one sample. */
async function time(kind: string): Promise<{ gpuMs: number; samples: number }> {
  const r = await rig(1, kind);
  r.canvas.width = 1920; r.canvas.height = 1080;
  r.engine.resize(1920, 1080, 1);
  const times: number[] = [];
  let last = 0;
  for (let i = 0; i < 600 && times.length < 300; i++) {
    await new Promise(requestAnimationFrame);
    frames(r, 1);
    const s = r.engine.stats;
    if (i > 60 && (s.gpuSampleFrame ?? 0) !== last) { last = s.gpuSampleFrame ?? 0; times.push(s.gpuMs.total); }
  }
  close(r);
  times.sort((a, b) => a - b);
  return { gpuMs: +(times[times.length >> 1] ?? 0).toFixed(4), samples: times.length };
}

/** Hard is what one sample drew before 0.9.0: no split and no copy. In alternating order. */
async function bench(): Promise<void> {
  const rows = [];
  for (const kind of ['hard', 'card', 'card', 'hard']) rows.push({ kind, ...await time(kind) });
  Object.assign(harness.stats, { rows });
  check('timed', rows.every((row) => row.samples > 30), { rows: rows.length });
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

async function main(): Promise<void> {
  if (new URLSearchParams(location.search).has('bench')) return bench();
  let reference: number[];
  {
    const r = await rig(4);
    check('backend', r.engine.backend === BACKEND, { backend: r.engine.backend, asked: BACKEND });
    frames(r, 4);
    reference = measure('msaa 4: the band against the formula', r);
    close(r);
  }
  {
    const r = await rig(1);
    frames(r, 4);
    const one = measure('msaa 1: the band against the formula', r);
    const d = apart(one, reference, r.camera.fovY);
    check('msaa 1 against msaa 4', d.share <= 0.03, measured['msaa 1 against msaa 4'] = d);
    r.engine.post.renderScale = 0.5;
    frames(r, 4);
    measure('msaa 1 at renderScale 0.5', r);
    r.engine.post.renderScale = 1;
    r.canvas.width = 480; r.canvas.height = 360;
    r.engine.resize(480, 360, 1);
    frames(r, 4);
    measure('msaa 1 after a resize', r, { x: 0, y: 0, width: 480, height: 360 });
    close(r);
  }
  if (BACKEND === 'webgpu') {
    for (const scale of [1, 2 / 3, 0.5]) {
      const r = await rig(1);
      const up = await upscaled(r, scale);
      frames(r, SETTLE);
      const name = `upscaler at ${scale.toFixed(2)}`;
      check(`${name} draws`, up.active, { reason: up.reason });
      const got = measure(`${name}: the band against the formula`, r);
      const d = apart(got, reference, r.camera.fovY), still = flicker(r);
      check(`${name} against msaa 4`, d.share <= 0.03, measured[`${name} against msaa 4`] = d);
      check(`${name}: a still camera does not flicker`, still.levels <= 2, measured[`${name}: still`] = still);
      close(r);
    }
    for (const scale of [2 / 3, 0.5]) {
      const soft = await trail('drift', scale), hard = await trail('driftHard', scale);
      check(`upscaler at ${scale.toFixed(2)}: a drifting soft card leaves no more trail than a hard one`, soft <= hard + 0.002,
        measured[`upscaler at ${scale.toFixed(2)}: trail`] = { soft, hard });
    }
  }
  {
    const r = await rig(1);
    const left = { x: 0, y: 0, width: 400, height: 480 }, right = { x: 400, y: 0, width: 240, height: 360 };
    const views = await r.engine.prepareViews(r.scene, [{ camera: r.camera, rect: left }, { camera: r.camera, rect: right }]);
    for (let f = 0; f < 4; f++) r.engine.frameViews(r.scene, views, (r.time += 1000 / 60));
    const bytes = r.engine.stats.textureBytes + r.engine.stats.targetBytes;
    for (let f = 0; f < 8; f++) r.engine.frameViews(r.scene, views, (r.time += 1000 / 60));
    check('two canvas views keep their copies', r.engine.stats.textureBytes + r.engine.stats.targetBytes === bytes, { bytes });
    const pixels = readCanvas(r.canvas);
    for (const [name, at] of [['left', left], ['right', right]] as const) {
      const b = band(column(pixels, W, at), at.height, r.camera.fovY);
      check(`two canvas views, the ${name} one`, fits(b) && clean(r), { ...b });
    }
    views.release();
    close(r);
  }
  {
    const r = await rig(1);
    // A second camera far above, which sees only the monitor filling its view.
    const shown = r.engine.createCamera();
    lookAt(shown, 0, 100, 1, 0, 100, 0);
    const high = 2 * Math.tan(shown.fovY / 2);
    r.scene.add('monitor', { position: [0, 100, 0], scale: [high * W / H, high, 1], visibility: 2 });
    const views = await r.engine.prepareViews(r.scene, [{ camera: r.camera, destination: 0, mask: 1 }, { camera: shown, mask: 2 }]);
    for (let f = 0; f < 4; f++) r.engine.frameViews(r.scene, views, (r.time += 1000 / 60));
    measure('a view into a texture', r);
    views.release();
    close(r);
  }
  // Left on screen: one sample, to look at.
  frames(await rig(1), 4);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
