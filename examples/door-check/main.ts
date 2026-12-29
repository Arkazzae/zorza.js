// The combined door test (plan 0.9.0, integrate and qualify). A door scene is built from an authored pack and a room,
// edited, saved to text and loaded again at half resolution, then used: hidden objects, picking of imported copies, the
// moving door and its emissive sign, a camera walk through the doorway, a portal camera that cuts while the main view
// keeps its history, the progressive preview and GPU-baked lightmaps.
//
//   ?backend=webgl2   runs on WebGL 2
//   ?features=off     leaves out every optional feature: the upscaler, temporal views, the lightmaps and the preview
//
// What needs WebGPU compute (the preview and the bake) runs wherever the page gets a WebGPU device. Without one the
// page names those checks in `stats.skipped`; they are not counted as passed.

import { openPack, type PackContent } from '../../src/asset/pack-reader.ts';
import { diffuseGiMeshes, type LightmapBake } from '../../src/gi/index.ts';
import { bakeLightmapsGpu, createPathTracer, type PathTracer } from '../../src/gi/gpu.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import {
  addAuthoredModel, authoredCameras, createEngine, createMeshHit, lookAt, type Camera, type Engine,
  type StaticInstanceDesc, type ViewList,
} from '../../src/index.ts';
import { createUpscaler, type Upscaler } from '../../src/render/upscale.ts';
import { restoreScene, saveScene, snapshotToJson, type RestoredScene } from '../../src/snapshot/index.ts';
import { check, checks, fail, finishChecks, frames, harness, readCanvas } from '../lifecycle/harness.ts';
import { boxQuads } from '../support/door/glb.ts';
import {
  BAKE_LIGHTS, CRATE, doorContent, doorPack, GHOST, HINGE, NODE, POSTS, RED, SCREEN, SIGN, SKY,
} from '../support/door/scene.ts';
import { isRed, meanDiff, pixel, project, text } from '../support/door/view.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const FEATURES = params.get('features') !== 'off';
const W = 640, H = 360;
const skipped: string[] = [];

interface Rig { engine: Engine; canvas: HTMLCanvasElement }

async function rig(): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'medium', fixedDt: 1 / 60, msaa: 1 });
  Object.assign(engine.post, { directOutput: false, toneMapper: 'none', autoExposure: false, dither: 0, bloom: 0, vignette: 0 });
  return { engine, canvas };
}

async function device(): Promise<GPUDevice | null> {
  const adapter = await navigator.gpu?.requestAdapter();
  return adapter ? adapter.requestDevice() : null;
}

/** Builds the scene, changes it the way a game would, and returns it as text. */
async function save(pack: PackContent, packBytes: Uint8Array): Promise<string> {
  const { engine, canvas } = await rig();
  engine.post.renderScale = 0.5;
  const { content } = doorContent(pack, true);
  const scene = await engine.createScene(content, { groups: true, maxLights: 4 });
  const model = addAuthoredModel(scene, pack, 'door');
  const hinge = scene.createGroup({ name: 'hinge', position: HINGE });
  hinge.add(model.node(NODE.hinge)).tags.add('door');
  scene.add('crate', { position: CRATE, visible: false });
  const camera = engine.createCamera(authoredCameras(pack.models.get('door')!.authored!)[0]);
  engine.frame(scene, camera, 16);
  const saved = snapshotToJson(saveScene(scene, {
    assets: { door: packBytes }, placements: { door: model }, cameras: { main: camera }, post: engine.post,
  }));
  engine.destroy();
  canvas.remove();
  return saved;
}

