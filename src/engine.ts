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
// anchor projection.
//
// Ownership (ARCHITECTURE §5, §10): a scene creates its GPU objects into a
// memory scope of its own, a child of the engine's (src/gpu/resources.ts), so
// scene.destroy() releases exactly what the scene owns and engine.destroy()
// the rest. A destroyed scene's or engine's object keeps no reference to what
// it held: every method reaches the state through one variable that destroy
// sets to null.

import { destroyGpu, type GpuOptions } from './gpu/gpu.ts';
import { openBackend, type Backend, type BackendFailure, type BackendPreference } from './gpu/backend.ts';
import { destroyGl } from './gpu/gl.ts';
import type { Caps } from './gpu/caps.ts';
import { createClock, tick, type Clock } from './core/clock.ts';
import { fail } from './core/assert.ts';
import { readTransformRotation, type InstanceTransform } from './scene/instance-transform.ts';
import { createCamera, type Camera, type CameraOptions } from './scene/camera.ts';
import type { RenderScene, SceneOptions as RenderSceneOptions } from './render/renderer.ts';
import { arenaMesh, materialSlot, takeRenderOutput, type PreparedEdit, type RenderBackend, type SceneCore } from './render/backend.ts';
import { EDIT_DESC_CHECKS } from './render/edit-checks.ts';
import { ALL_VISIBILITY, CANVAS, type ViewRect } from './scene/views.ts';
import type { ViewListCore } from './render/backend.ts';
import type { WebGpuBackend } from './render/webgpu-backend.ts';
import { freeJoints, markJoints } from './render/joints.ts';
import type { ParticleKindDesc, Particles } from './fx/particles.ts';
import type { ParticleSystemCore } from './fx/particle-system.ts';
import type { GlBackend } from './render/gl/renderer.ts';
import type { GlRenderScene } from './render/gl/scene.ts';
import {
  checkUniformMeshScale, despawnDynamic, handleEpoch, isAliveSince, liveSlot, markDirty, markDirtyRange, markFieldsRange, markStretchedRange, setDynamicField,
  setDynamicMorphWeights, setDynamicScale,
  forgetReleasedItems, setDynamicMaterial, setDynamicTint, setDynamicUser, setDynamicUvTransform, setDynamicVisible, spawnDynamic, viewVisibleOf, writeUniformScale, type DynamicSet, type SpawnOptions as DrawSpawnOptions,
} from './render/dynamic-draws.ts';
import {
  attach, createAttachments, detach, ensureSlots, parentOf, resolveAttachments, setOffset, type AttachOptions, type Attachments,
} from './scene/attachments.ts';
import { flushRemovals } from './scene/lifecycle.ts';
import { ledgerFromContent } from './scene/edit-ledger.ts';
import { countDynamicReferences } from './scene/edit-references.ts';
import { createEditQueue, createSceneEditor, publishEdits, type EditApplier, type EditQueue, type SceneEdit, type SceneEditor } from './scene/edits.ts';
import { sceneEditors } from './scene/scene-editors.ts';
import type { MeshHit, MeshPicker, PickInstances, PickOptions } from './scene/mesh-picking.ts';
import type { LinePicker } from './scene/line-picking.ts';
import type { PickViewport, PrimitiveHit } from './scene/primitive-picking.ts';
import { resetPrimitiveHit } from './scene/pick-hits.ts';
import {
  addInstanceAnchor, addWorldAnchor, createAnchors, projectAnchors, removeAnchor, setAnchorPosition, type Anchors,
} from './ui/anchors.ts';
import { setLightDirection, setLightPosition, writeLight } from './render/lights.ts';
import type { LightCulling } from './render/cluster-lights.ts';
import { knobsFor, type QualityKnobs, type Tier } from './render/quality.ts';
import type { LightDesc, SceneContent, TextureSlot } from './render/content-types.ts';
import { setHookParam, setTextureTransform } from './render/materials.ts';
import { namesShader } from './render/hook-core.ts';
import { hookTools } from './render/hook-tools.ts';
import type { Stats } from './render/stats.ts';
import { LIGHT_LAYERS } from './render/frame-uniforms.ts';
import type { PostSettings } from './render/post-settings.ts';
import type { ColorLut } from './render/post-lut.ts';
import type { Fog } from './render/fog.ts';
import type { Ambient } from './render/ambient.ts';
import type { Environment, EnvironmentOptions, EnvironmentSource } from './render/environments.ts';
import type { BodyPoseSource } from './scene/body-bindings.ts';
import type { LineSet, LineSetOptions } from './render/line-pass.ts';
import type { LinesDesc } from './render/lines.ts';

export type {
  SceneContent, MeshDesc, MorphDesc, SubmeshDesc, TextureDesc, MaterialDesc, MaterialSampler, StaticInstanceDesc, LightDesc, LightmapSetDesc,
  TextureSlot,
} from './render/content-types.ts';
export { buildMesh, buildMeshes } from './asset/mesh-builder.ts';
export { impostorQuad } from './asset/impostor-mesh.ts';
export { ALL_VISIBILITY, CANVAS, DEFAULT_VISIBILITY, viewAt, toOutputPixels, type ViewRect } from './scene/views.ts';
export type { MeshInput, SubmeshInput } from './asset/mesh-builder.ts';
export type { TextureImage, TexturePixels } from './render/content-types.ts';
export type { BlockFormat, CompressedLevels } from './gpu/texture-levels.ts';
export type { LinesDesc, PrimitiveKind } from './render/lines.ts';
export type { LineSet, LineSetHook, LineSetOptions } from './render/line-pass.ts';
export { normalMapFromHeight } from './render/normal-map.ts';
export type { HeightPixels, HeightSource, NormalMapOptions } from './render/normal-map.ts';
// Primitives (geometry.box, geometry.sphere, …), curves and models of placed parts: a namespace here, because
// zorzajs/physics has collision shapes of the same names; zorzajs/geometry exports the same names bare.
export * as geometry from './asset/geometry.ts';
export { createModel } from './asset/model.ts';
export type { BuildOptions, GeometryInput, Model, PartOptions, Transform } from './asset/model.ts';
export type { Geometry } from './asset/primitives.ts';
export type { Camera, CameraOptions, CameraProjection } from './scene/camera.ts';
export type { Stats, CpuSplit } from './render/stats.ts';
export type { Tier, QualityKnobs } from './render/quality.ts';
export type { EmitterOptions, Particles, ParticleKindDesc, ParticleRange, ParticleShape, ParticleColorKey, ParticleSizeKey } from './fx/particles.ts';

