// GPU check of `lit` particles under lamps (shaders/particles-lit.wgsl.ts). One large particle stands at the origin
// facing the camera, so its centre pixel is the light of a white surface of alpha 1 with that normal, which the CPU
// twin (twin.ts) works out. Cases: a lamp at three distances from three sides, its range, its channels against the
// emitter's lightMask (and a directional light's), a spot's cone, the light layers, the flat and the clustered walk,
// a lamp's shadow, the sun's cascades (a wall with a window), the irradiance grid and probe boxes, soft and volume-faded pipelines (the grid beside them), a kind that is not lit, and two camera views.
// ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/particle-lights-check/index.html [--url-params backend=webgl2]
// ?cost=1 times five variants of 50,000 particles. Add &rounds=1 to 10 (default 3).

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Emitter, type Engine, type LightDesc, type ParticleKindDesc, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { probeBoxes } from '../../src/render/probe-boxes.ts';
import { check, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { measureCost } from './cost.ts';
import { lampOnParticle, pushOnParticle, srgb8, type TwinLamp } from './twin.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
/** Odd, so that one pixel's centre is the particle's. */
const SIZE = 161;
/** sRGB steps a pixel may differ from the twin: rounding of the 16-bit float target and of the normal. */
const TOLERANCE = 2;

const cube = box(1, 1, 1);
const content = (lights: LightDesc[] = [], statics: SceneContent['statics'] = []): SceneContent => ({
  meshes: [buildMesh({ name: 'box', positions: cube.positions, normals: cube.normals, uvs: cube.uvs, indices: cube.indices })],
  materials: [{ name: 'box' }], textures: [], statics, lights,
});

const kinds: ParticleKindDesc[] = [
  { name: 'steam', capacity: 4, maxEmitters: 2, life: 200, size: 2, color: [1, 1, 1, 1], blend: 'premultiplied', lit: true },
  { name: 'spark', capacity: 4, maxEmitters: 1, life: 200, size: 2, color: [0.25, 0.25, 0.25, 1], blend: 'premultiplied' },
];

interface Rig { readonly engine: Engine; readonly canvas: HTMLCanvasElement; readonly scene: Scene; readonly pixel: () => number }

let clock = 0;
async function rig(made: SceneContent, options: SceneOptions = {}, width = SIZE): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = SIZE;
  canvas.style.width = `${width}px`; canvas.style.height = `${SIZE}px`;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', fixedDt: 1 / 60, backend: BACKEND });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.bloom = 0;
  engine.post.taa = false;
  engine.post.toneMapper = 'none';
  const scene = await engine.createScene(made, { particles: kinds, maxLights: 24, ...options });
  scene.envIntensity = 0;
  scene.clearColor.set([0, 0, 0]);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 6, 0, 0, 0);
  const pixel = (): number => {
    engine.frame(scene, camera, (clock += 1000 / 60));
    return readCanvas(canvas)[((SIZE >> 1) * canvas.width + (width >> 1)) * 4];
  };
  return { engine, canvas, scene, pixel };
}

function close(r: Rig): void {
  r.scene.destroy();
  r.engine.destroy();
  r.canvas.remove();
}

function puff(scene: Scene, kind = 'steam', lightMask?: number): Emitter {
  const e = scene.addEmitter(kind, { position: [0, 0, 0], ...(lightMask === undefined ? {} : { lightMask }) });
  e.burst(1);
  return e;
}

/** The camera is on +Z of the particle. */
const N = [0, 0, 1] as const;
const AT = [0, 0, 0] as const;
const INTENSITY = 4, RANGE = 8;

function near(name: string, got: number, linear: number): void {
  const want = srgb8(linear);
  check(name, Math.abs(got - want) <= TOLERANCE, { got, want });
}

type Lamp = Pick<LightDesc, 'channels' | 'castShadows' | 'intensity' | 'layer'> &
  ({ kind?: 'point' } | Pick<Extract<LightDesc, { kind: 'spot' }>, 'kind' | 'direction' | 'innerAngle' | 'outerAngle'>);

