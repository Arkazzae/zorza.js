// zorzajs/first-person on a GPU: a weapon through a wall is drawn whole, its depth is the true distance, with the
// camera's own angle of view it is byte for byte the weapon drawn as a world object (lamps, a shadowed sun, occlusion
// culling), clustered and flat light walks draw one picture, motion blur shows that its motion vectors follow it on the
// screen (also nearer than the world's near plane and while zooming), a glass part draws, and a cutoff fade leaves it.
// Skinned and morphing weapons, area and projector lights, a mirror view beside it, a resize mid-run, four layers in four
// split screen views and, on WebGPU, temporal upscaling. Both backends.
import { createEngine, lookAt, type Camera, type Engine, type MaterialDesc, type MeshDesc, type Scene, type SceneContent, type SceneOptions, type Tier } from '../../src/index.ts';
import { areaLight, projectorLight, withDecay } from '../../src/lights/index.ts';
import { reflectCamera } from '../../src/materials/reflection.ts';
import { createUpscaler, type Upscaler } from '../../src/render/upscale.ts';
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

/** A skinned copy of a box, every vertex on joint 0. */
const skinned = (name: string, w: number, h: number, d: number): MeshDesc => {
  const shape = box(w, h, d), count = shape.positions.length / 3;
  return buildMesh({
    name, positions: shape.positions, indices: shape.indices, normals: shape.normals, uvs: shape.uvs,
    joints: new Array<number>(count * 4).fill(0), weights: Array.from({ length: count * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)),
  });
};

/** The weapon's box with one morph target that raises its top face by `lift` metres. */
const morphing = (name: string, lift: number): MeshDesc => {
  const plain = mesh(name, 0.04, 0.04, 0.2), shape = box(0.04, 0.04, 0.2), count = shape.positions.length / 3;
  const deltas = new Int16Array(count * 4);
  for (let i = 0; i < count; i++) if (shape.positions[i * 3 + 1] > 0) deltas[i * 4 + 1] = 32767;
  return {
    ...plain, morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(deltas.buffer), scales: [lift, 0, 0], weights: [0] },
    boundsMin: [-0.02, -0.02, -0.1], boundsMax: [0.02, 0.02 + lift, 0.1],
  };
};

/** What a rig's content and engine take besides the plain ones. */
interface More {
  meshes?: MeshDesc[];
  materials?: MaterialDesc[];
  textures?: SceneContent['textures'];
  lights?: NonNullable<SceneContent['lights']>;
  msaa?: 1;
  /** No sun: the lamps of `lights` alone. */
  dark?: boolean;
}

// Materials: the wall, the unlit weapon, the lit floor and weapon, glass, a floor that reflects.
const WALL = 0, RED = 1, LIT = 2, GLASS = 3, GLOSS = 4;

interface Rig { engine: Engine; scene: Scene; camera: Camera; canvas: HTMLCanvasElement; shot(): Uint8ClampedArray; close(): void }

