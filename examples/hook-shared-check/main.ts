// HookDesc.shared and setHookShared on both backends: a ground and a floating panel that casts on it, drawn with hooks
// that read a shift and a tint from the scene, held against the same hooks with those values written as constants. At
// load, after setHookShared (the panel and its shadow move), through a camera view into a texture, and after an edit
// that grows the material table. Nothing compiles inside a frame.
//   node tools/build.ts && node tools/shot.ts --page examples/hook-shared-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, setHookShared, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 200, FRAMES = 8;

// `shift` moves the panel in the vertex stage, shadows included; `tint` colours the ground and the panel.
const hooks = (shift: string, tint: string, shared: boolean): HookDesc[] => [{
  name: 'slide', maxDisplacement: 3, castShadows: true, ...(shared ? { shared: { lift: 'f32', shift: 'f32', tint: 'vec3f' } } : {}),
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(${shift}, 0.0, 0.0), v.normal, v.tangent); }
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = ${tint.replaceAll('$', 's')} * 0.3; return o; }`,
}, {
  // The ground's hook holds the same names at other places of its block.
  name: 'wash', ...(shared ? { shared: { a: 'vec4f', tint: 'vec3f' } } : {}),
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = ${tint.replaceAll('$', 's')} * 0.1; return o; }`,
}];
const SHARED = hooks('v.globals.shift', '$.globals.tint', true);
const constant = (shift: number, tint: number[]): HookDesc[] => hooks(shift.toFixed(2), `vec3f(${tint.map((v) => v.toFixed(2)).join(', ')})`, false);

const still = { position: [0, 0, 0] as [number, number, number] };
const flat = (name: string, y: number, half: number, material: number) => buildMesh({ name, material,
  positions: [-half, y, half, half, y, half, half, y, -half, -half, y, -half], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] });

const content = (view: boolean) => ({
  meshes: [flat('ground', 0, 4, 0), flat('panel', 1, 0.6, 1), ...(view ? [buildMesh({ name: 'screen', material: 2,
    positions: [-2.2, 1.5, 0, -0.8, 1.5, 0, -0.8, 2.3, 0, -2.2, 2.3, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] })] : [])],
  textures: view ? [{ name: 'map', usage: 'emissive', target: { width: 160, height: 100 } }] : [],
  materials: [{ name: 'ground', hook: 'wash', color: [0.6, 0.6, 0.6] }, { name: 'panel', hook: 'slide', doubleSided: true },
    ...(view ? [{ name: 'screen', color: [0, 0, 0], emissive: [1, 1, 1], emissiveTexture: 0 }] : [])],
  statics: [{ mesh: 0, ...still, visibility: 1 }, { mesh: 1, ...still, visibility: 1 }, ...(view ? [{ mesh: 2, ...still, visibility: 2 }] : [])],
  lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], color: [2, 2, 2], castShadows: true }],
}) as unknown as SceneContent;

type Step = (scene: Scene, draw: () => void) => Promise<void> | void;

async function shot(engine: Engine, canvas: HTMLCanvasElement, list: HookDesc[], values: Record<string, number | number[]> | null,
  view: boolean, step: Step | null, clock: { now: number; errors: number }): Promise<Uint8ClampedArray> {
  const camera = engine.createCamera({ fovY: 0.8, near: 0.1, far: 40 });
  lookAt(camera, 0, 5, 6, 0, 0.5, 0);
  const scene = await engine.createScene(content(view), { hooks: list, editable: true, ...(values === null ? {} : { hookShared: { values: { a: [0, 0, 0, 0], lift: 0, ...values } } }) });
  const views = view ? await engine.prepareViews(scene, [{ camera, destination: 0, mask: 1 }, { camera, mask: 3 }]) : null;
  const draw = (): void => {
    const t = clock.now += 1000 / 60;
    if (views === null) engine.frame(scene, camera, t); else engine.frameViews(scene, views, t);
    clock.errors += engine.stats.gpuErrors;
  };
  for (let i = 0; i < FRAMES; i++) draw();
  if (step !== null) await step(scene, draw);
  draw();
  const pixels = readCanvas(canvas);
  views?.release();
  scene.destroy();
  return pixels;
}

const START = { shift: 0, tint: [1, 0.2, 0.1] }, NEXT = { shift: 1.5, tint: [0.1, 0.8, 0.3] };

async function main(): Promise<void> {
  harness.stats.backend = backend;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const clock = { now: 0, errors: 0 };
  let late = 0;
  for (const tier of ['low', 'medium', 'high'] as const) {
    // A tier's engine per set of hooks: a registry keeps one hook of a name.
    const drawn = async (list: HookDesc[], values: typeof START | null, view: boolean, step: Step | null): Promise<Uint8ClampedArray> => {
      const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
      if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
      Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, dynamicResolution: false });
      const pixels = await shot(engine, canvas, list, values, view, step, clock);
      late += engine.stats.lateCompiles;
      engine.destroy();
      return pixels;
    };
    for (const view of [false, true]) {
      const label = `${tier}${view ? ', through a view into a texture' : ''}: `;
      const want = [await drawn(constant(START.shift, START.tint), null, view, null), await drawn(constant(NEXT.shift, NEXT.tint), null, view, null)];
      const atLoad = await drawn(SHARED, START, view, null);
      const set = await drawn(SHARED, START, view, (scene) => { setHookShared(scene, NEXT); });
      const moved = diffImages(want[0], want[1], W, 3);
      const first = diffImages(atLoad, want[0], W, 3), second = diffImages(set, want[1], W, 3);
      check(`${label}the two constant pictures differ`, moved.pixels > 500, { pixels: moved.pixels });
      check(`${label}the values given at load are drawn`, first.pixels === 0, { pixels: first.pixels, max: first.maxDiff });
      check(`${label}setHookShared moves the panel, its shadow and both colours`, second.pixels === 0, { pixels: second.pixels, max: second.maxDiff });
    }
    const grown = await drawn(SHARED, START, false, async (scene, draw) => {
      const count = scene.internal.materials.count, edit = scene.edit();
      edit.addMaterials(Array.from({ length: count }, (_, i) => ({ name: `more${i}`, hook: 'wash' })));
      const done = edit.commit();
      setHookShared(scene, NEXT);
      for (let k = 0; k < 240 && scene.internal.materials.count === count; k++) { draw(); await new Promise((r) => setTimeout(r, 0)); }
      await done;
    });
    const want = await drawn(constant(NEXT.shift, NEXT.tint), null, false, null);
    const kept = diffImages(grown, want, W, 3);
    check(`${tier}: a value set while an edit grows the table is kept`, kept.pixels === 0, { pixels: kept.pixels, max: kept.maxDiff });
  }
  check('no GPU errors', clock.errors === 0, { errors: clock.errors });
  check('nothing compiled inside a frame', late === 0, { late });

  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
