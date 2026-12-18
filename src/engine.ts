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
//   scene.destroy()                                     // the level ends: everything it owns is released
//   engine.destroy()                                    // the page drops the canvas: nothing of the engine stays
//
// Content comes from src/asset/pack-reader.ts (Pack.content(), placeModel()),
// from buildMesh / buildMeshes (src/asset/mesh-builder.ts) for geometry made
// in code, from models of primitives (createModel, geometry.box, …;
// src/asset/geometry.ts), or from any other producer of SceneContent.
//
// Every frame (ARCHITECTURE §15): the game's update → the removal flush →
// the attachment resolver → the renderer (uploads, culling, passes) → the
// label projection.
//
// Ownership (ARCHITECTURE §5, §10): a scene creates its GPU objects into a
// memory scope of its own, a child of the engine's (src/gpu/resources.ts), so
// scene.destroy() releases exactly what the scene owns and engine.destroy()
// the rest. A destroyed scene's or engine's object keeps no reference to what
// it held: every method reaches the state through one variable that destroy
// sets to null.

import type { AddOptions, Instance } from './scene/instance.ts';
import type { GpuOptions } from './gpu/gpu.ts';
import { openBackend, type Backend, type BackendFailure, type BackendPreference } from './gpu/backend.ts';
import type { Caps } from './gpu/caps.ts';
import { MAX_HANDLE_SLOTS } from './core/handle.ts';
import { createClock, tick, type Clock } from './core/clock.ts';
import { fail } from './core/assert.ts';
import { CanvasSize, followsCanvas } from './core/canvas-size.ts';
import type { InstanceTransform } from './scene/instance-transform.ts';
import { createCamera, type Camera, type CameraOptions } from './scene-contract/camera.ts';
import type { RenderScene, SceneOptions as RenderSceneOptions } from './render/renderer.ts';
import { checkLightCulling, takeRenderOutput, type RenderBackend, type SceneCore } from './render/backend.ts';
import { CANVAS, type ViewRect } from './scene-contract/views.ts';
import type { EngineViews } from './engine-views.ts';
import type { FrameQueue } from './engine-frame-queue.ts';
export type { FrameCompletion, FrameQueue } from './engine-frame-queue.ts';
import type { WebGpuBackend } from './render/webgpu-backend.ts';
import type { Emitter, EmitterOptions, ParticleKinds, Particles } from './fx/particles.ts';
import type { Water, WaterScene } from './render/water.ts';
import type { ParticleSystemCore } from './fx/particle-system.ts';
import type { GlBackend } from './render/gl/renderer.ts';
import type { GlRenderScene } from './render/gl/scene.ts';
import type { SpawnOptions as DrawSpawnOptions } from './render/dynamic-draws.ts';
import { resolveAttachments, type AttachOptions, type Attachments } from './scene/attachments.ts';
import { flushRemovals } from './scene/lifecycle.ts';
import type { EditQueue, SceneEdit } from './scene/edits.ts';
import { sceneEditors } from './scene/scene-editors.ts';
import type { MeshHit, PickOptions } from './scene/mesh-picking.ts';
import type { PickViewport, PrimitiveHit } from './scene/primitive-picking.ts';
import type { LabelHost } from './ui/labels.ts';
import type { LightCulling } from './render/cluster-lights.ts';
import { knobsFor, type QualityKnobs, type Tier } from './render/quality.ts';
import type { LightDesc, NamedContent, SceneContent, TextureSlot } from './scene-contract/content-types.ts';
import type { Light } from './scene/light-object.ts';
import type { ModelSceneContent } from './asset/load-model.ts';
import type { Stats } from './render/stats.ts';
import type { PostSettings } from './render/post-settings.ts';
import type { ColorLut } from './render/post-lut.ts';
import type { Fog } from './render/fog.ts';
import type { IrradianceGridCaps, IrradianceGridChange } from './render/irradiance-grid.ts';
import type { Ambient } from './render/ambient.ts';
import type { Environment, EnvironmentOptions, EnvironmentSource } from './render/environments.ts';
import type { BodyPoseSource } from './scene/body-bindings.ts';
import type { LineSet, LineSetOptions } from './render/line-pass.ts';
import type { LinesDesc } from './render/lines.ts';
import type { VolumeDensityRegion } from './render/volume-density.ts';
import type { VolumeCapabilities, VolumeMedium, VolumePose } from './render/volume-fields.ts';

export type {
  SceneContent, MeshDesc, MorphDesc, SubmeshDesc, TextureDesc, MaterialDesc, MaterialSampler, StaticInstanceDesc, LightDesc, LightmapSetDesc,
  TextureSlot, Named, NamedContent,
} from './scene-contract/content-types.ts';
export type { Light, LightFields } from './scene/light-object.ts';
export type { LiveVector } from './scene/live-vector.ts';
export { buildMesh, buildMeshes } from './asset/mesh-builder.ts';
export { impostorQuad } from './asset/impostor-mesh.ts';
export { ALL_VISIBILITY, CANVAS, DEFAULT_VISIBILITY, viewAt, toOutputPixels, type ViewRect } from './scene-contract/views.ts';
export type { MeshInput, SubmeshInput } from './asset/mesh-builder.ts';
export type { TextureImage, TexturePixels } from './scene-contract/content-types.ts';
export type { BlockFormat, CompressedLevels } from './gpu/texture-levels.ts';
export type { LinesDesc, PrimitiveKind } from './render/lines.ts';
export type { VolumeDensityRegion, VolumeGridSize } from './render/volume-density.ts';
export type { VolumeCapabilities, VolumeDesc, VolumeDetail, VolumeMedium, VolumePose } from './render/volume-fields.ts';
export type { LineSet, LineSetHook, LineSetOptions } from './render/line-pass.ts';
export { normalMapFromHeight } from './render/normal-map.ts';
export type { HeightPixels, HeightSource, NormalMapOptions } from './render/normal-map.ts';
// Primitives (geometry.box, geometry.sphere, …), curves and models of placed parts: a namespace here, because
// zorzajs/physics has collision shapes of the same names; zorzajs/geometry exports the same names bare.
export * as geometry from './asset/geometry.ts';
export { createModel } from './asset/model.ts';
export type { BuildOptions, GeometryInput, Model, PartOptions, Transform } from './asset/model.ts';
export type { Geometry } from './asset/primitives.ts';
export type { Camera, CameraOptions, CameraProjection, CameraSafeArea } from './scene-contract/camera.ts';
export { frameBounds, type CameraBounds, type CameraFrameOptions } from './scene/camera-framing.ts';
export type { Stats, CpuSplit } from './render/stats.ts';
export type { Tier, QualityKnobs } from './render/quality.ts';
export type { Emitter, ParticleKinds, EmitterOptions, Particles, ParticleKindDesc, ParticleRange, ParticleShape, ParticleColorKey, ParticleSizeKey } from './fx/particles.ts';