async function open(statics: { mesh: number; position: Vec; material?: number }[], options: SceneOptions = {}, tier: Tier = 'medium', lamps = 0, taa = false, more: More = {}): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60, msaa: more.msaa });
  Object.assign(engine.post, { toneMapper: 'none', dither: 0, sharpen: 0, renderScale: 1, bloom: 0, dynamicResolution: false, autoExposure: false, depthOfField: false, taa });
  const scene = await engine.createScene({
    textures: more.textures,
    meshes: [mesh('wall', 2, 2, 0.02), mesh('floor', 8, 0.1, 8), mesh('post', 0.2, 1.4, 0.2), mesh('gun', 0.04, 0.04, 0.2), mesh('small', 0.02, 0.01, 0.01), ...more.meshes ?? []],
    materials: [
      { color: [0, 1, 0], unlit: true }, { color: [1, 0, 0], unlit: true }, { color: [0.8, 0.8, 0.8], roughness: 0.4 },
      { color: [0.8, 0.9, 1], roughness: 0.3, glass: { transmission: 1 } },
      { color: [0.9, 0.9, 0.9], roughness: 0.05, metallic: 1 },
      ...more.materials ?? [],
    ],
    statics: statics.map((s) => ({ ...s, materials: [s.material ?? (s.mesh === 0 ? WALL : LIT)] })),
    lights: [
      ...more.dark === true ? [] : [{ kind: 'directional' as const, direction: [-0.3, -1, -0.2] as Vec, color: [1, 1, 1] as Vec, intensity: 1, castShadows: true, shadow: { cascades: 2, distance: 20 } }],
      ...Array.from({ length: lamps }, (_, i) => ({
        kind: 'point' as const, position: [(i % 20) * 0.3 - 2.85, -0.1 + (i % 3) * 0.15, -0.2 - Math.floor(i / 20) * 0.35] as Vec,
        color: [i % 3 === 0 ? 1 : 0.2, i % 3 === 1 ? 1 : 0.2, i % 3 === 2 ? 1 : 0.2] as Vec, intensity: 0.02, range: 0.6,
      })),
      ...more.lights ?? [],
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
async function blurred(step: (i: number, rig: Rig, object: ReturnType<typeof gun>, layer: FirstPersonLayer) => void, tier: Tier = 'medium', upscale = false): Promise<{ pixels: number; lit: number; errors: number }> {
  const rig = await open([], { screen: motionBlur({ shutter: 1 }) }, tier, 0, true, upscale ? { msaa: 1 } : {});
  const object = gun(rig, RED, [0, -0.01, -0.07], 'small');
  const upscaler = upscale ? await upscaledBy(rig) : null;
  const layer = await layerOf(rig);
  if (upscaler !== null) await settle(rig, upscaler);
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

/** The upscaler at two thirds of the canvas on each side, made before the layer. */
async function upscaledBy(rig: Rig): Promise<Upscaler> {
  const upscaler = await createUpscaler(rig.scene);
  rig.engine.post.renderScale = 2 / 3;
  return upscaler;
}

/** Frames until the upscaler's targets have arrived and its history holds a few. */
async function settle(rig: Rig, upscaler: Upscaler): Promise<void> {
  for (let i = 0; i < 120 && !(upscaler.active && i >= 16); i++) {
    rig.shot();
    await new Promise(requestAnimationFrame);
  }
  if (!upscaler.active) throw new Error(`the upscaler did not start: ${upscaler.reason}`);
}

const reds = (image: Uint8ClampedArray): number => {
  let n = 0;
  for (let i = 0; i < image.length; i += 4) if (image[i] > 128 && image[i + 1] < 100) n++;
  return n;
};

/** Temporal upscaling at 0.67: the weapon is drawn whole through the wall, and its motion vectors follow it. */
async function upscaled(): Promise<void> {
  // The same green behind the weapon either way, so that its antialiased edge counts alike: a wall behind it, or one before.
  const draw = async (wallAt: number, layered: boolean): Promise<{ red: number; errors: number }> => {
    const rig = await open([{ mesh: 0, position: [0, 0, wallAt] }], {}, 'medium', 0, false, { msaa: 1 });
    gun(rig, RED, [0.1, -0.06, -0.55]);
    const upscaler = await upscaledBy(rig);
    if (layered) await layerOf(rig, FOV);
    await settle(rig, upscaler);
    const red = reds(rig.shot()), errors = rig.engine.stats.gpuErrors;
    rig.close();
    return { red, errors };
  };
  const world = await draw(-0.8, false), hidden = await draw(-0.4, false), layer = await draw(-0.4, true);
  const errors = world.errors + hidden.errors + layer.errors;
  check('upscaled: the weapon does not sink into the wall',
    hidden.red === 0 && world.red > 100 && Math.abs(layer.red - world.red) <= world.red * 0.06 && errors === 0,
    { inTheOpen: world.red, throughTheWallAsWorld: hidden.red, throughTheWallAsLayer: layer.red, errors });
  const held = await blurred((i, rig, object) => {
    const x = (i - 7) * 0.006;
    lookAt(rig.camera, x, 0, 0, x, 0, -1);
    object.position.set(x, -0.01, -0.07);
  }, 'medium', true);
  const moving = await blurred((i, _rig, object) => object.position.set((i - 7) * 0.006, -0.01, -0.07), 'medium', true);
  check('upscaled: a weapon held still is not blurred and a moving one is', held.lit > 300 && held.pixels < moving.pixels / 4 && moving.pixels > 200 && held.errors + moving.errors === 0,
    { lit: held.lit, held: held.pixels, moving: moving.pixels, errors: held.errors + moving.errors });
}

type Pose = 'skinned' | 'morphing';

/** The weapon of `pose` in the rig, bent by one joint or by its morph target; `pose` returns a write of a new pose. */
function posedGun(rig: Rig, pose: Pose, position: Vec, layered: boolean): (amount: number) => void {
  const visibility = layered ? 2 : 1;
  if (pose === 'morphing') {
    const weights = [1];
    const object = rig.scene.add(5, { visibility, materials: [LIT], morphWeights: weights });
    object.position.set(...position);
    return (amount) => object.setMorphWeights([amount]);
  }
  const joint = rig.scene.allocateJoints(1);
  const bend = (amount: number): void => {
    const c = Math.cos(0.7), s = Math.sin(0.7);
    rig.scene.joints.set([c, -s, 0, (amount - 1) * 0.3, s, c, 0, 0, 0, 0, 1, 0], joint * 12);
    rig.scene.markJoints(joint, 1);
  };
  bend(1);
  rig.scene.add(5, { visibility, materials: [LIT], jointOffset: joint }).position.set(...position);
  return bend;
}

/** Skinned and morphing weapons: at the camera's angle the world object's picture, in the pose and in motion. */
async function posed(pose: Pose): Promise<void> {
  const meshes = [pose === 'skinned' ? skinned('arm', 0.04, 0.04, 0.2) : morphing('bulb', 0.05)];
  const still: Uint8ClampedArray[] = [], moving: Uint8ClampedArray[] = [], sharp: Uint8ClampedArray[] = [];
  let shown = 0, errors = 0;
  // Posed once, without antialiasing, so that the two pictures are exact; then posed anew each frame, under motion blur.
  for (const motion of [false, true]) for (const layered of [false, true]) {
    const rig = await open([{ mesh: 1, position: [0, -0.5, -2] }], motion ? { screen: motionBlur({ shutter: 0 }) } : {}, 'medium', 0, motion, { meshes });
    const bare = rig.shot();
    const write = posedGun(rig, pose, [0.1, -0.08, -0.45], layered);
    if (layered) await layerOf(rig, FOV);
    if (!motion) {
      rig.shot();
      const image = rig.shot();
      still.push(image);
      shown = diffImages(bare, image, W, 8).pixels;
    } else for (const shutter of [0, 1]) {
      rig.scene.screen!.pass('motionBlur').params.shutter = shutter;
      let image!: Uint8ClampedArray;
      rig.engine.cut();
      for (let i = 0; i < 8; i++) {
        write(1 - (7 - i) * 0.12);
        image = rig.shot();
      }
      (shutter === 0 ? sharp : moving).push(image);
    }
    errors += rig.engine.stats.gpuErrors;
    rig.close();
  }
  const equal = diffImages(still[0], still[1], W, 1), alike = diffImages(moving[0], moving[1], W, 8);
  const smeared = diffImages(sharp[1], moving[1], W, 8).pixels;
  check(`a ${pose} weapon at the camera's angle is the world's picture`, equal.pixels === 0 && shown > 100 && errors === 0,
    { pixels: equal.pixels, maxDiff: equal.maxDiff, at: equal.at, shown, errors });
  // A change of morph weights has no velocity, in the world either.
  check(`a ${pose} weapon in motion blurs as the world object does`, alike.pixels < Math.max(12, smeared / 10) && (pose === 'morphing' || smeared > 100) && errors === 0,
    { differing: alike.pixels, blurred: smeared, at: alike.at, errors });
}

/** An area light and a projector light light the weapon as they light a world object. */
async function shaped(): Promise<void> {
  const picture = { width: 2, height: 2, data: new Uint8Array([255, 40, 40, 255, 40, 255, 40, 255, 40, 40, 255, 255, 255, 255, 255, 255]) };
  const lamps = {
    area: areaLight({ position: [0.5, 0.1, -0.2], direction: [-0.6, -0.3, -0.4], width: 0.4, height: 0.2, intensity: 6, range: 4 }),
    projector: projectorLight(picture, { position: [0.3, 0.5, 0], direction: [-0.18, -0.6, -0.45], outerAngle: 0.5, range: 4, intensity: 6 }),
  };
  for (const [name, light] of Object.entries(lamps)) {
    const draw = async (lit: boolean, layered: boolean): Promise<{ image: Uint8ClampedArray; errors: number }> => {
      const rig = await open([{ mesh: 1, position: [0, -0.5, -2] }], {}, 'medium', 0, false, lit ? { lights: [light] } : {});
      gun(rig, LIT, GUN_AT).rotation.set(0.2, 0.3, 0);
      if (layered) await layerOf(rig, FOV);
      rig.shot();
      const image = rig.shot(), errors = rig.engine.stats.gpuErrors;
      rig.close();
      return { image, errors };
    };
    const world = await draw(true, false), layer = await draw(true, true), without = await draw(false, true);
    const equal = diffImages(world.image, layer.image, W, 1), lit = diffImages(without.image, layer.image, W, 8).pixels;
    check(`${name} light: the weapon is lit as a world object`, equal.pixels === 0 && lit > 100 && world.errors + layer.errors + without.errors === 0,
      { pixels: equal.pixels, maxDiff: equal.maxDiff, at: equal.at, lit });
  }
}

/** A mirror view beside the canvas view: the mirror draws the weapon as a world object, the canvas as the layer. */
async function mirrored(): Promise<void> {
  const pane = buildMesh({
    name: 'pane', positions: [-0.3, -0.17, 0, 0.3, -0.17, 0, 0.3, 0.17, 0, -0.3, 0.17, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3],
  });
  const more: More = {
    textures: [{ name: 'mirror', usage: 'color', target: { width: 128, height: 72 } }],
    materials: [{ unlit: true, colorTexture: 0 }],
    meshes: [pane],
  };
  const draw = async (layered: boolean): Promise<{ views: Uint8ClampedArray; frame: Uint8ClampedArray; errors: number }> => {
    const rig = await open([{ mesh: 0, position: [0, 0, -0.8] }], {}, 'medium', 0, false, more);
    const monitor = rig.scene.add(5, { materials: [5], visibility: 4 });
    monitor.position.set(-0.45, 0.2, -0.75);
    gun(rig, RED, [0.1, -0.06, -0.55]);
    if (layered) await layerOf(rig);
    const mirror = rig.engine.createCamera({ fovY: FOV, near: NEAR });
    reflectCamera(rig.camera, mirror, [1, 0, 0, 0.15]);
    const list = await rig.engine.prepareViews(rig.scene, [{ camera: mirror, destination: 0, clip: [1, 0, 0, 0.15], mask: 3 }, { camera: rig.camera }]);
    for (let i = 0; i < 3; i++) {
      rig.engine.frameViews(rig.scene, list, 16 * i);
      await new Promise(requestAnimationFrame);
    }
    rig.engine.frameViews(rig.scene, list, 48);
    const views = readCanvas(rig.canvas);
    rig.shot();
    const frame = rig.shot(), errors = rig.engine.stats.gpuErrors;
    list.release();
    rig.close();
    return { views, frame, errors };
  };
  const world = await draw(false), layer = await draw(true);
  // The mirror's picture stands on the left of the canvas, the weapon on the right.
  const left = (image: Uint8ClampedArray): number => {
    let n = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W / 2; x++) if (image[(y * W + x) * 4] > 200 && image[(y * W + x) * 4 + 1] < 60) n++;
    return n;
  };
  let changed = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W / 2; x++) {
    const i = (y * W + x) * 4;
    if ([0, 1, 2].some((c) => Math.abs(world.views[i + c] - layer.views[i + c]) > 1)) changed++;
  }
  check('a mirror view shows the weapon as a world object', left(world.views) > 20 && changed === 0 && layer.errors + world.errors === 0,
    { reflected: left(world.views), changed, errors: layer.errors });
  const beside = diffImages(layer.frame, layer.views, W, 1).pixels, drawn = diffImages(world.views, layer.views, W, 8).pixels;
  check('a canvas view beside the mirror draws the layer as Engine.frame does', drawn > 100 && beside === 0 && layer.errors === 0,
    { differsFromFrame: beside, layered: drawn });
}

/**
 * Split screen: four canvas views, each with a camera, a weapon and a layer of an angle of its own, over one world. Each
 * quarter is the picture of the same scene with that one player's layer and view alone. `mode`: without antialiasing,
 * with a temporal resolve of each view's own, or with temporal upscaling; the eyes and weapons move in the last two.
 */
async function split(mode: 'sharp' | 'temporal' | 'upscaled'): Promise<void> {
  const rects = [0, 1, 2, 3].map((k) => ({ x: (k % 2) * W / 2, y: (k >> 1) * H / 2, width: W / 2, height: H / 2 }));
  const fovs = [40, 50, 60, 68].map((degrees) => degrees * Math.PI / 180);
  const upscale = mode === 'upscaled', still = mode === 'sharp';
  let errors = 0;
  const draw = async (players: readonly number[], layered: boolean): Promise<Uint8ClampedArray> => {
    const rig = await open([{ mesh: 0, position: [0, 0, -0.4] }, { mesh: 1, position: [0, -0.5, -2] }, { mesh: 2, position: [0.45, 0.2, -0.9] }],
      { lightCulling: 'clustered' }, 'medium', 60, false, upscale ? { msaa: 1 } : {});
    // Player k stands k·8 cm along the wall, its weapon before its own eye and seen by no other.
    const cameras = rects.map(() => rig.engine.createCamera({ fovY: FOV, near: NEAR }));
    const guns = cameras.map((_, k) => rig.scene.add('gun', { visibility: 2 << k, materials: [LIT] }));
    const pose = (frame: number): void => cameras.forEach((camera, k) => {
      const x = k * 0.08 + (still ? 0 : Math.sin(frame / 3 + k) * 0.01);
      lookAt(camera, x, 0, 0, x + (k - 1.5) * 0.1, 0, -1);
      guns[k].position.set(x + 0.1, -0.06 - k * 0.01, -0.55);
      guns[k].rotation.set(0.2, 0.3 - k * 0.2, 0);
    });
    pose(0);
    const upscaler = upscale ? await upscaledBy(rig) : null;
    if (layered) for (const k of players) await createFirstPersonLayer(rig.scene, { visibility: 2 << k, fovY: fovs[k] });
    const list = await rig.engine.prepareViews(rig.scene, players.map((k) => ({
      camera: cameras[k], mask: 1 | 2 << k, rect: rects[k], ...mode === 'temporal' ? { temporalScale: 1 } : {},
    })));
    let time = 0;
    const frame = (i: number): void => {
      pose(i);
      rig.engine.frameViews(rig.scene, list, (time += 16));
    };
    if (upscaler !== null) {
      for (let i = 0; i < 120 && !players.every((_, v) => upscaler.view(list, v).active); i++) {
        frame(0);
        await new Promise(requestAnimationFrame);
      }
      if (!players.every((_, v) => upscaler.view(list, v).active)) throw new Error(`the upscaler did not start: ${upscaler.view(list, 0).reason}`);
      // The histories of both runs start at the same frame.
      players.forEach((_, v) => list.cut(v));
    }
    for (let i = 0; i < (still ? 3 : 24); i++) frame(i);
    const image = readCanvas(rig.canvas);
    errors += rig.engine.stats.gpuErrors;
    list.release();
    rig.close();
    return image;
  };
  const inside = (image: Uint8ClampedArray, k: number): Uint8ClampedArray => {
    const { x, y, width, height } = rects[k], out = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) out.set(image.subarray(((y + row) * W + x) * 4, ((y + row) * W + x + width) * 4), row * width * 4);
    return out;
  };
  const together = await draw([0, 1, 2, 3], true), world = await draw([0, 1, 2, 3], false);
  for (let k = 0; k < 4; k++) {
    const alone = await draw([k], true);
    // Temporal histories meet within the threshold the other pictures in motion are held to.
    const differs = diffImages(inside(alone, k), inside(together, k), W / 2, still ? 1 : 8);
    const layer = diffImages(inside(world, k), inside(together, k), W / 2, 8).pixels;
    check(`${mode}: split screen quarter ${k + 1} draws its own layer as it does alone`, differs.pixels === 0 && layer > 30 && errors === 0,
      { pixels: differs.pixels, maxDiff: differs.maxDiff, at: differs.at, fromNoLayer: layer, errors });
  }
}

/** The canvas resized while the layer is on: the picture is that of a layer made at the new size. */
async function resized(upscale: boolean): Promise<void> {
  const depthHook = { name: 'depth', depth: true, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr + vec3f(sceneDepthAt(c.uv)) * 0.2; }' };
  const W2 = 448, H2 = 252;
  const draw = async (resize: boolean): Promise<{ image: Uint8ClampedArray; errors: number }> => {
    const rig = await open([{ mesh: 0, position: [0, 0, -0.4] }, { mesh: 1, position: [0, -0.5, -2] }], upscale ? {} : { screen: depthHook }, 'medium', 0, false, upscale ? { msaa: 1 } : {});
    gun(rig, LIT, GUN_AT).rotation.set(0.2, 0.3, 0);
    const upscaler = upscale ? await upscaledBy(rig) : null;
    if (!resize) rig.engine.resize(W2, H2, 1);
    await layerOf(rig);
    for (let i = 0; i < 3; i++) rig.shot();
    if (upscaler !== null) await settle(rig, upscaler);
    if (resize) rig.engine.resize(W2, H2, 1);
    rig.shot();
    if (upscaler !== null) await settle(rig, upscaler);
    rig.engine.cut();
    let image!: Uint8ClampedArray;
    for (let i = 0; i < (upscale ? 32 : 2); i++) image = rig.shot();
    const errors = rig.engine.stats.gpuErrors;
    rig.close();
    return { image, errors };
  };
  const fresh = await draw(false), grown = await draw(true);
  // An upscaled picture depends on where its jitter sequence stands, so only its larger differences count.
  const d = diffImages(fresh.image, grown.image, W2, upscale ? 40 : 1);
  check(`${upscale ? 'upscaled: ' : ''}a resize with the layer on gives the picture of the new size`,
    fresh.image.length === W2 * H2 * 4 && grown.image.length === fresh.image.length && d.pixels <= (upscale ? 40 : 0) && fresh.errors + grown.errors === 0,
    { pixels: d.pixels, maxDiff: d.maxDiff, size: grown.image.length / 4, errors: fresh.errors + grown.errors });
}

/** A medium around the eye dims the world's weapon and not the layer's, with nothing else in view and with smoke. */
async function media(): Promise<void> {
  const volume = {
    size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0] as Vec, halfSize: [3, 3, 3] as Vec,
    medium: { scattering: [0.1, 0.1, 0.1] as Vec, extinction: 2 }, density: new Uint8Array(8).fill(200),
  };
  const rig = await open([{ mesh: 1, position: [0, -0.5, -2] }], { volumes: [volume] });
  const at = pixelOf([0.1, -0.06, -0.55], LAYER_FOV), world = pixelOf([0.1, -0.06, -0.55], FOV);
  gun(rig, RED, [0.1, -0.06, -0.55]);
  rig.shot();
  const dimmed = rgb(rig.shot(), world.x, world.y);
  await layerOf(rig);
  rig.shot();
  const alone = rgb(rig.shot(), at.x, at.y);
  // A glass part far off to the side: a blended or glass item in view must change nothing of the weapon.
  rig.scene.add('gun', { materials: [GLASS] }).position.set(-0.4, 0.2, -0.8);
  rig.shot();
  const beside = rgb(rig.shot(), at.x, at.y);
  check('a medium does not dim the weapon of the layer, with or without glass in view',
    dimmed[0] < 240 && alone[0] > 250 && beside[0] > 250 && alone[1] < 5 && beside[1] < 5 && clean(rig),
    { world: dimmed.join(), alone: alone.join(), withGlass: beside.join(), errors: rig.engine.stats.gpuErrors });
  rig.close();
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

/** The mesh of the lid among a rig's meshes: after the five of every rig, the plate and the bar. */
const LID = 7;
const OWN_MESHES = (): MeshDesc[] => [mesh('plate', 0.3, 0.02, 0.3), mesh('bar', 0.3, 0.02, 0.02), mesh('lid', 0.6, 0.02, 0.5)];

interface Held {
  /** Which lamps the scene has, by name, with their positions. */
  lamps?: Record<string, Vec>;
  intensity?: number;
  /** Statics of the world. */
  statics?: { mesh: number; position: Vec }[];
  /** The hands cast into the world's maps as well. */
  casting?: boolean;
  material?: number;
  more?: More;
  options?: SceneOptions;
  /** What the lamps are instead of plain point lamps: of another fall-off, or ones that throw a picture. */
  shape?: 'decay' | 'projector';
  /** The lamps cast nothing into the world, so no light of the scene casts when it is made. */
  uncast?: boolean;
  /** The bar is left out, for an edit to bring. */
  noBar?: true;
}

/** A plate and a bar over it, both the layer's, seen from above and a little in front, under lamps of their own. */
async function hands(held: Held = {}): Promise<Rig> {
  const white = { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) };
  const lamps = Object.entries(held.lamps ?? { lamp: [0, 0.5, -0.95] as Vec }).map(([name, position]) => {
    const plain = { name, kind: 'point' as const, position, range: 6, intensity: held.intensity ?? 0.6, castShadows: held.uncast !== true };
    if (held.shape === 'decay') return withDecay(plain, 1.2);
    if (held.shape !== 'projector') return plain;
    const direction: Vec = [-position[0], -0.15 - position[1], -0.6 - position[2]];
    return { ...projectorLight(white, { position, direction, outerAngle: 1.2, range: 6, intensity: plain.intensity, castShadows: true }), name };
  });
  const rig = await open(held.statics ?? [], held.options, 'medium', 0, false,
    { ...held.more, meshes: OWN_MESHES(), lights: lamps, dark: true });
  lookAt(rig.camera, 0, 0, 0, 0, -0.14, -0.6);
  for (const [name, position] of [['plate', [0, -0.15, -0.6]], ...held.noBar === true ? [] : [['bar', [0, -0.08, -0.6]]]] as [string, Vec][]) {
    const part = rig.scene.add(name, { visibility: 2, materials: [held.material ?? LIT], castShadows: held.casting === true });
    part.position.set(...position);
  }
  return rig;
}

