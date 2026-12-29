// Every optional feature as something the page can switch on: by what the scene is made with (content, options, post
// settings), by calls after it is made, or both. A feature shows itself in the picture, or says by `probe` that it
// works. Nothing here depends on the time of the engine, so two draws of one set of features give one picture.
import { compileGraph, createAnimWorld, createClip, createSkeleton } from '../../src/anim/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { plane, box, sphere } from '../../src/asset/geometry.ts';
import { clothMesh, createClothWorld } from '../../src/cloth/index.ts';
import { buildClusterMesh } from '../../src/cluster-lod/index.ts';
import { createCompute, storageTexture } from '../../src/compute/index.ts';
import { createDecals } from '../../src/decals/index.ts';
import type { Camera, Engine, Environment, Instance, PostSettings, Scene, SceneContent, SceneOptions, ScreenPassDesc } from '../../src/index.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { MaterialDesc, MeshDesc, StaticInstanceDesc, TextureDesc, LightDesc } from '../../src/scene-contract/content-types.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { areaLight } from '../../src/lights/index.ts';
import { createOcclusionCulling, type OcclusionCulling } from '../../src/occlusion/index.ts';
import { createPassTimes } from '../../src/pass-times/index.ts';
import { probeBoxes } from '../../src/render/probe-boxes.ts';
import { createReadback } from '../../src/readback/index.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { createBackground } from '../../src/render/background.ts';
import { createExposureMeter, createFilmCurve } from '../../src/render/tone.ts';
import { createUpscaler, type Upscaler } from '../../src/render/upscale.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { createSceneStreamTarget } from '../../src/scene/stream-scene.ts';
import { ambientOcclusion, antialias, motionBlur, screenReflections } from '../../src/screen-effects/index.ts';
import { createShadowDirector, hasShadow, setShadowStrength } from '../../src/scene/shadow-slots.ts';
import { createVideoTexture } from '../../src/video/index.ts';
import { volumeHook } from '../../src/volume-hooks/index.ts';
import { createWaters } from '../../src/water/index.ts';

export const SIZE = 256;

type Vec = [number, number, number];
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** The content of one scene as it is put together: a feature appends its own, with the indices it gets back. */
export class Draft {
  readonly meshes: MeshDesc[] = [];
  readonly materials: MaterialDesc[] = [];
  readonly textures: TextureDesc[] = [];
  readonly statics: StaticInstanceDesc[] = [];
  readonly lights: LightDesc[] = [];
  readonly options: Mutable<SceneOptions> = {};
  readonly screen: ScreenPassDesc[] = [];
  readonly names = new Map<string, number>();
  material(desc: MaterialDesc): number { return this.materials.push(desc) - 1; }
  texture(desc: TextureDesc): number { return this.textures.push(desc) - 1; }
  mesh(desc: MeshDesc): number {
    const at = this.meshes.push(desc) - 1;
    if (desc.name !== undefined) this.names.set(desc.name, at);
    return at;
  }
  /** A mesh of its own with its material, placed once. */
  thing(name: string, geometry: ReturnType<typeof box>, material: MaterialDesc, position: Vec, more: Partial<StaticInstanceDesc> = {}): number {
    const mesh = this.mesh(buildMesh({ ...geometry, name, material: this.material(material) }));
    this.statics.push({ mesh, position, ...more });
    return mesh;
  }
  content(): SceneContent {
    return { meshes: this.meshes, materials: this.materials, textures: this.textures, statics: this.statics, lights: this.lights };
  }
  /** An option only one feature of a pair may set. */
  only<K extends keyof SceneOptions>(key: K, value: SceneOptions[K]): void {
    if (this.options[key] !== undefined) throw new Clash(`both set SceneOptions.${key}`);
    this.options[key] = value;
  }
}

/** Two features that cannot be asked for together through the API at all: not a finding. */
export class Clash extends Error {}

