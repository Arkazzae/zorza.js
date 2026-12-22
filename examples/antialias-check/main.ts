// zorzajs/screen-effects on a GPU. FXAA and SMAA against a supersampled reference, flat areas and alpha unchanged, the
// GPU's picture against the CPU twin, a resize, a split view, on top of 4x MSAA and of temporal antialiasing; motion
// blur's length on a bar of known speed, the background beside it, a cut frame and a camera pan; the same length in a
// temporal camera view, at render scale 0.5 and in views into textures, and for background alone under a turning camera.
// node tools/build.ts && node tools/shot.ts --page examples/antialias-check/index.html --url-params "backend=webgl2"
import { createEngine, lookAt, type Camera, type Engine, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { fxaa, image, smaa, type Image } from '../../src/screen-effects/filter-math.ts';
import { antialias, motionBlur } from '../../src/screen-effects/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 256, height = 192, SAMPLES = 4;
const indices = [0, 1, 2, 0, 2, 3];

const quad = (name: string, points: number[], material = 0) => buildMesh({ name, positions: points, indices, material });
/** A w × h rectangle at (x, y, z), turned by `angle` about the view axis. */
function slab(name: string, x: number, y: number, w: number, h: number, angle: number, material = 0, z = 0) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const at = (u: number, v: number): number[] => [x + u * c - v * s, y + u * s + v * c, z];
  return quad(name, [...at(-w / 2, -h / 2), ...at(w / 2, -h / 2), ...at(w / 2, h / 2), ...at(-w / 2, h / 2)], material);
}
const PIXEL = 3 / height; // metres of one canvas pixel under the camera below

/** Tilted blocks at several angles and thin lines, unlit, on black. */
const shapes: SceneContent = {
  materials: [{ name: 'white', unlit: true, color: [0.8, 0.8, 0.8] }, { name: 'orange', unlit: true, color: [0.8, 0.3, 0.05] }],
  meshes: [
    slab('shallow', -1, 0.8, 1.6, 0.5, 0.07), slab('diagonal', 0.9, 0.6, 0.9, 0.9, Math.PI / 4, 1), slab('steep', -1.2, -0.5, 0.45, 1.3, 0.12, 1),
    slab('line', 0.5, -0.45, 1.8, 1.2 * PIXEL, 0.19), slab('flat line', 0.5, -0.8, 1.8, 1.2 * PIXEL, 0.03),
    slab('hair', 0.5, -1.1, 1.8, 0.7 * PIXEL, -0.11), slab('wedge', 0.45, 0, 1.4, 0.22, -0.33),
  ],
  statics: [0, 1, 2, 3, 4, 5, 6].map((mesh) => ({ mesh })),
};

const front = (engine: Engine): Camera => engine.createCamera({ projection: 'orthographic', height: 3, position: [0, 0, 4], target: [0, 0, 0] });
const clean = (engine: Engine): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;

async function makeEngine(w: number, h: number, tier: 'low' | 'high', transparent = false): Promise<{ engine: Engine; canvas: HTMLCanvasElement }> {
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, transparent, backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
  return { engine, canvas };
}

async function shoot(engine: Engine, canvas: HTMLCanvasElement, screen: ScreenPassDesc[] | null, content = shapes): Promise<Uint8ClampedArray> {
  const scene = await engine.createScene(content, screen === null ? {} : { screen });
  const camera = front(engine);
  let pixels!: Uint8ClampedArray;
  for (let i = 0; i < 3; i++) { engine.frame(scene, camera, i * 16); pixels = readCanvas(canvas); }
  scene.destroy();
  return pixels;
}

const linear = (v: number): number => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const encode = (x: number): number => Math.round(255 * (x < 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));

/** The box filter of `SAMPLES` × `SAMPLES` pixels, averaged as light. */
function downsample(big: Uint8ClampedArray, w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) {
    let sum = 0;
    for (let j = 0; j < SAMPLES; j++) for (let i = 0; i < SAMPLES; i++) {
      const v = big[((y * SAMPLES + j) * w * SAMPLES + x * SAMPLES + i) * 4 + c];
      sum += c === 3 ? v : linear(v);
    }
    out[(y * w + x) * 4 + c] = c === 3 ? Math.round(sum / SAMPLES ** 2) : encode(sum / SAMPLES ** 2);
  }
  return out;
}

