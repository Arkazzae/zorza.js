// Public entry point (ARCHITECTURE §10). Games never touch GPUDevice: they
// create scenes from content, spawn dynamic instances, and per frame write
// transforms, tints, joints, lights and light-layer intensities through
// methods that store into engine-owned typed arrays.
//
//   const engine = await createEngine(canvas, { tier: 'high' })
//   const scene  = await engine.createScene(content)   // static world → chunked bundles
//   const crate  = scene.spawn('crate')                 // dynamic instance
//   const camera = engine.createCamera()
//   engine.start(scene, camera, (dt, t) => game.update(dt, t))
//
// Content comes from src/asset/pack-reader.ts (Pack.content(), placeModel())
// or from any other producer of SceneContent.

import { createGpu, type GpuOptions } from './gpu/gpu.ts';
import type { Caps } from './gpu/caps.ts';
import { createClock, tick, type Clock } from './core/clock.ts';
import { fail } from './core/assert.ts';
import { createCamera, type Camera } from './scene/camera.ts';
import {
  allocateJoints, createRenderScene, createRenderer, finishFrameStats, markJoints, renderFrame,
  type RenderScene, type Renderer, type SceneOptions,
} from './render/renderer.ts';
import { markDirty, markDirtyRange, setDynamicTint, setDynamicVisible, spawnDynamic, type SpawnOptions } from './render/dynamic-draws.ts';
import { setLightDirection, setLightPosition, writeLight } from './render/lights.ts';
import type { LightCulling } from './render/cluster-lights.ts';
import { knobsFor, type QualityKnobs, type Tier } from './render/quality.ts';
import type { LightDesc, SceneContent } from './render/content-types.ts';
import type { Stats } from './render/stats.ts';
import { LIGHT_LAYERS } from './render/frame-uniforms.ts';
import type { PostSettings } from './render/post-settings.ts';
import { setColorLut } from './render/post-chain.ts';
import type { ColorLut } from './render/post-lut.ts';

export type { SceneContent, MeshDesc, TextureDesc, MaterialDesc, StaticInstanceDesc, LightDesc, LightmapSetDesc } from './render/content-types.ts';
export type { Camera } from './scene/camera.ts';
export type { Stats, CpuSplit } from './render/stats.ts';
export type { Tier, QualityKnobs } from './render/quality.ts';
export type { SceneOptions } from './render/renderer.ts';
export type { SpawnOptions } from './render/dynamic-draws.ts';
export type { LightKind, ShadowDesc } from './render/content-types.ts';
export type { LightCulling } from './render/cluster-lights.ts';
export { lookAt, updateCamera } from './scene/camera.ts';
export type { PostSettings, ToneMapper } from './render/post-settings.ts';
export { createPostSettings } from './render/post-settings.ts';
export type { ColorLut } from './render/post-lut.ts';
export { generateLut, lutFromImage, lutFromStrip, neutralLut, neutralStrip } from './render/post-lut.ts';

export interface EngineOptions {
  tier?: Tier;
  /** Every simulation step advances exactly this many seconds (deterministic runs). */
  fixedDt?: number;
  /** Disable timestamp queries even when available. */
  timestamps?: boolean;
  onError?: (message: string) => void;
  gpu?: Omit<GpuOptions, 'onError'>;
}

