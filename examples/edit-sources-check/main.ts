// Materials a scene edit adds that read what only the scene holds (RFC 22), on both backends: a hook sampling a layer of
// a typed 2D-array texture, a material showing a view target and a hook sampling that target. A second camera draws a
// cube into the target; the main camera sees the three panels. Built at createScene against added by one edit, without
// and with temporal resolve in the main view: the pictures must agree, and nothing may compile inside a frame.
// A temporal view's edges follow the jitter's phase, so the built scene first draws as many frames as the edited one
// spent publishing, and both pictures are read at one phase. The typed layer also comes from SceneOptions.hookShared,
// for a material that gives no hookTextures, built and added.
//   node tools/build.ts && node tools/shot.ts --page examples/edit-sources-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, lookAt, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { texelTexture } from '../../src/texels/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 480, H = 160, FRAMES = 48;
const MAP = 1, MAIN = 2;

const HOOKS: HookDesc[] = [
  { name: 'layer', textures: ['wear'], textureTypes: { wear: '2d-array' },
    wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = textureSample(wear, hookSampler, s.uv, 1).rgb; o.base = vec3f(0.0); return o; }' },
  { name: 'mirrored', textures: ['seen'],
    wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = textureSample(seen, hookSampler, vec2f(1.0 - s.uv.x, s.uv.y)).rgb; o.base = vec3f(0.0); return o; }' },
];

// Layer 0 red, layer 1 green on the left and blue on the right.
const texels = new Uint8Array(2 * 2 * 2 * 4);
for (let i = 0; i < 8; i++) texels.set(i < 4 ? [255, 0, 0, 255] : i % 2 === 0 ? [0, 255, 0, 255] : [0, 0, 255, 255], i * 4);

const panel = (name: string, x: number, material: number) => buildMesh({
  name, material, positions: [x - 0.9, -0.9, 0, x + 0.9, -0.9, 0, x + 0.9, 0.9, 0, x - 0.9, 0.9, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3],
});

const PANELS: MaterialDesc[] = [
  { name: 'typed', hook: 'layer', hookTextures: { wear: 1 } },
  { name: 'screen', color: [0, 0, 0], emissive: [1, 1, 1], emissiveTexture: 0 },
  { name: 'reflected', hook: 'mirrored', hookTextures: { seen: 0 } },
];

async function main(): Promise<void> {
  harness.stats.backend = backend;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, renderScale: 1, dynamicResolution: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const map = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  lookAt(map, 0, 0, 15, 0, 0, 10);
  let now = 0, errors = 0;
  const g = box(1, 0.6, 0.4);

  const shot = async (edited: boolean, temporal: boolean, lead = 0, shared = false): Promise<{ pixels: Uint8ClampedArray; lead: number }> => {
    const described = shared ? PANELS.map((m) => (m.name === 'typed' ? { name: m.name, hook: m.hook } : m)) : PANELS;
    const panels = () => [{ mesh: 1, position: [0, 0, 0] as [number, number, number], visibility: MAIN },
      { mesh: 2, position: [0, 0, 0] as [number, number, number], visibility: MAIN }, { mesh: 3, position: [0, 0, 0] as [number, number, number], visibility: MAIN }];
    const content = {
      meshes: [buildMesh({ name: 'cube', positions: g.positions, indices: g.indices, normals: g.normals, material: 0 }), panel('left', -2.1, edited ? 0 : 1),
        panel('middle', 0, edited ? 0 : 2), panel('right', 2.1, edited ? 0 : 3)],
      textures: [{ name: 'map', usage: 'emissive', target: { width: 128, height: 128 } },
        texelTexture({ name: 'wear', dimension: '2d-array', width: 2, height: 2, depth: 2, data: texels })],
      materials: [{ name: 'cube', color: [0, 0, 0], emissive: [0.9, 0.7, 0.2], roughness: 1 }, ...(edited ? [] : described)],
      // The cube stands where only the map camera looks.
      statics: [{ mesh: 0, position: [0, 0, 10] as [number, number, number], visibility: MAP }, ...(edited ? [] : panels())],
      lights: [],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { hooks: HOOKS, editable: true, mergeStatics: false, ...(shared ? { hookShared: { textures: { wear: 1 } } } : {}) });
    const views = await engine.prepareViews(scene, [{ camera: map, destination: 0, mask: MAP }, { camera, mask: MAIN, ...(temporal ? { temporalScale: 1 } : {}) }]);
    let frames = 0;
    const draw = (): void => { engine.frameViews(scene, views, now += 1000 / 60); errors += engine.stats.gpuErrors; frames++; };
    draw();
    if (edited) {
      const edit = scene.edit();
      const first = edit.addMaterials(described);
      // The panels' meshes name material 0, which draws nothing the eye tells from the background here.
      edit.addStatics(panels().map((p, i) => ({ ...p, materials: [first + i] })));
      const done = edit.commit();
      let published = false;
      void done.then(() => { published = true; }, () => { published = true; });
      for (let k = 0; k < 240 && !published; k++) { draw(); await new Promise((r) => setTimeout(r, 0)); }
      await done;
    } else {
      while (frames < lead) draw();
    }
    const before = frames;
    for (let i = 0; i < FRAMES; i++) draw();
    const pixels = readCanvas(canvas);
    views.release();
    scene.destroy();
    return { pixels, lead: before };
  };
  /** The colour at the centre of the pixel column `x` of the canvas, a quarter down. */
  const at = (p: Uint8ClampedArray, x: number): number[] => [...p.subarray((H * 0.4 * W + x) * 4, (H * 0.4 * W + x) * 4 + 3)];

  for (const temporal of [false, true]) {
    const label = temporal ? 'temporal view: ' : '';
    const edited = await shot(true, temporal);
    const added = edited.pixels, built = (await shot(false, temporal, edited.lead)).pixels;
    // The panels are what they claim: the layer's green and blue halves, and the cube in both readings of the target.
    const left = at(built, 36), right = at(built, 108), screen = at(built, 240), mirrored = at(built, 400);
    check(`${label}the typed layer is read`, left[1] > 100 && left[2] < 60 && right[2] > 100 && right[1] < 60, { left: left.join(), right: right.join() });
    check(`${label}the target is shown and sampled`, screen[0] > 80 && mirrored[0] > 80, { screen: screen.join(), mirrored: mirrored.join() });
    const d = diffImages(added, built, W, 3);
    check(`${label}added by an edit as built`, d.pixels === 0, { pixels: d.pixels, max: d.maxDiff, at: d.at });
    if (temporal) continue;
    for (const byEdit of [false, true]) {
      const s = diffImages((await shot(byEdit, false, 0, true)).pixels, built, W, 3);
      check(`the shared layer ${byEdit ? 'added by an edit' : 'at createScene'} as a material's own`, s.pixels === 0, { pixels: s.pixels, max: s.maxDiff });
    }
  }
  check('no GPU errors', errors === 0, { errors });
  check('nothing compiled inside a frame', engine.stats.lateCompiles === 0, { lateCompiles: engine.stats.lateCompiles });
  engine.destroy();

  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