async function run(): Promise<void> {
  harness.stats.checks = checks;
  const packBytes = await doorPack();
  const pack = await (await openPack(packBytes)).content();
  const saved = await save(pack, packBytes);

  const gpu = FEATURES ? await device() : null;
  let bake: LightmapBake<StaticInstanceDesc> | null = null;
  if (gpu) {
    const { content, receivers } = doorContent(pack, true);
    bake = await bakeLightmapsGpu(gpu, { ...content, statics: content.statics! }, {
      receivers, tileSize: 128, samples: 128, bounces: 2, sky: SKY, lights: BAKE_LIGHTS,
    });
  } else if (FEATURES) skipped.push('GPU bake and its lightmaps: no WebGPU adapter', 'progressive preview: no WebGPU adapter');

  const { engine, canvas } = await rig();
  check('backend', engine.backend === BACKEND, { backend: engine.backend });
  harness.stats.backend = engine.backend;
  const resolve = (lit: LightmapBake<StaticInstanceDesc> | null) => () => {
    const { content } = doorContent(pack, true);
    const full = lit ? { ...content, statics: lit.statics, lightmaps: lit.lightmaps } : content;
    return { content: full, pack, assets: { door: packBytes } };
  };
  const restored = await restoreScene(engine, saved, { resolve: resolve(bake) });
  const scene = restored.scene, main = restored.cameras.main;
  check('the saved scene loads at half resolution', engine.post.renderScale === 0.5, { renderScale: engine.post.renderScale });

  let upscaler: Upscaler | null = null;
  if (FEATURES && engine.backend === 'webgpu') upscaler = await createUpscaler(scene);
  const temporal = FEATURES && engine.caps.taa === true ? 1 : undefined;
  const portal = engine.createCamera();
  lookAt(portal, 0, 1.1, -0.4, ...RED);
  const views = await engine.prepareViews(scene, [
    { camera: portal, destination: 0, mask: 1, temporalScale: temporal },
    { camera: main, temporalScale: upscaler ? undefined : temporal },
  ]);
  let now = 0, errors = 0;
  const draw = (count = 1): Uint8ClampedArray => {
    for (let i = 0; i < count; i++) engine.frameViews(scene, views, now += 1000 / 60);
    errors = Math.max(errors, engine.stats.gpuErrors);
    return readCanvas(canvas);
  };
  // Pipelines and the upscaler's textures come in over the first frames.
  for (let i = 0; i < 40; i++) await frames(() => (draw(), false));
  if (upscaler) {
    check('the main view is upscaled from half resolution', upscaler.view(views, 1).active, { reason: upscaler.view(views, 1).reason });
  }

  hiddenAndPicking(restored, draw, main);
  await door(restored, draw, main);
  walk(restored, views, draw, main, temporal !== undefined);
  portalCut(views, draw, main, portal, temporal !== undefined);
  check('no GPU error and no late compile', errors === 0 && engine.stats.lateCompiles === 0,
    { gpuErrors: errors, lateCompiles: engine.stats.lateCompiles });

  if (gpu) await preview(gpu, pack, main);
  const picture = document.createElement('canvas');
  picture.width = W;
  picture.height = H;
  picture.getContext('2d')!.drawImage(canvas, 0, 0);
  document.body.append(picture);

  if (bake) {
    // The same saved scene without the bake: the lit floor differs, so the lightmaps were what the engine sampled.
    lookAt(main, 0, 1.4, 4.2, 0, 1, 0);
    const lit = draw(20);
    const at = project(main, [0.9, 0, 0.8], W, H), withBake = pixel(lit, W, at);
    views.release();
    scene.destroy();
    const plain = await restoreScene(engine, saved, { resolve: resolve(null) });
    const eye = plain.cameras.main;
    lookAt(eye, 0, 1.4, 4.2, 0, 1, 0);
    for (let i = 0; i < 10; i++) engine.frame(plain.scene, eye, now += 16);
    const without = pixel(readCanvas(canvas), W, at);
    const change = Math.max(...withBake.map((v, i) => Math.abs(v - without[i])));
    check('GPU-baked lightmaps load and light the floor', change >= 6 && engine.stats.gpuErrors === 0,
      { lit: text(withBake), unlit: text(without), receivers: bake.statics.filter(s => s.lightmap).length });
  }

  harness.stats.skipped = skipped;
  harness.stats.features = FEATURES;
  finishChecks();
  await frames(() => (harness.frame++, true));
}