/** Root mean square error of the colour channels over the pixels `where` picks. */
function rms(a: Uint8ClampedArray, b: Uint8ClampedArray, where: Uint8Array): number {
  let sum = 0, n = 0;
  for (let p = 0; p < where.length; p++) {
    if (!where[p]) continue;
    for (let c = 0; c < 3; c++) sum += (a[p * 4 + c] - b[p * 4 + c]) ** 2;
    n += 3;
  }
  return Math.sqrt(sum / Math.max(1, n));
}

/** Pixels whose 3 × 3 neighbourhood is one colour. */
function flatPixels(px: Uint8ClampedArray, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    let same = true;
    for (let j = -1; j <= 1 && same; j++) for (let i = -1; i <= 1 && same; i++) {
      for (let c = 0; c < 4; c++) same &&= px[((y + j) * w + x + i) * 4 + c] === px[(y * w + x) * 4 + c];
    }
    out[y * w + x] = same ? 1 : 0;
  }
  return out;
}

const changedWhere = (a: Uint8ClampedArray, b: Uint8ClampedArray, where: Uint8Array): number =>
  where.reduce((n, on, p) => n + (on && (a[p * 4] !== b[p * 4] || a[p * 4 + 1] !== b[p * 4 + 1] || a[p * 4 + 2] !== b[p * 4 + 2] || a[p * 4 + 3] !== b[p * 4 + 3]) ? 1 : 0), 0);

function toImage(px: Uint8ClampedArray, w: number, h: number): Image {
  const out = image(w, h);
  for (let i = 0; i < px.length; i++) out.data[i] = px[i] / 255;
  return out;
}

/** The GPU's picture beside the CPU twin's of the same input: mean difference and share of pixels off by more than 4. */
function twin(gpu: Uint8ClampedArray, cpu: Image): { mean: number; off: number } {
  let sum = 0, off = 0;
  for (let p = 0; p < cpu.width * cpu.height; p++) {
    let worst = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(gpu[p * 4 + c] - Math.round(cpu.data[p * 4 + c] * 255));
      sum += d; worst = Math.max(worst, d);
    }
    if (worst > 4) off++;
  }
  return { mean: sum / (cpu.width * cpu.height * 3), off: off / (cpu.width * cpu.height) };
}

/** The pictures side by side at the top of the page, for a person to look at. */
const sheet = document.createElement('canvas');
sheet.width = 4 * width; sheet.height = 4 * height;
let shown = 0;
function show(px: Uint8ClampedArray): void {
  if (shown === 0) document.body.prepend(sheet);
  sheet.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(px), width, height), (shown % 4) * width, Math.floor(shown / 4) * height);
  shown++;
}

