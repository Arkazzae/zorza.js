// The stereo pair of zorzajs/controls on a GPU, read back. A bar near the eyes and one at the convergence distance:
// the near one must lie apart between the two pictures by f·H/2 · e · (1/z − 1/C) pixels, f = 1/tan(fovY/2).
// node tools/build.ts && node tools/gpu-pass.ts --only stereo-check
import { createEngine, lookAt, type Engine, type SceneContent } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { createStereoCamera } from '../../src/scene/controls.ts';
import { check, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const WIDTH = 400, HEIGHT = 200, HALF = 200;
const NEAR = 1.5, FAR = 4, EYES = 0.2;

const quad = (name: string, x0: number, y0: number, x1: number, y1: number, z: number, material: number) =>
  buildMesh({ name, positions: [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material });
/** A red bar at depth NEAR in the upper half and a green one at depth FAR in the lower half. */
const bars: SceneContent = {
  meshes: [quad('near', -0.05, 0.1, 0.05, 0.4, -NEAR, 0), quad('far', -0.15, -1, 0.15, -0.3, -FAR, 1)],
  materials: [{ name: 'near', unlit: true, color: [1, 0, 0] }, { name: 'far', unlit: true, color: [0, 1, 0] }],
  statics: [{ mesh: 0 }, { mesh: 1 }],
};
/** The bars, two screens showing the view targets (bit 1, which the eyes leave out). */
const monitors: SceneContent = {
  meshes: [...bars.meshes, quad('left', -1.1, -0.5, -0.1, 0.5, -20, 2), quad('right', 0.1, -0.5, 1.1, 0.5, -20, 3)],
  textures: [{ name: 'l', usage: 'color', target: { width: HALF, height: HEIGHT } }, { name: 'r', usage: 'color', target: { width: HALF, height: HEIGHT } }],
  materials: [...bars.materials!, { name: 'sl', unlit: true, colorTexture: 0 }, { name: 'sr', unlit: true, colorTexture: 1 }],
  statics: [{ mesh: 0 }, { mesh: 1 }, { mesh: 2, visibility: 2 }, { mesh: 3, visibility: 2 }],
};
/** A lit floor with a caster and a sun that casts. */
const shadowed: SceneContent = {
  meshes: [quad('wall', -6, -6, 6, 6, -FAR, 0), quad('caster', -0.3, -0.3, 0.3, 0.3, -FAR + 1, 0)],
  materials: [{ name: 'm', color: [0.8, 0.8, 0.8], roughness: 1 }],
  statics: [{ mesh: 0 }, { mesh: 1 }],
  lights: [{ kind: 'directional', direction: [0, -0.3, -1], color: [1, 1, 1], intensity: 2, castShadows: true }],
};

const canvas = document.createElement('canvas');
/** The middle column of the pixels of `channel` alone, in rows [from, to) and columns [left, left + HALF); NaN for none. */
function centre(p: Uint8ClampedArray, channel: 0 | 1, left: number, from: number, to: number): number {
  let sum = 0, count = 0;
  for (let y = from; y < to; y++) {
    for (let x = left; x < left + HALF; x++) {
      const i = (y * WIDTH + x) * 4;
      if (p[i + channel] > 200 && p[i + 1 - channel] < 60 && p[i + 2] < 60) { sum += x - left + 0.5; count++; }
    }
  }
  return sum / count;
}

async function run(engine: Engine): Promise<void> {
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 0, 0, 0, -1);
  const stereo = createStereoCamera({ eyeDistance: EYES, convergence: FAR });
  let time = 0;
  const clean = (): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;
  const scene = await engine.createScene(bars);
  const views = await engine.prepareViews(scene, stereo.sideBySide(WIDTH, HEIGHT));
  const draw = (): Uint8ClampedArray => { stereo.update(camera, HALF / HEIGHT); engine.frameViews(scene, views, time += 16); return readCanvas(canvas); };
  // Pixels between a point at depth z in the left picture and in the right one.
  const apart = (z: number): number => (1 / Math.tan(camera.fovY / 2)) * HEIGHT / 2 * stereo.eyeDistance * (1 / z - 1 / stereo.convergence);
  const measure = (p: Uint8ClampedArray): { near: number; far: number } => ({
    near: centre(p, 0, 0, 0, HEIGHT / 2) - centre(p, 0, HALF, 0, HEIGHT / 2),
    far: centre(p, 1, 0, HEIGHT / 2, HEIGHT) - centre(p, 1, HALF, HEIGHT / 2, HEIGHT),
  });
  for (const [name, convergence] of [['converged', FAR], ['parallel', Infinity]] as const) {
    stereo.convergence = convergence;
    const got = measure(draw()), want = { near: apart(NEAR), far: apart(FAR) };
    check(`${name} eyes`, Math.abs(got.near - want.near) <= 1.5 && Math.abs(got.far - want.far) <= 1.5 && clean(), { got: `${got.near.toFixed(1)} ${got.far.toFixed(1)}`, want: `${want.near.toFixed(1)} ${want.far.toFixed(1)}` });
  }
  // Matrices given from outside: both eyes drawn with the left one's show one picture from two places.
  stereo.convergence = Infinity;
  stereo.update(camera, 1);
  const own = new Float32Array(stereo.left.proj);
  own[8] += 0.1;
  stereo.setProjections([own, own]);
  const given = measure(draw()), moved = apart(NEAR);
  check('projections given', Math.abs(given.near - moved) <= 1.5 && clean(), { got: given.near.toFixed(1), want: moved.toFixed(1) });
  stereo.setProjections(null);
  views.release();

  if (engine.caps.taa) {
    const temporal = await engine.prepareViews(scene, stereo.sideBySide(WIDTH, HEIGHT, true));
    const step = (): void => { stereo.update(camera, 1); engine.frameViews(scene, temporal, time += 16); };
    for (let i = 0; i < 4; i++) step();
    const before = [temporal.framesSince(0), temporal.framesSince(1)];
    temporal.cut(0);
    step();
    const after = [temporal.framesSince(0), temporal.framesSince(1)];
    check('separate histories', before.join() === '4,4' && after.join() === '1,5' && clean(), { before: before.join(), after: after.join() });
    temporal.release();
  }
  scene.destroy();

  // Into two view targets, shown side by side by a third view.
  const shown = await engine.createScene(monitors);
  const viewer = engine.createCamera({ projection: 'orthographic', height: 1.1 });
  lookAt(viewer, 0, 0, -18, 0, 0, -20);
  viewer.near = 0.1; viewer.far = 5;
  stereo.convergence = FAR;
  const both = await engine.prepareViews(shown, [...stereo.intoTargets(0, 1).map((v) => ({ ...v, mask: 1 })), { camera: viewer, mask: 2 }]);
  stereo.update(camera, HALF / HEIGHT);
  engine.frameViews(shown, both, time += 16);
  const p = readCanvas(canvas);
  // Each screen is a metre wide, 1.1 m tall view: HEIGHT / 1.1 pixels a metre; the picture on it is HALF × HEIGHT texels.
  const perTexel = (HEIGHT / 1.1) / HALF;
  const column = (from: number, to: number): number => {
    let sum = 0, count = 0;
    for (let y = 0; y < HEIGHT / 2; y++) {
      for (let x = from; x < to; x++) if (p[(y * WIDTH + x) * 4] > 200 && p[(y * WIDTH + x) * 4 + 1] < 60) { sum += x + 0.5; count++; }
    }
    return sum / count;
  };
  const onScreens = column(0, HALF) - (column(HALF, WIDTH) - 1.2 * HEIGHT / 1.1);
  check('into two targets', Math.abs(onScreens / perTexel - apart(NEAR)) <= 2 && clean(), { got: (onScreens / perTexel).toFixed(1), want: apart(NEAR).toFixed(1) });
  both.release();
  shown.destroy();

  // The cascades are one camera's: the second eye finds the static shadow tiles the first one left.
  const lit = await engine.createScene(shadowed);
  const pair = await engine.prepareViews(lit, stereo.sideBySide(WIDTH, HEIGHT));
  for (let i = 0; i < 4; i++) { stereo.update(camera, 1); engine.frameViews(lit, pair, time += 16); }
  const s = engine.stats;
  const last = { views: s.shadowViews, updated: s.shadowViewsUpdated, statics: s.shadowStaticRenders, draws: s.shadowDraws };
  check('second eye redraws no static shadows', last.views > 0 && last.statics === 0 && clean(), last);
  pair.release();
  lit.destroy();

  const bytes = (): number[] => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
  const keep = await engine.createScene(bars);
  const size = (): number[] => { engine.frame(keep, camera, time += 16); return bytes(); };
  const cycle = async (): Promise<void> => {
    const made = await engine.createScene(bars);
    const list = await engine.prepareViews(made, stereo.sideBySide(WIDTH, HEIGHT, engine.caps.taa));
    stereo.update(camera, 1);
    engine.frameViews(made, list, time += 16);
    list.release();
    made.destroy();
  };
  await cycle(); await cycle(); size();
  const kept = size();
  await cycle(); await cycle();
  const end = size();
  check('bytes return', end.every((v, i) => v === kept[i]), { after: end.join(), before: kept.join() });
}

async function main(): Promise<void> {
  canvas.width = WIDTH; canvas.height = HEIGHT;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
  harness.stats.backend = engine.backend;
  await run(engine);
  engine.destroy();
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { fail(e instanceof Error ? e.stack ?? e.message : String(e)); finishChecks(); });
