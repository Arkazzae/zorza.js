// zorzajs/first-person on a GPU: a weapon through a wall is drawn whole, its depth is the true distance, with the
// camera's own angle of view it is byte for byte the weapon drawn as a world object (lamps, a shadowed sun, occlusion
// culling), clustered and flat light walks draw one picture, motion blur shows that its motion vectors follow it on the
// screen (also nearer than the world's near plane and while zooming), a glass part draws, and a cutoff fade leaves it. Both backends.
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneOptions, type Tier } from '../../src/index.ts';
import { createFirstPersonLayer, type FirstPersonLayer } from '../../src/first-person/index.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { ambientOcclusion, motionBlur, screenReflections } from '../../src/screen-effects/index.ts';
import { createDecals } from '../../src/decals/index.ts';
import { probeBoxes } from '../../src/render/probe-boxes.ts';
import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 180, NEAR = 0.1, FOV = 75 * Math.PI / 180, LAYER_FOV = 50 * Math.PI / 180;

type Vec = [number, number, number];

const mesh = (name: string, w: number, h: number, d: number) => {
  const shape = box(w, h, d);
  return buildMesh({ name, positions: shape.positions, indices: shape.indices, normals: shape.normals, uvs: shape.uvs });
};

// Materials: the wall, the unlit weapon, the lit floor and weapon, glass, a floor that reflects.
const WALL = 0, RED = 1, LIT = 2, GLASS = 3, GLOSS = 4;

interface Rig { engine: Engine; scene: Scene; camera: Camera; canvas: HTMLCanvasElement; shot(): Uint8ClampedArray; close(): void }

async function open(statics: { mesh: number; position: Vec; material?: number }[], options: SceneOptions = {}, tier: Tier = 'medium', lamps = 0, taa = false): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  Object.assign(engine.post, { toneMapper: 'none', dither: 0, sharpen: 0, renderScale: 1, bloom: 0, dynamicResolution: false, autoExposure: false, depthOfField: false, taa });
  const scene = await engine.createScene({
    meshes: [mesh('wall', 2, 2, 0.02), mesh('floor', 8, 0.1, 8), mesh('post', 0.2, 1.4, 0.2), mesh('gun', 0.04, 0.04, 0.2), mesh('small', 0.02, 0.01, 0.01)],
    materials: [
      { color: [0, 1, 0], unlit: true }, { color: [1, 0, 0], unlit: true }, { color: [0.8, 0.8, 0.8], roughness: 0.4 },
      { color: [0.8, 0.9, 1], roughness: 0.3, glass: { transmission: 1 } },
      { color: [0.9, 0.9, 0.9], roughness: 0.05, metallic: 1 },
    ],
    statics: statics.map((s) => ({ ...s, materials: [s.material ?? (s.mesh === 0 ? WALL : LIT)] })),
    lights: [
      { kind: 'directional', direction: [-0.3, -1, -0.2], color: [1, 1, 1], intensity: 1, castShadows: true, shadow: { cascades: 2, distance: 20 } },
      ...Array.from({ length: lamps }, (_, i) => ({
        kind: 'point' as const, position: [(i % 20) * 0.3 - 2.85, -0.1 + (i % 3) * 0.15, -0.2 - Math.floor(i / 20) * 0.35] as Vec,
        color: [i % 3 === 0 ? 1 : 0.2, i % 3 === 1 ? 1 : 0.2, i % 3 === 2 ? 1 : 0.2] as Vec, intensity: 0.02, range: 0.6,
      })),
    ],
  }, { dynamicCapacity: 8, ...options });
  scene.clearColor.fill(0);
  const camera = engine.createCamera({ fovY: FOV, near: NEAR });
  lookAt(camera, 0, 0, 0, 0, 0, -1);
  let time = 0;
  const shot = (): Uint8ClampedArray => {
    engine.frame(scene, camera, (time += 16));
    return readCanvas(canvas);
  };
  return { engine, scene, camera, canvas, shot, close: () => { engine.destroy(); canvas.remove(); } };
}

const gun = (rig: Rig, material: number, position: Vec, name = 'gun') => {
  const object = rig.scene.add(name, { visibility: 2, materials: [material] });
  object.position.set(...position);
  return object;
};
const layerOf = (rig: Rig, fovY = LAYER_FOV): Promise<FirstPersonLayer> => createFirstPersonLayer(rig.scene, { visibility: 2, fovY });
const clean = (rig: Rig): boolean => rig.engine.stats.gpuErrors === 0;