export interface Stage {
  readonly engine: Engine;
  readonly scene: Scene;
  readonly camera: Camera;
  readonly draft: Draft;
  readonly environment: () => Promise<Environment>;
  /** Run before each frame, with the frame's number. */
  readonly each: ((frame: number) => void)[];
  /** The camera views besides the main one, and the call that prepares the list again. */
  readonly views: Parameters<Engine['prepareViews']>[1][number][];
  viewList: Awaited<ReturnType<Engine['prepareViews']>> | null;
  /** Draws frames until `work` settles. */
  drive<T>(work: Promise<T>): Promise<T>;
}

export interface Feature {
  readonly id: string;
  /** The main pass it needs; without it either engine will do. */
  readonly msaa?: 1 | 4;
  readonly post?: Partial<PostSettings>;
  build?(draft: Draft): void;
  attach?(stage: Stage): Promise<void>;
  /** Null when it works, else why not. Polled over frames; the picture need not change. */
  probe?(stage: Stage): string | null;
  /** The feature that stands in its place in the pictures without it: what it needs anyway, not what it does. */
  readonly without?: string;
  /** Its picture cannot be told from the picture without it. */
  readonly unseen?: true;
}

const probes = new WeakMap<Stage, Map<string, () => string | null>>();
const probeOf = (stage: Stage, id: string): (() => string | null) => probes.get(stage)!.get(id)!;
const setProbe = (stage: Stage, id: string, probe: () => string | null): void => {
  let own = probes.get(stage);
  if (!own) probes.set(stage, own = new Map());
  own.set(id, probe);
};

const color = (name: string, rgb: Vec, more: Partial<MaterialDesc> = {}): MaterialDesc => ({ name, color: rgb, roughness: 0.6, metallic: 0, ...more });

/** An 8 × 8 checker of two colours. */
function checker(name: string, usage: TextureDesc['usage'], a: number[], b: number[]): TextureDesc {
  const data = new Uint8Array(8 * 8 * 4);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) data.set((x + y) % 2 === 0 ? a : b, (y * 8 + x) * 4);
  return { name, usage, image: { width: 8, height: 8, data } };
}

/** Where the objects stand: a front row, a middle row and a row on the back wall. */
const front = (i: number): Vec => [-2.6 + i * 0.87, 0.35, 2];
const middle = (i: number): Vec => [-2.6 + i * 0.87, 0.35, 0.8];
const onWall = (i: number): Vec => [-2.6 + i * 0.87, 1.7, -2.9];
const panel = () => box(0.7, 0.7, 0.1);
const block = () => box(0.55, 0.55, 0.55);

/** The camera every picture is taken with. */
export function place(camera: Camera): void {
  lookAt(camera, 0, 4.2, 6.4, 0, 1.4, 0);
}

/** What every scene holds: something for each effect to work on, and one object that moves by the frame's number. */
export function base(draft: Draft): void {
  const map = draft.texture(checker('floor checker', 'color', [200, 200, 200, 255], [90, 90, 90, 255]));
  draft.thing('floor', plane(8, 7), color('floor', [1, 1, 1], { colorTexture: map, roughness: 0.25, metallic: 0.5 }),
    [0, 0, 0], { rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] });
  draft.thing('wall', box(8, 3, 0.2), color('wall', [0.5, 0.55, 0.6]), [0, 1.5, -3.1]);
  draft.thing('ball', sphere(0.55, 24, 16), color('ball', [0.9, 0.7, 0.3], { metallic: 1, roughness: 0.15 }), [0, 0.6, -1.2]);
  draft.thing('crate', box(0.9, 0.9, 0.9), color('crate', [0.7, 0.25, 0.2]), [-2.1, 0.45, -0.9]);
  draft.mesh(buildMesh({ ...box(0.45, 0.45, 0.45), name: 'mover', material: draft.material(color('mover', [0.2, 0.3, 0.9])) }));
  draft.lights.push({ kind: 'directional', direction: [-0.4, -1, -0.5], color: [1, 0.96, 0.9], intensity: 2.2, castShadows: true });
}

export function animate(stage: Stage): void {
  const mover = stage.scene.add('mover', { position: [2.1, 0.5, -0.8] });
  stage.each.push((frame) => mover.position.set(2.1 - (frame % 16) * 0.12, 0.5, -0.8));
}

