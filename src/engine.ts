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
//   scene.despawn(crate)                                // gone at this frame's flush
//
// Content comes from src/asset/pack-reader.ts (Pack.content(), placeModel())
// or from any other producer of SceneContent.
//
// Every frame (ARCHITECTURE §15): the game's update → the removal flush →
// the attachment resolver → the renderer (uploads, culling, passes) → the
// anchor projection.

import { createGpu, type GpuOptions } from './gpu/gpu.ts';
import type { Caps } from './gpu/caps.ts';
import { createClock, tick, type Clock } from './core/clock.ts';
import { fail } from './core/assert.ts';
import { createCamera, type Camera } from './scene/camera.ts';
import {
  allocateJoints, createRenderScene, createRenderer, finishFrameStats, freeJoints, markJoints, renderFrame,
  type RenderScene, type Renderer, type SceneOptions,
} from './render/renderer.ts';
import {
  despawnDynamic, handleEpoch, isAliveSince, liveSlot, markDirty, markDirtyRange, setDynamicTint, setDynamicVisible, spawnDynamic,
  type SpawnOptions,
} from './render/dynamic-draws.ts';
import {
  attach, createAttachments, detach, ensureSlots, parentOf, resolveAttachments, setOffset, type AttachOptions, type Attachments,
} from './scene/attachments.ts';
import { flushRemovals } from './scene/lifecycle.ts';
import {
  addInstanceAnchor, addWorldAnchor, createAnchors, projectAnchors, removeAnchor, setAnchorPosition, type Anchors,
} from './ui/anchors.ts';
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
export type { AttachOptions, Attachments, JointSource } from './scene/attachments.ts';
export { MAX_ATTACH_DEPTH } from './scene/attachments.ts';
export type { Anchors, AnchorElement, AnchorElements } from './ui/anchors.ts';
export {
  ANCHOR_FIELDS, A_DEPTH, A_VISIBLE, A_X, A_Y, anchorOffset, applyAnchorElements, bindAnchorElement, createAnchorElements, isAnchorAlive,
  rebindAnchorElement,
} from './ui/anchors.ts';
export { DEFAULT_MAX_INSTANCES } from './core/handle.ts';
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
  /**
   * Spawns a dynamic instance of a mesh (by index or name) and returns its handle (slot and
   * generation, src/core/handle.ts). Reuses the slot of a removed instance when one is free
   * (allocation-free then); storage grows only when none is.
   *
   * Handles are small integers, so a slot's handles repeat after `generationLimit` reuses of that
   * slot (16 383 with the default maxInstances; free slots are reused oldest first, per kind of
   * mesh). A handle kept across that many reuses may name a newer instance, and isAlive cannot
   * tell: drop handles of things you remove, re-check kept ones with isAlive more often than that,
   * or keep handleEpoch(handle) with a handle you keep for long and test it with isAliveSince.
   */
  spawn(mesh: number | string, options?: SpawnOptions): number;
  /** SceneOptions.maxInstances as used (the handle's slot bits allow this many live instances). */
  readonly maxInstances: number;
  /** Reuses of one slot before its handles repeat. */
  readonly generationLimit: number;
  /**
   * Removes an instance. The handle is dead from this call on (isAlive is false and every call
   * with it is a no-op); the instance disappears at this frame's flush, after the update and
   * before uploads, where its attachments follow their policies. O(1). False for a dead handle.
   */
  despawn(handle: number): boolean;
  isAlive(handle: number): boolean;
  /**
   * The epoch of a live handle (−1 for a dead one): how many times its slot's handles had
   * repeated when the instance was spawned. Store it next to a handle you keep for long.
   */
  handleEpoch(handle: number): number;
  /**
   * Like isAlive, and also false when the handle now names a later instance that reused the
   * slot after its handles repeated: `epoch` is what handleEpoch returned while this one lived.
   * Exact until 2^31 − 1 spawns into one slot. O(1), allocation-free.
   */
  isAliveSince(handle: number, epoch: number): boolean;
  /** Transform slot of a live handle (for `transforms` and `markMoved`), or −1. */
  slotOf(handle: number): number;
  /** Live instances. */
  readonly instancesAlive: number;
  setTransform(handle: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, scale: number): void;
  setPosition(handle: number, px: number, py: number, pz: number): void;
  /**
   * Bulk access for many movers: 8 floats per slot, [px, py, pz, scale, qx, qy, qz, qw]
   * at transforms[slotOf(handle) * 8]. Write them, then call markMoved for the slot range. The
   * array is replaced when spawning grows storage, so read it after spawning. Attached children
   * are written by the resolver; move them through their offset.
   */
  readonly transforms: Float32Array;
  markMoved(firstSlot: number, count: number): void;
  setTint(handle: number, r: number, g: number, b: number, a: number): void;
  /**
   * Shows or hides an instance; hiding a shadow caster refreshes the cached shadow views that held
   * it, and showing one refreshes the views that hold it then.
   */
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
  /** Reserves `count` joint matrices (identity); returns the first joint index for SpawnOptions.jointOffset. Reuses freed ranges first. */
  allocateJoints(count: number): number;
  /** Gives joints back to the allocator (freeing twice or a range never allocated is ignored). */
  freeJoints(first: number, count: number): void;
  /** Joint matrices, 12 floats (three rows of a 3×4) per joint. Write, then markJoints. Replaced when allocateJoints grows it. */
  readonly joints: Float32Array;
  markJoints(first: number, count: number): void;
  /**
   * Attaches `child` to `parent` (handles) with a local offset, or to a joint of the animated instance
   * that skins `parent` (options.joint). The resolver then writes the child's transform every frame
   * its parent moves. False (nothing done) when either handle is dead.
   */
  attach(child: number, parent: number, options?: AttachOptions): boolean;
  /** Detaches a child where it is (its world transform does not change). */
  detach(child: number): boolean;
  /** New offset for an attached child: px, py, pz, scale, qx, qy, qz, qw. */
  setAttachmentOffset(child: number, offset: ArrayLike<number>): boolean;
  /** Parent handle of an attached child, else 0. */
  parentOf(child: number): number;
  /** Anchors for HTML interfaces, projected every frame after rendering (src/ui/anchors.ts): read `anchors.out`. */
  readonly anchors: Anchors;
  /** An anchor at a world position; returns its handle. */
  addAnchor(x: number, y: number, z: number): number;
  /** An anchor following an instance at (x, y, z) in its local space; invisible once the instance is removed. */
  addInstanceAnchor(instance: number, x: number, y: number, z: number): number;
  setAnchorPosition(anchor: number, x: number, y: number, z: number): void;
  removeAnchor(anchor: number): void;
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
  /** The attachment table (for tools and tests). */
  readonly attachments: Attachments;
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
  const att = createAttachments();
  ensureSlots(att, dyn.capacity);
  const anchors = createAnchors();
  const scene: Scene = {
    internal, attachments: att, anchors,
    get joints() { return internal.joints; },
    get transforms() { return dyn.transforms; },
    clearColor: internal.clearColor,
    get instancesAlive() { return dyn.alive; },
    maxInstances: dyn.maxSlots - 1,
    generationLimit: dyn.genLimit,
    exposure: 1,
    envIntensity: 1,
    spawn(mesh, options) {
      const index = typeof mesh === 'string' ? scene.meshIndex(mesh) : mesh;
      return dyn.handles[spawnDynamic(dyn, internal.arena, internal.materials, index, options)];
    },
    despawn(h) {
      return despawnDynamic(dyn, h);
    },
    isAlive(h) {
      return liveSlot(dyn, h) >= 0;
    },
    handleEpoch(h) {
      return handleEpoch(dyn, h);
    },
    isAliveSince(h, epoch) {
      return isAliveSince(dyn, h, epoch);
    },
    slotOf(h) {
      return liveSlot(dyn, h);
    },
    setTransform(h, px, py, pz, qx, qy, qz, qw, s) {
      const slot = liveSlot(dyn, h);
      if (slot < 0) return;
      const t = dyn.transforms, o = slot * 8;
      t[o] = px; t[o + 1] = py; t[o + 2] = pz; t[o + 3] = s;
      t[o + 4] = qx; t[o + 5] = qy; t[o + 6] = qz; t[o + 7] = qw;
      markDirty(dyn, slot);
    },
    setPosition(h, px, py, pz) {
      const slot = liveSlot(dyn, h);
      if (slot < 0) return;
      const t = dyn.transforms, o = slot * 8;
      t[o] = px; t[o + 1] = py; t[o + 2] = pz;
      markDirty(dyn, slot);
    },
    markMoved(first, count) {
      markDirtyRange(dyn, first, count);
    },
    setTint(h, r, g, b, a) {
      const slot = liveSlot(dyn, h);
      if (slot >= 0) setDynamicTint(dyn, slot, r, g, b, a);
    },
    setVisible(h, v) {
      const slot = liveSlot(dyn, h);
      if (slot >= 0) setDynamicVisible(dyn, internal.arena, slot, v);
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
    freeJoints(first, count) {
      freeJoints(internal, first, count);
    },
    markJoints(first, count) {
      markJoints(internal, first, count);
    },
    attach(child, parent, options) {
      return attach(att, dyn, child, parent, options);
    },
    detach(child) {
      return detach(att, dyn, child);
    },
    setAttachmentOffset(child, offset) {
      return setOffset(att, dyn, child, offset);
    },
    parentOf(child) {
      return parentOf(att, dyn, child);
    },
    addAnchor(x, y, z) {
      return addWorldAnchor(anchors, x, y, z);
    },
    addInstanceAnchor(instance, x, y, z) {
      return addInstanceAnchor(anchors, instance, x, y, z);
    },
    setAnchorPosition(anchor, x, y, z) {
      setAnchorPosition(anchors, anchor, x, y, z);
    },
    removeAnchor(anchor) {
      removeAnchor(anchors, anchor);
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
  // Canvas CSS size from the last resize (anchors are in CSS pixels); the backing store until then.
  let cssWidth = canvas.width, cssHeight = canvas.height;

  const frame = (scene: Scene, camera: Camera, now: number, update?: (dt: number, time: number) => void): void => {
    tick(clock, now);
    const t0 = performance.now();
    if (update) update(clock.dt, clock.time);
    const t1 = performance.now();
    const rs = scene.internal, dyn = rs.dynamic, att = scene.attachments;
    // The removal point, then children follow their parents, before anything is uploaded. A frame
    // with nothing queued and no attachment rows (nor last frame's resolver state to clear) makes
    // no call and reads the clock no more often than before lifecycles: four comparisons.
    let t2 = t1;
    if (dyn.pendingCount > 0 || att.count > 0 || att.visited !== 0 || dyn.parentMoves !== 0) {
      flushRemovals(dyn, rs.arena, att);
      resolveAttachments(att, dyn);
      t2 = performance.now();
    }
    rs.exposure = scene.exposure;
    rs.envIntensity = scene.envIntensity;
    time.time = clock.time; time.dt = clock.dt; time.frame = clock.frame;
    renderFrame(renderer, rs, camera, time);
    const t3 = performance.now();
    // The camera is final now (renderFrame updated it for the canvas aspect).
    const anchors = scene.anchors;
    let t4 = t3;
    if (anchors.alive > 0) {
      projectAnchors(anchors, camera, dyn, cssWidth, cssHeight);
      t4 = performance.now();
    } else anchors.visible = 0;
    stats.cpuMs.update = t1 - t0;
    stats.cpuMs.lifecycle = (t2 - t1) + (t4 - t3);
    stats.cpuMs.total = t4 - t0;
    stats.attachments = att.count;
    stats.attachmentsVisited = att.visited;
    stats.attachmentsResolved = att.resolved;
    stats.anchors = anchors.alive;
    stats.anchorsVisible = anchors.visible;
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
    resize(width, height, devicePixelRatio) {
      cssWidth = width > 0 ? width : 1; cssHeight = height > 0 ? height : 1;
      const dpr = Math.min(devicePixelRatio || 1, knobs.maxDpr);
      const w = Math.max(1, Math.round(width * dpr)), h = Math.max(1, Math.round(height * dpr));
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