/** The pixel a point straight ahead of the eye lands on under an angle of view, and the pixel's view ray. */
function pixelOf(point: Vec, fovY: number): { x: number; y: number; ray: Vec } {
  const t = Math.tan(fovY / 2), x = Math.floor((point[0] / (-point[2] * t * W / H) + 1) / 2 * W), y = Math.floor((1 - point[1] / (-point[2] * t)) / 2 * H);
  return { x, y, ray: [((x + 0.5) / W * 2 - 1) * t * W / H, (1 - (y + 0.5) / H * 2) * t, -1] };
}

/** The distance along the view axis at which a ray from the eye enters a box. */
function entry(ray: Vec, centre: Vec, size: Vec): number {
  let from = 0, to = Infinity;
  for (let a = 0; a < 3; a++) {
    const u = (centre[a] - size[a] / 2) / ray[a], v = (centre[a] + size[a] / 2) / ray[a];
    from = Math.max(from, Math.min(u, v));
    to = Math.min(to, Math.max(u, v));
  }
  return from <= to ? from : NaN;
}

const rgb = (image: Uint8ClampedArray, x: number, y: number): number[] => [...image.slice((y * W + x) * 4, (y * W + x) * 4 + 3)];

async function wall(tier: Tier): Promise<void> {
  const rig = await open([{ mesh: 0, position: [0, 0, -0.4] }], {}, tier);
  gun(rig, RED, [0.1, -0.06, -0.55]);
  // A point of the weapon 15 cm behind the wall's face.
  const at = pixelOf([0.1, -0.06, -0.55], LAYER_FOV);
  const world = rgb(rig.shot(), at.x, at.y);
  const layer = await layerOf(rig);
  const drawn = rgb(rig.shot(), at.x, at.y);
  layer.remove();
  const after = rgb(rig.shot(), at.x, at.y);
  check(`${tier}: the weapon does not sink into the wall`, drawn[0] > 250 && drawn[1] < 5 && world[1] > 250 && after[1] > 250 && clean(rig),
    { drawn: drawn.join(), world: world.join(), after: after.join() });
  rig.close();
}

async function depth(tier: Tier): Promise<void> {
  const screen = {
    name: 'depth',
    depth: true,
    wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return vec3f(sceneDepthAt(c.uv)); }',
  };
  const rig = await open([{ mesh: 0, position: [0, 0, -0.4] }], { screen }, tier);
  const centre: Vec = [0.1, -0.06, -0.55];
  gun(rig, RED, centre);
  await layerOf(rig);
  rig.shot();
  const image = rig.shot();
  const at = pixelOf([0.1, -0.06, -0.55], LAYER_FOV);
  const distance = entry(at.ray, centre, [0.04, 0.04, 0.2]);
  // The hook writes linear values; the canvas holds them sRGB-encoded.
  const encoded = (v: number): number => 255 * (1.055 * v ** (1 / 2.4) - 0.055);
  const expected = encoded(NEAR / distance), value = image[(at.y * W + at.x) * 4];
  const wallAt = image[(20 * W + 20) * 4], wallExpected = encoded(NEAR / 0.39);
  check(`${tier}: the depth under the layer is the true distance`, Math.abs(value - expected) <= 2 && Math.abs(wallAt - wallExpected) <= 2 && clean(rig),
    { value, expected, distance, wall: wallAt, wallExpected });
  rig.close();
}

async function likeTheWorld(culling: boolean): Promise<void> {
  const rig = await open([{ mesh: 1, position: [0, -0.5, -2] }, { mesh: 2, position: [0.45, 0.2, -0.9] }], { lightCulling: 'clustered' }, 'medium', 200);
  if (culling) await createOcclusionCulling(rig.scene);
  const bare = rig.shot();
  const object = gun(rig, LIT, [0.12, -0.1, -0.45]);
  object.rotation.set(0.2, 0.3, 0);
  rig.shot();
  const world = rig.shot();
  const layer = await layerOf(rig, FOV);
  rig.shot();
  const same = rig.shot();
  const name = culling ? 'with occlusion culling: ' : '';
  const equal = diffImages(world, same, W, 1), visible = diffImages(world, bare, W, 8);
  check(`${name}the layer at the camera's angle is the world's picture`, equal.pixels === 0 && visible.pixels > 300 && clean(rig),
    { pixels: equal.pixels, maxDiff: equal.maxDiff, at: equal.at, weapon: visible.pixels });
  if (!culling) {
    layer.fovY = LAYER_FOV;
    rig.scene.lightCulling = 'clustered';
    rig.shot();
    const clustered = rig.shot();
    rig.scene.lightCulling = 'flat';
    rig.shot();
    const flat = rig.shot();
    const lights = diffImages(clustered, flat, W, 1);
    check('the clustered and the flat walk draw the layer alike', lights.pixels === 0 && clean(rig),
      { pixels: lights.pixels, maxDiff: lights.maxDiff });
  }
  rig.close();
}