/** How a scene is built (src/render/renderer.ts SceneOptions), and the kinds of particle emitter it can make. */
export interface SceneOptions extends RenderSceneOptions {
  /**
   * Kinds of particle emitter (ARCHITECTURE §18): their pipelines compile and their buffers are made while the scene
   * loads, and Scene.addEmitter creates emitters of them at run time. Absent: no particles, and nothing of
   * them is compiled, allocated or drawn.
   */
  particles?: ParticleKinds;
  /**
   * Meshes Scene.pick can hit (src/scene/mesh-picking.ts): names or indices of meshes in the static vertex layout
   * without morph targets. Their positions, uv0 and indices, and the static placements that use them, are copied
   * while the scene loads. Absent: nothing is kept, and Scene.pick throws.
   */
  pick?: PickOptions;
}
export type { Fog, FogDesc, FogSpace } from './render/fog.ts';
export type { IrradianceGridCaps, IrradianceGridChange, IrradianceGridDesc, IrradianceGridSetDesc, IrradianceGridSource, IrradianceGridUpdate, IrradianceGridWeight } from './render/irradiance-grid.ts';
export type { Ambient, AmbientDesc } from './render/ambient.ts';
export type { Environment, EnvironmentCube, EnvironmentImage, EnvironmentOptions, EnvironmentSource } from './render/environments.ts';
/** Initial pose and appearance of a dynamic instance. Omitted pose components use identity. */
export interface SpawnOptions extends DrawSpawnOptions, InstanceTransform {}
export type { LightKind, ShadowDesc } from './scene-contract/content-types.ts';
export type { LightCulling } from './render/cluster-lights.ts';
export { lookAt, updateCamera } from './scene-contract/camera.ts';
export type { AttachOptions, Attachments, JointSource } from './scene/attachments.ts';
export { MAX_ATTACH_DEPTH } from './scene/attachments.ts';
export { DEFAULT_MAX_INSTANCES } from './core/handle.ts';
export { spriteCell, writeScale } from './render/instance-layout.ts';
export type { PostSettings, ToneMapper } from './render/post-settings.ts';
export { createPostSettings, sceneColorForDisplay } from './render/post-settings.ts';
export type { ColorLut } from './render/post-lut.ts';
export { generateLut, lutFromImage, lutFromStrip, neutralLut, neutralStrip } from './render/post-lut.ts';
export { checkSupport, isWebGPUAvailable, type WebGPUStatus, type WebGPUSupport } from './gpu/support.ts';

/** One camera view of Engine.prepareViews. */
export interface CameraView {
  /**
   * Opt into an independent temporal resolve for this view. Omit for an unjittered view, even with Engine.post.taa.
   * Use 1 for TAA. Texture views also accept 0.5–1 for temporal upscaling to their destination rectangle.
   * Canvas views keep the engine's render scale. WebGL 2 requires floating-point colour targets.
   */
  readonly temporalScale?: number;
  readonly camera: Camera;
  /** CANVAS (−1, the default) or a view target: the scene's TextureDesc.target textures, numbered 0, 1, … in content order. */
  readonly destination?: number;
  /** Where in the destination, output pixels from its top left (default all of it); its aspect is the camera's. */
  readonly rect?: ViewRect | null;
  /** The camera's visibility mask (default all bits): it draws and picks the placements whose bits overlap it. */
  readonly mask?: number;
}

/** A prepared view list (Engine.prepareViews). */
export interface ViewList {
  readonly views: readonly CameraView[];
  /** Each view's rectangle as planned now (the whole destination where it names none). */
  readonly rects: readonly ViewRect[];
  /** Frames view `index` has drawn since the list was made, the view was cut or its rectangle changed size. */
  framesSince(index: number): number;
  /** Last temporal solve for this view, or null when disabled. Live values in raster pixels. */
  temporal(index: number): Readonly<Stats['taa'] & { renderWidth: number; renderHeight: number }> | null;
  /** A camera cut in view `index`: its frame count and any temporal history restart and the others keep theirs. */
  cut(index: number): void;
  /** Releases the views' targets and passes. Safe twice; a released list cannot draw. */
  release(): void;
  readonly released: boolean;
}

export interface EngineOptions {
  /**
   * The backend to start: 'webgpu', 'webgl2', or 'auto' (the default), which tries WebGPU first, its software adapter
   * included, and falls back to WebGL 2 while the canvas is still unbound. A forced one starts or names why it did not.
   * engine.backend tells which started; a scene WebGL 2 cannot draw yet fails at load, naming what it needs.
   */
  backend?: BackendPreference;
  tier?: Tier;
  /** Finite and nonnegative. When positive, each frame advances the simulation by this many seconds. */
  fixedDt?: number;
  /** Disable timestamp queries even when available. */
  timestamps?: boolean;
  /**
   * Let the page show through the canvas where nothing is drawn (default false). The scene is cleared to alpha 0
   * (Scene.clearColor is not used) and the canvas receives premultiplied colour: opaque surfaces cover it, blended
   * ones by their alpha, antialiased edges by their coverage. Post-processing keeps that coverage: bloom and depth of
   * field are not drawn past it, auto exposure meters only what was drawn, and glass shows black where nothing was
   * drawn behind it. Additive surfaces and additive particles cover nothing, and the engine never writes colour above
   * alpha, so they add light only over what was drawn. On WebGPU it keeps the scene in rgba16float even where
   * rg11b10ufloat is renderable.
   */
  transparent?: boolean;
  /**
   * Uncaptured GPU errors and device loss (each counted in stats.gpuErrors), and problems found during a frame that
   * must not throw there, such as a bad value written to Scene.ambient (reported once per bad value). Default: the console.
   */
  onError?: (message: string) => void;
  /**
   * Device overrides. disableFeatures names optional capabilities to treat as absent, for testing fallbacks: WebGPU
   * feature names, or WebGL 2 extension names on that backend (the two sets do not overlap).
   */
  gpu?: Omit<GpuOptions, 'onError'>;
}

export type { InstanceTransform } from './scene/instance-transform.ts';

export type { BodyPoseSource } from './scene/body-bindings.ts';

import type { ModelInstance, SceneModels } from './engine-models.ts';
export type { ModelInstance, ModelJoint } from './engine-models.ts';
export type { PlayOptions, StopOptions, AnimEvent } from './anim/player.ts';

export type ModelScene<K extends string> = {
  add(model: K, options?: AddOptions): ModelInstance;
} & Scene;

export interface SceneInput extends Omit<NamedContent, 'meshes' | 'statics'> {
  readonly meshes?: NamedContent['meshes'];
  readonly water?: Water;
  readonly models?: ModelSceneContent['models'];
  readonly statics?: readonly (import('./scene-contract/content-types.ts').NamedStatic | import('./asset/load-model.ts').ModelStaticDesc)[];
}