async function antialiasing(): Promise<void> {
  const big = await makeEngine(width * SAMPLES, height * SAMPLES, 'low');
  const reference = downsample(await shoot(big.engine, big.canvas, null), width, height);
  big.engine.destroy(); big.canvas.remove();

  const { engine, canvas } = await makeEngine(width, height, 'low');
  harness.stats.backend = engine.backend;
  const plain = await shoot(engine, canvas, null);
  const bytes = [engine.stats.targetBytes, engine.stats.bufferBytes];
  const byFxaa = await shoot(engine, canvas, antialias());
  const bySmaa = await shoot(engine, canvas, antialias({ method: 'smaa' }));
  for (const px of [plain, byFxaa, bySmaa, reference]) show(px);

  const edges = new Uint8Array(width * height), flat = flatPixels(plain, width, height), all = new Uint8Array(width * height).fill(1);
  for (let p = 0; p < width * height; p++) edges[p] = Math.abs(plain[p * 4] - reference[p * 4]) > 8 ? 1 : 0;
  const errors = {
    offAll: rms(plain, reference, all), fxaaAll: rms(byFxaa, reference, all), smaaAll: rms(bySmaa, reference, all),
    offEdges: rms(plain, reference, edges), fxaaEdges: rms(byFxaa, reference, edges), smaaEdges: rms(bySmaa, reference, edges),
    edgePixels: edges.reduce((a, b) => a + b, 0),
  };
  harness.stats.errors = errors;
  check('fxaa nearer the reference', errors.fxaaAll < 0.9 * errors.offAll && errors.fxaaEdges < 0.9 * errors.offEdges, errors);
  check('smaa nearer the reference', errors.smaaAll < 0.9 * errors.offAll && errors.smaaEdges < 0.9 * errors.offEdges, errors);
  check('smaa nearer the reference than fxaa', errors.smaaAll < errors.fxaaAll && errors.smaaEdges < errors.fxaaEdges, errors);
  const flats = flat.reduce((a, b) => a + b, 0);
  check('flat areas unchanged', flats > width * height / 2 && changedWhere(plain, byFxaa, flat) === 0 && changedWhere(plain, bySmaa, flat) === 0,
    { flat: flats, fxaa: changedWhere(plain, byFxaa, flat), smaa: changedWhere(plain, bySmaa, flat) });
  const f = twin(byFxaa, fxaa(toImage(plain, width, height))), s = twin(bySmaa, smaa(toImage(plain, width, height)));
  check('fxaa matches its CPU twin', f.mean < 0.3 && f.off < 0.005, f);
  check('smaa matches its CPU twin', s.mean < 0.3 && s.off < 0.005, s);

  // Live parameters: subpixel and threshold write the pass's block; a threshold of 1 leaves the picture as it was.
  const scene = await engine.createScene(shapes, { screen: antialias() });
  const camera = front(engine);
  engine.frame(scene, camera, 0);
  scene.screen!.pass('fxaa').params.threshold = 1;
  scene.screen!.pass('fxaa').params.thresholdMin = 1;
  engine.frame(scene, camera, 16);
  const lifted = diffImages(plain, readCanvas(canvas), width);
  check('live threshold', lifted.pixels === 0 && clean(engine), { pixels: lifted.pixels });
  engine.resize(200, 120, 1);
  scene.screen!.pass('fxaa').params.threshold = 0.125;
  scene.screen!.pass('fxaa').params.thresholdMin = 1 / 32;
  engine.frame(scene, camera, 32);
  const small = readCanvas(canvas);
  scene.destroy();
  const smallPlain = await shoot(engine, canvas, null);
  const smallFlat = flatPixels(smallPlain, 200, 120), moved = diffImages(smallPlain, small, 200, 8);
  check('after a resize', canvas.width === 200 && moved.pixels > 100 && changedWhere(smallPlain, small, smallFlat) === 0 && clean(engine),
    { changed: moved.pixels, flatChanged: changedWhere(smallPlain, small, smallFlat) });
  engine.resize(width, height, 1);
  await shoot(engine, canvas, null);
  check('targets return', engine.stats.targetBytes === bytes[0] && engine.stats.bufferBytes === bytes[1],
    { target: engine.stats.targetBytes, before: bytes[0], buffer: engine.stats.bufferBytes, bufferBefore: bytes[1] });

  // A split view: each half is filtered within itself, so it equals a view of its own drawn alone with the pass.
  const halves = [0, 1].map((i) => ({ camera: front(engine), destination: -1, rect: { x: i * width / 2, y: 0, width: width / 2, height } }));
  lookAt(halves[1].camera, 0.4, 0, 4, 0.4, 0, 0);
  const split = async (screen: ScreenPassDesc[] | null): Promise<Uint8ClampedArray> => {
    const scene = await engine.createScene(shapes, screen === null ? {} : { screen });
    const list = await engine.prepareViews(scene, halves);
    for (let i = 0; i < 3; i++) engine.frameViews(scene, list, i * 16);
    const px = readCanvas(canvas);
    list.release(); scene.destroy();
    return px;
  };
  const splitPlain = await split(null), splitFxaa = await split(antialias()), splitSmaa = await split(antialias({ method: 'smaa' }));
  const half = (px: Uint8ClampedArray, i: number): Uint8ClampedArray => {
    const out = new Uint8ClampedArray(width / 2 * height * 4);
    for (let y = 0; y < height; y++) out.set(px.subarray((y * width + i * width / 2) * 4, (y * width + (i + 1) * width / 2) * 4), y * width / 2 * 4);
    return out;
  };
  for (const [name, out, cpuOf] of [['fxaa', splitFxaa, fxaa], ['smaa', splitSmaa, smaa]] as const) {
    const sides = [0, 1].map((i) => twin(half(out, i), cpuOf(toImage(half(splitPlain, i), width / 2, height))));
    check(`split view ${name}`, sides.every((t) => t.mean < 0.3 && t.off < 0.005) && diffImages(splitPlain, out, width, 8).pixels > 100 && clean(engine),
      { left: sides[0].off, right: sides[1].off, changed: diffImages(splitPlain, out, width, 8).pixels });
  }
  engine.destroy(); canvas.remove();

  // A transparent canvas keeps its coverage.
  const clear = await makeEngine(width, height, 'low', true);
  const seeThrough = await shoot(clear.engine, clear.canvas, null);
  for (const method of ['fxaa', 'smaa'] as const) {
    const out = await shoot(clear.engine, clear.canvas, antialias({ method }));
    let alpha = 0;
    for (let i = 3; i < out.length; i += 4) if (out[i] !== seeThrough[i]) alpha++;
    check(`${method} keeps alpha`, alpha === 0 && clean(clear.engine), { alphaChanged: alpha, colourChanged: diffImages(seeThrough, out, width, 8).pixels });
  }
  clear.engine.destroy(); clear.canvas.remove();

  // On top of 4x MSAA (the high tier) and of temporal antialiasing: the pass runs, and flat areas stay.
  const high = await makeEngine(width, height, 'high');
  for (const taa of [false, true]) {
    high.engine.post.taa = taa;
    const run = async (screen: ScreenPassDesc[] | null): Promise<Uint8ClampedArray> => {
      const scene = await high.engine.createScene(shapes, screen === null ? {} : { screen });
      const camera = front(high.engine);
      high.engine.cut();
      for (let i = 0; i < 8; i++) high.engine.frame(scene, camera, i * 16);
      const px = readCanvas(high.canvas);
      scene.destroy();
      return px;
    };
    const base = await run(null), filtered = await run(antialias());
    const changed = diffImages(base, filtered, width, 2).pixels, flatChanged = changedWhere(base, filtered, flatPixels(base, width, height));
    const name = taa ? 'runs on top of temporal antialiasing' : `runs on top of ${high.engine.stats.msaa}x MSAA`;
    check(name, changed > 0 && flatChanged === 0 && clean(high.engine), {
      msaa: high.engine.stats.msaa, history: high.engine.stats.taa.historyFrames, changed, flatChanged,
      errorBefore: rms(base, reference, all), errorAfter: rms(filtered, reference, all),
    });
  }
  high.engine.destroy(); high.canvas.remove();
}