/** null: a layer without the option. */
const shadowed = (rig: Rig, shadows: object | null = {}): Promise<FirstPersonLayer> =>
  createFirstPersonLayer(rig.scene, { visibility: 2, fovY: LAYER_FOV, ...shadows === null ? {} : { shadows } });

/** The sum of red over the picture, and the pixels of `a` darker and brighter than in `b` by more than 8. */
const light = (image: Uint8ClampedArray): number => {
  let sum = 0;
  for (let i = 0; i < image.length; i += 4) sum += image[i];
  return sum;
};
const darker = (a: Uint8ClampedArray, b: Uint8ClampedArray): { darker: number; brighter: number } => {
  let under = 0, over = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] < b[i] - 8) under++;
    if (a[i] > b[i] + 8) over++;
  }
  return { darker: under, brighter: over };
};

/** The layer's own maps: a bar shades the plate under it; the world's shadow at the eye darkens all of it. */
async function ownShadows(): Promise<void> {
  const picture = async (held: Held, shadows: object | null): Promise<{ image: Uint8ClampedArray; errors: number }> => {
    const rig = await hands(held);
    await shadowed(rig, shadows);
    // The world's maps fade in.
    for (let i = 0; i < 40; i++) rig.shot();
    const image = rig.shot(), errors = rig.engine.stats.gpuErrors;
    rig.close();
    return { image, errors };
  };
  const plain = await picture({}, null), own = await picture({}, {});
  const shade = darker(own.image, plain.image);
  check('a bar of the layer shades a plate of the layer only with shadows of its own',
    shade.darker > 150 && shade.darker < 2000 && shade.brighter < 20 && plain.errors + own.errors === 0, { ...shade, errors: plain.errors + own.errors });
  // A lid over the eye, between it and the lamp, over no part of the plate.
  const lid: Held = { lamps: { lamp: [0, 0.8, 0.1] }, statics: [{ mesh: LID, position: [0, 0.25, 0.05] }] };
  const open_ = await picture({ lamps: lid.lamps }, {}), under = await picture(lid, {}), lidPlain = await picture(lid, null);
  // What the lamp adds, over the picture with it out: the ambient light stays.
  const out = light((await picture({ lamps: lid.lamps, intensity: 0 }, {})).image);
  const adds = (p: { image: Uint8ClampedArray }): number => light(p.image) - out;
  check('a wall between the lamp and the eye darkens the whole layer',
    adds(open_) > 20000 && adds(under) < adds(open_) / 10 && adds(lidPlain) > adds(open_) / 2 && under.errors === 0,
    { ambient: out, open: adds(open_), under: adds(under), withoutOption: adds(lidPlain), errors: under.errors });
  // A wall through the plate, the lamp on the eye's side of it: the hands cast into the world's maps here.
  const through: Held = { lamps: { lamp: [0, 0.5, -0.3] }, statics: [{ mesh: 0, position: [0, 0, -0.62] }], casting: true };
  const clear = await picture({ lamps: through.lamps, casting: true }, {}), inside = await picture(through, {});
  const black = darker(inside.image, clear.image);
  check('a weapon that reaches into a wall is not black', black.darker < 100 && inside.errors === 0, { ...black, errors: inside.errors });
}

