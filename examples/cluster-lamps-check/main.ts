// GPU check of the clustered light walk against the flat one (SceneOptions.lightCulling), on both backends: the same
// picture to the pixel with plain, metal, coated, glass, masked and skinned surfaces; point, spot, shadowed and shaped
// lamps with light channels; a light hook; decals; volume-faded surfaces; a perspective, an orthographic and a
// near-the-lamps camera; camera views with a mirror; lamps added at run time; volumes with lamps and lit particles;
// a scene drawn after a clustered one; and an index list that overflows.
//   node tools/build.ts && node tools/shot.ts --page examples/cluster-lamps-check/index.html --frames 3
// ?backend=webgl2 runs it on WebGL 2.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createEngine, type Engine, type LightDesc, type Scene, type SceneContent, type SceneOptions, type VolumeDesc } from '../../src/engine.ts';
import { areaLight, iesLight, parseIes } from '../../src/lights/index.ts';
import { reflectCamera } from '../../src/materials/index.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import { check, diffImages, fail, finishChecks, harness, readCanvas, rng } from '../lifecycle/harness.ts';

const W = 320, H = 192;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const PROFILE = parseIes('IESNA:LM-63-2002\nTILT=NONE\n1 1000 1 4 1 1 2 0 0 0\n1 1 10\n0 20 45 90\n0\n100 100 80 0');

const mesh = (name: string, w: number, h: number, d: number) => {
  const shape = box(w, h, d);
  return buildMesh({ name, positions: shape.positions, indices: shape.indices, normals: shape.normals, uvs: shape.uvs });
};
const skinned = (() => {
  const shape = box(0.6, 1.6, 0.6), count = shape.positions.length / 3;
  return buildMesh({
    name: 'arm', positions: shape.positions, indices: shape.indices, normals: shape.normals,
    joints: new Array<number>(count * 4).fill(0), weights: Array.from({ length: count * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)),
  });
})();

/** `count` coloured point and spot lamps over a 14 × 14 m floor. */
function lamps(count: number): LightDesc[] {
  const random = rng(7);
  return Array.from({ length: count }, (_, i): LightDesc => {
    const position: [number, number, number] = [random() * 14 - 7, 0.3 + random() * 2.2, random() * 14 - 7];
    const color: [number, number, number] = [0.3 + random() * 0.7, 0.3 + random() * 0.7, 0.3 + random() * 0.7];
    const shared = { position, color, range: 1.5 + random() * 3, intensity: 3, ...(i % 7 === 3 ? { channels: 2 } : {}) };
    return i % 4 === 1
      ? { kind: 'spot', ...shared, direction: [random() - 0.5, -1, random() - 0.5], innerAngle: 0.3, outerAngle: 0.8 }
      : { kind: 'point', ...shared };
  });
}

const special: LightDesc[] = [
  { kind: 'spot', position: [-2, 4, 2], direction: [0.3, -1, -0.3], innerAngle: 0.5, outerAngle: 0.9, range: 12, intensity: 30, castShadows: true },
  { kind: 'point', position: [2.5, 2.2, 1], range: 6, intensity: 6, castShadows: true },
  areaLight({ position: [-3, 2, -2], direction: [0, -1, 0], width: 1.2, height: 0.5, intensity: 4, range: 5 }),
  iesLight(PROFILE, { position: [3, 3, -2], direction: [0, -1, 0], intensity: 14, range: 6 }),
  { kind: 'directional', direction: [0.3, -1, -0.4], intensity: 0.3 },
];

const masked = Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => (i % 4 === 3 ? (((i >> 2) % 16 >> 2) + (i >> 8)) % 2 * 255 : 220));