/** The pixels motion blur changes after eight frames of `step`, against the same frames with the shutter shut. */
async function blurred(step: (i: number, rig: Rig, object: ReturnType<typeof gun>, layer: FirstPersonLayer) => void, tier: Tier = 'medium'): Promise<{ pixels: number; lit: number; errors: number }> {
  const rig = await open([], { screen: motionBlur({ shutter: 1 }) }, tier, 0, true);
  const object = gun(rig, RED, [0, -0.01, -0.07], 'small');
  const layer = await layerOf(rig);
  const run = (shutter: number): Uint8ClampedArray => {
    rig.scene.screen!.pass('motionBlur').params.shutter = shutter;
    let image!: Uint8ClampedArray;
    for (let i = 0; i < 8; i++) {
      if (i === 0) rig.engine.cut();
      step(i, rig, object, layer);
      image = rig.shot();
    }
    return image;
  };
  run(0);
  const sharp = run(0), moving = run(1);
  let lit = 0;
  for (let i = 0; i < sharp.length; i += 4) if (sharp[i] > 128) lit++;
  const result = { pixels: diffImages(sharp, moving, W, 24).pixels, lit, errors: rig.engine.stats.gpuErrors };
  rig.close();
  return result;
}

async function vectors(): Promise<void> {
  // The eye strafes with the weapon in its hand. The weapon stands still on the screen and so does the background,
  // which is at infinity: a weapon given the camera's vectors, 7 cm before the eye, would smear far.
  const held = await blurred((i, rig, object) => {
    const x = (i - 7) * 0.006;
    lookAt(rig.camera, x, 0, 0, x, 0, -1);
    object.position.set(x, -0.01, -0.07);
    // Without MSAA: the velocity target has one sample, so under it a silhouette pixel whose centre the weapon misses
    // keeps the camera's vector, as at the edge of any mover.
  }, 'low');
  check('a weapon held still while the eye moves is not blurred', held.pixels < 10 && held.lit > 300 && held.errors === 0, held);
  const moving = await blurred((i, _rig, object) => object.position.set((i - 7) * 0.006, -0.01, -0.07));
  check('a weapon moving nearer than the near plane is blurred', moving.pixels > 200 && moving.errors === 0, moving);
  const zooming = await blurred((i, _rig, _object, layer) => { layer.fovY = LAYER_FOV + (7 - i) * 0.08; });
  check('a zoom blurs the weapon it grows', zooming.pixels > 40 && zooming.errors === 0, zooming);
}

async function cutoff(): Promise<void> {
  const red = (image: Uint8ClampedArray): number => {
    let n = 0;
    for (let i = 0; i < image.length; i += 4) if (image[i] > 200 && image[i + 1] < 40) n++;
    return n;
  };
  const counts: number[] = [];
  let errors = 0;
  // A fade so long that every part of the world is mostly gone.
  for (const options of [{}, { cutoff: { size: { hideBelow: 1, showAbove: 4000 }, fade: true } }]) {
    const rig = await open([], options);
    gun(rig, RED, [0.1, -0.06, -0.55]);
    rig.shot();
    counts.push(red(rig.shot()));
    await layerOf(rig);
    rig.shot();
    counts.push(red(rig.shot()));
    errors += rig.engine.stats.gpuErrors;
    rig.close();
  }
  const [world, layer, fadedWorld, fadedLayer] = counts;
  check('a cutoff fade does not reach the layer', world > 100 && fadedWorld < world / 2 && fadedLayer === layer && errors === 0,
    { world, fadedWorld, layer, fadedLayer });
}

const GUN_AT: Vec = [0.12, -0.1, -0.45];