export interface Scene {
  /**
   * Adds an instance of a mesh (its name, or its index in the content's meshes) and returns its object: `position`,
   * `rotation`, `quaternion`, `scale`, `tint`, `visible`, `material`, `parent`, `worldPosition`, `on`, `remove()` and
   * the rest of Instance. Reuses the slot of a removed instance when one is free; grows the storage otherwise. Throws
   * for a mesh the scene does not have, a bad option, or a destroyed scene. Many instances of one mesh: addMany.
   */
  add(mesh: string | number, options?: AddOptions): Instance;
  /**
   * The scene's lights. Lights given as a record are found by name (`scene.lights.sun`); lights given as a list by
   * index (`scene.lights[2]`), and by the `name` of their entry as well. A name two entries of a list share throws on
   * reading and says to use the index. The objects are made at the first read.
   * @example
   * scene.lights.sun.intensity = 2;
   */
  readonly lights: Readonly<Record<string, Light>>;
  /**
   * Adds a light in the first free slot and returns it; `light.name` makes it reachable through `scene.lights`. May
   * allocate.
   * @throws {EngineError} When every slot is taken (`SceneOptions.maxLights`), on a name another light has, and on
   * `castShadows: true`: shadow views are made with the scene, so put such a light into the content with
   * `visible: false`.
   */
  addLight(light: LightDesc): Light;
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
  /**
   * Updates only the supplied fields. Use a scalar scale to keep axis ratios (the rules of the overload below) or three
   * components to set new ones (setScale's rules). A refused scale leaves the instance as it was.
   */
  setTransform(handle: number, transform: InstanceTransform): void;
  /**
   * Position, rotation (unit quaternion) and uniform scale. On an instance of a mesh SceneOptions.stretch lists the scale
   * sets its largest axis and keeps its ratios (setScale), and a negative one reflects it through its origin, drawn as
   * a mirror. On an instance of any other mesh a negative scale throws an EngineError naming the mesh, as setScale does,
   * and nothing is written. SpawnOptions.scale follows the same rule, and so does an attachment's offset (attach).
   */
  setTransform(handle: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, scale: number): void;
  setPosition(handle: number, px: number, py: number, pz: number): void;
  /** Replaces the orientation with a rotation about one axis, in radians. Preserves position and scale. */
  setRotation(handle: number, axis: 'x' | 'y' | 'z', radians: number): void;
  /** Copies the body's origin and orientation while preserving instance scale. Returns false for a dead body or instance. */
  syncBody(handle: number, world: BodyPoseSource, body: number, interpolate?: boolean): boolean;
  /**
   * Per-axis scale (ARCHITECTURE §5): word 3 of the slot becomes the largest |component| and the ratios the components
   * divided by it. Negative components mirror the instance (an odd number of them reverses its winding, which it then
   * draws with clockwise front faces). Unequal or negative components need the instance's mesh listed in
   * SceneOptions.stretch (it throws an EngineError naming the mesh otherwise; equal non-negative ones write the uniform
   * scale), and finite components. Allocation-free; a change of mirror moves the instance's items in the draw order once.
   */
  setScale(handle: number, sx: number, sy: number, sz: number): void;
  /** setTransform with a per-axis scale (setScale's rules). */
  setTransformAxes(
    handle: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, sx: number, sy: number, sz: number,
  ): void;
  /**
   * Bulk access for many movers: 8 floats per slot, [px, py, pz, scale, qx, qy, qz, qw]
   * at transforms[slotOf(handle) * 8]. Write them, then call markMoved for the slot range. The
   * array is replaced when spawning grows storage, so read it after spawning. Attached children
   * are written by the resolver; move them through their offset.
   */
  readonly transforms: Float32Array;
  markMoved(firstSlot: number, count: number): void;
  /**
   * Bulk per-axis scale of stretch-capable instances: 4 floats per slot, [rx, ry, rz, 0] at stretch[slotOf(handle) * 4],
   * each axis scale divided by the slot's word 3 (transforms[slot * 8 + 3]), which must be the largest |axis scale|:
   * ratios in [−1, 1], negative on a mirrored axis (writeScale splits a scale). Unchecked, as `transforms` is: a ratio
   * beyond 1 can let the cull drop a visible part. Write, then call markStretched. Empty in a scene without
   * SceneOptions.stretch, unless a static drawn as an instance has a per-axis or negative scale: on WebGL 2 any such
   * static, on WebGPU one with a glass or volume-faded material; their slots hold their ratios. Replaced when spawning
   * grows storage.
   */
  readonly stretch: Float32Array;
  /** Uploads the ratios of slots [firstSlot, firstSlot + count) and counts them as moved; a slot whose mirror changed is re-sorted. */
  markStretched(firstSlot: number, count: number): void;
  setTint(handle: number, r: number, g: number, b: number, a: number): void;
  /**
   * The instance's three user values, which portable hooks read as `user` (VertexHookIn.user, SurfaceHookIn.user;
   * SpawnOptions.user sets them at spawn, StaticInstanceDesc.user on statics). A change redraws the shadows the
   * instance casts, as a move does. Allocation-free; a stale handle does nothing.
   */
  setUser(handle: number, a: number, b: number, c: number): void;
  /**
   * Sets instance field `name` (SceneOptions.instanceFields) of a dynamic instance: `x` for an `f32` up to `x, y, z, w`
   * for a `vec4f`. Portable hooks read it (HookDesc.instance); it goes up with the next frame, once, when a float
   * changed. Throws an EngineError in a scene without the field, or on a missing or non-finite number.
   * Allocation-free; a stale handle does nothing.
   */
  setField(handle: number, name: string, x: number, y?: number, z?: number, w?: number): void;
  /**
   * Bulk instance fields: `fieldStride` floats per slot, field `name` at fields[slotOf(handle) * fieldStride +
   * fieldOffset(name)]. Write, then call markFields. Empty in a scene without SceneOptions.instanceFields; replaced
   * when spawning grows storage. A spawn sets its slot's block to the defaults and its SpawnOptions.fields.
   */
  readonly fields: Float32Array;
  /** Floats per slot of `fields` (0 in a scene without instance fields). */
  readonly fieldStride: number;
  /** Where field `name` starts in a slot's block of `fields`, or −1 when the scene does not declare it. */
  fieldOffset(name: string): number;
  /** Slots [firstSlot, firstSlot + count) of `fields` were written: they go up with the next frame. */
  markFields(firstSlot: number, count: number): void;
  /**
   * Per-instance UV transform of a dynamic instance: uv = uv0 × (scaleU, scaleV) + (offsetU, offsetV), applied after
   * the material's own placement (uvScaleOffset, a texture transform), on every submesh, so it moves the material's
   * textures as one, in the instance's shadow too (a mask's cutout). For sprite sheets (spriteCell) and scrolling
   * (offset += speed × dt, kept within one tile with % 1, the sampler repeating). A spawn starts at (1, 1, 0, 0). Only
   * a changed value is written and uploaded, once, with the instance's records. No rotation. Throws on a non-finite
   * value; no-op for a dead handle. Allocation-free (the scene's first call allocates its per-instance state). On a
   * material whose first textured slot is animated (MaterialDesc.animatedUv) it applies before the material's placement,
   * which that material places in the fragment stage: every instance's texture then moves by the same amount under
   * setTextureTransform, whatever its own scale.
   */
  setUvTransform(handle: number, scaleU: number, scaleV: number, offsetU: number, offsetV: number): void;
  /**
   * Moves the placement of a material's texture slot (docs/architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23): the slot's whole texture
   * transform from the mesh's UVs becomes KHR_texture_transform's T(offset) · R(rotation) · S(scale), u' = scaleU·cos·u +
   * scaleV·sin·v + offsetU, v' = −scaleU·sin·u + scaleV·cos·v + offsetV, rotation in radians (counter-clockwise on the
   * UVs, so the image turns clockwise). `material` is an index into SceneContent.materials; the slot must be listed in
   * its MaterialDesc.animatedUv, which compiled the variant that places it when the scene was built (an EngineError
   * names the material and the slot otherwise, as it does a material out of range or a non-finite number). It is per
   * material: every instance and static drawn with it moves together, in the frame after the call, through one write
   * of the changed parameter blocks; an unchanged value writes nothing. For scrolling water, conveyor belts or a
   * turning dial, call it every frame with a function of time (offset kept within a tile with % 1, the sampler
   * repeating). No-op on a destroyed scene. Allocation-free.
   */
  setTextureTransform(
    material: number, slot: TextureSlot, offsetU: number, offsetV: number, rotation: number, scaleU: number, scaleV: number,
  ): void;
  /**
   * Sets parameter `name` of the hook material `material` names (HookDesc.params; MaterialDesc.hookParams gave its
   * value at creation): `x` for an `f32`, `x, y` for a `vec2f`, up to `x, y, z, w` for a `vec4f`. It is per material:
   * every instance and static drawn with it changes in the frame after the call, its shadow included, through one write
   * of the changed parameter blocks; an unchanged value writes nothing. Throws an EngineError on a material out of
   * range, a parameter its hook does not declare or a missing or non-finite number. No-op on a destroyed scene.
   * Allocation-free.
   */
  setHookParam(material: number, name: string, x: number, y?: number, z?: number, w?: number): void;
  /**
   * The custom screen hook, or null without one, with water or after destruction. Assign a number or an array
   * of the declared width. Vector reads return copies. Only changed float32 values trigger a block upload.
   */
  readonly screen: { readonly params: import('./scene/params-object.ts').Params } | null;
  /**
   * Gives submesh `submesh` of a dynamic instance another of the scene's materials (an index into
   * SceneContent.materials), or every submesh when `submesh` is omitted, in place: the handle, transform, per-axis scale
   * and mirror, tint, UV transform, joints, morph weights, visibility, shadow flag and attachments are kept. The material
   * must fit the UVs the submesh was packed with (as SpawnOptions.materials must), and any alpha mode may replace any
   * other. Only a submesh whose material changes is written and uploaded (its record, once); a shadow caster whose depth
   * changes (a mask's texture, or the alpha mode) refreshes the shadow views that hold it. Every material of the scene
   * has its pipelines on every mesh of the scene, compiled when the scene was built; a material without one throws
   * naming it, as do a material or submesh out of range and a material that does not fit, before anything changes.
   * No-op for a dead handle. Allocation-free (the first instance given a new combination of mesh and materials, or of
   * pipeline state, allocates as a spawn of it would). Statics are baked into bundles and cannot change material.
   */
  setMaterial(handle: number, material: number, submesh?: number): void;
  /**
   * Shows or hides an instance; hiding a shadow caster refreshes the cached shadow views that held
   * it, and showing one refreshes the views that hold it then.
   */
  setVisible(handle: number, visible: boolean): void;
  /**
   * Morph weights of an instance of a mesh with morph targets: weights[offset …], one per target (fewer when
   * `weights` ends sooner; the rest keep theirs). Only a weight that changed is uploaded, at the next frame.
   * An animation world bound to the instance (AnimWorld.bindMorph) calls it with its pose's weights. No-op for
   * a dead handle or a mesh without targets. Allocation-free.
   */
  setMorphWeights(handle: number, weights: ArrayLike<number>, offset?: number): void;
  /** Intensity multiplier of light layer 0–7 (direct and baked light). */
  setLayerIntensity(layer: number, value: number): void;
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
   * its parent moves. False (nothing done) when either handle is dead. When SceneOptions.stretch does
   * not list the child's mesh, an offset with factors per axis or a negative scale throws an
   * EngineError (setScale's rule for that mesh) and nothing is attached.
   */
  attach(child: number, parent: number, options?: AttachOptions): boolean;
  /** Detaches a child where it is (its world transform does not change). */
  detach(child: number): boolean;
  /**
   * Replaces the child's local transform, with attach's rules for the offset. Omitted components take their identity
   * values. False (nothing done) for a dead or unattached child.
   */
  setAttachmentOffset(child: number, offset: InstanceTransform | ArrayLike<number>): boolean;
  /** Parent handle of an attached child, else 0. */
  parentOf(child: number): number;
  /**
   * Nearest triangle along a ray (Float32Array(6): origin, direction; rayFromCss and rayFromCamera in zorzajs/input
   * give one from the near plane with a unit direction) among the static placements and the live, visible dynamic
   * instances of the meshes that say `pick: true` (or SceneOptions.pick lists). Writes it to hit (createMeshHit) and
   * returns whether there was one; hit.object is the object of scene.add that was hit, or null. Allocation-free. Instances are tested where their transforms are now, attached children where the last
   * frame put them. Throws in a scene where no mesh says `pick: true`; false once the scene is destroyed.
   */
  pick(ray: ArrayLike<number>, hit: MeshHit, mask?: number): boolean;
  /** CPU bytes picking holds: 0 in a scene where no mesh says `pick: true`. */
  readonly pickBytes: number;
  /**
   * Adds a set of world-space points, segments or a strip, drawn with a size or width in output pixels at any render
   * scale (LinesDesc: positions, optional indices, a draw range, per-vertex and set colours, size). Opaque sets draw
   * after the opaque surfaces and write depth; a colour alpha below 1 blends, after them and before blended surfaces.
   * The set is live: update() replaces its description, setWorld() its model-to-world matrix, `visible` hides it, and
   * destroy() frees it (destroying the scene frees every set). Throws on a bad description, and in a scene created
   * without SceneOptions.lines. Load-time work: it makes buffers. A set may name one of the scene's line hooks
   * (LineSetOptions.hook, SceneOptions.lineHooks), whose vertex function moves its vertices (LineSet.hook sets its
   * values).
   */
  createLines(desc: LinesDesc, options?: LineSetOptions): LineSet;
  /**
   * The nearest point or segment of the visible sets created pickable (LineSetOptions.pickable) under the cursor
   * (`cx`, `cy`: output pixels from the top left of what the camera draws into) in `viewport` (output pixels, the
   * rectangle the camera draws), seen by `camera` as last updated with the viewport's aspect. A point is hit within
   * half its size of its centre and a segment within half its width of its centre line, plus `slop` output pixels;
   * the render scale changes nothing. Writes the hit to `hit` (createPrimitiveHit: hit.handle is the LineSet's handle,
   * hit.ordinal the point or segment in its draw range) and returns whether there was one; allocation-free while no
   * set changes. Throws in a scene created without SceneOptions.lines; false once the scene is destroyed.
   */
  pickLines(camera: Camera, viewport: PickViewport, cx: number, cy: number, hit: PrimitiveHit, slop?: number): boolean;
  exposure: number;
  envIntensity: number;
  /**
   * Background where nothing is drawn: linear scene-referred RGB (three numbers; write the
   * components), exposed and tone-mapped like the scene. Default (0.012, 0.010, 0.009). Not used by a transparent
   * engine (EngineOptions.transparent), whose background is the page.
   */
  readonly clearColor: Float64Array;
  /**
   * The fog of a scene built with SceneOptions.fog (ARCHITECTURE §17), else null. Write its colour in Fog.space
   * and its density at any time to update the next frame. The space is fixed at scene build.
   */
  readonly fog: Fog | null;
  /** @experimental Volumetric media are unqualified in 0.7.0. */
  readonly volumeCaps: VolumeCapabilities | null;
  /**
   * Diffuse GI grid support and uploaded bytes. Null when the scene has no grid or has been destroyed.
   * @experimental
   */
  readonly irradianceGridCaps: IrradianceGridCaps | null;
  /**
   * Update a consecutive probe range, or change a grid’s weight within a set.
   * @experimental
   */
  updateIrradianceGrid(update: IrradianceGridChange): void;
  /**
   * Write R8 density bytes to a volume declared in SceneOptions.volumes, in declaration order.
   * @experimental
   */
  writeVolume(volume: number, density: Uint8Array): void;
  /** @experimental */
  writeVolumeRegion(volume: number, density: Uint8Array, region: VolumeDensityRegion): void;
  /** @experimental */
  setVolumePose(volume: number, pose: VolumePose): void;
  /** @experimental */
  setVolumeMedium(volume: number, medium: VolumeMedium): void;
  /**
   * The hemisphere ambient light (ARCHITECTURE §23), three.js's HemisphereLight: irradiance intensity × mix(ground,
   * sky, ½·(n·direction) + ½), diffuse only, no shadows, added to the environment's. A plain record, always present
   * (first values from SceneOptions.ambient; intensity 0 is off): write `intensity` and the components of `sky`,
   * `ground` (linear RGB) and `direction` (towards the sky) at any time; the next frame remakes the scene's ambient
   * cube (six passes of 16² pixels) once, and frames without a change cost nothing. The arrays cannot be replaced. A
   * bad value (a negative or non-finite one, a zero direction) never throws in a frame: the scene keeps its last valid
   * ambient light, and the problem, naming the field and value, goes once to EngineOptions.onError (else the console)
   * until the value is corrected. SceneOptions.ambient is checked at createScene, which throws naming the field.
   */
  readonly ambient: Ambient;
  /** The particles of a scene built with SceneOptions.particles (ARCHITECTURE §18), else null. */
  readonly particles: Particles | null;
  /** A source of particles. Check alive if the kind can run out of slots. */
  addEmitter(kind: string, options?: EmitterOptions): Emitter;
  /**
   * Renderer-internal state (for tools and tests). Throws once the scene is destroyed. On the WebGL 2 backend it is
   * that renderer's scene record (src/render/gl/scene.ts GlRenderScene): check `internal.backend` before reading
   * WebGPU objects.
   */
  readonly internal: RenderScene;
  /** The attachment table (for tools and tests). Throws once the scene is destroyed. */
  readonly attachments: Attachments;
  /**
   * Opens an edit of the scene's content (RFC 22, docs/design/22-scene-editing.md): stage additions, replacements,
   * vertex updates, texture region writes and releases, then commit() it. The engine prepares a committed edit during
   * play and publishes it between frames, one at a time in commit order across the engine's scenes: at the next frame's
   * publish point, or, when no frame comes within 50 ms of its prepare (an application that draws on demand), by
   * itself, so commit() resolves without a frame and the next frame draws the change. One edit of a scene is open at a
   * time. Throws unless the scene was created with SceneOptions.editable. A commit rejects if its operations are
   * incompatible with the scene or backend.
   */
  edit(): SceneEdit;
  /**
   * Releases everything the scene owns, in one call: its GPU buffers and textures (grown ones
   * included), so the memory counters in engine.stats are back to what they were before
   * createScene, to the byte, unless the engine allocated objects of its own in between (frames
   * allocate render targets on the first frame and on resize, the bloom and depth-of-field
   * chains when they are switched on, and opaqueColor on its first capture); its instances, lights, joints, line sets, attachments and labels. What the engine shares
   * between scenes (pipelines, layouts, the environment) stays. Afterwards every handle of the scene
   * is dead: calls that query or write are no-ops with the dead-handle answer (isAlive false, slotOf
   * −1, despawn false, joints and transforms empty), calls that create something (spawn,
   * allocateJoints, createLines) and `internal`/`attachments` throw an
   * EngineError, and so does engine.frame with the scene. Called inside the update of the frame that
   * renders this scene, that frame ends when the update returns: nothing of it is drawn and the
   * canvas keeps the previous image; engine.start's loop stops before its next frame. A second call
   * does nothing.
   */
  destroy(): void;
  /** True once destroy() was called, by the game or by engine.destroy(). */
  readonly destroyed: boolean;
  /** @internal The slot createLabels fills (src/ui/labels.ts): null until then, and the frame then makes no call. */
  readonly labelHost: LabelHost<Camera>;
}

export interface Engine {
  /** The backend this engine started. */
  readonly backend: Backend;
  /** The backends 'auto' passed over, with the stage that failed; empty when the first choice started. */
  readonly skippedBackends: readonly BackendFailure[];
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
  /**
   * A camera cut: the next frame's temporal antialiasing (PostSettings.taa) starts its history afresh, as at its first
   * frame, so nothing of the old shot lingers. A camera view list cuts one view with ViewList.cut. Does nothing when
   * TAA is off.
   */
  cut(): void;
  /** The built-in studio used by scenes without SceneOptions.environment. */
  readonly defaultEnvironment: Environment;
  /** Bakes a shared environment from linear HDR or sRGB pixels. Call during loading. */
  createEnvironment(source: EnvironmentSource, options?: EnvironmentOptions): Promise<Environment>;
  /**
   * Builds a scene from `content`. Lights may come as a list or as a record by name (`lights: { sun: { … } }`); a
   * record's key is the light's name in `scene.lights`.
   * Builds a scene from its content: meshes, textures, materials, statics and lights, and loaded models by key
   * (`models: { hero: await loadModel('hero.zpack') }`), whose meshes, textures and materials it reads here, in the
   * texture formats the device samples, and names `'hero/…'`. A static `{ model: 'room', position }` places every mesh
   * of a model that is neither skinned nor animated.
   * `water` beside the meshes (createWater) takes the scene's one screen hook, so
   * SceneOptions.screen and screenParams are refused with it; a Water another live scene has is refused too.
   * @throws {EngineError} On a light name that is empty, an index or a member of every list (`length`).
   */
  createScene<K extends string = never>(content: SceneInput & { models?: Readonly<Record<K, import('./asset/loaded-model.ts').LoadedModel>> }, options?: SceneOptions): Promise<ModelScene<K>>;
  createCamera(options?: CameraOptions): Camera;
  createCamera(fovY?: number, near?: number): Camera;
  /**
   * Sets the canvas backing store to `cssWidth × ratio` by `cssHeight × ratio` pixels, the ratio capped by
   * `knobs.maxDpr`. The first call ends the engine's following of the canvas size for good (see createEngine).
   * @param cssWidth CSS pixels; a value that is not a positive finite number counts as 1.
   * @param cssHeight CSS pixels; as `cssWidth`.
   * @param devicePixelRatio Device pixels per CSS pixel; as `cssWidth`.
   */
  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void;
  /** Advances the clock and renders one frame (for games that own their loop). */
  frame(scene: Scene, camera: Camera, now: number, update?: (dt: number, time: number) => void): void;
  /**
   * Prepares an ordered list of camera views of `scene` (src/scene/views.ts): each a camera drawing into the canvas or
   * a view target (TextureDesc.target), inside a rectangle of output pixels, the placements its mask admits. Checks the
   * list (a view sampling its own target, a target sampled before it is drawn, a cycle: an EngineError naming the
   * view) and makes each view's targets and passes. Call at load, or when the list or a mask changes; a list that fails
   * leaves the last one drawing. On WebGL 2 a view target needs float colour targets (EXT_color_buffer_float).
   */
  prepareViews(scene: Scene, views: readonly CameraView[]): Promise<ViewList>;
  /** @experimental Load the engine's optional two-slot GPU completion queue. */
  prepareFrameQueue?(): Promise<FrameQueue>;
  /**
   * Advances the clock, runs `update` and publishes scene edits once, then draws `views` in order: every view draws the
   * same simulation snapshot. The single-camera `frame` stays the default.
   */
  frameViews(scene: Scene, views: ViewList, now: number, update?: (dt: number, time: number) => void): void;
  /**
   * Runs the requestAnimationFrame loop: each frame calls `update(dt, time)`, then draws `scene` through `camera`.
   * `dt` is in seconds: 0 on the engine's first frame, then the time since the last frame, at most 0.1 (exactly
   * `fixedDt` when that option is set). `time` is the sum of the `dt` so far, in seconds. `after` runs once the frame
   * is submitted. A second call while running swaps the scene, camera and functions. The loop stops by itself before
   * its next frame when its scene is destroyed; start it again with another scene. Throws `EngineError` for a
   * destroyed engine or scene.
   */
  start(scene: Scene, camera: Camera, update?: (dt: number, time: number) => void, after?: () => void): void;
  stop(): void;
  /**
   * Releases the engine, in one call: stops the loop, destroys every scene not yet destroyed,
   * releases the engine's own GPU objects, removes the listener it put on the device, unconfigures
   * the canvas and destroys the GPUDevice it created. Afterwards createScene rejects and frame and
   * start throw an EngineError; stop, resize, setColorLut and createCamera do nothing that reaches
   * the GPU; stats keeps its last values with the memory counters at 0. Called inside an update,
   * that frame ends when the update returns. A second call does nothing.
   */
  destroy(): void;
  /** True once destroy() was called. */
  readonly destroyed: boolean;
}

function destroyedScene(what: string): never {
  return fail(`${what}: the scene was destroyed`);
}

/** What a live engine's methods reach; destroy() sets it to null. */
interface EngineState {
  readonly backend: RenderBackend;
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
}

function destroyedEngine(what: string): never {
  return fail(`${what}: the engine was destroyed`);
}

/** v when it is finite and above 0, else 1 (a size or pixel ratio from resize). */
function positiveOrOne(v: number): number {
  return v > 0 && v < Infinity ? v : 1;
}

function checkOptions(options: object, what: string): void {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) fail(`${what}: expected an options object`);
}