function content(lights: LightDesc[]): SceneContent {
  const at = (x: number, y: number, z: number): [number, number, number] => [x, y, z];
  return {
    meshes: [mesh('floor', 14, 0.2, 14), mesh('crate', 1, 1, 1), skinned],
    textures: [{ name: 'holes', usage: 'color', image: { width: 16, height: 16, data: masked } }],
    materials: [
      { name: 'plain', color: [0.6, 0.6, 0.6], roughness: 0.7 },
      { name: 'metal', color: [0.9, 0.7, 0.4], metallic: 1, roughness: 0.25 },
      { name: 'coat', color: [0.5, 0.1, 0.1], roughness: 0.6, clearcoat: { strength: 1, roughness: 0.1 } },
      { name: 'glass', color: [0.9, 0.95, 1], roughness: 0.1, glass: { transmission: 0.8, thickness: 0.4 } },
      { name: 'masked', colorTexture: 0, alphaMode: 'mask', doubleSided: true },
    ],
    statics: [
      { mesh: 0, materials: [0], position: at(0, -0.1, 0) },
      ...Array.from({ length: 25 }, (_, i) => ({
        mesh: 1, materials: [i % 5], position: at((i % 5) * 2.4 - 4.8, 0.5, Math.floor(i / 5) * 2.4 - 4.8),
        // Every third crate takes only the lamps of channel 1.
        ...(i % 3 === 0 ? { lightMask: 1 } : {}),
      })),
    ],
    lights,
  };
}

interface Rig {
  readonly engine: Engine;
  readonly scene: Scene;
  readonly camera: Camera;
  readonly canvas: HTMLCanvasElement;
  time: number;
  close(): void;
}

async function open(made: SceneContent, options: SceneOptions = {}, tier: 'medium' | 'low' = 'medium', without: string[] = []): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, fixedDt: 1 / 60, backend: BACKEND, gpu: { disableFeatures: without } });
  engine.post.dither = 0;
  const camera = engine.createCamera({ position: [0, 6, 9], target: [0, 0, 0] });
  const scene = await engine.createScene(made, options);
  return { engine, scene, camera, canvas, time: 0, close: () => { engine.destroy(); canvas.remove(); } };
}

/** Two frames of `draw`, the picture and whether the clustered walk ran. */
function shot(rig: Rig, culling: 'flat' | 'clustered', draw: (time: number) => void) {
  rig.scene.lightCulling = culling;
  draw(rig.time += 16); draw(rig.time += 16);
  return { pixels: readCanvas(rig.canvas), clustered: rig.engine.stats.clustered, errors: rig.engine.stats.gpuErrors };
}

/** Flat and clustered draw one picture, the clustered walk ran, and the lamps are in the picture. */
function alike(name: string, rig: Rig, draw = (time: number): void => rig.engine.frame(rig.scene, rig.camera, time)): void {
  const flat = shot(rig, 'flat', draw), clustered = shot(rig, 'clustered', draw);
  const d = diffImages(clustered.pixels, flat.pixels, W, 0);
  let lit = 0;
  for (let i = 0; i < flat.pixels.length; i += 4) if (flat.pixels[i] + flat.pixels[i + 1] + flat.pixels[i + 2] > 90) lit++;
  check(name, d.pixels === 0 && flat.clustered === 0 && clustered.clustered === 1 && lit > 2000 && flat.errors + clustered.errors === 0,
    { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at, lit, clustered: clustered.clustered, entries: rig.engine.stats.clusterEntries, errors: clustered.errors });
}

async function surfaces(): Promise<void> {
  const rig = await open(content([...lamps(60), ...special]), { maxLights: 96 });
  const joint = rig.scene.allocateJoints(1);
  rig.scene.joints.set([0.8, -0.6, 0, 0, 0.6, 0.8, 0, 0, 0, 0, 1, 0], joint * 12);
  rig.scene.markJoints(joint, 1);
  rig.scene.add(2, { materials: [1], jointOffset: joint }).position.set(1.2, 1.2, 3.4);
  alike('perspective: every surface and lamp kind', rig);
  lookAt(rig.camera, 0.3, 0.9, 1.3, 0, 0.7, 0);
  alike('a camera among the lamps', rig);
  // A lamp added at run time and one moved are in the next grid.
  rig.scene.addLight({ kind: 'point', position: [0, 1.6, 0.2], range: 3, intensity: 6, color: [1, 0.2, 1] });
  rig.scene.lights[0].set({ position: [0.6, 1, 0.4] });
  alike('a lamp added and a lamp moved', rig);

  lookAt(rig.camera, 0, 6, 9, 0, 0, 0);
  const marks = await createDecals(rig.scene, { materials: [{ name: 'red', color: [1, 0.1, 0.1, 1] }], max: 4 });
  marks.add({ material: 'red', position: [0, 0, 2.4], normal: [0, 1, 0], size: [2, 2, 0.5] });
  alike('decals', rig);
  rig.close();
}