function hiddenAndPicking(restored: RestoredScene, draw: (n?: number) => Uint8ClampedArray, main: Camera): void {
  const scene = restored.scene, shot = draw(2), hit = createMeshHit();
  const ghost = pixel(shot, W, project(main, GHOST, W, H)), crate = pixel(shot, W, project(main, CRATE, W, H));
  const magenta = ghost[0] > 150 && ghost[2] > 150 && ghost[1] < 80, yellow = crate[0] > 90 && crate[1] > 90 && crate[2] < crate[1] / 2;
  const ghostHit = scene.pick([GHOST[0], GHOST[1], 4, 0, 0, -1], hit) && hit.sourceNode === NODE.ghost;
  const crateHit = scene.pick([CRATE[0], CRATE[1], 4, 0, 0, -1], hit) && hit.object !== null;
  check('the node the file hides stays hidden and is not picked', !magenta && !ghostHit, { pixel: text(ghost), picked: ghostHit });
  check('the object hidden before the save stays hidden and is not picked', !yellow && !crateHit, { pixel: text(crate), picked: crateHit });
  const found: string[] = [];
  let right = 0;
  POSTS.forEach((post, k) => {
    const ok = scene.pick([post[0], 3, post[2], 0, -1, 0], hit) && hit.sourceNode === NODE.posts && hit.sourceInstance === k;
    if (ok) right++;
    found.push(`${hit.sourceNode}:${hit.sourceInstance}`);
  });
  check('picking each imported copy gives its node and source index', right === POSTS.length, { right, found: found.join(' ') });
  const lamp = restored.placements.door.light(NODE.lamp);
  check('the lamp of the pack is there', lamp !== undefined && lamp.visible === true, { visible: lamp?.visible ?? false });
  const tagged = scene.findByTag({ any: ['door'] });
  check('the tagged door is found after the load', tagged.length === 1 && tagged[0] === scene.findByName('hinge')!.children[0],
    { found: tagged.length });
}

async function door(restored: RestoredScene, draw: (n?: number) => Uint8ClampedArray, main: Camera): Promise<void> {
  const scene = restored.scene, hit = createMeshHit();
  const signAt = project(main, SIGN, W, H), leafAt = project(main, [0, 0.8, 0.05], W, H);
  const before = draw(20), green = pixel(before, W, signAt), wood = pixel(before, W, leafAt);
  scene.materials.sign.emissive = [1, 0, 0];
  const after = draw(20), red = pixel(after, W, signAt);
  check('the emissive sign changes from green to red, and the leaf beside it does not',
    green[1] > 120 && green[0] < 60 && red[0] > 180 && red[1] < 60 && meanDiffAt(before, after, leafAt) < 3,
    { before: text(green), after: text(red), leaf: text(wood) });
  const ray = [0, 0.8, 4, 0, 0, -1] as const;
  // The leaf's front is 3.95 m along the ray; the red box behind the doorway is 5.6 m.
  const meet = (): string => scene.pick(ray, hit)
    ? `t ${hit.t.toFixed(2)}, ${hit.object ? 'object' : `static ${hit.staticIndex}`}, mesh ${hit.mesh}` : 'nothing';
  const shut = meet(), shutAt = hit.t;
  scene.findByName('hinge')!.rotation.y = 1.7;
  const open = draw(30), through = pixel(open, W, leafAt);
  const clear = meet(), clearAt = hit.t;
  check('the door moves: the doorway shows the back room', !isRed(wood) && isRed(through), { shut: text(wood), open: text(through) });
  check('a pick meets the shut door and passes the open one', Math.abs(shutAt - 3.95) < 0.02 && Math.abs(clearAt - 5.6) < 0.02,
    { shut, open: clear });
}

function meanDiffAt(a: Uint8ClampedArray, b: Uint8ClampedArray, [x, y]: [number, number]): number {
  return meanDiff(a, b, W, (px, py) => Math.abs(px - x) <= 3 && Math.abs(py - y) <= 3);
}

/** The camera turns and walks through the open doorway, without a cut. */
function walk(restored: RestoredScene, views: ViewList, draw: (n?: number) => Uint8ClampedArray, main: Camera, temporal: boolean): void {
  let broken = 0;
  let shot!: Uint8ClampedArray;
  for (let i = 0; i <= 60; i++) {
    const t = i / 60;
    lookAt(main, Math.sin(t * Math.PI) * 0.2, 1.4 - 0.1 * t, 4.2 - 4.8 * t, 0, 1 - 0.4 * t, -1.9 * t);
    shot = draw();
    if (temporal && i > 0 && !views.record(1).colorValid) broken++;
  }
  shot = draw(20);
  const seen = pixel(shot, W, project(main, RED, W, H));
  check('the walk through the doorway ends looking at the red box', isRed(seen), { pixel: text(seen) });
  if (temporal) check('the walk keeps the history of the main view every frame', broken === 0, { framesWithout: broken });
  check('the door stayed open', Math.abs(restored.scene.findByName('hinge')!.rotation.y - 1.7) < 1e-4, {});
}