/** Whether `content` has a record or a name that createScene must resolve (src/scene/named.ts). */
function hasNames(content: NamedContent): boolean {
  const lights = content.lights;
  const { meshes, materials, statics } = content;
  if (!Array.isArray(meshes) || (materials !== undefined && !Array.isArray(materials))) return true;
  if ((meshes as readonly import('./scene-contract/content-types.ts').NamedMesh[]).some(m =>
    m?.material !== undefined || m?.submeshes?.some(s => typeof s?.material === 'string'))) return true;
  if (statics?.some(s => typeof s?.mesh === 'string' || s?.materials?.some(m => typeof m === 'string'))) return true;
  return lights !== undefined && (!Array.isArray(lights) || (lights as readonly LightDesc[]).some((l) => l.name !== undefined));
}

/**
 * Starts the engine on `canvas`, with WebGPU where it starts and WebGL 2 otherwise (`options.backend`).
 *
 * A page canvas without `width` and `height` attributes follows its CSS size and pixel ratio: the engine measures it
 * here, so the first frame has the right size, and writes each new size at the start of the next frame. A canvas
 * whose CSS size comes from its attributes (no CSS width or height) gets its CSS size pinned in `style.width` and
 * `style.height`, so writing the backing store does not grow it. An element with no area (`display: none`) keeps its
 * last size. The following ends for good at `engine.resize`, at `engine.destroy`, or when the canvas gets a size the
 * engine did not write. A canvas with size attributes, an `OffscreenCanvas` or a browser without `ResizeObserver`
 * keeps the size the page gives it.
 */