async function orthographic(): Promise<void> {
  const rig = await open(content([...lamps(60), ...special]), { maxLights: 96 });
  const camera = rig.engine.createCamera({ projection: 'orthographic', height: 11, position: [0, 7, 7], target: [0, 0, 0] });
  alike('orthographic camera', rig, time => rig.engine.frame(rig.scene, camera, time));
  rig.close();
}

async function views(): Promise<void> {
  // A fifth of the crates shows the mirror's picture, so both walks are compared there too.
  const made = content([...lamps(60), ...special]);
  const materials = made.materials!.map((m, i) => (i === 0 ? m : i === 1 ? { name: 'screen', unlit: true, colorTexture: 1 } : m));
  const textures = [...made.textures!, { name: 'mirror', usage: 'color' as const, target: { width: 128, height: 128 } }];
  // The mirror's mask leaves the placements that show its picture out: they are the only ones of visibility 2.
  const statics = made.statics!.map(s => (s.materials![0] === 1 ? { ...s, visibility: 2 } : s));
  const rig = await open({ ...made, materials, textures, statics }, { maxLights: 96 });
  const mirror = rig.engine.createCamera(), side = rig.engine.createCamera({ position: [-9, 4, 0], target: [0, 0, 0] });
  const list = await rig.engine.prepareViews(rig.scene, [
    { camera: mirror, destination: 0, mask: 1, clip: [0, 1, 0, -0.005] },
    { camera: rig.camera, rect: { x: 0, y: 0, width: W / 2, height: H } },
    { camera: side, rect: { x: W / 2, y: 0, width: W / 2, height: H } },
  ]);
  alike('two canvas views and a clipped mirror into a texture', rig, time => {
    reflectCamera(rig.camera, mirror, [0, 1, 0, 0]);
    rig.engine.frameViews(rig.scene, list, time);
  });
  rig.close();
}

/** A light hook sees the same lamp index, kind and distance in both walks. */
async function hooked(): Promise<void> {
  // An area light cannot call a light function.
  const made = content([...lamps(40), ...special.filter((_, i) => i !== 2)]);
  const materials = made.materials!.map((m, i) => (i === 0 ? { ...m, hook: 'tint' } : m));
  const rig = await open({ ...made, materials }, {
    maxLights: 64, hooks: [{ name: 'tint', wgsl: `fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f {
      let k = f32(l.index % 5u) * 0.2 + f32(l.kind) * 0.1 + fract(l.dist);
      return l.brdf * l.color * l.shadow * vec3f(k, 1.0 - k * 0.3, 0.5);
    }` }],
  });
  alike('a light hook (index, kind, dist)', rig);
  rig.close();
}

async function faded(): Promise<void> {
  const made = content([...lamps(40), ...special]);
  const materials = made.materials!.map((m, i) => (i === 2 ? { name: 'fade', alphaMode: 'blend' as const, alpha: 0.6, volumeFade: true } : m));
  const size = { width: 4, height: 4, depth: 4 };
  const rig = await open({ ...made, materials }, {
    maxLights: 64,
    volumes: [{ size, position: [0, 1, 0], halfSize: [6, 2, 6], medium: { scattering: [0.1, 0.1, 0.1], extinction: 0.08 },
      density: new Uint8Array(size.width * size.height * size.depth).fill(255) }],
  });
  alike('volume-faded surfaces', rig);
  rig.close();
}