/** How a scene is built (src/render/renderer.ts SceneOptions), and the kinds of particle emitter it can make. */
export interface SceneOptions extends RenderSceneOptions {
  /**
   * Kinds of particle emitter (ARCHITECTURE §18): their pipelines compile and their buffers are made while the scene
   * loads, and Scene.particles adds and removes emitters of them at run time. Absent: no particles, and nothing of
   * them is compiled, allocated or drawn.
   */
  particles?: readonly ParticleKindDesc[];
  /**
   * Meshes Scene.pick can hit (src/scene/mesh-picking.ts): names or indices of meshes in the static vertex layout
   * without morph targets. Their positions, uv0 and indices, and the static placements that use them, are copied
   * while the scene loads. Absent: nothing is kept, and Scene.pick throws.
   */
  pick?: PickOptions;
}
export type { Fog, FogDesc, FogSpace } from './render/fog.ts';
export type { Ambient, AmbientDesc } from './render/ambient.ts';
export type { Environment, EnvironmentCube, EnvironmentImage, EnvironmentOptions, EnvironmentSource } from './render/environments.ts';
/** Initial pose and appearance of a dynamic instance. Omitted pose components use identity. */
export interface SpawnOptions extends DrawSpawnOptions, InstanceTransform {}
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
export { spriteCell, writeScale } from './render/instance-layout.ts';
export type { PostSettings, ToneMapper } from './render/post-settings.ts';
export { createPostSettings, sceneColorForDisplay } from './render/post-settings.ts';
export type { ColorLut } from './render/post-lut.ts';
export { generateLut, lutFromImage, lutFromStrip, neutralLut, neutralStrip } from './render/post-lut.ts';
export { checkSupport, isWebGPUAvailable, type WebGPUStatus, type WebGPUSupport } from './gpu/support.ts';

/** One camera view of Engine.prepareViews. */
export interface CameraView {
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
  /** A camera cut in view `index`: its history (frames, and TAA history once TAA is drawn) starts again; the others keep theirs. */
  cut(index: number): void;
  /** Releases the views' targets and passes. Safe twice; a released list cannot draw. */
  release(): void;
  readonly released: boolean;
}