/** A named lamp without castShadows, the scene's only light: the layer's pipelines read its map all the same. */
async function ownUncast(): Promise<void> {
  const picture = async (shadows: object | null): Promise<{ image: Uint8ClampedArray; errors: number; late: number }> => {
    const rig = await hands({ uncast: true });
    const layer = await shadowed(rig, shadows);
    if (shadows !== null) layer.shadowLights = [rig.scene.lights.lamp];
    for (let i = 0; i < 3; i++) rig.shot();
    const image = rig.shot(), errors = rig.engine.stats.gpuErrors, late = rig.engine.stats.lateCompiles;
    rig.close();
    return { image, errors, late };
  };
  const plain = await picture(null), own = await picture({});
  const shade = darker(own.image, plain.image);
  check('a named lamp that casts nothing into the world casts in the layer',
    shade.darker > 150 && shade.darker < 2000 && shade.brighter < 20 && plain.errors + own.errors === 0 && own.late === 0,
    { ...shade, errors: plain.errors + own.errors, late: own.late });
}

/** A lamp with a header behind the light slots keeps its fall-off or picture in the layer's records, and its shadows. */
async function ownShapes(shape: 'decay' | 'projector'): Promise<void> {
  const picture = async (held: Held, shadows: object | null): Promise<{ image: Uint8ClampedArray; errors: number }> => {
    const rig = await hands({ ...held, shape });
    await shadowed(rig, shadows);
    // The world's maps fade in.
    for (let i = 0; i < 40; i++) rig.shot();
    const image = rig.shot(), errors = rig.engine.stats.gpuErrors;
    rig.close();
    return { image, errors };
  };
  const plain = await picture({}, null), own = await picture({}, {});
  const shade = darker(own.image, plain.image);
  const lamps = { lamp: [0, 0.8, 0.1] as Vec }, lid = { lamps, statics: [{ mesh: LID, position: [0, 0.25, 0.05] as Vec }] };
  const out = light((await picture({ lamps, intensity: 0 }, {})).image);
  const open_ = light((await picture({ lamps }, {})).image) - out, under = light((await picture(lid, {})).image) - out;
  check(`a ${shape} lamp: the layer keeps its light, its own shadow and the world's`,
    shade.darker > 150 && shade.darker < 2000 && shade.brighter < 20 && open_ > 20000 && under < open_ / 10 && plain.errors + own.errors === 0,
    { ...shade, open: open_, under, errors: plain.errors + own.errors });
}