/**
 * The march of a box with lamps and the lit particles walk the froxel's lamps too: one lamp lost at a froxel's border
 * would change a pixel. Three boxes take the walk's variants (a count of samples and the cadence, shadows, a channel
 * mask, lamps with a radius), and particles stand in them.
 */
async function media(): Promise<void> {
  const size = { width: 4, height: 4, depth: 4 };
  const lit = (x: number, extra: Partial<VolumeDesc>): VolumeDesc => ({ size, position: [x, 1.2, 0], halfSize: [2.6, 1.6, 6], localLights: true,
    medium: { scattering: [0.9, 0.9, 0.9], extinction: 0.09 }, density: new Uint8Array(size.width * size.height * size.depth).fill(255), ...extra });
  const made = content([...lamps(60).map((light, i) => (i % 5 === 0 ? { ...light, radius: 0.4 } as LightDesc : light)), ...special]);
  const materials = made.materials!.map((m, i) => (i === 1 ? { name: 'screen', unlit: true, colorTexture: 1 } : m));
  const textures = [...made.textures!, { name: 'mirror', usage: 'color' as const, target: { width: 128, height: 128 } }];
  const statics = made.statics!.map(s => (s.materials![0] === 1 ? { ...s, visibility: 2 } : s));
  // WebGL 2 without float colour targets takes the SDR march, a text of its own around the same walk.
  const runs: ReadonlyArray<readonly ['medium' | 'low', boolean]> = BACKEND === 'webgl2' ? [['medium', false], ['low', false], ['medium', true]] : [['medium', false], ['low', false]];
  let sdrMarch = false;
  const source = WebGL2RenderingContext.prototype.shaderSource;
  WebGL2RenderingContext.prototype.shaderSource = function (shader, text) {
    sdrMarch ||= text.includes('vec3 volumeLocalLights(') && text.includes('vec4(packDepth(stopDepth)');
    source.call(this, shader, text);
  };
  for (const [tier, sdr] of runs) {
    const rig = await open(sdr ? made : { ...made, materials, textures, statics }, {
      maxLights: 96,
      volumes: [lit(-4.5, { localLightSteps: 16, localLightShadows: true, receiveShadows: true }), lit(0.8, {}), lit(6, { lightMask: 2 })],
      particles: [{ name: 'steam', capacity: 16, maxEmitters: 4, life: 200, size: 1.2, color: [1, 1, 1, 0.6], blend: 'premultiplied', lit: true }],
    }, tier, sdr ? ['EXT_color_buffer_float'] : []);
    rig.engine.post.taa = false;
    for (const x of [-4, -1, 2, 5]) rig.scene.addEmitter('steam', { position: [x, 1.6, 1.5] }).burst(1);
    const name = sdr ? 'SDR march' : tier === 'low' ? 'quarter-size march' : 'half-size march';
    alike(`${name}: boxes and particles among the lamps`, rig);
    const flat = rig.engine.createCamera({ projection: 'orthographic', height: 11, position: [0, 7, 7], target: [0, 0, 0] });
    alike(`${name}: orthographic camera`, rig, time => rig.engine.frame(rig.scene, flat, time));
    lookAt(rig.camera, 0.3, 0.9, 1.3, 0, 0.7, 0);
    alike(`${name}: a camera among the lamps`, rig);
    lookAt(rig.camera, 0, 6, 9, 0, 0, 0);
    // A view into a texture needs float colour targets on WebGL 2.
    if (sdr) {
      check('the SDR march ran', sdrMarch, { sdrMarch });
      rig.close();
      continue;
    }
    const mirror = rig.engine.createCamera(), side = rig.engine.createCamera({ position: [-9, 4, 0], target: [0, 0, 0] });
    const list = await rig.engine.prepareViews(rig.scene, [
      { camera: mirror, destination: 0, mask: 1, clip: [0, 1, 0, -0.005] },
      { camera: rig.camera, rect: { x: 0, y: 0, width: W / 2, height: H } },
      { camera: side, rect: { x: W / 2, y: 0, width: W / 2, height: H } },
    ]);
    // The temporal history of a view keeps the walk before: each walk starts from a cut.
    alike(`${name}: two canvas views and a clipped mirror into a texture`, rig, time => {
      reflectCamera(rig.camera, mirror, [0, 1, 0, 0]);
      for (const i of [0, 1, 2]) list.cut(i);
      rig.engine.frameViews(rig.scene, list, time);
    });
    rig.close();
  }
  WebGL2RenderingContext.prototype.shaderSource = source;
}