export interface EngineOptions {
  /**
   * The backend to start: 'webgpu', 'webgl2', or 'auto', which tries WebGPU first, its software adapter included,
   * and falls back to WebGL 2 while the canvas is still unbound. A forced one starts or names why it did not.
   * Default 'webgpu' while the WebGL 2 renderer is incomplete: a scene it cannot draw fails at load, naming what it
   * needs.
   */
  backend?: BackendPreference;
  tier?: Tier;
  /** Every simulation step advances exactly this many seconds (deterministic runs). */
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
  /** Updates only the supplied fields. Use a scalar scale to keep axis ratios or three components to set new ones. */
  setTransform(handle: number, transform: InstanceTransform): void;
  /**
   * Position, rotation (unit quaternion) and uniform scale. On an instance of a mesh SceneOptions.stretch lists the scale
   * sets its largest axis and keeps its ratios (setScale), and a negative one reflects it through its origin, drawn as
   * a mirror. A negative scale on an instance of any other mesh is not supported (it is culled and lit wrongly).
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
   * SceneOptions.stretch; replaced when spawning grows storage.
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
   * Moves the placement of a material's texture slot (ARCHITECTURE §8, Material animation): the slot's whole texture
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
   * Sets parameter `name` of the scene's screen hook (ScreenHookDesc.params; SceneOptions.screenParams gave its value
   * at creation): `x` for an `f32`, `x, y` for a `vec2f`, up to `x, y, z, w` for a `vec4f`. The next frame uploads the
   * hook's block, once; an unchanged value writes nothing. Throws an EngineError when the scene has no screen hook, on
   * a parameter the hook does not declare or a missing or non-finite number. No-op on a destroyed scene.
   * Allocation-free.
   */
  setScreenParam(name: string, x: number, y?: number, z?: number, w?: number): void;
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
  /** Replaces the child's local transform. Omitted components take their identity values. */
  setAttachmentOffset(child: number, offset: InstanceTransform | ArrayLike<number>): boolean;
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
  /**
   * Nearest triangle along a ray (Float32Array(6): origin, direction; rayFromCss and rayFromCamera in zorzajs/input
   * give one from the near plane with a unit direction) among the static placements and the live, visible dynamic
   * instances of the meshes SceneOptions.pick lists. Writes it to hit (createMeshHit) and returns whether there was
   * one; allocation-free. Instances are tested where their transforms are now, attached children where the last
   * frame put them. Throws in a scene created without SceneOptions.pick; false once the scene is destroyed.
   */
  pick(ray: ArrayLike<number>, hit: MeshHit, mask?: number): boolean;
  /** CPU bytes picking holds: 0 in a scene without SceneOptions.pick. */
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
  meshIndex(name: string): number;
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
   * play and publishes it between frames, one edit a frame, in commit order across the engine's scenes. One edit of a
   * scene is open at a time. Throws unless the scene was created with SceneOptions.editable. Neither renderer applies
   * edits yet: a commit rejects, naming the backend.
   */
  edit(): SceneEdit;
  /**
   * Releases everything the scene owns, in one call: its GPU buffers and textures (grown ones
   * included), so the memory counters in engine.stats are back to what they were before
   * createScene, to the byte, unless the engine allocated objects of its own in between (frames
   * allocate render targets on the first frame and on resize, the bloom and depth-of-field
   * chains when they are switched on, and opaqueColor on the first frame that splits the main
   * pass); its instances, lights, joints, line sets, attachments and anchors. What the engine shares
   * between scenes (pipelines, layouts, the environment) stays. Afterwards every handle of the scene
   * is dead: calls that query or write are no-ops with the dead-handle answer (isAlive false, slotOf
   * −1, despawn false, joints and transforms empty), calls that create something (spawn,
   * allocateJoints, addAnchor, addInstanceAnchor, createLines, meshIndex) and `internal`/`attachments` throw an
   * EngineError, and so does engine.frame with the scene. Called inside the update of the frame that
   * renders this scene, that frame ends when the update returns: nothing of it is drawn and the
   * canvas keeps the previous image; engine.start's loop stops before its next frame. A second call
   * does nothing.
   */
  destroy(): void;
  /** True once destroy() was called, by the game or by engine.destroy(). */
  readonly destroyed: boolean;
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
  /** The built-in studio used by scenes without SceneOptions.environment. */
  readonly defaultEnvironment: Environment;
  /** Bakes a shared environment from linear HDR or sRGB pixels. Call during loading. */
  createEnvironment(source: EnvironmentSource, options?: EnvironmentOptions): Promise<Environment>;
  createScene(content: SceneContent, options?: SceneOptions): Promise<Scene>;
  createCamera(options?: CameraOptions): Camera;
  createCamera(fovY?: number, near?: number): Camera;
  /** Sets the canvas backing store from CSS size × devicePixelRatio (capped by the tier). */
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
  /**
   * Advances the clock, runs `update` and publishes scene edits once, then draws `views` in order: every view draws the
   * same simulation snapshot. The single-camera `frame` stays the default.
   */
  frameViews(scene: Scene, views: ViewList, now: number, update?: (dt: number, time: number) => void): void;
  /**
   * Runs the requestAnimationFrame loop. `after` runs once the frame is submitted. The loop stops
   * by itself before its next frame when its scene is destroyed; start it again with another scene.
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

/** What a live scene's methods reach; destroy() sets it to null, so a destroyed Scene object holds none of it. */
interface SceneState {
  readonly renderer: RenderBackend;
  readonly internal: SceneCore;
  readonly dyn: DynamicSet;
  readonly att: Attachments;
  readonly anchors: Anchors;
  readonly poseScratch: Float64Array;
}

/** The joints and transforms of a destroyed scene: writes land nowhere. */
const NO_FLOATS = new Float32Array(0);
/** Scene.pick's view of the dynamic slots, refilled on each call (their arrays are replaced when storage grows). */
const pickInstances: { -readonly [K in keyof PickInstances]: PickInstances[K] } = {
  count: 0, handles: new Int32Array(0), mesh: new Int32Array(0), visible: new Uint8Array(0), transforms: NO_FLOATS, stretch: NO_FLOATS,
};
/** The anchors of a destroyed scene: none alive (shared, never written). */
let noAnchors: Anchors | null = null;

function destroyedScene(what: string): never {
  return fail(`${what}: the scene was destroyed`);
}

function writeNamedTransform(st: SceneState, slot: number, transform: InstanceTransform, rotation: ArrayLike<number> | undefined): void {
  const dyn = st.dyn, t = dyn.transforms, o = slot * 8;
  const { position, scale } = transform;
  if (position === undefined && rotation === undefined && scale === undefined) return;
  if (typeof scale === 'number') {
    if (dyn.st === null) t[o + 3] = scale;
    else writeUniformScale(dyn, slot, scale);
  } else if (scale !== undefined) {
    setDynamicScale(dyn, slot, scale[0], scale[1], scale[2], st.internal.arena.names);
  }
  if (position !== undefined) {
    t[o] = position[0]; t[o + 1] = position[1]; t[o + 2] = position[2];
  }
  if (rotation !== undefined) {
    t[o + 4] = rotation[0]; t[o + 5] = rotation[1]; t[o + 6] = rotation[2]; t[o + 7] = rotation[3];
  }
  markDirty(dyn, slot);
}

/** `release` is the engine's part of destroy(): it frees the GPU side and forgets the scene. */
function wrapScene(
  renderer: RenderBackend, internal: SceneCore, release: (scene: Scene, internal: SceneCore) => void, fx: ParticleSystemCore | null = null,
  picker: MeshPicker | null = null, editor: SceneEditor | null = null,
  // Picking's code, loaded by createScene once SceneOptions.pick or SceneOptions.lines asks for it.
  meshPicking: typeof import('./scene/mesh-picking.ts') | null = null, linePicking: typeof import('./scene/line-picking.ts') | null = null,
): Scene {
  const att = createAttachments();
  ensureSlots(att, internal.dynamic.capacity);
  let st: SceneState | null = { renderer, internal, dyn: internal.dynamic, att, anchors: createAnchors(), poseScratch: new Float64Array(7) };
  let lightCulling: LightCulling = internal.clusters.mode;
  let linePicker: LinePicker | null = null;
  const scene: Scene = {
    get destroyed() { return st === null; },
    // The WebGPU record, or the WebGL 2 one in its place (the getter's documentation says to check `backend`).
    get internal() { return (st ?? destroyedScene('internal')).internal as RenderScene; },
    get attachments() { return (st ?? destroyedScene('attachments')).att; },
    get anchors() { return st !== null ? st.anchors : (noAnchors ??= createAnchors(0)); },
    get joints() { return st !== null ? st.internal.joints : NO_FLOATS; },
    get transforms() { return st !== null ? st.dyn.transforms : NO_FLOATS; },
    get stretch() { return st !== null && st.dyn.st !== null ? st.dyn.st.ratios : NO_FLOATS; },
    get fields() { return st !== null && st.dyn.fields !== null ? st.dyn.fields.values : NO_FLOATS; },
    get fieldStride() { return st !== null && st.dyn.fields !== null ? st.dyn.fields.layout.floats : 0; },
    fieldOffset(name) {
      const fl = st === null ? null : st.dyn.fields;
      if (fl === null) return -1;
      for (const f of fl.layout.fields) if (f.name === name) return f.offset;
      return -1;
    },
    markFields(first, count) {
      if (st !== null) markFieldsRange(st.dyn, first, count);
    },
    clearColor: internal.clearColor,
    fog: internal.fog,
    ambient: internal.ambient,
    particles: fx !== null ? fx.api : null,
    get instancesAlive() { return st !== null ? st.dyn.alive - st.dyn.reserved : 0; },
    // The statics a renderer spawned are not the game's instances (DynamicSet.reserved).
    maxInstances: internal.dynamic.maxSlots - 1 - internal.dynamic.reserved,
    generationLimit: internal.dynamic.genLimit,
    exposure: 1,
    envIntensity: 1,
    spawn(mesh, options) {
      const s = st ?? destroyedScene('spawn');
      const content = typeof mesh === 'string' ? scene.meshIndex(mesh) : mesh;
      // An editable scene's arena has indices of its own for the meshes edits added (SceneCore.meshArena).
      const index = arenaMesh(s.internal, content);
      if (index < 0) fail(`spawn: mesh ${content} is not in the scene (not published yet, or released)`);
      const hasPose = options !== undefined && (options.position !== undefined || options.quaternion !== undefined || options.euler !== undefined || options.scale !== undefined);
      const rotation = hasPose ? readTransformRotation(options, s.poseScratch) : undefined;
      const scale = options?.scale;
      if (scale !== undefined && typeof scale !== 'number' && s.dyn.st?.listed[index] !== 1) {
        checkUniformMeshScale(index, s.internal.arena.names, scale[0], scale[1], scale[2]);
      }
      // An editable scene's material set has slots of its own for the materials edits added (SceneCore.materialSlot).
      const opts = options?.materials === undefined || s.internal.materialSlot === undefined ? options : inMaterialSlots(s.internal, options, options.materials);
      // Validate before allocating a slot. Storage growth may replace both transforms and handles.
      const slot = spawnDynamic(s.dyn, s.internal.arena, s.internal.materials, index, opts);
      if (hasPose) writeNamedTransform(s, slot, options, rotation);
      return s.dyn.handles[slot];
    },
    despawn(h) {
      return st !== null && despawnDynamic(st.dyn, h);
    },
    isAlive(h) {
      return st !== null && liveSlot(st.dyn, h) >= 0;
    },
    handleEpoch(h) {
      return st !== null ? handleEpoch(st.dyn, h) : -1;
    },
    isAliveSince(h, epoch) {
      return st !== null && isAliveSince(st.dyn, h, epoch);
    },
    slotOf(h) {
      return st !== null ? liveSlot(st.dyn, h) : -1;
    },
    setTransform(h, transform: InstanceTransform | number, py: number = 0, pz: number = 0,
      qx: number = 0, qy: number = 0, qz: number = 0, qw: number = 1, scale: number = 1) {
      if (st === null) return;
      const dyn = st.dyn, slot = liveSlot(dyn, h);
      if (slot < 0) return;
      const t = dyn.transforms, o = slot * 8;
      if (typeof transform === 'number') {
        t[o] = transform; t[o + 1] = py; t[o + 2] = pz;
        t[o + 4] = qx; t[o + 5] = qy; t[o + 6] = qz; t[o + 7] = qw;
        if (dyn.st === null) t[o + 3] = scale;
        else writeUniformScale(dyn, slot, scale);
      } else {
        writeNamedTransform(st, slot, transform, readTransformRotation(transform, st.poseScratch));
        return;
      }
      markDirty(dyn, slot);
    },
    setPosition(h, px, py, pz) {
      if (st === null) return;
      const dyn = st.dyn, slot = liveSlot(dyn, h);
      if (slot < 0) return;
      const t = dyn.transforms, o = slot * 8;
      t[o] = px; t[o + 1] = py; t[o + 2] = pz;
      markDirty(dyn, slot);
    },
    setRotation(h, axis, radians) {
      if (st === null) return;
      const dyn = st.dyn, slot = liveSlot(dyn, h);
      if (slot < 0) return;
      if (axis !== 'x' && axis !== 'y' && axis !== 'z') fail('setRotation: axis must be x, y or z');
      if (!Number.isFinite(radians)) fail('setRotation: radians must be finite');
      const t = dyn.transforms, o = slot * 8;
      const half = radians * 0.5, sin = Math.sin(half);
      t[o + 4] = axis === 'x' ? sin : 0;
      t[o + 5] = axis === 'y' ? sin : 0;
      t[o + 6] = axis === 'z' ? sin : 0;
      t[o + 7] = Math.cos(half);
      markDirty(dyn, slot);
    },
    syncBody(h, world, body, interpolate = true) {
      if (st === null) return false;
      const dyn = st.dyn, slot = liveSlot(dyn, h), pose = st.poseScratch;
      if (slot < 0 || !world.writePose(body, pose, interpolate)) return false;
      const t = dyn.transforms, o = slot * 8;
      t[o] = pose[0]; t[o + 1] = pose[1]; t[o + 2] = pose[2];
      t[o + 4] = pose[3]; t[o + 5] = pose[4]; t[o + 6] = pose[5]; t[o + 7] = pose[6];
      markDirty(dyn, slot);
      return true;
    },
    markMoved(first, count) {
      if (st !== null) markDirtyRange(st.dyn, first, count);
    },
    setScale(h, sx, sy, sz) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicScale(st.dyn, slot, sx, sy, sz, st.internal.arena.names);
    },
    setTransformAxes(h, px, py, pz, qx, qy, qz, qw, sx, sy, sz) {
      if (st === null) return;
      const dyn = st.dyn, slot = liveSlot(dyn, h);
      if (slot < 0) return;
      const t = dyn.transforms, o = slot * 8;
      t[o] = px; t[o + 1] = py; t[o + 2] = pz;
      t[o + 4] = qx; t[o + 5] = qy; t[o + 6] = qz; t[o + 7] = qw;
      setDynamicScale(dyn, slot, sx, sy, sz, st.internal.arena.names);
    },
    markStretched(first, count) {
      if (st !== null) markStretchedRange(st.dyn, first, count);
    },
    setTint(h, r, g, b, a) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicTint(st.dyn, slot, r, g, b, a);
    },
    setField(h, name, x, y, z, w) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicField(st.dyn, slot, name, x, y, z, w);
    },
    setUser(h, a, b, c) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicUser(st.dyn, slot, a, b, c);
    },
    setUvTransform(h, su, sv, ou, ov) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicUvTransform(st.dyn, st.internal.arena, st.internal.materials, slot, su, sv, ou, ov);
    },
    setTextureTransform(material, slot, ou, ov, rotation, su, sv) {
      if (st !== null) setTextureTransform(st.internal.materials, liveMaterial(st.internal, material, 'setTextureTransform'), slot, ou, ov, rotation, su, sv);
    },
    setHookParam(material, name, x, y, z, w) {
      if (st !== null) setHookParam(st.internal.materials, liveMaterial(st.internal, material, 'setHookParam'), name, x, y, z, w);
    },
    setScreenParam(name, x, y, z, w) {
      if (st === null) return;
      const screen = st.internal.screen ?? null;
      if (screen === null) fail('setScreenParam: the scene has no screen hook (SceneOptions.screen)');
      // A scene with a screen hook loaded the hook modules while it loaded (hook-tools.ts).
      hookTools().screen.setScreenParam(screen.values, name, x, y, z, w);
    },
    setMaterial(h, material, submesh) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot < 0) return;
      setDynamicMaterial(st.dyn, st.internal.arena, st.internal.materials, slot, liveMaterial(st.internal, material, 'setMaterial'), submesh, st.internal.dynamicResources.pipelines);
    },
    setVisible(h, v) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicVisible(st.dyn, st.internal.arena, slot, v);
    },
    setMorphWeights(h, weights, offset = 0) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicMorphWeights(st.dyn, slot, weights, offset);
    },
    setLayerIntensity(layer, value) {
      if (st !== null && layer >= 0 && layer < LIGHT_LAYERS) st.internal.layers[layer] = value;
    },
    setLight(index, light) {
      if (st !== null) writeLight(st.internal.lights, index, light);
    },
    setLightPosition(light, x, y, z) {
      if (st !== null) setLightPosition(st.internal.lights, light, x, y, z);
    },
    setLightDirection(light, x, y, z) {
      if (st !== null) setLightDirection(st.internal.lights, light, x, y, z);
    },
    get lightCulling() { return st !== null ? st.internal.clusters.mode : lightCulling; },
    set lightCulling(mode: LightCulling) { if (st !== null) st.internal.clusters.mode = mode; },
    allocateJoints(count) {
      const s = st ?? destroyedScene('allocateJoints');
      return s.renderer.allocateJoints(s.internal, count);
    },
    freeJoints(first, count) {
      if (st !== null) freeJoints(st.internal, first, count);
    },
    markJoints(first, count) {
      if (st !== null) markJoints(st.internal, first, count);
    },
    attach(child, parent, options) {
      return st !== null && attach(st.att, st.dyn, child, parent, options);
    },
    detach(child) {
      return st !== null && detach(st.att, st.dyn, child);
    },
    setAttachmentOffset(child, offset) {
      return st !== null && setOffset(st.att, st.dyn, child, offset);
    },
    parentOf(child) {
      return st !== null ? parentOf(st.att, st.dyn, child) : 0;
    },
    addAnchor(x, y, z) {
      return addWorldAnchor((st ?? destroyedScene('addAnchor')).anchors, x, y, z);
    },
    addInstanceAnchor(instance, x, y, z) {
      return addInstanceAnchor((st ?? destroyedScene('addInstanceAnchor')).anchors, instance, x, y, z);
    },
    setAnchorPosition(anchor, x, y, z) {
      if (st !== null) setAnchorPosition(st.anchors, anchor, x, y, z);
    },
    removeAnchor(anchor) {
      if (st !== null) removeAnchor(st.anchors, anchor);
    },
    pick(ray, hit, mask = ALL_VISIBILITY) {
      if (st === null) return false;
      if (picker === null) fail('pick: the scene was created without SceneOptions.pick');
      const dyn = st.dyn;
      // Through a camera view's mask (CameraView.mask), the placements whose visibility bits it admits.
      pickInstances.count = dyn.count; pickInstances.handles = dyn.handles; pickInstances.mesh = dyn.mesh; pickInstances.visible = viewVisibleOf(dyn, mask);
      pickInstances.transforms = dyn.transforms; pickInstances.stretch = dyn.st !== null ? dyn.st.ratios : NO_FLOATS;
      return meshPicking!.pickMeshes(picker, ray, pickInstances, hit, mask);
    },
    get pickBytes() { return picker !== null && st !== null ? picker.bytes : 0; },
    createLines(desc, options) {
      const s = st ?? destroyedScene('createLines');
      if (s.internal.lines === null) fail('createLines: the scene was created without SceneOptions.lines');
      return s.renderer.createLines(s.internal, desc, options);
    },
    pickLines(camera, viewport, cx, cy, hit, slop = 0) {
      if (st === null) { resetPrimitiveHit(hit); return false; }
      const lines = st.internal.lines;
      if (lines === null) fail('pickLines: the scene was created without SceneOptions.lines');
      return linePicking!.pickLineSets(linePicker ??= linePicking!.createLinePicker(), lines, camera, viewport, cx, cy, hit, slop);
    },
    meshIndex(name) {
      const internal = (st ?? destroyedScene('meshIndex')).internal;
      const i = internal.meshNames?.get(name) ?? internal.arena.names.get(name);
      if (i === undefined) fail(`no mesh named ${name}`);
      return i;
    },
    edit() {
      if (st === null) destroyedScene('edit');
      if (editor === null) fail('edit: the scene was created without SceneOptions.editable');
      return editor.edit();
    },
    destroy() {
      const s = st;
      if (s === null) return;
      lightCulling = s.internal.clusters.mode;
      st = null;
      // Its queued edits fail and a prepared one is discarded before the scene's GPU side goes.
      editor?.destroy();
      if (fx !== null) fx.release();
      release(scene, s.internal);
    },
  };
  return scene;
}