const lamp = (position: Vec, rgb: Vec, more: object = {}): LightDesc =>
  ({ kind: 'point', position, color: rgb, intensity: 6, range: 5, ...more }) as LightDesc;
const spot = (name: string, x: number, rgb: Vec): LightDesc => ({
  name, kind: 'spot', position: [x, 3, 1], direction: [0, -1, -0.2], color: rgb, intensity: 30, range: 7, innerAngle: 0.4, outerAngle: 0.6, castShadows: true,
}) as LightDesc;

const irradiance = (probeCount: number, rgb: Vec): Float32Array =>
  Float32Array.from({ length: probeCount * 18 }, (_, i) => rgb[i % 3]);

const volumeOf = (position: Vec, rgb: Vec, glass = false) => ({
  size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64).fill(220), position, halfSize: [0.8, 0.6, 0.8] as Vec, glass,
  medium: { scattering: rgb, extinction: 1.5 },
});

/** A target texture that a panel on the wall shows. A view's destination is its number among such textures. */
function viewScreen(draft: Draft, name: string, x: number): void {
  const target = draft.texture({ name, usage: 'color', target: { width: 64, height: 64 } });
  draft.thing(name, box(1.2, 1, 0.05), { name, unlit: true, colorTexture: target }, [x, 1.8, -2.9], { visibility: 4 });
}
const targetOf = (stage: Stage, name: string): number => stage.draft.textures.filter((t) => 'target' in t).findIndex((t) => t.name === name);

/** Adds a view and prepares the whole list again, the main view last. */
async function addView(stage: Stage, view: Stage['views'][number]): Promise<void> {
  stage.views.push(view);
  stage.viewList?.release();
  stage.viewList = null;
  const textures = stage.views.filter((v) => v.destination !== undefined).sort((a, b) => a.destination! - b.destination!);
  const insets = stage.views.filter((v) => v.destination === undefined);
  stage.viewList = await stage.drive(stage.engine.prepareViews(stage.scene, [...textures, { camera: stage.camera }, ...insets]));
}

const otherCamera = (stage: Stage): Camera => {
  const camera = stage.engine.createCamera({ fovY: 0.9 });
  lookAt(camera, 3, 3, 4, 0, 0.5, -0.5);
  return camera;
};

const moving = createSkeleton({
  names: ['root'], parents: [-1], restTranslation: [0, 0, 0], restRotation: [0, 0, 0, 1], restScale: [1, 1, 1],
});