/**
 * A bar an edit brings after the layer (on WebGL 2 it lies in a page of buffers past the first), drawn with a hook that
 * reads a vertex attribute to raise it from 3 cm below: it shades the plate as the bar the scene was made with does.
 */
async function ownEdit(): Promise<void> {
  const hook = {
    name: 'lifted', attributes: { lift: 'f32' as const }, castShadows: true,
    // A layer's maps are fitted round bounds that hold the displacement: a metre of it would put the lamp inside them.
    maxDisplacement: 0.05,
    wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.lift, 0.0), v.normal, v.tangent); }',
  };
  const shape = box(0.3, 0.02, 0.02), count = shape.positions.length / 3;
  const bent = buildMesh({
    name: 'bent', positions: shape.positions, indices: shape.indices, normals: shape.normals, uvs: shape.uvs, material: 6,
    attributes: [{ name: 'lift', size: 1, values: new Array<number>(count).fill(0.03) }],
  });
  const material = { color: [0.8, 0.8, 0.8] as Vec, roughness: 0.4 };
  const picture = async (edited: boolean): Promise<{ image: Uint8ClampedArray; errors: number; late: number }> => {
    const rig = await hands({ noBar: true, more: { materials: [material, { ...material, hook: 'lifted' }] }, options: { editable: true, hooks: [hook] } });
    // The same bar in the same colour, where the hook lifts the other to.
    if (!edited) rig.scene.add('bar', { visibility: 2, materials: [5], castShadows: false }).position.set(0, -0.08, -0.6);
    await shadowed(rig);
    rig.shot();
    if (edited) {
      const edit = rig.scene.edit();
      // The bounds hold the shape the hook lifts.
      const first = edit.addMeshes([{ ...bent, boundsMin: [-0.15, -0.01, -0.01], boundsMax: [0.15, 0.04, 0.01] }]);
      const done = edit.commit();
      for (let i = 0; i < 300 && edit.state !== 'published' && edit.state !== 'failed'; i++) {
        rig.shot();
        await new Promise(requestAnimationFrame);
      }
      await done;
      rig.scene.add(first, { visibility: 2, materials: [6], castShadows: false }).position.set(0, -0.11, -0.6);
    }
    for (let i = 0; i < 40; i++) {
      rig.shot();
      await new Promise(requestAnimationFrame);
    }
    const image = rig.shot(), errors = rig.engine.stats.gpuErrors, late = rig.engine.stats.lateCompiles;
    rig.close();
    return { image, errors, late };
  };
  const made = await picture(false), brought = await picture(true);
  const d = diffImages(made.image, brought.image, W, 8);
  check('a part an edit brings into the layer casts into its map as one the scene was made with', d.pixels < 20 && made.errors + brought.errors === 0 && brought.late === 0,
    { pixels: d.pixels, maxDiff: d.maxDiff, errors: brought.errors, late: brought.late });
}