function lampAt(position: [number, number, number], extra: Lamp = {}): LightDesc {
  const lamp = { position, range: RANGE, intensity: INTENSITY };
  return extra.kind === 'spot' ? { ...lamp, ...extra } : { kind: 'point', ...lamp, ...extra };
}

async function lamps(): Promise<void> {
  const r = await rig(content());
  check('backend', r.engine.backend === BACKEND, { backend: r.engine.backend });
  const emitter = puff(r.scene);
  check('no lamp: dark', r.pixel() === 0, { got: r.pixel() });
  const one = (name: string, position: [number, number, number], extra: Lamp = {}, twin: Partial<TwinLamp> = {}): void => {
    const light = r.scene.addLight(lampAt(position, extra));
    near(name, r.pixel(), lampOnParticle({ position, intensity: INTENSITY, range: RANGE, ...twin }, AT, N));
    light.remove();
  };
  for (const d of [1.5, 2.5, 4]) {
    one(`lamp beside, ${d} m`, [d, 0, 0]);
    one(`lamp in front, ${d} m`, [0, 0, d]);
    one(`lamp at a slant, ${d} m`, [d * 0.6, 0, d * 0.8]);
  }
  one('lamp behind: nothing', [0, 0, -2]);
  one('lamp out of range', [RANGE + 0.5, 0, 0]);
  const cone = { direction: [-1, 0, 0] as [number, number, number], inner: 0.3, outer: 0.6 };
  const spot: Lamp = { kind: 'spot', direction: cone.direction, innerAngle: cone.inner, outerAngle: cone.outer };
  one('spot towards it', [2, 0, 0], spot, { cone });
  one('spot half in its cone', [2, 0.95, 0], spot, { cone });
  one('spot past it', [2, 2, 0], spot, { cone });

  const lamp = r.scene.addLight(lampAt([2, 0, 0], { channels: 2 }));
  const full = lampOnParticle({ position: [2, 0, 0], intensity: INTENSITY, range: RANGE }, AT, N);
  emitter.lightMask = 1;
  near('a lamp outside the mask gives nothing', r.pixel(), 0);
  emitter.lightMask = 3;
  near('a lamp inside the mask', r.pixel(), full);
  lamp.remove();

  const sun = r.scene.addLight({ kind: 'directional', direction: [0, 0, -1], intensity: 1, channels: 4 });
  emitter.lightMask = 4;
  near('a directional light inside the mask', r.pixel(), 1 / Math.PI);
  emitter.lightMask = 1;
  near('a directional light outside the mask', r.pixel(), 0);
  emitter.lightMask = 0xffffffff;
  sun.remove();

  const layered = r.scene.addLight(lampAt([2, 0, 0], { layer: 3 }));
  r.scene.setLayerIntensity(3, 0.5);
  near('a lamp\'s layer at half', r.pixel(), full * 0.5);
  r.scene.setLayerIntensity(3, 1);
  layered.remove();

  // Lamps far from the particle, then the one beside it, walked flat and through the clusters.
  for (let i = 0; i < 16; i++) r.scene.addLight(lampAt([30 + i, 0, 0]));
  r.scene.addLight(lampAt([1.5, 0.5, 1]));
  r.scene.addLight(lampAt([-2, 0, 2]));
  const want = lampOnParticle({ position: [1.5, 0.5, 1], intensity: INTENSITY, range: RANGE }, AT, N)
    + lampOnParticle({ position: [-2, 0, 2], intensity: INTENSITY, range: RANGE }, AT, N);
  r.scene.lightCulling = 'flat';
  near('two lamps among 18, walked flat', r.pixel(), want);
  r.scene.lightCulling = 'clustered';
  near('two lamps among 18, through the clusters', r.pixel(), want);
  check('the clusters were walked', r.engine.stats.clustered === 1, { clustered: r.engine.stats.clustered });
  check('no late compile, no GPU error', r.engine.stats.lateCompiles === 0 && r.engine.stats.gpuErrors === 0,
    { late: r.engine.stats.lateCompiles, gpu: r.engine.stats.gpuErrors });
  close(r);
}