/** The weapon inside a decal's box, which covers nothing else; decals made before the layer or after it. */
async function decals(): Promise<void> {
  const paint = async (rig: Rig): Promise<void> => {
    const pool = await createDecals(rig.scene, { materials: [{ name: 'paint', color: [1, 0, 0, 1] }] });
    pool.add({ material: 'paint', position: GUN_AT, normal: [0, 1, 0], size: [0.3, 0.3, 0.3] });
  };
  const statics = [{ mesh: 1, position: [0, -0.5, -2] as Vec }];
  const draw = async (steps: readonly ('decals' | 'layer')[]): Promise<{ image: Uint8ClampedArray; errors: number }> => {
    const rig = await open(statics);
    gun(rig, LIT, GUN_AT).rotation.set(0.2, 0.3, 0);
    for (const step of steps) {
      if (step === 'decals') await paint(rig);
      else await layerOf(rig);
      rig.shot();
    }
    const image = rig.shot(), errors = rig.engine.stats.gpuErrors;
    rig.close();
    return { image, errors };
  };
  const world = await draw([]), painted = await draw(['decals']), layer = await draw(['layer']);
  const marked = diffImages(world.image, painted.image, W, 4).pixels;
  for (const [name, steps] of [['before', ['decals', 'layer']], ['after', ['layer', 'decals']]] as const) {
    const drawn = await draw(steps);
    const d = diffImages(layer.image, drawn.image, W, 1);
    check(`decals made ${name} the layer: the weapon takes none`, d.pixels === 0 && marked > 100 && drawn.errors === 0,
      { pixels: d.pixels, maxDiff: d.maxDiff, markedAsWorld: marked, errors: drawn.errors });
  }
}

/** A probe box around the weapon, added before the layer or after it: the light is that of a world object there. */
async function boxes(): Promise<void> {
  const irradiance = new Float32Array(8 * 18);
  for (let i = 0; i < irradiance.length; i += 3) irradiance[i] = 2;
  const statics = [{ mesh: 1, position: [0, -0.5, -2] as Vec }];
  const draw = async (steps: readonly ('box' | 'layer')[]): Promise<{ image: Uint8ClampedArray; errors: number }> => {
    const rig = await open(statics, { irradianceGrid: probeBoxes({ maxBoxes: 4, maxProbes: 64 }) });
    gun(rig, LIT, GUN_AT).rotation.set(0.2, 0.3, 0);
    for (const step of steps) {
      if (step === 'box') rig.scene.updateIrradianceGrid({ boxId: 'room', box: { position: GUN_AT, size: [0.6, 0.6, 0.6], probes: [2, 2, 2], fade: 0.05, irradiance } });
      else await layerOf(rig, FOV);
      rig.shot();
    }
    const image = rig.shot(), errors = rig.engine.stats.gpuErrors;
    rig.close();
    return { image, errors };
  };
  const dark = await draw([]), world = await draw(['box']);
  const lit = diffImages(dark.image, world.image, W, 4).pixels;
  for (const [name, steps] of [['before', ['box', 'layer']], ['after', ['layer', 'box']]] as const) {
    const drawn = await draw(steps);
    const d = diffImages(world.image, drawn.image, W, 1);
    check(`a probe box added ${name} the layer lights the weapon as a world object`, d.pixels === 0 && lit > 100 && drawn.errors === 0,
      { pixels: d.pixels, maxDiff: d.maxDiff, lit, errors: drawn.errors });
  }
}

