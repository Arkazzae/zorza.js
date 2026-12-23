// Two copies of one door with material variants (zorzajs/variants) before a lit wall. Checks the pixels of each panel
// and of its shadow after selecting and resetting, and that no pipeline or shader is made after the scene loaded.

import { createEngine, openPack } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { buildPack } from '../../src/pack/index.ts';
import { activeVariant, selectVariant, variantNames, withVariants } from '../../src/scene/variants.ts';
import { check, checks, diffImages, fail, finishChecks, frames, harness, readCanvas } from '../lifecycle/harness.ts';
import { doorGlb } from './fixture.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 400, height = 200;
/** Door centres in metres. The light falls towards +x and back, so a panel's shadow lies 1 m to its right on the wall. */
const DOORS = [-2.5, 0.5];
const ROWS = { top: 60, middle: 100, bottom: 140 } as const;

let made = 0;
/** Counts the shaders and pipelines made, on the prototypes the engine's device or context has. */
function countCompiles(): void {
  const [proto, names] = backend === 'webgpu'
    ? [GPUDevice.prototype, ['createShaderModule', 'createRenderPipeline', 'createRenderPipelineAsync']] as const
    : [WebGL2RenderingContext.prototype, ['compileShader', 'linkProgram']] as const;
  for (const name of names) {
    const original = Reflect.get(proto, name) as (...args: unknown[]) => unknown;
    Object.defineProperty(proto, name, { configurable: true, value: function (this: unknown, ...args: unknown[]) {
      made++;
      return Reflect.apply(original, this, args);
    } });
  }
}

type Rgb = readonly [number, number, number];