export const FEATURES: readonly Feature[] = [
  {
    id: 'decals',
    async attach(stage) {
      const decals = await stage.drive(createDecals(stage.scene, {
        materials: [{ name: 'soot', color: [0.02, 0.02, 0.02, 1] }], textureSize: 8,
      }));
      decals.add({ material: 'soot', position: [-1.2, 1.2, -3], normal: [0, 0, 1], size: [1.2, 1.2, 0.4] });
      decals.add({ material: 'soot', position: [1, 0, 0.2], normal: [0, 1, 0], size: [0.9, 0.9, 0.4] });
    },
  },
  {
    id: 'reflectionProbes',
    async attach(stage) {
      const set = await stage.drive(createReflectionProbes(stage.scene, { max: 2, size: 64 }));
      set.add({ position: [0, 1.5, 0], size: [9, 4, 8], fade: 0.5, environment: await stage.environment() });
    },
  },
  {
    id: 'probeBoxes',
    build(draft) {
      draft.only('irradianceGrid', probeBoxes({ maxBoxes: 2, maxProbes: 16, boxes: [
        { id: 'room', position: [0, 1.5, 0], size: [9, 4, 8], probes: [2, 2, 2], fade: 0.5, irradiance: irradiance(8, [0.9, 0.1, 0.5]) },
      ] }));
    },
  },
  {
    id: 'irradianceGrid',
    build(draft) {
      draft.only('irradianceGrid', { bounds: { min: [-4, -0.5, -4], max: [4, 4, 4] }, size: [2, 2, 2], irradiance: irradiance(8, [0.1, 0.8, 0.2]) });
    },
  },
  {
    id: 'occlusion', unseen: true,
    build(draft) { draft.thing('hidden', block(), color('hidden', [1, 1, 1]), [0, 0.3, -4.2]); },
    async attach(stage) {
      const culling: OcclusionCulling = await stage.drive(createOcclusionCulling(stage.scene, { counters: true }));
      setProbe(stage, 'occlusion', () => {
        const stats = culling.stats as { hidden: number; reason?: string };
        if (stats.reason === 'webgl2') return null;
        return stats.hidden > 0 ? null : `nothing hidden (${stats.reason || 'no reason'})`;
      });
    },
    probe: (stage) => probeOf(stage, 'occlusion')(),
  },
  {
    id: 'cutoffFade',
    build(draft) { draft.only('cutoff', { distance: { showWithin: 7, hideBeyond: 13 }, fade: true }); },
  },
  {
    id: 'water',
    async attach(stage) {
      await stage.drive(createWaters(stage.scene, [{ bounds: [-1.6, 0.4, 1.6, 3], height: 0.12, waves: 0, reach: 3 }]));
    },
  },
  { id: 'volumeGrid', build(draft) { addVolume(draft, 'fog', volumeOf([-1.7, 0.7, 1], [1, 0.2, 0.2])); } },
  {
    id: 'volumeFunction',
    build(draft) {
      const glow = volumeHook({
        name: 'composeGlow', params: { heat: 'f32' }, stepLength: 0.05,
        wgsl: `fn medium(c: MediumIn) -> Medium {
          let body = clamp(1.0 - length(c.uvw - vec3f(0.5)) * 2.0, 0.0, 1.0);
          return Medium(body * 2.0, vec3f(0.0), vec3f(0.2, 2.0, 0.4) * body * c.params.heat);
        }`,
      });
      addVolume(draft, 'glow', glow.volume({ position: [0, 0.9, 1], halfSize: [0.7, 0.7, 0.7], values: { heat: 2 } }));
    },
  },
  {
    id: 'volumeGlass',
    build(draft) {
      addVolume(draft, 'haze', volumeOf([1.8, 0.8, 0.6], [0.2, 0.3, 1], true));
      draft.thing('pane', box(1.2, 1.2, 0.05), color('pane', [1, 1, 1], { roughness: 0.05, glass: { transmission: 1, thickness: 0.05 } }), [1.8, 0.8, 1.7]);
    },
  },
  {
    id: 'litParticles',
    build(draft) {
      draft.only('particles', [{ name: 'steam', capacity: 4, maxEmitters: 1, life: 250, size: 0.9, color: [1, 1, 1, 1], blend: 'premultiplied', lit: true }]);
      draft.lights.push(lamp([-0.4, 2, 1], [0.2, 0.4, 1]));
    },
    async attach(stage) { stage.scene.addEmitter('steam', { position: [-1, 1.5, 0.4] }).burst(1); },
  },
  {
    id: 'firstPerson',
    build(draft) { draft.mesh(buildMesh({ ...box(0.12, 0.12, 0.5), name: 'held', material: draft.material(color('held', [0.1, 0.8, 0.8])) })); },
    async attach(stage) {
      await stage.drive(createFirstPersonLayer(stage.scene, { visibility: 2, fovY: 0.9 }));
      // Along the camera's view, a little below and to the right of its middle.
      const held = stage.scene.add('held', { visibility: 2, position: [0.22, 3.55, 5.43] });
      held.position.set(0.22, 3.55, 5.43);
    },
  },
  {
    id: 'outline',
    build(draft) { draft.mesh(buildMesh({ ...block(), name: 'picked', material: draft.material(color('picked', [0.3, 0.3, 0.3])) })); },
    async attach(stage) {
      const outline = await stage.drive(createOutline(stage.scene));
      const picked: Instance = stage.scene.add('picked', { position: [1.3, 0.3, 0] });
      outline.createSet({ color: [1, 0, 1, 1], width: 3 }).select(picked);
    },
  },
  {
    id: 'viewTexture', build: (draft) => viewScreen(draft, 'mirrorTarget', 2.7),
    async attach(stage) { await addView(stage, { camera: otherCamera(stage), destination: targetOf(stage, 'mirrorTarget'), mask: 1 }); },
  },
  {
    id: 'viewClipped', build: (draft) => viewScreen(draft, 'clipTarget', -2.7),
    async attach(stage) {
      await addView(stage, { camera: otherCamera(stage), destination: targetOf(stage, 'clipTarget'), mask: 1, clip: [0, -1, 0, 1] });
    },
  },
  {
    id: 'viewCanvas',
    async attach(stage) { await addView(stage, { camera: otherCamera(stage), rect: { x: 0, y: 0, width: 80, height: 80 } }); },
  },
  { id: 'ambientOcclusion', build(draft) { draft.screen.push(...ambientOcclusion({ radius: 0.8 })); } },
  { id: 'screenReflections', build(draft) { draft.screen.push(...screenReflections()); } },
  { id: 'autoExposure', post: { autoExposure: true, adaptBrighter: 100, adaptDarker: 100, exposureCompensation: -1.5 } },
  { id: 'motionBlur', without: 'taa', post: { taa: true }, build(draft) { draft.screen.push(...motionBlur({ shutter: 2, compat: 'refuse' })); } },
  { id: 'smaa', build(draft) { draft.screen.push(...antialias({ method: 'smaa' })); } },
  { id: 'taa', post: { taa: true } },
  {
    id: 'upscaler', msaa: 1, post: { renderScale: 0.6 }, unseen: true,
    async attach(stage) {
      const upscaler: Upscaler = await stage.drive(createUpscaler(stage.scene));
      setProbe(stage, 'upscaler', () => (upscaler.active || upscaler.reason === 'webgl2' ? null : `inactive: ${upscaler.reason}`));
    },
    probe: (stage) => probeOf(stage, 'upscaler')(),
  },
  { id: 'depthOfField', post: { depthOfField: true, focusDistance: 4, aperture: 0.3 } },
  {
    id: 'background',
    async attach(stage) {
      const data = new Uint8Array(16 * 16 * 4);
      for (let i = 0; i < 256; i++) data.set([255, (i % 16) * 16, 0, 255], i * 4);
      await stage.drive(createBackground(stage.scene, { image: { width: 16, height: 16, data } }));
    },
  },
  {
    id: 'filmCurve',
    async attach(stage) {
      await stage.drive(createFilmCurve(stage.scene, { wgsl: 'fn film(color: vec3f) -> vec3f { return color.gbr; }' }));
    },
  },
  {
    id: 'exposureMeter', post: { autoExposure: true, adaptBrighter: 100, adaptDarker: 100, exposureCompensation: -1.5 },
    async attach(stage) { await stage.drive(createExposureMeter(stage.scene, { strength: 0.3, centerWeight: 1 })); },
  },
  {
    id: 'shapedLight',
    build(draft) {
      draft.lights.push(areaLight({ position: [1.5, 2.5, 0.5], direction: [0, -1, 0], width: 1.5, height: 0.8, color: [1, 0.2, 0.8], intensity: 25, range: 8 }));
    },
  },
  {
    id: 'shadowSlots',
    build(draft) { draft.lights.push(spot('slot lamp', -1.5, [0.2, 1, 0.3])); },
    async attach(stage) {
      const light = stage.scene.lights['slot lamp'];
      setShadowStrength(stage.scene, light, 0.5);
      setProbe(stage, 'shadowSlots', () => (hasShadow(stage.scene, light) ? null : 'the lamp holds no shadow views'));
    },
    probe: (stage) => probeOf(stage, 'shadowSlots')(),
  },
  {
    id: 'shadowDirector',
    build(draft) { draft.lights.push(spot('near lamp', 1.5, [1, 0.6, 0.1]), spot('far lamp', 2.8, [0.1, 0.6, 1])); },
    async attach(stage) {
      const lamps = [stage.scene.lights['near lamp'], stage.scene.lights['far lamp']];
      const director = createShadowDirector(stage.scene, { candidates: lamps });
      stage.each.push(() => director.update(stage.camera, 1 / 60));
      setProbe(stage, 'shadowDirector', () => (lamps.some((l) => hasShadow(stage.scene, l)) ? null : 'no lamp holds shadow views'));
    },
    probe: (stage) => probeOf(stage, 'shadowDirector')(),
  },
  {
    id: 'cloth',
    build(draft) {
      const sheet = { columns: 6, rows: 6, width: 0.9, height: 0.9, position: [0, 0, 0] as Vec };
      draft.mesh(clothMesh(sheet, { name: 'sheet', material: draft.material(color('sheet', [0.9, 0.9, 0.1], { doubleSided: true })) }));
    },
    async attach(stage) {
      const world = createClothWorld({ wind: [0, 0, 1], gust: 0 });
      const cloth = world.add({ columns: 6, rows: 6, width: 0.9, height: 0.9, position: [-0.9, 2.3, -0.2] });
      cloth.draw(stage.scene, 'sheet');
      stage.each.push(() => { world.step(1 / 60); world.write(); });
    },
  },
  {
    id: 'compute',
    build(draft) {
      const field = draft.texture(storageTexture({ width: 4, height: 4, depth: 4, name: 'field' }));
      draft.thing('computed', panel(), { name: 'computed', unlit: true, hook: 'composeField', hookTextures: { field } }, middle(6));
      draft.options.hooks = [...draft.options.hooks ?? [], {
        name: 'composeField', textures: ['field'], textureTypes: { field: '3d' },
        wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = textureSample(field, hookSampler, vec3f(0.5)).rgb; return o; }',
      }];
    },
    async attach(stage) {
      const field = stage.draft.textures.find((t) => t.name === 'field')!;
      await stage.drive(createCompute(stage.scene, {
        buffers: [], textures: { field: field as ReturnType<typeof storageTexture> },
        passes: [{ name: 'fill', buffers: {}, textures: { field: 'write' }, wgsl: 'fn compute(c: ComputeIn) { textureStore(field, c.cell, vec4f(0.1, 1.0, 0.2, 1.0)); }' }],
      }));
    },
  },
  {
    id: 'instanceFields',
    build(draft) {
      draft.only('instanceFields', { tint: 'vec3f' });
      draft.only('stretch', true);
      draft.options.hooks = [...draft.options.hooks ?? [], {
        name: 'composeTint', instance: { tint: 'vec3f' },
        wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.instance.tint; return o; }',
      }];
      draft.mesh(buildMesh({ ...block(), name: 'tinted', material: draft.material(color('tinted', [1, 1, 1], { hook: 'composeTint' })) }));
    },
    async attach(stage) {
      stage.scene.add('tinted', { position: front(4), scale: [-0.8, 1.6, 0.6], params: { tint: [0.1, 0.9, 0.9] } } as never);
    },
  },
  {
    id: 'vertexHook',
    build(draft) {
      draft.options.hooks = [...draft.options.hooks ?? [], {
        name: 'composeLift', maxDisplacement: 1, castShadows: true,
        wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, 0.6 + 0.3 * v.position.x, 0.0), v.normal, v.tangent); }',
      }];
      draft.thing('lifted', block(), color('lifted', [0.9, 0.5, 0.9], { hook: 'composeLift' }), front(5));
    },
  },
  {
    id: 'surfaceHook',
    build(draft) {
      const map = draft.texture(checker('hook map', 'color', [255, 0, 0, 255], [0, 255, 0, 255]));
      draft.options.hooks = [...draft.options.hooks ?? [], {
        name: 'composeSurface', textures: ['map'],
        wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = textureSample(map, hookSampler, s.uv).rgb; return o; }',
      }];
      draft.thing('patterned', block(), color('patterned', [1, 1, 1], { hook: 'composeSurface', hookTextures: { map } }), front(6));
    },
  },
  {
    id: 'lightHook',
    build(draft) {
      draft.options.hooks = [...draft.options.hooks ?? [], {
        name: 'composeLight',
        wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return vec3f(0.0, 0.3, 1.0) * l.color * l.shadow; }',
      }];
      draft.thing('bluelit', block(), color('bluelit', [1, 1, 1], { hook: 'composeLight' }), front(0));
    },
  },
  {
    id: 'bump',
    build(draft) {
      const height = draft.texture({ name: 'heights', usage: 'orm', image: { width: 4, height: 1, data: Uint8Array.from([0, 0, 0, 255, 255, 255, 0, 255, 0, 0, 0, 255, 255, 255, 0, 255]) } });
      draft.thing('bumped', panel(), color('bumped', [0.8, 0.8, 0.8], { bump: { texture: height, factor: 0.3 } } as Partial<MaterialDesc>), onWall(0));
    },
  },
  {
    id: 'occlusionMap',
    build(draft) {
      const map = draft.texture(checker('occlusion checker', 'orm', [0, 255, 255, 255], [255, 255, 255, 255]));
      draft.thing('shaded', panel(), color('shaded', [0.9, 0.9, 0.9], { occlusion: { texture: map }, occlusionStrength: 1 } as Partial<MaterialDesc>), onWall(1));
    },
  },
  {
    // There is no stencil state for a material; depth states are what stands in its place.
    id: 'depthStates',
    build(draft) {
      draft.thing('seeThrough', panel(), color('seeThrough', [1, 0.1, 0.1], { depthTest: false, depthWrite: false, alphaMode: 'blend', alpha: 0.5 } as Partial<MaterialDesc>), [-2.1, 0.5, -2]);
    },
  },
  {
    id: 'alphaToCoverage', msaa: 4,
    build(draft) {
      const map = draft.texture(checker('coverage checker', 'color', [255, 255, 255, 255], [255, 255, 255, 0]));
      draft.thing('covered', panel(), color('covered', [0.2, 1, 0.2], { colorTexture: map, alphaMode: 'mask', alphaToCoverage: true }), onWall(2));
    },
  },
  {
    id: 'alphaHash',
    build(draft) {
      const map = draft.texture(checker('hash checker', 'color', [255, 255, 255, 200], [255, 255, 255, 40]));
      draft.thing('hashed', panel(), color('hashed', [1, 0.6, 0.1], { colorTexture: map, alphaMode: 'mask', alphaHash: true }), onWall(3));
    },
  },
  {
    id: 'sceneEdit',
    build(draft) { draft.options.editable = true; },
    async attach(stage) {
      const edit = stage.scene.edit();
      const at = edit.addMaterials([color('added', [0.1, 1, 0.9])]);
      const mesh = edit.addMeshes([buildMesh({ ...block(), name: 'added', material: 0 })]);
      edit.addStatics([{ mesh, materials: [at], position: middle(1) }]);
      await stage.drive(edit.commit());
    },
  },
  {
    id: 'streamedRegion',
    build(draft) { draft.options.editable = true; },
    async attach(stage) {
      const target = createSceneStreamTarget(stage.scene);
      await stage.drive(target.show(0, 0, {
        textures: [], textureKeys: [], materials: [color('streamed', [1, 0.2, 0.6])],
        meshes: [buildMesh({ ...block(), name: 'streamed', material: 0 })], statics: [{ mesh: 0, position: middle(4) }],
      } as never, -1, new AbortController().signal));
    },
  },
  {
    id: 'morph',
    build(draft) {
      const shape = block(), count = shape.positions.length / 3;
      const made = buildMesh({ ...shape, name: 'morphed', material: draft.material(color('morphed', [0.6, 1, 0.3])) }) as Mutable<MeshDesc>;
      // One target that moves every vertex up: two words a vertex, snorm16 x, y, z over its scale.
      const deltas = new Int16Array(count * 4);
      for (let v = 0; v < count; v++) deltas[v * 4 + 1] = 32767;
      made.morph = { targetCount: 1, attributes: 1, deltas: new Uint8Array(deltas.buffer), scales: [1, 0, 0], weights: [0.8] };
      made.aabbMax = [made.aabbMax[0], made.aabbMax[1] + 1, made.aabbMax[2]] as MeshDesc['aabbMax'];
      draft.statics.push({ mesh: draft.mesh(made), position: front(2) });
    },
  },
  {
    id: 'skinning',
    build(draft) {
      const shape = block(), count = shape.positions.length / 3;
      draft.mesh(buildMesh({
        ...shape, name: 'skinned', material: draft.material(color('skinned', [0.3, 0.9, 0.5])),
        joints: new Uint8Array(count * 4), weights: Float32Array.from({ length: count * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)),
      }));
    },
    async attach(stage) {
      const clip = createClip(moving, {
        name: 'up', skeleton: 0, duration: 1,
        trackKeyCount: Uint32Array.of(1), trackFirstTime: Uint32Array.of(0),
        channelJoint: Uint16Array.of(0), channelPath: Uint8Array.of(0), channelInterpolation: Uint8Array.of(1),
        channelTrack: Uint32Array.of(0), channelFirstValue: Uint32Array.of(1),
        data: Float32Array.of(0, 0, 0.9, 0),
      });
      const world = createAnimWorld();
      const actor = world.add(moving, { graph: compileGraph({ layers: [{ states: { up: 'up' } }] }, moving, [clip]), sink: stage.scene });
      stage.scene.add('skinned', { position: front(1), jointOffset: actor.jointOffset });
      stage.each.push(() => world.update(1 / 60));
    },
  },
  {
    id: 'clusterLod',
    build(draft) {
      const material = draft.material(color('cluster', [0.9, 0.3, 0.9]));
      draft.statics.push({ mesh: draft.mesh(buildClusterMesh({ ...sphere(0.4, 48, 32), name: 'cluster', material })), position: front(3) });
    },
  },
  {
    id: 'lines',
    build(draft) { draft.options.lines = true; },
    async attach(stage) {
      stage.scene.createLines({ kind: 'strip', positions: [-3, 0.2, 2.8, -1, 2.4, 1, 1, 0.2, 2.8, 3, 2.4, 1], color: [1, 1, 0, 1], size: 4 });
    },
  },
  {
    id: 'guides',
    build(draft) { draft.options.lines = true; },
    async attach(stage) {
      const guides = await stage.drive(stage.scene.createGuides());
      const boxed: Instance = stage.scene.add('mover', { position: [-0.6, 0.6, 1.4] });
      guides.bounds(boxed, { color: [0, 1, 1, 1], width: 3 });
    },
  },
  {
    id: 'videoTexture',
    build(draft) {
      const data = new Uint8Array(16 * 16 * 4).fill(30);
      const picture = draft.texture({ name: 'film', usage: 'color', image: { width: 16, height: 16, data } });
      draft.thing('tv', panel(), { name: 'tv', unlit: true, colorTexture: picture }, onWall(4));
    },
    async attach(stage) {
      const index = stage.draft.textures.findIndex((t) => t.name === 'film');
      const video = createVideoTexture(stage.engine, stage.scene, index, 'frames');
      const source = new OffscreenCanvas(16, 16), paint = source.getContext('2d')!;
      paint.fillStyle = '#20f0f0';
      paint.fillRect(0, 0, 16, 16);
      stage.each.push((frame) => video.push(new VideoFrame(source, { timestamp: frame * 1000 })));
      setProbe(stage, 'videoTexture', () => (video.uploads > 0 ? null : `no frame copied (${video.status})`));
    },
    probe: (stage) => probeOf(stage, 'videoTexture')(),
  },
  {
    id: 'readback', unseen: true,
    async attach(stage) {
      const readback = createReadback(stage.engine, stage.scene);
      let state = 'no answer yet';
      readback.read({ rect: { x: 100, y: 100, width: 16, height: 16 } }).then(
        ({ data }) => { state = new Uint8Array(data.buffer).some((v) => v !== 0) ? '' : 'read only zeros'; },
        (error: Error) => { state = error.message; },
      );
      setProbe(stage, 'readback', () => state || null);
    },
    probe: (stage) => probeOf(stage, 'readback')(),
  },
  {
    id: 'passTimes', unseen: true,
    async attach(stage) {
      const times = await stage.drive(createPassTimes(stage.scene));
      setProbe(stage, 'passTimes', () => (Number.isFinite(times.engine.main) ? null : 'engine.main is not a number'));
    },
    probe: (stage) => probeOf(stage, 'passTimes')(),
  },
];

function addVolume(draft: Draft, name: string, volume: object): void {
  draft.options.volumes = { ...draft.options.volumes as object, [name]: volume } as SceneOptions['volumes'];
}