/** Occlusion culling with the layer on draws the picture drawn without it, the weapon over hidden and seen instances. */
async function culled(): Promise<void> {
  const statics = [
    { mesh: 0, position: [-0.9, 0, -2] as Vec }, { mesh: 1, position: [0, -0.5, -2] as Vec },
    ...Array.from({ length: 12 }, (_, i) => ({ mesh: 2, position: [-1.4 + i * 0.22, 0, -3] as Vec })),
  ];
  const rig = await open(statics);
  gun(rig, LIT, GUN_AT);
  await layerOf(rig);
  rig.shot();
  const whole = rig.shot();
  const culling = await createOcclusionCulling(rig.scene, { counters: true });
  let image = whole;
  for (let i = 0; i < 8; i++) {
    image = rig.shot();
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  const d = diffImages(whole, image, W, 1), hidden = culling.stats.hidden;
  check('occlusion culling leaves the picture around the layer as it was', d.pixels === 0 && hidden > 0 && clean(rig),
    { pixels: d.pixels, maxDiff: d.maxDiff, hidden, errors: rig.engine.stats.gpuErrors });
  rig.close();
}

/**
 * With ambient occlusion and screen reflections, both drawn before the layer: the weapon keeps the pixels it has without
 * them, and it is not in the floor's reflection, where the same weapon as a world object is.
 */
async function screenSpace(): Promise<void> {
  const statics = [{ mesh: 1, position: [0, -0.2, -0.6] as Vec, material: GLOSS }, { mesh: 2, position: [0.25, 0, -1] as Vec }];
  let errors = 0;
  const draw = async (effects: boolean, weapon: 'world' | 'layer' | null, material: number, decals = false): Promise<Uint8ClampedArray> => {
    const rig = await open(statics, effects ? { screen: [...ambientOcclusion({ radius: 0.5 }), ...screenReflections()] } : {});
    if (weapon !== null) gun(rig, material, [0.1, -0.09, -0.45]);
    if (weapon === 'layer') await layerOf(rig, FOV);
    rig.shot();
    // Decals on top move the scene to another frame set, which the effects' outputs hold in and the layer follows.
    if (decals) (await createDecals(rig.scene, { materials: [{ name: 'paint', color: [0, 0, 1, 1] }] })).add({ material: 'paint', position: [0.1, -0.09, -0.45], normal: [0, 1, 0], size: [0.1, 0.1, 0.3] });
    rig.shot();
    const image = rig.shot();
    errors += rig.engine.stats.gpuErrors;
    rig.close();
    return image;
  };
  const reddish = (image: Uint8ClampedArray, i: number): boolean => image[i] > image[i + 1] + 40;
  const red = (image: Uint8ClampedArray): number => {
    let n = 0;
    for (let i = 0; i < image.length; i += 4) if (reddish(image, i)) n++;
    return n;
  };
  const world = await draw(false, 'world', RED), worldFx = await draw(true, 'world', RED);
  const layer = await draw(false, 'layer', RED), layerFx = await draw(true, 'layer', RED);
  check("the weapon of the layer is not in the floor's reflection",
    red(worldFx) > red(world) + 30 && red(layer) > 100 && red(layerFx) === red(layer) && errors === 0,
    { world: red(world), worldReflected: red(worldFx), layer: red(layer), layerWithEffects: red(layerFx), errors });
  // The lit weapon where the red one is, without the silhouette's own pixels.
  const lit = await draw(false, 'layer', LIT), litFx = await draw(true, 'layer', LIT), bare = await draw(true, null, LIT);
  let compared = 0, differing = 0;
  for (let i = 0; i < layer.length; i += 4) {
    if (![0, -4, 4, -4 * W, 4 * W].every((o) => reddish(layer, i + o))) continue;
    compared++;
    if ([0, 1, 2].some((c) => Math.abs(lit[i + c] - litFx[i + c]) > 1)) differing++;
  }
  const effect = diffImages(await draw(false, null, LIT), bare, W, 2).pixels;
  const marked = await draw(true, 'layer', LIT, true);
  let painted = 0;
  for (let i = 0; i < layer.length; i += 4) {
    if ([0, -4, 4, -4 * W, 4 * W].every((o) => reddish(layer, i + o)) && [0, 1, 2].some((c) => Math.abs(litFx[i + c] - marked[i + c]) > 1)) painted++;
  }
  check('decals beside the effects leave the weapon of the layer as it is', painted === 0 && errors === 0, { painted, errors });
  check('ambient occlusion and reflections leave the weapon of the layer as it is', compared > 100 && differing === 0 && effect > 0 && errors === 0,
    { compared, differing, effect, errors });
}

async function glass(): Promise<void> {
  const rig = await open([{ mesh: 1, position: [0, -0.5, -2] }, { mesh: 2, position: [0.2, -0.2, -1.2] }]);
  const bare = rig.shot();
  gun(rig, GLASS, [0.1, -0.08, -0.4]);
  await layerOf(rig);
  rig.shot();
  const drawn = diffImages(bare, rig.shot(), W, 4);
  check('a glass part of the layer draws', drawn.pixels > 100 && clean(rig), { pixels: drawn.pixels });
  rig.close();
}

async function main(): Promise<void> {
  await wall('medium');
  await wall('low');
  await depth('medium');
  await depth('low');
  await likeTheWorld(false);
  if (backend === 'webgpu') await likeTheWorld(true);
  await vectors();
  await glass();
  await cutoff();
  await decals();
  await boxes();
  if (backend === 'webgpu') await culled();
  if (backend === 'webgpu') await screenSpace();
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.stack ?? error.message : String(error)));