export async function createEngine(canvas: HTMLCanvasElement | OffscreenCanvas, options: EngineOptions = {}): Promise<Engine> {
  checkOptions(options, 'createEngine');
  if (options.onError !== undefined && typeof options.onError !== 'function') fail('createEngine: onError must be a function');
  const fixedDt = options.fixedDt === undefined ? 0 : options.fixedDt;
  if (!Number.isFinite(fixedDt) || fixedDt < 0) fail('createEngine: fixedDt must be finite and nonnegative');
  const output = takeRenderOutput(options);
  const knobs = knobsFor(options.tier);
  const transparent = options.transparent ?? false;
  if (typeof transparent !== 'boolean') fail(`createEngine: transparent must be a boolean, not ${JSON.stringify(transparent)}`);
  // 'auto' unless asked: WebGPU where it starts, else WebGL 2, which draws what WebGPU draws but for the few features it
  // refuses at load (docs/reference/api/engine.md, Backends).
  const preference = options.backend ?? 'auto';
  // WebGPU's renderer (and its WGSL) downloads while the adapter is requested when WebGPU is likely to start: forced, or
  // 'auto' in a browser that has it. WebGL 2's renderer loads only once that backend has started, so a browser
  // without WebGPU loads no WebGPU code; 'auto' falling back on a browser with WebGPU may have fetched both.
  const likelyGpu = preference === 'webgpu' || (preference === 'auto' && typeof navigator !== 'undefined' && 'gpu' in navigator);
  const gpuModule = likelyGpu ? import('./render/webgpu-backend.ts') : null;
  gpuModule?.catch(() => {}); // a WebGL 2 start never awaits it
  // The WebGL 2 renderer's module brings the context's record (gl.ts) with it.
  const opened = await openBackend(canvas, 'createEngine', async () => (await import('./render/gl/renderer.ts')).glStart, {
    backend: preference, powerPreference: options.gpu?.powerPreference, onError: options.onError,
    // One list for both backends: WebGPU feature names and WebGL 2 extension names do not overlap.
    disableFeatures: options.gpu?.disableFeatures, disableExtensions: options.gpu?.disableFeatures,
    alphaMode: transparent ? 'premultiplied' : 'opaque',
    // The WebGL 2 renderer draws into its own targets and writes the canvas once, in the output pass.
    glAttributes: { alpha: transparent, depth: false, stencil: false, antialias: false, premultipliedAlpha: true, preserveDrawingBuffer: false },
  });
  let backend: RenderBackend;
  try {
    backend = opened.gpu
      ? await (await (gpuModule ?? import('./render/webgpu-backend.ts'))).createWebGpuBackend(opened.gpu, knobs, { timestamps: options.timestamps, transparent })
      : await opened.glModule.createGlBackend(opened.gl, knobs, { transparent });
  } catch (e) {
    // A failed start-up keeps no device and lets go of the context (gpu.ts is loaded: it started the device).
    if (opened.gpu) (await import('./gpu/gpu.ts')).destroyGpu(opened.gpu);
    else opened.glModule.destroyGl(opened.gl);
    throw e;
  }
  const stats = backend.stats;
  stats.tier = options.tier ?? 'high';
  const clock = createClock(fixedDt);
  const time = { time: 0, dt: 0, frame: 0 };
  let st: EngineState | null = { backend, canvas };
  /** Scenes created and not destroyed: the engine releases them with itself. */
  const scenes = new Set<Scene>();
  const modelScenes = new WeakMap<Scene, SceneModels>();
  /** The edits of every editable scene, published one at a time in commit order (RFC 22), once one was created. */
  let editing: { readonly edits: typeof import('./engine-edits.ts'); readonly queue: EditQueue } | null = null;
  let running = false, raf = 0;
  let loopScene: Scene | null = null, loopCamera: Camera | null = null;
  let loopUpdate: ((dt: number, time: number) => void) | undefined;
  // The scene and camera of the last frame drawn into the canvas (the pointer events of scene objects pick through it).
  let shownScene: Scene | null = null, shownCamera: Camera | null = null;
  let loopAfter: (() => void) | undefined;
  // Canvas CSS size from the last resize or the followed canvas (labels are in CSS pixels); the backing store until then.
  let cssWidth = canvas.width, cssHeight = canvas.height;
  // A canvas without size attributes follows its CSS size and pixel ratio until resize() (src/core/canvas-size.ts).
  let follow: CanvasSize | null = followsCanvas(canvas)
    ? new CanvasSize(canvas, { knobs, css(width, height) { cssWidth = width; cssHeight = height; } })
    : null;

  /** The byte counters in stats are otherwise written by frames: a scene made or released between them shows at once. */
  const syncMemory = (r: RenderBackend): void => {
    stats.textureBytes = r.mem.textureBytes;
    stats.targetBytes = r.mem.targetBytes;
    stats.bufferBytes = r.mem.bufferBytes;
  };

  syncMemory(backend);

  let cameraViews: EngineViews | null = null;
  let submissions: (FrameQueue & { destroy(): void }) | undefined;
  const releaseScene = (scene: Scene, internal: SceneCore): void => {
    scenes.delete(scene);
    if (shownScene === scene) { shownScene = null; shownCamera = null; }
    if (st === null) return;
    // Its view lists go with it.
    cameraViews?.releaseScene(scene, st.backend);
    st.backend.releaseScene(internal);
    syncMemory(st.backend);
  };

  const frame = (scene: Scene, camera: Camera, now: number, update?: (dt: number, time: number) => void): void => {
    if (st === null) destroyedEngine('frame');
    if (scene.destroyed) destroyedScene('frame');
    const r = st.backend;
    follow?.apply();
    tick(clock, now);
    const t0 = performance.now();
    if (update) {
      update(clock.dt, clock.time);
      // The update may have destroyed the scene or the engine: the frame ends here, before anything reads them.
      if (st === null || scene.destroyed) return;
    }
    const models = modelScenes.get(scene);
    if (models) {
      models.update(clock.dt);
      if (st === null || scene.destroyed) return;
    }
    const t1 = performance.now();
    // An edit prepared since the last frame goes in now, before anything reads the scenes (RFC 22). Without frames the
    // queue's own timer publishes it, through the same call (src/scene/edits.ts PUBLISH_WITHOUT_FRAME_MS).
    if (editing !== null && editing.queue.head !== null) editing.edits.publishEdits(editing.queue);
    const rs = scene.internal, dyn = rs.dynamic, att = scene.attachments;
    // The removal point, then children follow their parents, before anything is uploaded. A frame
    // with nothing queued and no attachment rows (nor last frame's resolver state to clear) makes
    // no call and reads the clock no more often than before lifecycles: four comparisons.
    dyn.syncFollowers?.();
    let t2 = t1;
    if (dyn.pendingCount > 0 || att.count > 0 || att.visited !== 0 || dyn.parentMoves !== 0) {
      flushRemovals(dyn, rs.arena, att);
      resolveAttachments(att, dyn);
      t2 = performance.now();
    }
    rs.exposure = scene.exposure;
    rs.envIntensity = scene.envIntensity;
    time.time = clock.time; time.dt = clock.dt; time.frame = clock.frame;
    r.renderFrame(rs, camera, time, output);
    if (rs.mem.released) return;
    shownScene = scene; shownCamera = camera;
    const t3 = performance.now();
    // The camera is final now (renderFrame updated it for the canvas aspect).
    let t4 = t3;
    // The labels (createLabels) move with this camera, over the whole canvas.
    const labels = scene.labelHost.labels;
    if (labels !== null) {
      labels.frame(camera, 0, 0, cssWidth, cssHeight);
      t4 = performance.now();
    }
    stats.cpuMs.update = t1 - t0;
    stats.cpuMs.lifecycle = (t2 - t1) + (t4 - t3);
    stats.cpuMs.total = t4 - t0;
    stats.attachments = att.count;
    stats.attachmentsVisited = att.visited;
    stats.attachmentsResolved = att.resolved;
    stats.attachmentsSheared = att.sheared;
    stats.anchors = labels?.count ?? 0;
    stats.anchorsVisible = labels?.visible ?? 0;
    r.finishFrameStats(clock);
  };

  const prepareViews = async (scene: Scene, views: readonly CameraView[]): Promise<ViewList> => {
    if (st === null) destroyedEngine('prepareViews');
    if (scene.destroyed) destroyedScene('prepareViews');
    const { createEngineViews } = await import('./engine-views.ts');
    if (st === null || scene.destroyed) fail('prepareViews: the engine or the scene was destroyed while the views were prepared');
    cameraViews ??= createEngineViews(() => st?.backend ?? null, clock, time, syncMemory, () => {
      if (editing !== null && editing.queue.head !== null) editing.edits.publishEdits(editing.queue);
    });
    return cameraViews.prepareViews(scene, views);
  };

  const frameViews = (scene: Scene, list: ViewList, now: number, update?: (dt: number, time: number) => void): void => {
    if (st === null) destroyedEngine('frameViews');
    if (scene.destroyed) destroyedScene('frameViews');
    if (cameraViews === null) fail('frameViews: the view list was released, or is not this engine\'s');
    follow?.apply();
    cameraViews.frameViews(scene, list, now, update);
    const labels = scene.destroyed ? null : scene.labelHost.labels;
    stats.anchors = labels?.count ?? 0;
    stats.anchorsVisible = 0;
    if (labels !== null && st !== null && !list.released) labelsInViews(labels, list, st.canvas);
  };

  /** The labels of a view list's frame move with the last view that drew into the canvas, inside its rectangle. */
  const labelsInViews = (labels: NonNullable<Scene['labelHost']['labels']>, list: ViewList, canvas: HTMLCanvasElement | OffscreenCanvas): void => {
    const views = list.views;
    for (let i = views.length - 1; i >= 0; i--) {
      if ((views[i].destination ?? CANVAS) !== CANVAS) continue;
      // The rectangle is in output pixels, the canvas's backing store; the labels are in CSS pixels.
      const r = list.rects[i], kx = cssWidth / canvas.width, ky = cssHeight / canvas.height;
      labels.frame(views[i].camera, r.x * kx, r.y * ky, r.width * kx, r.height * ky);
      stats.anchors = labels.count;
      stats.anchorsVisible = labels.visible;
      return;
    }
  };

  const stopLoop = (): void => {
    running = false;
    if (raf !== 0) cancelAnimationFrame(raf);
    raf = 0;
    loopScene = null; loopCamera = null; loopUpdate = undefined; loopAfter = undefined;
  };

  const loop = (now: number): void => {
    if (!running) return;
    const scene = loopScene!;
    if (scene.destroyed) { stopLoop(); return; }
    raf = requestAnimationFrame(loop);
    frame(scene, loopCamera!, now, loopUpdate);
    // Destroyed in the update, the engine or the scene ended the frame early: nothing was submitted.
    if (st === null) return;
    if (scene.destroyed) { if (loopScene === scene) stopLoop(); return; }
    if (loopAfter) loopAfter();
  };

  /** The part of createScene after its checks, under the hold on the environment. */
  const buildScene = async (e: EngineState, given: SceneInput, sceneOptions: SceneOptions | undefined): Promise<Scene> => {
    // Records and names (src/scene/named.ts), loaded only for content that has one.
    let content = given as SceneContent, lightsByName = false;
    const input = (given.meshes === undefined ? { ...given, meshes: [] } : given) as NamedContent;
    content = input as SceneContent;
    if (hasNames(input)) ({ content, lightsByName } = (await import('./scene/named.ts')).resolveNames(input));
    let models: SceneModels | undefined;
    const withModels = content as ModelSceneContent;
    // Loaded models (src/asset/merge-models.ts, loaded only for content that has them): their content read and merged
    // after the scene's own, before anything below reads the content.
    if (withModels.models !== undefined || (Array.isArray(withModels.statics) && withModels.statics.some((s) => s !== null && typeof s === 'object' && 'model' in s))) {
      const { mergeModels } = await import('./asset/merge-models.ts');
      const merged = await mergeModels(withModels, e.backend.caps);
      content = merged.content;
      models = await (await import('./engine-models.ts')).prepareModels(merged.models);
      if (st === null) fail('createScene: the engine was destroyed while the scene was loading');
    }
    // Picking's code and copy, before any GPU work: its option errors throw with nothing to release, and a scene that
    // picks nothing loads no picker. Without pick or lines the build starts in this call.
    const pickMeshes = sceneOptions?.pick !== undefined || content.meshes.some((m) => m.pick === true);
    const wantsPicking = pickMeshes || sceneOptions?.lines === true;
    const [meshPicking, linePicking] = wantsPicking ? await Promise.all([
      pickMeshes ? import('./scene/mesh-picking.ts') : null,
      sceneOptions?.lines === true ? import('./scene/line-picking.ts') : null,
    ]) : [null, null];
    const picker = meshPicking !== null ? meshPicking.createMeshPicker(content, sceneOptions?.pick) : null;
    // Scene edits' code (engine-edits.ts) likewise, only for an editable scene; its backend loads its applier.
    if (sceneOptions?.editable === true && editing === null) {
      const edits = await import('./engine-edits.ts');
      editing ??= { edits, queue: edits.createEditQueue() };
    }
    // Fetch the scene methods and texture decoder alongside the build (createScene holds the environment meanwhile).
    const runtime = import('./engine-scene.ts');
    void runtime.catch(() => {}); // handled below even when the backend takes longer to build
    let internal: SceneCore | undefined, wrapScene: typeof import('./engine-scene.ts').wrapScene;
    try {
      internal = await e.backend.createScene(content, sceneOptions, runtime);
      ({ wrapScene } = await runtime);
    } catch (err) {
      // A failed build released itself. If the scene methods failed to load, release the completed build.
      if (internal !== undefined) { e.backend.releaseScene(internal); syncMemory(e.backend); }
      if (st === null) { syncMemory(e.backend); fail('createScene: the engine was destroyed while the scene was loading'); }
      throw err;
    }
    if (st === null) {
      // Destroyed while this scene loaded (a destroyed device turns the rest of the build into no-ops): nothing of it may stay.
      e.backend.releaseScene(internal);
      syncMemory(e.backend);
      fail('createScene: the engine was destroyed while the scene was loading');
    }
    // Particles (ARCHITECTURE §18): their pipelines or programs and buffers, as load work of this scene.
    let fx: ParticleSystemCore | null = null;
    if (sceneOptions?.particles !== undefined) {
      const backend = e.backend;
      try {
        if (backend.backend === 'webgpu') {
          // Loaded with the first scene that has particles: a game without them does not download the module.
          const { createParticles } = await import('./fx/particles.ts');
          const system = await createParticles((backend as WebGpuBackend).renderer, internal as RenderScene, sceneOptions.particles);
          fx = system;
          if (st !== null) (internal as RenderScene).effects = system;
        } else {
          const { createGlParticles } = await import('./fx/particles-gl.ts');
          const system = await createGlParticles((backend as GlBackend).particleHost, internal as GlRenderScene, sceneOptions.particles);
          fx = system;
          if (st !== null) (internal as GlRenderScene).effects = system;
        }
      } catch (err) {
        e.backend.releaseScene(internal);
        syncMemory(e.backend);
        if (st === null) fail('createScene: the engine was destroyed while the scene was loading');
        throw err;
      }
      if (st === null) {
        e.backend.releaseScene(internal);
        syncMemory(e.backend);
        fail('createScene: the engine was destroyed while the scene was loading');
      }
    }
    stats.sceneBuildMs = internal.buildMs;
    const editor = sceneOptions?.editable === true ? editing!.edits.createEditor(e.backend, internal, content, editing!.queue) : null;
    // Picking's copy of a mesh follows its vertex updates.
    if (editor !== null && picker !== null && meshPicking !== null) {
      editor.onPublished((plan) => { for (const u of [...plan.replaceMeshes, ...plan.updateMeshes]) meshPicking.updatePickMesh(picker, u.index, u.desc); });
    }
    const scene = wrapScene(e.backend, internal, releaseScene, fx, picker, editor, meshPicking, linePicking, {
      canvas, camera: (s) => (shownScene === s ? shownCamera : null),
    }, lightsByName, content.materials?.map(m => m.name), models);
    if (models) modelScenes.set(scene, models);
    if (editor !== null) sceneEditors.set(scene, editor);
    scenes.add(scene);
    syncMemory(e.backend);
    return scene;
  };

  const engine: Engine = {
    backend: backend.backend,
    skippedBackends: Object.freeze(opened.skipped.slice()),
    stats, knobs, caps: backend.caps, clock,
    post: backend.post,
    defaultEnvironment: backend.defaultEnvironment,
    get destroyed() { return st === null; },
    setColorLut(lut) {
      if (st !== null) st.backend.setColorLut(lut);
    },
    cut() {
      st?.backend.cut?.();
    },
    async createEnvironment(source, environmentOptions) {
      const e = st ?? destroyedEngine('createEnvironment');
      return e.backend.createEnvironment(source, environmentOptions);
    },
    async createScene<K extends string = never>(content: SceneInput & { models?: Readonly<Record<K, import('./asset/loaded-model.ts').LoadedModel>> }, sceneOptions?: SceneOptions) {
      const e = st ?? destroyedEngine('createScene');
      // Water (render/water.ts, loaded with the game's createWater) claims itself and calls back without itself, at once.
      const water = (content as { readonly water?: unknown } | null)?.water;
      if (water !== undefined) {
        if (typeof (water as WaterScene | null)?.createScene !== 'function') fail('createScene: water must be made by createWater');
        return (water as WaterScene).createScene((c, o) => engine.createScene<K>(c as SceneContent, o), content, sceneOptions as Record<string, unknown> | undefined);
      }
      if (sceneOptions !== undefined) {
        checkOptions(sceneOptions, 'createScene');
        for (const name of ['dynamicCapacity', 'maxInstances', 'jointCapacity', 'maxLights'] as const) {
          const value = sceneOptions[name];
          const handles = name === 'maxInstances' || name === 'dynamicCapacity';
          if (value !== undefined && (!Number.isSafeInteger(value) || value < (name === 'maxInstances' ? 1 : 0)
            || (handles && value > MAX_HANDLE_SLOTS))) {
            fail(`createScene: ${name} must be a valid whole number of slots`);
          }
        }
        if (sceneOptions.lightCulling !== undefined) checkLightCulling(sceneOptions.lightCulling);
      }
      // The environment counts as used from this call on, before anything below awaits (code, a pack's content, the
      // backend's own modules): a game that destroys it right after the call gets the error a live scene gives. The
      // build takes its own count; this one goes when the build has ended, whatever the way.
      const letGo = e.backend.holdEnvironment(sceneOptions?.environment);
      try {
        return await buildScene(e, content, sceneOptions) as ModelScene<K>;
      } finally {
        letGo();
      }
    },
    createCamera,
    resize(width, height, devicePixelRatio) {
      if (st === null) return;
      follow?.end();
      follow = null;
      const c = st.canvas;
      cssWidth = positiveOrOne(width); cssHeight = positiveOrOne(height);
      const dpr = Math.min(positiveOrOne(devicePixelRatio), knobs.maxDpr);
      const w = Math.max(1, Math.round(cssWidth * dpr)), h = Math.max(1, Math.round(cssHeight * dpr));
      if (c.width !== w) c.width = w;
      if (c.height !== h) c.height = h;
    },
    frame,
    prepareViews,
    frameViews,
    async prepareFrameQueue() {
      const { createFrameQueue } = await import('./engine-frame-queue.ts');
      if (st === null) destroyedEngine('prepareFrameQueue');
      return submissions ??= createFrameQueue(st.backend);
    },
    start(scene, camera, update, after) {
      if (st === null) destroyedEngine('start');
      if (scene.destroyed) destroyedScene('start');
      loopScene = scene; loopCamera = camera; loopUpdate = update; loopAfter = after;
      if (running) return;
      running = true;
      raf = requestAnimationFrame(loop);
    },
    stop() {
      running = false;
      if (raf !== 0) cancelAnimationFrame(raf);
      raf = 0;
    },
    destroy() {
      const e = st;
      if (e === null) return;
      follow?.end();
      follow = null;
      stopLoop();
      // Scenes first: their release needs the renderer.
      for (const scene of [...scenes]) scene.destroy();
      st = null;
      cameraViews = null;
      submissions?.destroy();
      submissions = undefined;
      e.backend.release();
      syncMemory(e.backend);
    },
  };
  return engine;
}