async function run(): Promise<void> {
  harness.stats.checks = checks;
  countCompiles();
  const pack = await openPack(buildPack([{ file: 'door.glb', bytes: await doorGlb() }]).bytes);
  const door = withVariants({ name: 'door', pack, warnings: [], events: [] });
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
  harness.stats.backend = engine.backend;
  check('requested renderer is active', engine.backend === backend, { requested: backend, active: engine.backend });
  engine.post.directOutput = false;
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.renderScale = 1;
  engine.post.dither = 0;
  engine.post.taa = false;
  engine.post.bloom = 0;
  engine.post.vignette = 0;
  const camera = engine.createCamera({ projection: 'orthographic', position: [0, 0, 10], target: [0, 0, 0], height: 4 });
  const wall = buildMesh({ name: 'wall', positions: [-4, -2, -1, 4, -2, -1, 4, 2, -1, -4, 2, -1], indices: [0, 1, 2, 0, 2, 3] });
  const scene = await engine.createScene({
    models: { door },
    meshes: [wall],
    materials: [{ name: 'wall', color: [0.5, 0.5, 0.5], roughness: 1 }],
    statics: [{ mesh: 0 }],
    lights: [{ kind: 'directional', direction: [1, 0, -1], intensity: 3, castShadows: true,
      // One fixed map over the whole set keeps the shadows sharp enough to read one pixel of them.
      shadow: { fixedSphere: [0, 0, 0, 5] } }],
  }, { maxInstances: 8 });
  scene.envIntensity = 0.2;
  const [a, b] = DOORS.map((x) => scene.add('door', { position: [x, 0, 0] }));

  let clock = 0;
  const draw = (): Uint8ClampedArray => {
    engine.frame(scene, camera, (clock += 1000 / 60));
    return readCanvas(canvas);
  };
  // The engine starts some pipelines of its own with the first frames: let it finish before counting.
  for (let i = 0; i < 30; i++) await frames(() => (draw(), false));
  const at = (pixels: Uint8ClampedArray, x: number, y: number): Rgb => {
    const i = 4 * (y * width + Math.round(200 + x * 50));
    return [pixels[i], pixels[i + 1], pixels[i + 2]];
  };
  const panel = (p: Uint8ClampedArray, d: number, row: keyof typeof ROWS, dx = 0): Rgb => at(p, DOORS[d] + dx, ROWS[row]);
  const shadow = (p: Uint8ClampedArray, d: number, row: keyof typeof ROWS, dx = 0): Rgb => at(p, DOORS[d] + 1 + dx, ROWS[row]);

  const before = draw();
  const lit = at(before, 3.6, 20);
  const near = (c: Rgb, want: Rgb): boolean => c.every((v, i) => Math.abs(v - want[i]) <= 8);
  const dark = (c: Rgb): boolean => c[1] < lit[1] - 30;
  const measured = (values: Record<string, Rgb>): Record<string, string> =>
    Object.fromEntries(Object.entries({ ...values, lit }).map(([k, v]) => [k, v.join(' ')]));
  const WHITE: Rgb = [255, 255, 255], RED: Rgb = [255, 0, 0], GREEN: Rgb = [0, 255, 0], YELLOW: Rgb = [255, 255, 0];

  /** What door `d` shows with its default materials. */
  function authored(p: Uint8ClampedArray, d: number, name: string): void {
    const top = panel(p, d, 'top'), middle = panel(p, d, 'middle'), bottom = panel(p, d, 'bottom');
    const holeShadow = shadow(p, d, 'top', -0.25), midShadow = shadow(p, d, 'middle');
    check(name, near(top, WHITE) && near(middle, WHITE) && near(bottom, lit) && dark(holeShadow) && dark(midShadow),
      measured({ top, middle, bottom, holeShadow, midShadow }));
  }
  function red(p: Uint8ClampedArray, d: number, name: string): void {
    const top = panel(p, d, 'top'), middle = panel(p, d, 'middle'), bottom = panel(p, d, 'bottom'), topShadow = shadow(p, d, 'top');
    check(name, near(top, RED) && near(middle, WHITE) && near(bottom, YELLOW) && dark(topShadow), measured({ top, middle, bottom, topShadow }));
  }
  function holes(p: Uint8ClampedArray, d: number, name: string): void {
    const clear = panel(p, d, 'top', -0.25), solid = panel(p, d, 'top', 0.25), middle = panel(p, d, 'middle'), bottom = panel(p, d, 'bottom');
    const through = shadow(p, d, 'top', -0.25), cast = shadow(p, d, 'top', 0.25), blended = shadow(p, d, 'middle');
    // The clear half shows the wall and lets the light through; the blended panel casts no shadow at all.
    check(name, !near(clear, WHITE) && !near(clear, GREEN) && near(solid, GREEN) && middle[2] > middle[0] + 40 && middle[0] > 20
      && near(bottom, lit) && near(through, lit) && dark(cast) && near(blended, lit),
    measured({ clear, solid, middle, bottom, through, cast, blended }));
  }

  check('both variants are listed', variantNames(a).join() === 'red,holes', { names: variantNames(a).join() });
  authored(before, 0, 'first door starts with its defaults');
  authored(before, 1, 'second door starts with its defaults');
  const compiled = made;
  selectVariant(a, 'red');
  selectVariant(b, 'holes');
  const chosen = draw();
  red(chosen, 0, 'the first door shows red: a texture and a double-sided panel');
  holes(chosen, 1, 'the second door shows holes: a mask and a blend, in the shadow too');
  selectVariant(a, 'holes');
  selectVariant(b, 'red');
  const swapped = draw();
  holes(swapped, 0, 'the first door changes from red to holes');
  red(swapped, 1, 'the second door changes from holes to red');
  selectVariant(a, null);
  const reset = draw();
  authored(reset, 0, 'the first door is reset');
  red(reset, 1, 'the reset leaves the second door alone');
  check('the active choices', activeVariant(a) === null && activeVariant(b) === 'red', { a: String(activeVariant(a)), b: String(activeVariant(b)) });
  selectVariant(b, null);
  const back = diffImages(before, draw(), width, 2);
  check('with both reset the picture is the first one', back.pixels === 0, back);
  check('no shader or pipeline is made by selecting', made === compiled && compiled > 0, { atLoad: compiled, after: made });
  check('no GPU error', engine.stats.gpuErrors === 0, { gpuErrors: engine.stats.gpuErrors });

  // Leaves a picture to look at: the two finishes side by side.
  selectVariant(a, 'red');
  selectVariant(b, 'holes');
  finishChecks();
  await frames(() => {
    draw();
    harness.frame++;
    return true;
  });
}

run().catch((error) => fail(String(error?.stack ?? error)));