export interface Scene {
  /** Spawns a dynamic instance of a mesh (by index or name); storage grows as needed. Returns a handle. */
  spawn(mesh: number | string, options?: SpawnOptions): number;
  setTransform(handle: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, scale: number): void;
  setPosition(handle: number, px: number, py: number, pz: number): void;
  /**
   * Bulk access for many movers: 8 floats per handle, [px, py, pz, scale, qx, qy, qz, qw]
   * at transforms[handle * 8]. Write them, then call markMoved for the range. The array is
   * replaced when spawning grows storage, so read it after spawning.
   */
  readonly transforms: Float32Array;
  markMoved(firstHandle: number, count: number): void;
  setTint(handle: number, r: number, g: number, b: number, a: number): void;
  setVisible(handle: number, visible: boolean): void;
  /** Intensity multiplier of light layer 0–7 (direct and baked light). */
  setLayerIntensity(layer: number, value: number): void;
  /** Adds or replaces light i (0 ≤ i < SceneOptions.maxLights). */
  setLight(index: number, light: LightDesc): void;
  setLightPosition(light: number, x: number, y: number, z: number): void;
  /** Points a spot light's axis, or the direction a directional light travels, along (x, y, z). */
  setLightDirection(light: number, x: number, y: number, z: number): void;
  /**
   * Local light lookup ('auto' | 'flat' | 'clustered', from SceneOptions.lightCulling; may be changed
   * at any time). 'clustered' needs cluster buffers, which a scene has when it was created with
   * 'clustered' or with a light capacity of at least CLUSTER_THRESHOLD.
   */
  lightCulling: LightCulling;
  /** Reserves `count` joint matrices; returns the first joint index for SpawnOptions.jointOffset. */
  allocateJoints(count: number): number;
  /** Joint matrices, 12 floats (three rows of a 3×4) per joint. Write, then markJoints. Replaced when allocateJoints grows it. */
  readonly joints: Float32Array;
  markJoints(first: number, count: number): void;
  exposure: number;
  envIntensity: number;
  /**
   * Background where nothing is drawn: linear scene-referred RGB (three numbers; write the
   * components), exposed and tone-mapped like the scene. Default (0.012, 0.010, 0.009).
   */
  readonly clearColor: Float64Array;
  meshIndex(name: string): number;
  /** Renderer-internal state (for tools and tests). */
  readonly internal: RenderScene;
}

export interface Engine {
  readonly stats: Stats;
  readonly knobs: QualityKnobs;
  readonly caps: Caps;
  readonly clock: Clock;
  /**
   * Post-processing and internal resolution: tone mapper, bloom, colour grading, vignette, grain,
   * dither, auto exposure, depth of field, dynamic resolution (ARCHITECTURE §7). A plain record:
   * write its fields at any time; they apply from the next frame.
   */
  readonly post: PostSettings;
  /** Replaces the colour-grading LUT (null = neutral). Uploads; call at load or on a scene change, not per frame. */
  setColorLut(lut: ColorLut | null): void;
  createScene(content: SceneContent, options?: SceneOptions): Promise<Scene>;
  createCamera(fovY?: number, near?: number): Camera;
  /** Sets the canvas backing store from CSS size × devicePixelRatio (capped by the tier). */
  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void;
  /** Advances the clock and renders one frame (for games that own their loop). */
  frame(scene: Scene, camera: Camera, now: number, update?: (dt: number, time: number) => void): void;
  /** Runs the requestAnimationFrame loop. `after` runs once the frame is submitted. */
  start(scene: Scene, camera: Camera, update?: (dt: number, time: number) => void, after?: () => void): void;
  stop(): void;
}