/** When a lamp's map comes and goes: a flash at once, a change of lamps by fading, a removed lamp not at all. */
async function ownLamps(): Promise<void> {
  const lamps = { left: [-0.3, 0.5, -0.95] as Vec, right: [0.3, 0.5, -0.95] as Vec };
  const rig = await hands({ lamps });
  const layer = await shadowed(rig, { lights: 1 });
  const { left, right } = rig.scene.lights;
  layer.shadowLights = [left];
  left.intensity = 0;
  right.intensity = 0;
  rig.shot();
  left.intensity = 0.6;
  const first = rig.shot();
  for (let i = 0; i < 20; i++) rig.shot();
  const settled = diffImages(first, rig.shot(), W, 2);
  check('a lamp that was dark has its shadow in its first frame', settled.pixels === 0 && clean(rig), { pixels: settled.pixels, maxDiff: settled.maxDiff });
  right.intensity = 0.6;
  for (let i = 0; i < 20; i++) rig.shot();
  const before = rig.shot();
  layer.shadowLights = [right];
  let last = before, largest = 0;
  for (let i = 0; i < 40; i++) {
    const next = rig.shot();
    largest = Math.max(largest, diffImages(last, next, W, 0).maxDiff);
    last = next;
  }
  const changed = diffImages(before, last, W, 8);
  check('a change of the lamp with the map fades', changed.pixels > 100 && largest < changed.maxDiff / 3 && clean(rig),
    { pixels: changed.pixels, whole: changed.maxDiff, largestStep: largest });
  layer.shadowLights = [right, left];
  right.remove();
  const without = rig.shot();
  check('a named lamp removed while named leaves no shadow and no error', light(without) > 0 && clean(rig), { light: light(without) });
  rig.close();
}