/** A bar 16 pixels wide, and static stripes above and to the far right of it, seen head on. */
async function blur(tier: 'low' | 'high'): Promise<void> {
  const { engine, canvas } = await makeEngine(width, height, tier);
  const named = (name: string, pass: boolean, measured: Record<string, number | string | boolean>): void => check(`${tier} ${name}`, pass, measured);
  engine.post.taa = true;
  const camera = front(engine);
  const content: SceneContent = {
    materials: [{ name: 'white', unlit: true, color: [0.8, 0.8, 0.8] }, { name: 'grey', unlit: true, color: [0.2, 0.2, 0.2] }],
    meshes: [
      slab('bar', 0, 0, 16 * PIXEL, 1, 0),
      ...[-4, -3, 3, 4].map((k) => slab(`stripe ${k}`, k * 16 * PIXEL, 0, 4 * PIXEL, 2.6, 0, 1, -1)),
    ],
    statics: [1, 2, 3, 4].map((mesh) => ({ mesh })),
  };
  const scene = await engine.createScene(content, { screen: motionBlur({ shutter: 1 }), dynamicCapacity: 4 });
  const bar = scene.add(0, { position: [0, 0, 0] });
  const params = scene.screen!.pass('motionBlur').params;
  const speed = 16;
  /** The bar moving `speed` pixels a frame to the right, from a cut, ending with its centre in the middle. */
  const run = (shutter: number, cutLast = false): Uint8ClampedArray => {
    params.shutter = shutter;
    for (let i = 0; i < 8; i++) {
      if (i === 0 || (cutLast && i === 7)) engine.cut();
      bar.position.set((i - 7) * speed * PIXEL, 0, 0);
      engine.frame(scene, camera, i * 16);
    }
    return readCanvas(canvas);
  };
  const sharp = run(0), blurred = run(1), halved = run(0.5);
  if (tier === 'low') for (const px of [sharp, blurred, halved]) show(px);
  const row = height / 2, left = width / 2 - 8, right = width / 2 + 8;
  const extent = (px: Uint8ClampedArray): { before: number; after: number } => {
    let first = left, last = right - 1;
    for (let x = 0; x < width; x++) {
      if (Math.abs(px[(row * width + x) * 4] - sharp[(row * width + x) * 4]) <= 6) continue;
      first = Math.min(first, x); last = Math.max(last, x);
    }
    return { before: left - first, after: last - (right - 1) };
  };
  // 16 pixels a frame with the shutter open for all of it: 8 pixels each way; half that with half the shutter.
  const full = extent(blurred), part = extent(halved);
  named('bar blurs over its motion', Math.abs(full.before - 8) <= 2 && Math.abs(full.after - 8) <= 2 && clean(engine), full);
  named('half the shutter, half the length', Math.abs(part.before - 4) <= 2 && Math.abs(part.after - 4) <= 2, part);
  const far = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) far[y * width + x] = Math.abs(x - width / 2) > 40 ? 1 : 0;
  named('the static background beside it stays sharp', changedWhere(sharp, blurred, far) === 0, { changed: changedWhere(sharp, blurred, far) });
  const cutSharp = run(0, true), cutBlurred = run(1, true);
  const cut = diffImages(cutSharp, cutBlurred, width);
  named('a cut frame is not blurred', cut.pixels === 0, { pixels: cut.pixels, maxDiff: cut.maxDiff });
  harness.stats[`blur ${tier}`] = { full, part, msaa: engine.stats.msaa };

  // The camera pans 16 pixels a frame past the stripes: they blur sideways, and are sharp again once it rests.
  bar.remove();
  const pan = (shutter: number, step: number): Uint8ClampedArray => {
    params.shutter = shutter;
    for (let i = 0; i < 8; i++) {
      if (i === 0) engine.cut();
      const x = (i - 7) * step * PIXEL;
      lookAt(camera, x, 0, 4, x, 0, 0);
      engine.frame(scene, camera, i * 16);
    }
    return readCanvas(canvas);
  };
  const still = diffImages(pan(0, 0), pan(1, 0), width);
  const still16 = pan(0, speed), panned = pan(1, speed);
  if (tier === 'low') show(panned);
  const smeared = diffImages(still16, panned, width, 6);
  named('a camera pan blurs, a resting camera does not', still.pixels === 0 && smeared.pixels > 1000 && clean(engine), { resting: still.pixels, panning: smeared.pixels });

  engine.resize(200, 120, 1);
  const resized = pan(1, speed);
  named('motion blur after a resize', resized.length === 200 * 120 * 4 && clean(engine), { gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles });
  scene.destroy();

  // Without temporal antialiasing it is refused at load, by name.
  engine.post.taa = false;
  await engine.createScene(content, { screen: motionBlur() }).then(() => named('refused without temporal antialiasing', false, {}),
    (e: unknown) => named('refused without temporal antialiasing', /engine\.post\.taa = true/.test(String(e)), { error: String(e) }));
  engine.destroy(); canvas.remove();
}

