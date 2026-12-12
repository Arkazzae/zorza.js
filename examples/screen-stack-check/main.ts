import { createEngine, lookAt, updateCamera, type Engine, type SceneContent } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { stack } from './effects.ts';
import { planeToTarget, portalHook, projectPlane, type Plane } from './plane.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 300, height = 200, shift = 12, exposure = 0.61, flash = [0.16, 0.02, 0.07];
const indices = [0, 1, 2, 0, 2, 3];
const ramp = buildMesh({ name: 'ramp', positions: [-1.5, -1, 0, 1.5, -1, 0, 1.5, 1, 0, -1.5, 1, 0], indices,
  colors: [0.1, 0.7, 0.2, 1, 0.7, 0.7, 0.5, 1, 0.7, 0.1, 0.5, 1, 0.1, 0.1, 0.2, 1] });
const source: SceneContent = {
  meshes: [ramp], materials: [{ name: 'ramp', unlit: true }], statics: [{ mesh: 0, visibility: 1 }],
};

const linear = (code: number) => code < 11 ? code / 3294.6 : ((code / 255 + 0.055) / 1.055) ** 2.4;
const srgb = (x: number) => Math.round(255 * (x < 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));

/** Independent CPU transform of the plain image. Stay inside the opaque ramp and off the filtering border. */
function compare(plain: Uint8ClampedArray, actual: Uint8ClampedArray, mode: string) {
  const on = (id: string) => mode === 'all' || mode === id;
  let worst = 0, changed = 0;
  for (let y = 20; y < height - 20; y++) for (let x = 35; x < width - 35; x++) {
    const moved = x + (on('shift') ? shift : 0), tap = on('mirror') ? width - 1 - moved : moved;
    const dst = (y * width + x) * 4, src = (y * width + tap) * 4;
    for (let k = 0; k < 3; k++) {
      let v = linear(plain[src + k]);
      if (on('flash')) v += flash[k];
      if (on('exposure')) v *= exposure;
      const code = on('band') && y < height / 4 ? 255 - srgb(v) : srgb(v);
      worst = Math.max(worst, Math.abs(actual[dst + k] - code));
      if (Math.abs(actual[dst + k] - plain[dst + k]) > 2) changed++;
    }
  }
  return { worst, changed };
}

async function effects(engine: Engine, canvas: HTMLCanvasElement, transparent: boolean) {
  const camera = engine.createCamera({ projection: 'orthographic', height: transparent ? 2.25 : 2,
    position: [0, 0, 3], target: [0, 0, 0] });
  const control = await engine.createScene(source);
  engine.frame(control, camera, 0);
  const plain = readCanvas(canvas), draws = engine.stats.drawCalls, targets = engine.stats.targetBytes;
  control.destroy();
  const scene = await engine.createScene(source, { screen: stack.screen, screenParams: {
    [stack.param('flash', 'gain')]: flash, [stack.param('shift', 'pixels')]: [shift, 0], [stack.param('exposure', 'gain')]: exposure,
  } });
  let time = 0;
  for (const mode of ['bypass', 'flash', 'shift', 'band', 'exposure', 'mirror', 'all']) {
    scene.setScreenParam('solo', mode === 'all' ? 0 : mode === 'bypass' ? -1 : stack.solo(mode));
    engine.frame(scene, camera, time += 16);
    const pixels = readCanvas(canvas), d = compare(plain, pixels, mode);
    const empty = !transparent || pixels.slice(0, width * 4).every(v => v === 0);
    const { gpuErrors, lateCompiles, renderWidth, renderHeight, msaa, targetBytes, drawCalls } = engine.stats;
    check(`${engine.stats.tier} ${mode}`, d.worst <= 2 && (mode === 'bypass' ? d.changed === 0 : d.changed > 1000)
      && empty && gpuErrors === 0 && lateCompiles === 0 && draws === drawCalls && targets === targetBytes,
      { ...d, empty, renderWidth, renderHeight, msaa, gpuErrors, lateCompiles, drawCalls, draws, targets, targetBytes });
  }
  scene.destroy();
}