function wrapScene(renderer: Renderer, internal: RenderScene): Scene {
  const dyn = internal.dynamic;
  const scene: Scene = {
    internal,
    get joints() { return internal.joints; },
    get transforms() { return dyn.transforms; },
    clearColor: internal.clearColor,
    exposure: 1,
    envIntensity: 1,
    spawn(mesh, options) {
      const index = typeof mesh === 'string' ? scene.meshIndex(mesh) : mesh;
      return spawnDynamic(dyn, internal.arena, internal.materials, index, options);
    },
    setTransform(h, px, py, pz, qx, qy, qz, qw, s) {
      const t = dyn.transforms, o = h * 8;
      t[o] = px; t[o + 1] = py; t[o + 2] = pz; t[o + 3] = s;
      t[o + 4] = qx; t[o + 5] = qy; t[o + 6] = qz; t[o + 7] = qw;
      markDirty(dyn, h);
    },
    setPosition(h, px, py, pz) {
      const t = dyn.transforms, o = h * 8;
      t[o] = px; t[o + 1] = py; t[o + 2] = pz;
      markDirty(dyn, h);
    },
    markMoved(first, count) {
      markDirtyRange(dyn, first, count);
    },
    setTint(h, r, g, b, a) {
      setDynamicTint(dyn, h, r, g, b, a);
    },
    setVisible(h, v) {
      setDynamicVisible(dyn, h, v);
    },
    setLayerIntensity(layer, value) {
      if (layer >= 0 && layer < LIGHT_LAYERS) internal.layers[layer] = value;
    },
    setLight(index, light) {
      writeLight(internal.lights, index, light);
    },
    setLightPosition(light, x, y, z) {
      setLightPosition(internal.lights, light, x, y, z);
    },
    setLightDirection(light, x, y, z) {
      setLightDirection(internal.lights, light, x, y, z);
    },
    get lightCulling() { return internal.clusters.mode; },
    set lightCulling(mode: LightCulling) { internal.clusters.mode = mode; },
    allocateJoints(count) {
      return allocateJoints(renderer, internal, count);
    },
    markJoints(first, count) {
      markJoints(internal, first, count);
    },
    meshIndex(name) {
      const i = internal.arena.names.get(name);
      if (i === undefined) fail(`no mesh named ${name}`);
      return i;
    },
  };
  return scene;
}

export async function createEngine(canvas: HTMLCanvasElement | OffscreenCanvas, options: EngineOptions = {}): Promise<Engine> {
  const knobs = knobsFor(options.tier);
  const gpu = await createGpu(canvas, { ...options.gpu, onError: options.onError });
  const renderer: Renderer = await createRenderer(gpu, knobs, { timestamps: options.timestamps });
  const stats = renderer.stats;
  stats.tier = options.tier ?? 'high';
  const clock = createClock(options.fixedDt ?? 0);
  const time = { time: 0, dt: 0, frame: 0 };
  let running = false, raf = 0;
  let loopScene: Scene | null = null, loopCamera: Camera | null = null;
  let loopUpdate: ((dt: number, time: number) => void) | undefined;
  let loopAfter: (() => void) | undefined;

  const frame = (scene: Scene, camera: Camera, now: number, update?: (dt: number, time: number) => void): void => {
    tick(clock, now);
    const t0 = performance.now();
    if (update) update(clock.dt, clock.time);
    const t1 = performance.now();
    const rs = scene.internal;
    rs.exposure = scene.exposure;
    rs.envIntensity = scene.envIntensity;
    time.time = clock.time; time.dt = clock.dt; time.frame = clock.frame;
    renderFrame(renderer, rs, camera, time);
    const t2 = performance.now();
    stats.cpuMs.update = t1 - t0;
    stats.cpuMs.total = t2 - t0;
    finishFrameStats(renderer, clock);
  };

  const loop = (now: number): void => {
    if (!running) return;
    raf = requestAnimationFrame(loop);
    frame(loopScene!, loopCamera!, now, loopUpdate);
    if (loopAfter) loopAfter();
  };

  return {
    stats, knobs, caps: gpu.caps, clock,
    post: renderer.post.settings,
    setColorLut(lut) {
      setColorLut(renderer.device, renderer.mem, renderer.post, lut);
    },
    async createScene(content, sceneOptions) {
      const internal = await createRenderScene(renderer, content, sceneOptions);
      stats.sceneBuildMs = internal.buildMs;
      return wrapScene(renderer, internal);
    },
    createCamera(fovY, near) {
      return createCamera(fovY, near);
    },
    resize(cssWidth, cssHeight, devicePixelRatio) {
      const dpr = Math.min(devicePixelRatio || 1, knobs.maxDpr);
      const w = Math.max(1, Math.round(cssWidth * dpr)), h = Math.max(1, Math.round(cssHeight * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
    },
    frame,
    start(scene, camera, update, after) {
      loopScene = scene; loopCamera = camera; loopUpdate = update; loopAfter = after;
      if (running) return;
      running = true;
      raf = requestAnimationFrame(loop);
    },
    stop() {
      running = false;
      cancelAnimationFrame(raf);
    },
  };
}