async function shadows(): Promise<void> {
  for (const [name, wall] of [['open', false], ['walled', true]] as const) {
    for (const kind of ['point', 'spot'] as const) {
      // A plate between the lamp and the particle, edge-on to the camera.
      const statics: SceneContent['statics'] = wall ? [{ mesh: 0, position: [1.6, 0, 0], scale: [0.1, 1.5, 1.5] }] : [];
      const lamp = lampAt([3, 0, 0], kind === 'spot'
        ? { castShadows: true, kind, direction: [-1, 0, 0], innerAngle: 0.4, outerAngle: 0.6 }
        : { castShadows: true });
      const r = await rig(content([lamp], statics));
      puff(r.scene);
      r.pixel();
      const want = wall ? 0 : lampOnParticle({ position: [3, 0, 0], intensity: INTENSITY, range: RANGE }, AT, N);
      near(`${kind} lamp with shadows, ${name}`, r.pixel(), want);
      close(r);
    }
  }
}

async function grid(): Promise<void> {
  const irradiance = new Float32Array(8 * 18).fill(0.2);
  const r = await rig(content(), { irradianceGrid: { bounds: { min: [-4, -4, -4], max: [4, 4, 4] }, size: [2, 2, 2], irradiance } });
  puff(r.scene);
  r.pixel();
  near('the irradiance grid at the particle', r.pixel(), 0.2);
  const light = r.scene.addLight(lampAt([2, 0, 0]));
  near('the grid and a lamp add up', r.pixel(), 0.2 + lampOnParticle({ position: [2, 0, 0], intensity: INTENSITY, range: RANGE }, AT, N));
  light.remove();
  check('no GPU error with the grid', r.engine.stats.gpuErrors === 0 && r.engine.stats.lateCompiles === 0, { gpu: r.engine.stats.gpuErrors });
  close(r);
}

/** The particle takes the light of the probe box it stands in, and follows the boxes when they trade places. */
async function boxes(): Promise<void> {
  const room = (id: string, x: number, light: number) => ({ id, position: [x, 0, 0] as [number, number, number],
    size: [4, 4, 4] as [number, number, number], probes: [2, 2, 2] as [number, number, number], fade: 0.5,
    irradiance: new Float32Array(8 * 18).fill(light) });
  const r = await rig(content(), { irradianceGrid: probeBoxes({ maxBoxes: 2, maxProbes: 16,
    boxes: [room('here', 0, 0.3), room('there', 20, 0.6)] }) });
  puff(r.scene);
  r.pixel();
  near('the box around the particle', r.pixel(), 0.3);
  r.scene.updateIrradianceGrid({ boxId: 'here', position: [20, 0, 0] });
  r.scene.updateIrradianceGrid({ boxId: 'there', position: [0, 0, 0] });
  near('the box that came to the particle', r.pixel(), 0.6);
  check('no late compile, no GPU error with boxes', r.engine.stats.lateCompiles === 0 && r.engine.stats.gpuErrors === 0,
    { late: r.engine.stats.lateCompiles, gpu: r.engine.stats.gpuErrors });
  close(r);
}

/** A volume-faded kind reads the volumes' interval; a lit one still reads the grid, drawn after it or faded itself. */
async function gridBesideFade(): Promise<void> {
  const irradiance = new Float32Array(8 * 18).fill(0.2);
  const clear = { size: { width: 4, height: 4, depth: 4 }, position: [0, 0, 2] as [number, number, number], halfSize: [1, 1, 0.5] as [number, number, number],
    density: new Uint8Array(64), medium: { scattering: [0, 0, 0] as [number, number, number], extinction: 1 } };
  for (const [name, particles] of [
    ['the grid beside a volume-faded kind', [{ ...kinds[1], volumeFade: true }, kinds[0]]],
    ['the grid in a volume-faded lit kind', [{ ...kinds[0], volumeFade: true }, kinds[1]]],
  ] as const) {
    const r = await rig(content(), { irradianceGrid: { bounds: { min: [-4, -4, -4], max: [4, 4, 4] }, size: [2, 2, 2], irradiance },
      volumes: [clear], particles: [...particles] });
    // The other kind stands aside: it only has to be drawn.
    r.scene.addEmitter('spark', { position: [2, 2, -1] }).burst(1);
    puff(r.scene);
    r.pixel();
    near(name, r.pixel(), 0.2);
    check(`${name}: no late compile, no GPU error`, r.engine.stats.lateCompiles === 0 && r.engine.stats.gpuErrors === 0,
      { late: r.engine.stats.lateCompiles, gpu: r.engine.stats.gpuErrors });
    close(r);
  }
}