/** A light hook that writes l.shadow out: the layer's map in the layer, 1 where there is none. */
async function ownHook(): Promise<void> {
  const hook = { name: 'shown', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return vec3f(l.shadow * 0.5); }' };
  const picture = async (shadows: object | null): Promise<{ image: Uint8ClampedArray; errors: number }> => {
    const rig = await hands({ material: 5, more: { materials: [{ color: [0.8, 0.8, 0.8], hook: 'shown' }] }, options: { hooks: [hook] } });
    await shadowed(rig, shadows);
    for (let i = 0; i < 2; i++) rig.shot();
    const image = rig.shot(), errors = rig.engine.stats.gpuErrors;
    rig.close();
    return { image, errors };
  };
  const plain = await picture(null), own = await picture({});
  const shade = darker(own.image, plain.image);
  // Without the option the hands cast nothing: what faces the lamp reads a shadow of 1, half grey.
  let lit = 0;
  for (let i = 0; i < plain.image.length; i += 4) if (plain.image[i] > 180) lit++;
  check('a light hook of the layer reads its map in l.shadow', lit > 1000 && shade.darker > 150 && shade.brighter === 0 && own.errors === 0,
    { lit, ...shade, errors: own.errors });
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
  await posed('skinned');
  await posed('morphing');
  await shaped();
  await media();
  await mirrored();
  await resized(false);
  await split('sharp');
  await split('temporal');
  if (backend === 'webgpu') await split('upscaled');
  await ownShadows();
  await ownUncast();
  await ownShapes('decay');
  await ownShapes('projector');
  await ownEdit();
  await ownLamps();
  await ownHook();
  if (backend === 'webgpu') await upscaled();
  if (backend === 'webgpu') await resized(true);
  if (backend === 'webgpu') await culled();
  if (backend === 'webgpu') await screenSpace();
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.stack ?? error.message : String(error)));