/** How far `px` differs from `sharp` along `row`, before `left` and after `right` (first column past the object). */
function reach(px: Uint8ClampedArray, sharp: Uint8ClampedArray, row: number, left: number, right: number, from = 0, to = width): { before: number; after: number } {
  let first = left, last = right - 1;
  for (let x = from; x < to; x++) {
    if (Math.abs(px[(row * width + x) * 4] - sharp[(row * width + x) * 4]) <= 6) continue;
    first = Math.min(first, x); last = Math.max(last, x);
  }
  return { before: left - first, after: last - (right - 1) };
}
const about = (r: { before: number; after: number }, expected: number, within: number): boolean =>
  Math.abs(r.before - expected) <= within && Math.abs(r.after - expected) <= within;

/**
 * Motion blur where the picture is not the canvas at full scale. The bar is 16 pixels wide and moves 16 output pixels a
 * frame with the shutter open for all of it, so every case blurs 8 output pixels past each end.
 */
async function blurElsewhere(): Promise<void> {
  const { engine, canvas } = await makeEngine(width, height, 'low');
  engine.post.taa = true;
  const speed = 16, row = height / 2, low = height / 2 + 24;
  const materials = [{ name: 'white', unlit: true, color: [0.8, 0.8, 0.8] }];
  const barMesh = slab('bar', 0, 0, 16 * PIXEL, 1, 0);

  // A temporal camera view beside an unjittered one, each with the bar in its middle.
  {
    const scene = await engine.createScene({ materials, meshes: [barMesh] } as SceneContent, { screen: motionBlur({ shutter: 1 }), dynamicCapacity: 4 });
    const bar = scene.add(0, { position: [0, 0, 0] });
    const rect = (i: number) => ({ x: i * width / 2, y: 0, width: width / 2, height });
    const list = await engine.prepareViews(scene, [{ camera: front(engine), rect: rect(0), temporalScale: 1 }, { camera: front(engine), rect: rect(1) }]);
    const run = (shutter: number): Uint8ClampedArray => {
      scene.screen!.pass('motionBlur').params.shutter = shutter;
      for (let i = 0; i < 8; i++) {
        if (i === 0) { list.cut(0); list.cut(1); }
        bar.position.set((i - 7) * speed * PIXEL, 0, 0);
        engine.frameViews(scene, list, i * 16);
      }
      return readCanvas(canvas);
    };
    const sharp = run(0), blurred = run(1);
    show(blurred);
    const temporal = reach(blurred, sharp, row, width / 4 - 8, width / 4 + 8, 0, width / 2);
    const other = reach(blurred, sharp, row, 3 * width / 4 - 8, 3 * width / 4 + 8, width / 2, width);
    check('temporal camera view blurs over the motion', about(temporal, 8, 2) && clean(engine), temporal);
    check('the unjittered view beside it is not blurred', other.before === 0 && other.after === 0, other);
    list.release(); scene.destroy();
  }

  // Render scale 0.5 under temporal antialiasing: the same length in output pixels.
  {
    engine.post.renderScale = 0.5;
    const scene = await engine.createScene({ materials, meshes: [barMesh] } as SceneContent, { screen: motionBlur({ shutter: 1 }), dynamicCapacity: 4 });
    const bar = scene.add(0, { position: [0, 0, 0] }), camera = front(engine);
    const run = (shutter: number): Uint8ClampedArray => {
      scene.screen!.pass('motionBlur').params.shutter = shutter;
      for (let i = 0; i < 8; i++) {
        if (i === 0) engine.cut();
        bar.position.set((i - 7) * speed * PIXEL, 0, 0);
        engine.frame(scene, camera, i * 16);
      }
      return readCanvas(canvas);
    };
    const sharp = run(0), blurred = run(1);
    show(blurred);
    const at = reach(blurred, sharp, row, width / 2 - 8, width / 2 + 8);
    check('render scale 0.5 blurs over the motion', about(at, 8, 3) && engine.stats.renderWidth === width / 2 && clean(engine), { ...at, renderWidth: engine.stats.renderWidth });
    scene.destroy();
    engine.post.renderScale = 1;
  }

  // A camera view into a texture the size of the canvas, shown by a second view over the whole canvas.
  const monitor = buildMesh({ name: 'monitor', positions: [-2, -1.5, 0, 2, -1.5, 0, 2, 1.5, 0, -2, 1.5, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices, material: 1 });
  const content = {
    textures: [{ name: 'map', usage: 'color', target: { width, height } }],
    materials: [...materials, { name: 'monitor', unlit: true, colorTexture: 0, sampler: { magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'none' } }],
    meshes: [barMesh, monitor],
  } as unknown as SceneContent;
  for (const [textureViews, temporalScale] of [[true, 1], [true, 0.5], [false, 1]] as const) {
    const scene = await engine.createScene(content, { screen: motionBlur({ shutter: 1, textureViews }), dynamicCapacity: 4 });
    const bar = scene.add(0, { position: [0, 0, 0], visibility: 1 });
    scene.add(1, { position: [0, 0, 0], visibility: 2 });
    const list = await engine.prepareViews(scene, [{ camera: front(engine), destination: 0, mask: 1, temporalScale }, { camera: front(engine), mask: 2 }]);
    const run = (shutter: number): Uint8ClampedArray => {
      scene.screen!.pass('motionBlur').params.shutter = shutter;
      for (let i = 0; i < 8; i++) {
        if (i === 0) { list.cut(0); list.cut(1); }
        bar.position.set((i - 7) * speed * PIXEL, 0, 0);
        engine.frameViews(scene, list, i * 16);
      }
      return readCanvas(canvas);
    };
    const sharp = run(0), blurred = run(1);
    if (textureViews) show(blurred);
    const at = reach(blurred, sharp, row, width / 2 - 8, width / 2 + 8), under = reach(blurred, sharp, low, width / 2 - 8, width / 2 + 8);
    const name = textureViews ? `texture view at temporalScale ${temporalScale} blurs over the motion` : 'a texture view without textureViews is not blurred';
    const expected = textureViews ? 8 : 0, within = !textureViews ? 0 : temporalScale < 1 ? 3 : 2;
    check(name, about(at, expected, within) && about(under, expected, within) && sharp[(row * width + width / 2) * 4] > 150 && clean(engine),
      { ...at, lowBefore: under.before, lowAfter: under.after });
    list.release(); scene.destroy();
  }
  engine.destroy(); canvas.remove();
}

/**
 * Motion blur of background alone: a blended stripe writes no depth, so every pixel is background and its motion comes
 * from the camera's rotation. A yaw of atan(16 / f) a frame moves the middle 16 pixels, f the focal length in pixels.
 */
async function blurBackground(): Promise<void> {
  const { engine, canvas } = await makeEngine(width, height, 'low');
  engine.post.taa = true;
  const fovY = Math.PI / 3, focal = height / 2 / Math.tan(fovY / 2), distance = 10, stripe = 4;
  const content = {
    materials: [{ name: 'stripe', unlit: true, color: [0.8, 0.8, 0.8], alphaMode: 'blend' }],
    meshes: [slab('stripe', 0, 0, stripe * distance / focal, 6, 0, 0, -distance)],
    statics: [{ mesh: 0 }],
  } as unknown as SceneContent;
  const scene = await engine.createScene(content, { screen: motionBlur({ shutter: 1 }) });
  const camera = engine.createCamera({ projection: 'perspective', fovY, position: [0, 0, 0], target: [0, 0, -1] });
  const yaw = Math.atan(16 / focal);
  const run = (shutter: number, step: number): Uint8ClampedArray => {
    scene.screen!.pass('motionBlur').params.shutter = shutter;
    for (let i = 0; i < 8; i++) {
      if (i === 0) engine.cut();
      const angle = (i - 7) * step;
      lookAt(camera, 0, 0, 0, Math.sin(angle), 0, -Math.cos(angle));
      engine.frame(scene, camera, i * 16);
    }
    return readCanvas(canvas);
  };
  const resting = diffImages(run(0, 0), run(1, 0), width);
  check('a resting camera leaves the background untouched', resting.pixels === 0 && clean(engine), { pixels: resting.pixels });
  const sharp = run(0, yaw), blurred = run(1, yaw);
  show(blurred);
  const at = reach(blurred, sharp, height / 2, width / 2 - stripe / 2, width / 2 + stripe / 2);
  check('a pan over background blurs by its length', about(at, 8, 2) && clean(engine), at);
  scene.destroy(); engine.destroy(); canvas.remove();
}

async function run(): Promise<void> {
  await antialiasing();
  await blur('low');
  await blur('high');
  await blurElsewhere();
  await blurBackground();
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch((error: unknown) => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