function portalCut(views: ViewList, draw: (n?: number) => Uint8ClampedArray, main: Camera, portal: Camera,
  temporal: boolean): void {
  lookAt(main, 0, 1.4, 4.2, 0, 1, 0);
  views.cut(1);
  lookAt(portal, 2.3, 1.8, -0.4, 2.9, 0, -2.8);
  views.cut(0);
  const before = draw(40), at = project(main, SCREEN, W, H), elsewhere = pixel(before, W, at);
  const age = views.framesSince(1);
  lookAt(portal, 0, 1.1, -0.4, ...RED);
  views.cut(0);
  const first = draw(), seen = pixel(first, W, at);
  check('the first frame after the portal camera cuts holds the room it now faces', !isRed(elsewhere) && isRed(seen),
    { before: text(elsewhere), first: text(seen) });
  check('the cut restarts the portal view only', views.framesSince(0) <= 1 && views.framesSince(1) === age + 1,
    { portalFrames: views.framesSince(0), mainFrames: views.framesSince(1), mainBefore: age });
  if (temporal) {
    const cut = views.record(0), kept = views.record(1);
    check('the portal history starts again and the main history holds', !cut.colorValid && cut.reason === 'cut' && kept.colorValid,
      { portalValid: cut.colorValid, portalReason: cut.reason, mainValid: kept.colorValid });
  }
  // The main view's pixels away from the screen: unchanged by the other view's cut.
  const left = project(main, [SCREEN[0] - 0.65, SCREEN[1], SCREEN[2]], W, H)[0];
  const right = project(main, [SCREEN[0] + 0.65, SCREEN[1], SCREEN[2]], W, H)[0];
  const change = meanDiff(before, first, W, x => x < left || x > right);
  check('the rest of the main picture does not move', change < 1, { meanChange: Number(change.toFixed(4)) });
}

/** The progressive preview of the scene: an edit restarts it, and its first sample is that of a new preview. */
async function preview(gpu: GPUDevice, pack: PackContent, main: Camera): Promise<void> {
  const { content } = doorContent(pack, false);
  const leaf = boxQuads([0, 0, -0.05], [1.2, 2.2, 0.05]);
  const meshes = [...content.meshes, buildMesh({ name: 'preview door', ...leaf, material: content.materials!.length })];
  const materials = [...content.materials!, { name: 'preview door', color: [0.45, 0.22, 0.07] }];
  const entries = await diffuseGiMeshes({ ...content, meshes, materials, statics: [...content.statics!, { mesh: meshes.length - 1 }] },
    { dynamic: ['preview door'] });
  const door = entries.length - 1;
  const make = (): Promise<PathTracer> => createPathTracer(gpu, { meshes: entries, lights: BAKE_LIGHTS, sky: SKY },
    { width: 160, height: 90, bounces: 2, seed: 11 });
  const same = (a: Float32Array, b: Float32Array): boolean => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  lookAt(main, 0, 1.4, 4.2, 0, 1, 0);
  const tracer = await make(), fresh = await make();
  const move = (t: PathTracer): void => t.setMeshTransform(door, HINGE, [0, Math.sin(0.85), 0, Math.cos(0.85)]);
  tracer.setMeshTransform(door, HINGE, [0, 0, 0, 1]);
  await tracer.accumulate(main, 8);
  const shut = (await tracer.read()).radiance.slice();
  move(tracer);
  await tracer.accumulate(main, 1);
  const edited = await tracer.read();
  move(fresh);
  await fresh.accumulate(main, 1);
  const first = await fresh.read();
  check('an edit restarts the progressive preview with a fresh first sample',
    edited.samples[0] === 1 && same(edited.radiance, first.radiance) && !same(edited.radiance, shut),
    { samples: edited.samples[0], sameAsNew: same(edited.radiance, first.radiance) });
  tracer.destroy();
  fresh.destroy();
}

run().catch(error => fail(String(error?.stack ?? error)));