/**
 * The editor of a scene created with SceneOptions.editable: the engine's queue, the backend's prepare, publish and
 * discard for this scene, and the game's references counted from its dynamic set (the statics a renderer spawned
 * there are the ledger's, not the game's).
 */
function createEditor(backend: RenderBackend, internal: SceneCore, content: SceneContent, queue: EditQueue): SceneEditor {
  const applier: EditApplier<PreparedEdit> = {
    prepare: (plan) => backend.prepareEdit(internal, plan),
    publish: (prepared, plan) => {
      backend.publishEdit(internal, prepared, plan);
      // A released material's slot, or a released mesh's arena index and rows, may go to another, and a replaced mesh's
      // rows draw other vertices: no released instance slot keeps items drawn with them.
      if (plan.release.materials.length > 0 || plan.release.meshes.length > 0 || plan.replaceMeshes.length > 0) forgetReleasedItems(internal.dynamic);
    },
    discard: (prepared) => backend.discardEdit(prepared),
    uploadBytes: (prepared) => prepared.uploadBytes,
  };
  return createSceneEditor(queue, ledgerFromContent(content), applier, {
    // createScene's checks of each description, at the call that stages it.
    checks: EDIT_DESC_CHECKS,
    countLive: (meshes, materials) => {
      const map = internal.meshArena, slots = internal.materialSlot;
      if (map === undefined || slots === undefined) {
        countDynamicReferences(internal.dynamic, internal.dynamic.staticSlot, meshes, materials);
        return;
      }
      // The dynamic set names arena meshes and material slots; the ledger counts content meshes and materials
      // (SceneCore.meshArena, materialSlot).
      const byArena = new Uint32Array(internal.arena.submeshCount.length), bySlot = new Uint32Array(internal.materials.count);
      countDynamicReferences(internal.dynamic, internal.dynamic.staticSlot, byArena, bySlot);
      for (let c = 0; c < meshes.length && c < map.length; c++) if (map[c] >= 0) meshes[c] += byArena[map[c]];
      for (let c = 0; c < materials.length && c < slots.length; c++) if (slots[c] >= 0) materials[c] += bySlot[slots[c]];
    },
    textureSize: (index) => {
      const size = backend.textureSize(internal, index);
      return size === null ? null : { width: size[0], height: size[1] };
    },
  });
}

