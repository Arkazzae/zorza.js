// SceneOptions.cutoff with fade on both backends: a box far from the camera loses its pixels by ordered dither between
// showWithin and hideBeyond instead of going at once. Checked for a merged static, a dynamic instance and a scaled one:
// whole nearer than the band, gone beyond it, about half of its pixels halfway, no jump while the camera backs away, the
// same pattern from frame to frame, and steady under the temporal resolve.
//   node tools/build.ts && node tools/shot.ts --page examples/cutoff-fade-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, lookAt, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 200;
type Pixels = Uint8ClampedArray;
type Kind = 'static' | 'dynamic' | 'scaled';

const g = box(2, 2, 0.5);
const content = (kind: Kind | 'empty'): SceneContent => ({
  meshes: [buildMesh({ name: 'box', positions: g.positions, indices: g.indices, normals: g.normals })],
  materials: [{ name: 'm', color: [0.9, 0.8, 0.6], unlit: true }],
  lights: [],
  statics: kind === 'static' ? [{ mesh: 0, position: [0, 0, 0] }] : [],
});
/** Half the diagonal of the box: the radius cutoff.ts and the shader measure from. */
const R = Math.hypot(1, 1, 0.25);
const NEAR = 4, FAR = 8;
const FADE: SceneOptions = { cutoff: { distance: { showWithin: NEAR, hideBeyond: FAR }, fade: true } };

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa: false });
  const camera = engine.createCamera({ fovY: 0.7 });
  let now = 0, errors = 0;
  /** A frame with the box's surface `near` away. */
  const draw = (scene: Scene, near: number): Pixels => {
    lookAt(camera, 0, 0, near + R, 0, 0, 0);
    engine.frame(scene, camera, now += 1000 / 60);
    errors += engine.stats.gpuErrors;
    return readCanvas(canvas);
  };
  const open = async (kind: Kind | 'empty', options: SceneOptions = {}): Promise<Scene> => {
    const scene = await engine.createScene(content(kind), options);
    // The scaled box is built a third of the size and scaled up, so its spheres go through the instance's scale.
    if (kind === 'dynamic') scene.add(0);
    if (kind === 'scaled') scene.add(0, { scale: 1.5 });
    return scene;
  };
  const same = (a: Pixels, b: Pixels): number => diffImages(a, b, W).pixels;

  for (const kind of ['static', 'dynamic', 'scaled'] as const) {
    // A scaled box has a larger sphere: the distances of the checks are to its surface.
    const r = kind === 'scaled' ? 1.5 * R : R;
    const at = (near: number): number => near + r - R;
    const full = await open(kind), faded = await open(kind, FADE), empty = await open('empty', FADE);
    const bare = draw(empty, 6);
    const whole = draw(full, at(NEAR - 0.5));
    check(`${kind}: whole nearer than the band`, same(draw(faded, at(NEAR - 0.5)), whole) === 0 && same(whole, bare) > 1000, { object: same(whole, bare) });
    check(`${kind}: gone beyond the band`, same(draw(faded, at(FAR + 0.5)), bare) === 0, { pixels: same(draw(faded, at(FAR + 0.5)), bare) });
    const middle = at((NEAR + FAR) / 2);
    const all = same(draw(full, middle), bare), part = draw(faded, middle), share = same(part, bare) / all;
    check(`${kind}: half of the pixels halfway through the band`, share > 0.4 && share < 0.6, { share: +share.toFixed(3), object: all });
    check(`${kind}: the pattern holds from frame to frame`, same(draw(faded, middle), part) === 0, {});
    // Backing away through the band in 40 steps: the object leaves by about a sixteenth of itself at a time, never whole.
    let last = 1, step = 0;
    for (let k = 0; k <= 40; k++) {
      const near = at(NEAR - 0.2 + (FAR - NEAR + 0.4) * k / 40);
      const object = same(draw(full, near), bare), left = same(draw(faded, near), bare) / object;
      step = Math.max(step, last - left);
      last = left;
    }
    check(`${kind}: no jump while the camera backs away`, step < 0.25 && last === 0, { step: +step.toFixed(3), atTheEnd: last });
    // Temporal resolve: with the camera still, the faded picture settles.
    if (engine.caps.taa) {
      engine.post.taa = true;
      let previous = draw(faded, middle);
      for (let f = 0; f < 40; f++) previous = draw(faded, middle);
      const next = draw(faded, middle), moved = diffImages(previous, next, W, 8).pixels;
      check(`${kind}: steady under the temporal resolve`, moved <= all * 0.01, { moved, object: all, maxDiff: diffImages(previous, next, W).maxDiff });
      engine.post.taa = false;
    }
    full.destroy(); faded.destroy(); empty.destroy();
  }

  check('no GPU errors', errors === 0, { errors });
  const shown = await open('dynamic', FADE);
  draw(shown, 5.5);
  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; draw(shown, 5.5); requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