/**
 * A change of level: the frame block is the engine's, so a scene with two lamps, a box with lamps and lit particles
 * draws the same picture after a clustered scene as after one that walks flat.
 */
async function levelChange(): Promise<void> {
  const size = { width: 4, height: 4, depth: 4 };
  const next = content([
    { kind: 'point', position: [-2, 1.5, 1], range: 7, intensity: 8, color: [1, 0.5, 0.2] },
    { kind: 'point', position: [2, 1.5, 0], range: 7, intensity: 8, color: [0.2, 0.6, 1] },
  ]);
  const options: SceneOptions = {
    volumes: [{ size, position: [0, 1.2, 0], halfSize: [6, 1.6, 6], localLights: true,
      medium: { scattering: [0.9, 0.9, 0.9], extinction: 0.09 }, density: new Uint8Array(size.width * size.height * size.depth).fill(255) }],
    particles: [{ name: 'steam', capacity: 16, maxEmitters: 4, life: 200, size: 1.2, color: [1, 1, 1, 0.6], blend: 'premultiplied', lit: true }],
  };
  const pictures = [];
  // The first run's level before holds two lamps and walks flat; the second's holds twenty and is clustered.
  for (const before of [2, 20]) {
    const rig = await open(content(lamps(before)));
    rig.engine.post.taa = false;
    rig.engine.frame(rig.scene, rig.camera, rig.time += 16);
    const clustered = rig.engine.stats.clustered;
    const scene = await rig.engine.createScene(next, options);
    rig.scene.destroy();
    for (const x of [-4, -1, 2, 5]) scene.addEmitter('steam', { position: [x, 1.6, 1.5] }).burst(1);
    for (let i = 0; i < 2; i++) rig.engine.frame(scene, rig.camera, rig.time += 16);
    pictures.push({ pixels: readCanvas(rig.canvas), clustered, errors: rig.engine.stats.gpuErrors });
    rig.close();
  }
  const [flat, after] = pictures;
  const d = diffImages(after.pixels, flat.pixels, W, 0);
  check('the level after a clustered one keeps its lamps in fog and smoke',
    d.pixels === 0 && flat.clustered === 0 && after.clustered === 1 && flat.errors + after.errors === 0,
    { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at, flatBefore: flat.clustered, clusteredBefore: after.clustered, errors: after.errors });
}

/** Forty lamps that each reach every cell are more pairs than the index list holds: the frame walks flat. */
async function overflow(): Promise<void> {
  // A box with lamps reads the same grid, so it walks flat with the surfaces.
  const rig = await open(content(lamps(40).map(light => ({ ...light, range: 500, intensity: 0.4 }) as LightDesc)), {
    volumes: [{ size: { width: 4, height: 4, depth: 4 }, position: [0, 1.2, 0], halfSize: [6, 1.6, 6], localLights: true,
      medium: { scattering: [0.02, 0.02, 0.02], extinction: 0.02 }, density: new Uint8Array(64).fill(255) }],
  });
  const draw = (time: number): void => rig.engine.frame(rig.scene, rig.camera, time);
  const flat = shot(rig, 'flat', draw), over = shot(rig, 'clustered', draw);
  const d = diffImages(over.pixels, flat.pixels, W, 0);
  check('an index list that overflows walks flat', d.pixels === 0 && over.clustered === 0 && rig.engine.stats.clusterOverflow > 0 && over.errors === 0,
    { pixels: d.pixels, clustered: over.clustered, overflow: rig.engine.stats.clusterOverflow });
  rig.close();
}

async function main(): Promise<void> {
  for (const run of [surfaces, orthographic, views, hooked, faded, media, levelChange, overflow]) await run();
  finishChecks();
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
