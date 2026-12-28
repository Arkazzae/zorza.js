// SceneOptions.shadowCasters on both backends: five point lights, each over its own post on one floor. A light's shadow
// is found by drawing the same scene with its post casting none. The tier 'high' shadows four of them; with the option
// all five, in 30 views. Also the warnings, option 0, and a refused value.
//   node tools/build.ts && node tools/shot.ts --page examples/shadow-casters-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type LightDesc, type SceneOptions } from '../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 500, H = 100, SPOTS = [-16, -8, 0, 8, 16];

const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });

const warnings: string[] = [];
const warn = console.warn.bind(console);
console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); warn(...args); };

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 8, near: 0.1, far: 60, position: [0, 30, 0.01], target: [0, 0, 0] });
  let now = 0, errors = 0;

  /** The picture and the views drawn on the first frame; `open` is the light whose post casts no shadow (-1: none). */
  const shot = async (options: SceneOptions, open: number): Promise<{ pixels: Uint8ClampedArray; views: number }> => {
    const scene = await engine.createScene({
      meshes: [geometry('floor', box(44, 0.2, 8)), geometry('post', box(0.5, 1.5, 0.5))],
      materials: [{ name: 'm', color: [0.8, 0.8, 0.8], roughness: 1 }],
      lights: SPOTS.map((x): LightDesc => ({ kind: 'point', position: [x, 3, 0], range: 3.9, intensity: 30, castShadows: true })),
      statics: [{ mesh: 0, materials: [0], position: [0, -0.1, 0] },
        ...SPOTS.map((x, i) => ({ mesh: 1, materials: [0], position: [x + 0.9, 0.75, 0], castShadows: i !== open }))],
    }, { ambient: { intensity: 0.1 }, ...options });
    engine.frame(scene, camera, now += 1000 / 60);
    const views = engine.stats.shadowViewsUpdated;
    errors += engine.stats.gpuErrors;
    engine.frame(scene, camera, now += 1000 / 60);
    errors += engine.stats.gpuErrors;
    const pixels = readCanvas(canvas);
    scene.destroy();
    return { pixels, views };
  };
  /** Pixels of each light's shadow under these options, and what the first frame reported. */
  const shadows = async (options: SceneOptions) => {
    warnings.length = 0;
    const all = await shot(options, -1);
    const said = warnings.slice();
    const pixels: number[] = [];
    for (let i = 0; i < SPOTS.length; i++) pixels.push(diffImages(all.pixels, (await shot(options, i)).pixels, W, 6).pixels);
    return { pixels, views: all.views, said, picture: all.pixels };
  };
  const cast = (n: number[]): boolean[] => n.map(v => v > 40);
  const is = (n: number[], lights: number): boolean => cast(n).every((v, i) => v === i < lights) && n.every((v, i) => i < lights || v === 0);

  const tier = await shadows({});
  check('without the option the tier shadows four of the five', is(tier.pixels, 4) && tier.views === 24, { pixels: tier.pixels.join(' '), views: tier.views });
  check('the fifth is named once', tier.said.length === 1 && /light 4 .*shadows 4 spot and point lights/.test(tier.said[0]), { said: tier.said.join(' | ') });
  const five = await shadows({ shadowCasters: 5 });
  check('option 5 shadows all five in 30 views', is(five.pixels, 5) && five.views === 30, { pixels: five.pixels.join(' '), views: five.views });
  check('option 5 warns of nothing', five.said.length === 0, { said: five.said.join(' | ') });
  const none = await shadows({ shadowCasters: 0 });
  check('option 0 shadows none', is(none.pixels, 0) && none.views === 0, { pixels: none.pixels.join(' '), views: none.views });
  const four = await shadows({ shadowCasters: 4 });
  const same = diffImages(four.picture, tier.picture, W);
  check('option 4 is the picture without the option', same.pixels === 0, same);

  let refused = '';
  // Read as the views are assigned, so a scene with no casting light does not look at it.
  try { await shot({ shadowCasters: 1.5 }, -1); } catch (error) { refused = (error as Error).message; }
  check('a fraction is refused', /shadowCasters/.test(refused), { refused });
  check('no GPU errors', errors === 0, { errors });
  engine.destroy();

  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