async function portal(engine: Engine, canvas: HTMLCanvasElement) {
  const target = { width: 256, height: 192 };
  const rect = { x: 17, y: 27, width: 216, height: 144 }, viewport = { ...rect, x: 52, y: 21 };
  if ((engine.caps.viewTargetMaxSize ?? 0) < target.width) {
    harness.stats.skipped = ['view target unavailable'];
    return;
  }
  const plane: Plane = { corner: [-1, 1, 0], across: [2, 0, 0], down: [0, -2, 0] };
  const panel = buildMesh({ name: 'portal', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices,
    uvs: [0, 1, 1, 1, 1, 0, 0, 0], material: 1 });
  const content: SceneContent = { meshes: [ramp, panel],
    materials: [{ name: 'ramp', unlit: true }, { name: 'portal', unlit: true, baseColorTexture: 0, hook: portalHook.name }],
    textures: [{ name: 'destination', target, usage: 'baseColor' }],
    statics: [{ mesh: 0, visibility: 1 }, { mesh: 1, visibility: 2 }],
  };
  const scene = await engine.createScene(content, { hooks: [portalHook], mergeStatics: false });
  const destination = engine.createCamera({ projection: 'orthographic', height: 2, position: [0, 0, 3], target: [0, 0, 0] });
  const consumer = engine.createCamera({ safeArea: { x: 16, y: 0, width: 188, height: 138 } });
  const plain = await engine.prepareViews(scene, [{ camera: destination, rect: viewport, mask: 1 }]);
  engine.frameViews(scene, plain, 160);
  const reference = readCanvas(canvas);
  plain.release();
  const views = await engine.prepareViews(scene, [
    { camera: destination, destination: 0, rect, mask: 1 }, { camera: consumer, rect: viewport, mask: 2 },
  ]);
  const cols = new Float32Array(12);
  for (let i = 0; i <= 8; i++) {
    const t = i / 8;
    lookAt(consumer, 2.1 * (1 - t), 0.7 * (1 - t), 6 - 3.65 * t, 0, 0, 0);
    updateCamera(consumer, viewport.width, viewport.height);
    planeToTarget(cols, consumer, plane, target, rect);
    for (const [j, key] of ['corner', 'across', 'down'].entries()) {
      const k = j * 4;
      scene.setHookParam(1, key, cols[k], cols[k + 1], cols[k + 2], cols[k + 3]);
    }
    engine.frameViews(scene, views, 180 + i * 16);
    const pixels = readCanvas(canvas);
    let worst = 0, samples = 0;
    for (const [u, v] of [[0.5, 0.5], [0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]]) {
      const projected = projectPlane(cols, u, v)!;
      const x = viewport.x + Math.floor(projected.u * target.width - rect.x);
      const y = viewport.y + Math.floor(projected.v * target.height - rect.y);
      const offset = (y * width + x) * 4;
      for (let k = offset; k < offset + 3; k++) worst = Math.max(worst, Math.abs(pixels[k] - reference[k]));
      if (reference[offset] > 64) samples++;
    }
    const { gpuErrors, lateCompiles } = engine.stats;
    check('projected centre and corners ' + i, worst <= 2 && samples === 5 && gpuErrors === 0 && lateCompiles === 0,
      { worst, samples, gpuErrors, lateCompiles });
  }
  views.release();
  scene.destroy();
}

async function run() {
  for (const tier of ['low', 'medium'] as const) {
    const canvas = document.createElement('canvas'), transparent = tier === 'low';
    canvas.width = width; canvas.height = height;
    document.body.append(canvas);
    const engine = await createEngine(canvas, { tier, transparent, backend, fixedDt: 1 / 60, onError: fail });
    try {
      harness.stats.backend = engine.backend;
      Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0,
        vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
      await effects(engine, canvas, transparent);
      if (tier === 'medium') await portal(engine, canvas);
    } finally {
      engine.destroy();
      if (tier === 'low') canvas.remove();
    }
  }
  harness.stats.checks = checks;
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch(error => fail(error instanceof Error ? error.message + '\n' + error.stack : String(error)));