/**
 * The slot of content material `material` in the scene's set (SceneCore.materialSlot): the index itself on a scene
 * without edits, whose calls check the range; on an editable one a material not in the scene throws, naming `call`.
 */
function liveMaterial(core: SceneCore, material: number, call: string): number {
  if (core.materialSlot === undefined) return material;
  const slot = materialSlot(core, material);
  return slot >= 0 ? slot : fail(`${call}: material ${material} is not in the scene (not published yet, or released)`);
}

/**
 * `options` with `materials` (its SpawnOptions.materials) as slots of an editable scene's set: itself when every one
 * is its own slot, as the build's materials are, else a copy (a spawn naming a material an edit added allocates it).
 */
function inMaterialSlots<O extends { readonly materials?: readonly number[] }>(core: SceneCore, options: O, materials: readonly number[]): O {
  let same = true;
  for (let k = 0; k < materials.length; k++) if (liveMaterial(core, materials[k], 'spawn') !== materials[k]) same = false;
  return same ? options : { ...options, materials: materials.map((m) => liveMaterial(core, m, 'spawn')) };
}

/** What a live engine's methods reach; destroy() sets it to null. */
interface EngineState {
  readonly backend: RenderBackend;
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
}

function destroyedEngine(what: string): never {
  return fail(`${what}: the engine was destroyed`);
}

