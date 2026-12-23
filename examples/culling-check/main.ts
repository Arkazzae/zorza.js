// A field of boxes drawn with the culling hierarchy and without must give the same picture and the same counts from
// several cameras, on both backends (WebGPU: the chunk tree; WebGL 2: static instance groups); and SceneOptions.cutoff
// must take a small far box out of the picture, keep it until it has grown past the second threshold, then draw it.
import { createEngine, lookAt } from '../../src/index.ts';
import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { CULL_HIERARCHY } from '../../src/render/static-merge.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 160, H = 90;
const SIDE = 50;

async function open(force: boolean, cutoff: boolean) {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60 });
  Object.assign(engine.post, { toneMapper: 'none', dither: 0, sharpen: 0, renderScale: 1, bloom: 0 });
  const shape = box(1, 1, 1);
  const mesh = buildMesh({ name: 'box', positions: shape.positions, indices: shape.indices, normals: shape.normals });
  const statics = cutoff ? [{ mesh: 0, position: [0, 0, 0] as [number, number, number] }]
    : Array.from({ length: SIDE * SIDE }, (_, i) => ({
      mesh: 0, position: [(i % SIDE) * 5 - SIDE * 2.5, (i % 7) * 0.2, Math.floor(i / SIDE) * 5 - SIDE * 2.5] as [number, number, number],
      materials: [i % 3],
    }));
  CULL_HIERARCHY.force = force;
  const scene = await engine.createScene({
    meshes: [mesh],
    materials: [[1, 0.2, 0.2], [0.2, 1, 0.2], [0.3, 0.3, 1]].map(color => ({ unlit: true, color })),
    statics,
  }, { chunkSize: 8, mergeStatics: false, ...(cutoff ? { cutoff: { distance: { hideBeyond: 30, showWithin: 20 } } } : {}) });
  CULL_HIERARCHY.force = null;
  scene.clearColor.fill(0);
  const camera = engine.createCamera({ fovY: Math.PI / 3, near: 0.05 });
  let time = 0, errors = 0;
  const draw = async (eye: readonly number[], at: readonly number[]) => {
    lookAt(camera, eye[0], eye[1], eye[2], at[0], at[1], at[2]);
    let image!: Uint8Array | Uint8ClampedArray;
    for (let i = 0; i < 3; i++) {
      time += 17;
      engine.frame(scene, camera, time);
      errors += engine.stats.gpuErrors + engine.stats.lateCompiles;
      image = readCanvas(canvas);
      await new Promise(r => setTimeout(r, 30));
    }
    return image;
  };
  const lit = (image: ArrayLike<number>) => { let n = 0; for (let i = 0; i < image.length; i += 4) if (image[i] + image[i + 1] + image[i + 2] > 30) n++; return n; };
  return { engine, draw, lit, errors: () => errors, close: () => { engine.destroy(); canvas.remove(); } };
}

const VIEWS = [
  [[0, 90, 60], [0, 0, 0]], [[0, 3, 0], [40, 0, 0]], [[-60, 8, -60], [0, 0, 0]], [[0, 5, 160], [0, 5, 320]], [[20, 40, 20], [20, 0, 19]],
] as const;

async function main(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  const flat = await open(false, false), tree = await open(true, false);
  let seen = 0;
  for (const [v, [eye, at]] of VIEWS.entries()) {
    const a = await flat.draw(eye, at), b = await tree.draw(eye, at);
    let different = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) different++;
    const counts = (s: typeof flat.engine.stats) => [s.chunksVisible, s.staticDraws, s.dynamicDraws, s.dynamicVisible, s.culled, s.triangles];
    const x = counts(flat.engine.stats), y = counts(tree.engine.stats);
    check(`view ${v}: same picture`, different === 0, { different });
    check(`view ${v}: same counts`, String(x) === String(y), { flat: String(x), tree: String(y) });
    seen += flat.lit(a);
  }
  check('the views saw boxes', seen > 1000, { seen });
  check('no GPU errors', flat.errors() + tree.errors() === 0, { errors: flat.errors() + tree.errors() });
  flat.close();
  tree.close();
  const cut = await open(false, true);
  const at = async (z: number) => cut.lit(await cut.draw([0, 0, z], [0, 0, 0]));
  const near = await at(8), between = await at(26), far = await at(40), back = await at(26), again = await at(8);
  check('cutoff: drawn, kept between the thresholds, gone beyond, not back until within', near > 0 && between > 0 && far === 0 && back === 0 && again > 0,
    { near, between, far, back, again });
  check('cutoff: no GPU errors', cut.errors() === 0, { errors: cut.errors() });
  cut.close();
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
