// createShadowDirector (zorzajs/shadow-slots) on both backends: a row of six spot lamps and two shadow views. The camera
// stands still while the priorities ask for two other lamps, so every change on screen is the director's: it must come
// in small steps, never more than one move an update, and end as the scene that loaded those lamps as its casters.
//   node tools/build.ts && node tools/shot.ts --page examples/shadow-director-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type LightDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { createShadowDirector, hasShadow } from '../../src/scene/shadow-slots.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 480, H = 200, DT = 1 / 60, FADE = 0.4, LAMPS = 6;

const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });
const x = (i: number): number => (i - (LAMPS - 1) / 2) * 4;

function content(casters: readonly number[]): SceneContent {
  return {
    meshes: [geometry('floor', box(30, 0.2, 10)), geometry('post', box(0.5, 1.4, 0.5))],
    materials: [{ name: 'm', color: [0.8, 0.8, 0.8], roughness: 1 }],
    lights: Array.from({ length: LAMPS }, (_, i): LightDesc => ({
      kind: 'spot', name: `l${i}`, position: [x(i), 4, -1], direction: [0, -1, 0.25], innerAngle: 0.6, outerAngle: 0.9, range: 9, intensity: 20, castShadows: casters.includes(i),
    })),
    statics: [
      { mesh: 0, materials: [0], position: [0, -0.1, 0] },
      ...Array.from({ length: LAMPS }, (_, i) => ({ mesh: 1, materials: [0], position: [x(i) + 0.8, 0.7, 0] })),
    ],
  };
}

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: DT });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa: false });
  const camera = engine.createCamera({ position: [0, 11, 13], target: [0, 0, 0], fovY: 0.75 });
  let now = 0, errors = 0;
  const draw = (scene: Scene): Uint8ClampedArray => {
    engine.frame(scene, camera, now += 1000 * DT);
    errors += engine.stats.gpuErrors;
    return readCanvas(canvas);
  };
  const open = async (casters: readonly number[]): Promise<Scene> => {
    const scene = await engine.createScene(content(casters), { ambient: { intensity: 0.05 }, shadowCasters: 2 });
    scene.envIntensity = 0;
    return scene;
  };
  const picture = async (casters: readonly number[]): Promise<Uint8ClampedArray> => {
    const scene = await open(casters);
    draw(scene);
    const pixels = draw(scene);
    scene.destroy();
    return pixels;
  };
  const before = await picture([0, 1]), after = await picture([4, 5]), bare = await picture([]);
  const shadow = diffImages(before, bare, W);
  check('the casters of the row draw shadows that show', shadow.pixels > 200 && shadow.maxDiff > 40, { pixels: shadow.pixels, maxDiff: shadow.maxDiff });

  const scene = await open([0, 1]);
  const lamps = Object.values(scene.lights);
  const director = createShadowDirector(scene, { candidates: lamps, fade: FADE });
  const holders = (): number[] => lamps.flatMap((l, i) => hasShadow(scene, l) ? [i] : []);
  const run = (frames: number, seen: (p: Uint8ClampedArray) => void = () => {}): void => {
    for (let f = 0; f < frames; f++) {
      director.update(camera, DT);
      seen(draw(scene));
    }
  };
  for (const l of [lamps[0], lamps[1]]) director.setPriority(l, 10);
  draw(scene);
  run(60);
  check('the preferred lamps hold the views, at full strength', holders().join() === '0,1' && diffImages(draw(scene), before, W).pixels === 0,
    { holders: holders().join() });

  for (const l of [lamps[0], lamps[1]]) director.setPriority(l, 0.01);
  for (const l of [lamps[4], lamps[5]]) director.setPriority(l, 10);
  let last = draw(scene), step = 0, moved = 0, most = 0, held = holders(), frames = 0, done = 0;
  run(120, pixels => {
    frames++;
    step = Math.max(step, diffImages(pixels, last, W).maxDiff);
    last = pixels;
    const next = holders(), gained = next.filter(i => !held.includes(i)).length;
    moved += gained;
    most = Math.max(most, gained);
    held = next;
    if (done === 0 && diffImages(pixels, after, W).pixels === 0) done = frames;
  });
  check('two moves, one an update', moved === 2 && most === 1 && held.join() === '4,5', { moved, most, holders: held.join() });
  // A fade of 0.4 s is 24 updates: the whole shadow in one of them would be a jump.
  check('no frame changes a pixel by more than a fade step', step <= shadow.maxDiff / 10, { step, whole: shadow.maxDiff });
  check('the end is the scene that loaded those lamps as casters', done > 0 && diffImages(last, after, W).pixels === 0, { pixels: diffImages(last, after, W).pixels });
  check('it gets there within both fades and a few updates', done > 0 && done <= Math.ceil(2 * FADE / DT) + 4, { frames: done });

  check('no GPU errors', errors === 0, { errors });
  draw(scene);
  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; engine.frame(scene, camera, now += 1000 * DT); requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