/** Soft particles and volumes in front: their own pipelines, with the same light where nothing fades them. */
async function softAndFaded(): Promise<void> {
  const size = { width: 4, height: 4, depth: 4 };
  const r = await rig(content([lampAt([2, 0, 0])]), {
    volumes: [{ size, position: [0, 0, 2], halfSize: [1, 1, 0.5], density: new Uint8Array(64),
      medium: { scattering: [0, 0, 0], extinction: 1, emission: [0, 0, 0] } }],
    particles: [{ ...kinds[0], soft: 0.5, volumeFade: true }],
  });
  puff(r.scene);
  r.pixel();
  near('a soft, volume-faded lit kind', r.pixel(), lampOnParticle({ position: [2, 0, 0], intensity: INTENSITY, range: RANGE }, AT, N));
  check('no late compile, no GPU error when soft and faded', r.engine.stats.lateCompiles === 0 && r.engine.stats.gpuErrors === 0,
    { late: r.engine.stats.lateCompiles, gpu: r.engine.stats.gpuErrors });
  close(r);
}

async function unlitAndViews(): Promise<void> {
  const r = await rig(content([lampAt([2, 0, 0])]), {}, SIZE);
  puff(r.scene, 'spark');
  r.pixel();
  near('a kind that is not lit keeps its colour', r.pixel(), 0.25);
  close(r);

  // Two views side by side: each centre pixel is the particle lit as alone.
  const v = await rig(content([lampAt([2, 0, 0])]), {}, SIZE * 2);
  puff(v.scene);
  const a = v.engine.createCamera(), b = v.engine.createCamera();
  lookAt(a, 0, 0, 6, 0, 0, 0);
  lookAt(b, 6, 0, 0, 0, 0, 0);
  const views = await v.engine.prepareViews(v.scene, [
    { camera: a, rect: { x: 0, y: 0, width: SIZE, height: SIZE } },
    { camera: b, rect: { x: SIZE, y: 0, width: SIZE, height: SIZE } },
  ]);
  for (let i = 0; i < 3; i++) v.engine.frameViews(v.scene, views, (clock += 1000 / 60));
  const px = readCanvas(v.canvas), row = (SIZE >> 1) * SIZE * 2;
  const lamp = { position: [2, 0, 0] as const, intensity: INTENSITY, range: RANGE };
  near('the first view', px[(row + (SIZE >> 1)) * 4], lampOnParticle(lamp, AT, [0, 0, 1]));
  near('the second view, facing the lamp', px[(row + SIZE + (SIZE >> 1)) * 4], lampOnParticle(lamp, AT, [1, 0, 0]));
  views.release();
  close(v);
}

/**
 * A sun from +X, a wall with a window (y from −1.5 to 1.5) at x = 1.6, and dust on the far side of it. The sun's
 * value is the particle's wrapped Lambert for a normal towards the camera, side-on to the sun: intensity × 1/4π.
 */