export async function createEngine(canvas: HTMLCanvasElement | OffscreenCanvas, options: EngineOptions = {}): Promise<Engine> {
  const output = takeRenderOutput(options);
  const knobs = knobsFor(options.tier);
  const transparent = options.transparent ?? false;
  if (typeof transparent !== 'boolean') fail(`createEngine: transparent must be a boolean, not ${JSON.stringify(transparent)}`);
  // 'webgpu' unless asked: until the WebGL 2 renderer draws lit content, 'auto' would trade a clear start-up
  // failure for a load failure in every lit game (docs/development/plan-0.6.0.md makes 'auto' the default later).
  const preference = options.backend ?? 'webgpu';
  // WebGPU's renderer (and its WGSL) downloads while the adapter is requested when WebGPU is likely to start: forced, or
  // 'auto' in a browser that has it. WebGL 2's renderer loads only once that backend has started, so a browser
  // without WebGPU loads no WebGPU code; 'auto' falling back on a browser with WebGPU may have fetched both.
  const likelyGpu = preference === 'webgpu' || (preference === 'auto' && typeof navigator !== 'undefined' && 'gpu' in navigator);
  const gpuModule = likelyGpu ? import('./render/webgpu-backend.ts') : null;
  gpuModule?.catch(() => {}); // a WebGL 2 start never awaits it
  const opened = await openBackend(canvas, 'createEngine', {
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
      : await (await import('./render/gl/renderer.ts')).createGlBackend(opened.gl, knobs, { transparent });
  } catch (e) {
    // A failed start-up keeps no device and lets go of the context.
    if (opened.gpu) destroyGpu(opened.gpu);
    else destroyGl(opened.gl);
    throw e;
  }
  const stats = backend.stats;
  stats.tier = options.tier ?? 'high';
  const clock = createClock(options.fixedDt ?? 0);
  const time = { time: 0, dt: 0, frame: 0 };
  let st: EngineState | null = { backend, canvas };
  /** Scenes created and not destroyed: the engine releases them with itself. */
  const scenes = new Set<Scene>();
  /** The edits of every editable scene, published one a frame in commit order (RFC 22). */
  const editQueue: EditQueue = createEditQueue();
  let running = false, raf = 0;
  let loopScene: Scene | null = null, loopCamera: Camera | null = null;
  let loopUpdate: ((dt: number, time: number) => void) | undefined;
  let loopAfter: (() => void) | undefined;
  // Canvas CSS size from the last resize (anchors are in CSS pixels); the backing store until then.
  let cssWidth = canvas.width, cssHeight = canvas.height;

  /** The byte counters in stats are otherwise written by frames: a scene made or released between them shows at once. */
  const syncMemory = (r: RenderBackend): void => {
    stats.textureBytes = r.mem.textureBytes;
    stats.targetBytes = r.mem.targetBytes;
    stats.bufferBytes = r.mem.bufferBytes;
  };

  syncMemory(backend);

  const releaseScene = (scene: Scene, internal: SceneCore): void => {
    scenes.delete(scene);
    if (st === null) return;
    // Its view lists go with it.
    for (const [core, owner] of viewLists) if (owner === scene) { viewLists.delete(core); st.backend.views?.release(core); }
    st.backend.releaseScene(internal);
    syncMemory(st.backend);
  };

  const frame = (scene: Scene, camera: Camera, now: number, update?: (dt: number, time: number) => void): void => {
    if (st === null) destroyedEngine('frame');
    if (scene.destroyed) destroyedScene('frame');
    const r = st.backend;
    tick(clock, now);
    const t0 = performance.now();
    if (update) {
      update(clock.dt, clock.time);
      // The update may have destroyed the scene or the engine: the frame ends here, before anything reads them.
      if (st === null || scene.destroyed) return;
    }
    const t1 = performance.now();
    // An edit prepared since the last frame goes in now, before anything reads the scenes (RFC 22).
    if (editQueue.head !== null) publishEdits(editQueue);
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
    r.renderFrame(rs, camera, time, output);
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
    stats.attachmentsSheared = att.sheared;
    stats.anchors = anchors.alive;
    stats.anchorsVisible = anchors.visible;
    r.finishFrameStats(clock);
  };

  // Prepared view lists, so a released scene or engine releases what its lists made.
  const viewLists = new Map<ViewListCore, Scene>();

  const prepareViews = async (scene: Scene, views: readonly CameraView[]): Promise<ViewList> => {
    const e = st ?? destroyedEngine('prepareViews');
    if (scene.destroyed) destroyedScene('prepareViews');
    const vb = e.backend.views;
    if (vb === undefined) fail('prepareViews: this backend draws no camera views');
    if (!Array.isArray(views)) fail('prepareViews: expected an array of views');
    const specs = views.map((v) => ({ camera: v?.camera, destination: v?.destination ?? CANVAS, rect: v?.rect ?? null, mask: v?.mask ?? ALL_VISIBILITY }));
    const core = await vb.prepare(scene.internal, specs as Parameters<typeof vb.prepare>[1]);
    if (st === null || scene.destroyed) { vb.release(core); fail('prepareViews: the engine or the scene was destroyed while the views were prepared'); }
    viewLists.set(core, scene);
    const history = (core as unknown as { slots: readonly { history: { frames: number } }[] }).slots;
    const list: ViewList = {
      views: Object.freeze(views.slice()),
      get rects() { return core.plan.rects; },
      framesSince: (i) => history[i]?.history.frames ?? fail(`framesSince: view ${i} out of range`),
      cut: (i) => {
        if (!(Number.isInteger(i) && i >= 0 && i < history.length)) fail(`cut: view ${i} out of range (the list has ${history.length})`);
        history[i].history.frames = 0;
      },
      release: () => {
        if (core.released) return;
        viewLists.delete(core);
        if (st !== null) { vb.release(core); syncMemory(st.backend); }
      },
      get released() { return core.released || st === null; },
    };
    viewListCores.set(list, core);
    syncMemory(e.backend);
    return list;
  };
  const viewListCores = new WeakMap<ViewList, ViewListCore>();

  const frameViews = (scene: Scene, list: ViewList, now: number, update?: (dt: number, time: number) => void): void => {
    if (st === null) destroyedEngine('frameViews');
    if (scene.destroyed) destroyedScene('frameViews');
    const core = viewListCores.get(list);
    if (core === undefined || core.released) fail('frameViews: the view list was released, or is not this engine\'s');
    if (viewLists.get(core) !== scene) fail('frameViews: the view list was prepared for another scene');
    const r = st.backend;
    tick(clock, now);
    const t0 = performance.now();
    if (update) {
      update(clock.dt, clock.time);
      if (st === null || scene.destroyed) return;
    }
    const t1 = performance.now();
    // One edit publication and one lifecycle pass for every view.
    if (editQueue.head !== null) publishEdits(editQueue);
    const rs = scene.internal, dyn = rs.dynamic, att = scene.attachments;
    if (dyn.pendingCount > 0 || att.count > 0 || att.visited !== 0 || dyn.parentMoves !== 0) {
      flushRemovals(dyn, rs.arena, att);
      resolveAttachments(att, dyn);
    }
    rs.exposure = scene.exposure;
    rs.envIntensity = scene.envIntensity;
    time.time = clock.time; time.dt = clock.dt; time.frame = clock.frame;
    r.views!.render(core, time);
    const t2 = performance.now();
    // Anchors project through one camera: a view list leaves them unprojected (Scene.anchors.visible 0).
    scene.anchors.visible = 0;
    stats.cpuMs.update = t1 - t0;
    stats.cpuMs.total = t2 - t0;
    r.finishFrameStats(clock);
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
    async createEnvironment(source, environmentOptions) {
      const e = st ?? destroyedEngine('createEnvironment');
      return e.backend.createEnvironment(source, environmentOptions);
    },
    async createScene(content, sceneOptions) {
      const e = st ?? destroyedEngine('createScene');
      // Picking's code and copy, before any GPU work: its option errors throw with nothing to release, and a scene that
      // picks nothing loads no picker. Without pick or lines the build starts in this call, as before picking was lazy.
      const wantsPicking = sceneOptions?.pick !== undefined || sceneOptions?.lines === true;
      const [meshPicking, linePicking] = wantsPicking ? await Promise.all([
        sceneOptions?.pick !== undefined ? import('./scene/mesh-picking.ts') : null,
        sceneOptions?.lines === true ? import('./scene/line-picking.ts') : null,
      ]) : [null, null];
      const picker = meshPicking !== null && sceneOptions?.pick !== undefined ? meshPicking.createMeshPicker(content, sceneOptions.pick) : null;
      let internal: SceneCore;
      try {
        // Rung-2 definitions draw on WebGPU; their compat stand-in on WebGL 2 is rung 2 slice 2.3 (material-shaders.ts).
        if (e.backend.backend !== 'webgpu' && (sceneOptions?.shaders !== undefined || content.materials?.some(namesShader) === true)) {
          fail('shaders: custom material definitions are drawn on WebGPU only so far (their compat stand-in on WebGL 2 comes with rung 2 slice 2.3)');
        }
        internal = await e.backend.createScene(content, sceneOptions);
      } catch (err) {
        // The build released its own objects; the counters engine.destroy() synced may have included them.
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
      const editor = sceneOptions?.editable === true ? createEditor(e.backend, internal, content, editQueue) : null;
      // Picking's copy of a mesh follows its vertex updates.
      if (editor !== null && picker !== null && meshPicking !== null) {
        editor.onPublished((plan) => { for (const u of [...plan.replaceMeshes, ...plan.updateMeshes]) meshPicking.updatePickMesh(picker, u.index, u.desc); });
      }
      const scene = wrapScene(e.backend, internal, releaseScene, fx, picker, editor, meshPicking, linePicking);
      if (editor !== null) sceneEditors.set(scene, editor);
      scenes.add(scene);
      syncMemory(e.backend);
      return scene;
    },
    createCamera,
    resize(width, height, devicePixelRatio) {
      if (st === null) return;
      const c = st.canvas;
      cssWidth = width > 0 ? width : 1; cssHeight = height > 0 ? height : 1;
      const dpr = Math.min(devicePixelRatio || 1, knobs.maxDpr);
      const w = Math.max(1, Math.round(width * dpr)), h = Math.max(1, Math.round(height * dpr));
      if (c.width !== w) c.width = w;
      if (c.height !== h) c.height = h;
    },
    frame,
    prepareViews,
    frameViews,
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
      stopLoop();
      // Scenes first: their release needs the renderer.
      for (const scene of [...scenes]) scene.destroy();
      st = null;
      e.backend.release();
      syncMemory(e.backend);
    },
  };
  return engine;
}