async function sun(): Promise<void> {
  const wall: SceneContent['statics'] = [{ mesh: 0, position: [1.6, 3, 0], scale: [0.1, 3, 4] }, { mesh: 0, position: [1.6, -3, 0], scale: [0.1, 3, 4] }];
  const light = (extra: Partial<Extract<LightDesc, { kind: 'directional' }>> = {}): LightDesc =>
    ({ kind: 'directional', direction: [-1, 0, 0], intensity: Math.PI, castShadows: true, ...extra });
  // The pixel at the centre of a particle at height y, after the cascades have been drawn.
  const at = async (y: number, lights: LightDesc[], statics: SceneContent['statics'], mask?: number): Promise<number> => {
    const r = await rig(content(lights, statics));
    r.scene.addEmitter('steam', { position: [0, y, 0], ...(mask === undefined ? {} : { lightMask: mask }) }).burst(1);
    const camera = r.engine.createCamera();
    lookAt(camera, 0, y, 6, 0, y, 0);
    for (let i = 0; i < 2; i++) r.engine.frame(r.scene, camera, (clock += 1000 / 60));
    const got = readCanvas(r.canvas)[((SIZE >> 1) * SIZE + (SIZE >> 1)) * 4];
    check(`sun, height ${y}: no late compile, no GPU error`, r.engine.stats.lateCompiles === 0 && r.engine.stats.gpuErrors === 0,
      { late: r.engine.stats.lateCompiles, gpu: r.engine.stats.gpuErrors });
    close(r);
    return got;
  };
  // A weak lamp in front, so that "as without the sun" is not black.
  const fill = lampAt([0, 0, 3], { intensity: 1 });
  const without = await at(3, [lampAt([0, 3, 3], { intensity: 1 })], wall);
  const behind = await at(3, [lampAt([0, 3, 3], { intensity: 1 }), light()], wall);
  check('dust behind the wall: as without the sun', without > 0 && Math.abs(behind - without) <= TOLERANCE, { behind, without });
  const open = await at(0, [fill, light()], []);
  const beam = await at(0, [fill, light()], wall);
  const dark = await at(0, [fill], wall);
  check('dust in the beam: as without the wall', Math.abs(beam - open) <= TOLERANCE && open > dark + 20, { beam, open, dark });
  near('dust in the beam: the sun', await at(0, [light()], wall), 0.25);
  near('dust half behind the edge of the window', await at(1.5, [light()], wall), 0.125);
  near('a sun outside the emitter\'s mask', await at(0, [light({ channels: 2 })], [], 1), 0);
  near('past the last cascade: lit', await at(3, [light({ shadow: { distance: 3 } })], wall), 0.25);

  // Two views, each with cascades of its own camera: the beam in one, the shadow in the other.
  const v = await rig(content([light()], wall), {}, SIZE * 2);
  v.scene.addEmitter('steam', { position: [0, 0, 0] }).burst(1);
  v.scene.addEmitter('steam', { position: [0, 3, 0] }).burst(1);
  const a = v.engine.createCamera(), b = v.engine.createCamera();
  lookAt(a, 0, 0, 6, 0, 0, 0);
  lookAt(b, 0, 3, 9, 0, 3, 0);
  const views = await v.engine.prepareViews(v.scene, [
    { camera: a, rect: { x: 0, y: 0, width: SIZE, height: SIZE } },
    { camera: b, rect: { x: SIZE, y: 0, width: SIZE, height: SIZE } },
  ]);
  for (let i = 0; i < 3; i++) v.engine.frameViews(v.scene, views, (clock += 1000 / 60));
  const px = readCanvas(v.canvas), row = (SIZE >> 1) * SIZE * 2;
  near('a view looking at the beam', px[(row + (SIZE >> 1)) * 4], 0.25);
  near('a view looking behind the wall', px[(row + SIZE + (SIZE >> 1)) * 4], 0);
  views.release();
  close(v);
}

/**
 * A push and a swirl on a lit, soft kind: the particle is seen where the force takes it, with the lamp's light of
 * that place, and an emitter outside the frustum is drawn once its particles are pushed into it.
 */
async function forced(): Promise<void> {
  const size = { width: 4, height: 4, depth: 4 };
  const lamp = { position: [2, 2, 2] as const, intensity: INTENSITY, range: RANGE };
  const r = await rig(content([lampAt([2, 2, 2])]), {
    particles: [{ ...kinds[0], forces: true, soft: 0.5, volumeFade: true }],
    volumes: [{ size, position: [0, 0, 3], halfSize: [1, 1, 0.5], density: new Uint8Array(64),
      medium: { scattering: [0, 0, 0], extinction: 1, emission: [0, 0, 0] } }],
  });
  const emitter = puff(r.scene);
  const forces = r.scene.particles!.forces!;
  const camera = r.engine.createCamera();
  // The pixel at the centre of a camera that looks straight at `at`.
  const seen = (at: readonly [number, number, number]): number => {
    lookAt(camera, at[0], at[1], 6, at[0], at[1], 0);
    r.engine.frame(r.scene, camera, (clock += 1000 / 60));
    return readCanvas(r.canvas)[((SIZE >> 1) * SIZE + (SIZE >> 1)) * 4];
  };
  seen(AT);
  // From (−1, 0, 0) at distance 1, reach 3: the particle moves strength × (1 − 1/9)² along +x.
  forces.set(0, { kind: 'push', position: [-1, 0, 0], reach: 3, strength: 3 });
  const pushed = pushOnParticle(AT, [-1, 0, 0, 3, 0, 0, 0, 3], 0);
  near('a pushed particle, lit where it is', seen(pushed), lampOnParticle(lamp, pushed, N));
  near('nothing where it was', seen([-0.5, 0, 0]), 0);
  forces.set(0, null);
  near('a cleared force', seen(AT), lampOnParticle(lamp, AT, N));
  emitter.remove({ now: true });

  // A quarter turn round +Z: from (2, 0, 0) to (0, 2, 0), at the age the particle has when the clock is held.
  const born = r.scene.particles!.time;
  r.scene.addEmitter('steam', { position: [2, 0, 0] }).burst(1);
  for (let i = 0; i < 30; i++) seen(AT);
  r.scene.particles!.timeScale = 0;
  seen(AT);
  const age = r.scene.particles!.time - born;
  // At distance 2 of a reach of 4 the force is (3/4)² of its strength.
  forces.set(0, { kind: 'swirl', position: [0, 0, 0], reach: 4, strength: Math.PI / 2 / (0.5625 * age), axis: [0, 0, 2] });
  near('a swirled particle, lit where it is', seen([0, 2, 0]), lampOnParticle(lamp, [0, 2, 0], N));
  near('nothing where the swirl took it from', seen([2, 0, 0]), 0);
  check('no late compile, no GPU error with forces', r.engine.stats.lateCompiles === 0 && r.engine.stats.gpuErrors === 0,
    { late: r.engine.stats.lateCompiles, gpu: r.engine.stats.gpuErrors });
  close(r);

  // An emitter beside the frustum whose particle is drawn into it, alone and in two camera views.
  const v = await rig(content([lampAt([2, 2, 2])]), { particles: [{ ...kinds[0], forces: true }] }, SIZE * 2);
  v.scene.addEmitter('steam', { position: [20, 0, 0] }).burst(1);
  v.pixel();
  check('outside the frustum: not drawn', v.engine.stats.particles.draws === 0, { draws: v.engine.stats.particles.draws });
  // Drawn in from (21, 0, 0), one metre off, reach 3: it lands at the origin.
  v.scene.particles!.forces!.set(0, { kind: 'push', position: [21, 0, 0], reach: 3, strength: 20 / (1 - 1 / 9) ** 2 });
  v.pixel();
  check('pushed into the frustum: drawn', v.engine.stats.particles.draws === 1, { draws: v.engine.stats.particles.draws });
  const a = v.engine.createCamera(), b = v.engine.createCamera();
  lookAt(a, 0, 0, 6, 0, 0, 0);
  lookAt(b, 0, 0, 9, 0, 0, 0);
  const views = await v.engine.prepareViews(v.scene, [
    { camera: a, rect: { x: 0, y: 0, width: SIZE, height: SIZE } },
    { camera: b, rect: { x: SIZE, y: 0, width: SIZE, height: SIZE } },
  ]);
  for (let i = 0; i < 3; i++) v.engine.frameViews(v.scene, views, (clock += 1000 / 60));
  const px = readCanvas(v.canvas), row = (SIZE >> 1) * SIZE * 2;
  near('pushed into the first view', px[(row + (SIZE >> 1)) * 4], lampOnParticle(lamp, AT, N));
  near('pushed into the second view', px[(row + SIZE + (SIZE >> 1)) * 4], lampOnParticle(lamp, AT, N));
  views.release();
  close(v);
}

async function main(): Promise<void> {
  if (params.get('cost') === '1') {
    harness.stats.cost = await measureCost(BACKEND, Number(params.get('rounds') ?? 3));
  } else {
    await lamps();
    await shadows();
    await grid();
    await boxes();
    await softAndFaded();
    await gridBesideFade();
    await unlitAndViews();
    await sun();
    await forced();
  }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => fail(e instanceof Error ? e.stack ?? e.message : String(e)));
