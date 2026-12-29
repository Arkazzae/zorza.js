// Public entry point (ARCHITECTURE §10). Games never touch GPUDevice: they
// create scenes from content, spawn dynamic instances, and per frame write
// transforms, tints, joints, lights and light-layer intensities through
// methods that store into engine-owned typed arrays.
//
//   const engine = await createEngine(canvas, { tier: 'high' })
//   const scene  = await engine.createScene(content)   // static world → chunked bundles
//   const crate  = scene.add('crate')                 // dynamic instance
//   const camera = engine.createCamera()
//   engine.start(scene, camera, (dt, t) => game.update(dt, t))
//   crate.remove()                                // gone at this frame's flush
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

import type { ViewPostField } from './render/view-values.ts';
import type { AddOptions, Instance } from './scene/instance.ts';
import type { GpuOptions } from './gpu/gpu.ts';
import { openBackend, type Backend, type BackendFailure, type BackendPreference } from './gpu/backend.ts';
import type { Caps } from './gpu/caps.ts';
import { MAX_HANDLE_SLOTS } from './core/handle.ts';
import { createClock, tick, type Clock } from './core/clock.ts';
import { fail } from './core/assert.ts';
import { viewports, type Viewport } from './core/viewport.ts';
export { onResize } from './core/viewport.ts';
import { CanvasSize, followsCanvas } from './core/canvas-size.ts';
import { createCamera, type Camera, type CameraOptions } from './scene-contract/camera.ts';
import type { RenderScene, SceneOptions as RenderSceneOptions } from './render/renderer.ts';
import { checkLightCulling, takeRenderOutput, type RenderBackend, type SceneCore } from './render/backend.ts';
import type { GpuViewSample } from './gpu/gpu-sample.ts';
import type { ViewRecord } from './render/taa-math.ts';
import type { ViewRect, PointerViews } from './scene-contract/views.ts';
import type { EngineViews } from './engine-views.ts';
import type { FrameQueue } from './engine-frame-queue.ts';
export type { FrameCompletion, FrameQueue } from './engine-frame-queue.ts';
import type { WebGpuBackend } from './render/webgpu-backend.ts';
import type { Emitter, EmitterOptions, ParticleKinds, Particles } from './fx/particles.ts';
import type { ParticleSystemCore } from './fx/particle-system.ts';
import type { GlBackend } from './render/gl/renderer.ts';
import type { GlRenderScene } from './render/gl/scene.ts';
import { resolveAttachments, useStretchAttachments, type Attachments } from './scene/attachments.ts';
import { flushRemovals } from './scene/lifecycle.ts';
import type { EditQueue, SceneEdit } from './scene/edits.ts';
import { sceneEditors } from './scene/scene-editors.ts';
import type { MeshHit } from './scene/mesh-picking.ts';
import type { PickViewport, PrimitiveHit } from './scene/primitive-picking.ts';
import type { LabelHost } from './ui/labels.ts';
import type { LightCulling } from './render/cluster-lights.ts';
import { knobsFor, type QualityKnobs, type Tier } from './render/quality.ts';
import type { LightDesc, NamedContent, SceneContent } from './scene-contract/content-types.ts';
import type { Light } from './scene/light-object.ts';
import type { ModelSceneContent } from './asset/load-model.ts';
import type { Stats } from './render/stats.ts';
import type { PostSettings } from './render/post-settings.ts';
import type { ColorLut } from './render/post-lut.ts';
import type { Fog } from './render/fog.ts';
import type { IrradianceGridCaps, IrradianceGridChange } from './render/irradiance-grid.ts';
import type { Ambient } from './render/environment.ts';
import type { Environment, EnvironmentOptions, EnvironmentSource } from './render/environments.ts';
import type { LineSet, LineSetOptions } from './render/line-pass.ts';
import type { LinesDesc } from './render/lines.ts';
import type { Guides, GuidesOptions } from './scene/guides.ts';
export type { Volume } from './scene/volume-object.ts';
import type { VolumeCapabilities, VolumeDesc } from './render/volume-fields.ts';

export type {
  SceneContent, MeshDesc, InstanceSourceDesc, MorphDesc, SubmeshDesc, TextureDesc, MaterialDesc, MaterialSampler, StaticInstanceDesc, LightDesc, LightmapSetDesc,
  TextureSlot, Named, NamedContent,
} from './scene-contract/content-types.ts';
export type { Material } from './scene/material-object.ts';
export type { Light, LightFields } from './scene/light-object.ts';
export type { LiveVector } from './scene/instance-transform.ts';
export { buildMesh, buildMeshes } from './asset/mesh-builder.ts';
export { impostorQuad } from './asset/impostor-mesh.ts';
export { ALL_VISIBILITY, CANVAS, DEFAULT_VISIBILITY, viewAt, toOutputPixels, type ViewRect } from './scene-contract/views.ts';
export type { GpuViewSample } from './gpu/gpu-sample.ts';
export type { ViewRecord, ViewInvalidation } from './render/taa-math.ts';
export type { MeshInput, SubmeshInput } from './asset/mesh-builder.ts';
export type { TexelDimension, TexelFormat, TextureImage, TexturePixels, TextureTexels } from './scene-contract/content-types.ts';
export type { BlockFormat, CompressedLevels } from './gpu/texture-levels.ts';
export type { LinesDesc, PrimitiveKind } from './render/lines.ts';
export type { VolumeDensityRegion, VolumeGridSize } from './render/volume-density.ts';
export type { VolumeCapabilities, VolumeDesc, VolumeDetail, VolumeMedium, VolumePose } from './render/volume-fields.ts';
export type { LineSet, LineSetHook, LineSetOptions } from './render/line-pass.ts';
export type {
  AxesOptions, BoundsOptions, FrustumOptions, GridOptions, Guide, GuideColor, GuideStyle, Guides, GuidesOptions,
  LightGuideOptions, NormalsOptions,
} from './scene/guides.ts';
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
export type { Emitter, ParticleKinds, EmitterOptions, Particles, ParticleForce, ParticleForces, ParticleKindDesc, ParticleRange, ParticleShape, ParticleColorKey, ParticleSizeKey } from './fx/particles.ts';

/** How a scene is built (src/render/renderer.ts SceneOptions), and the kinds of particle emitter it can make. */
export interface SceneOptions extends Omit<RenderSceneOptions, 'volumes' | 'particles'> {
  /** Fixed density boxes, as a list or keyed by name. @experimental */
  volumes?: import('./scene-contract/content-types.ts').Named<VolumeDesc>;
  /**
   * Kinds of particle emitter (ARCHITECTURE §18): their pipelines compile and their buffers are made while the scene
   * loads, and Scene.addEmitter creates emitters of them at run time. Absent: no particles, and nothing of
   * them is compiled, allocated or drawn.
   */
  particles?: ParticleKinds;
  /**
   * The scene has groups and tags (Scene.createGroup, findByName, findById, findByTag, object.tags). Their code loads
   * with the scene. Absent: none of it is downloaded, and a frame does nothing for it. @default false
   */
  groups?: boolean;
}
export type { Fog, FogDesc, FogSpace } from './render/fog.ts';
export type { IrradianceGridCaps, IrradianceGridChange, IrradianceGridDesc, IrradianceGridSetDesc, IrradianceGridSource, IrradianceGridUpdate, IrradianceGridWeight } from './render/irradiance-grid.ts';
export type { Ambient, AmbientDesc } from './render/environment.ts';
export type { Environment, EnvironmentCube, EnvironmentImage, EnvironmentOptions, EnvironmentSource } from './render/environments.ts';
export type { LightKind, ShadowDesc } from './scene-contract/content-types.ts';
export type { LightCulling } from './render/cluster-lights.ts';
export { lookAt, updateCamera } from './scene-contract/camera.ts';
export type { Attachments, JointSource } from './scene/attachments.ts';
export { MAX_ATTACH_DEPTH } from './scene/attachments.ts';
export { setHookShared } from './render/hook-shared.ts';
export { DEFAULT_MAX_INSTANCES } from './core/handle.ts';
export { spriteCell, writeScale } from './render/instance-layout.ts';
export type { PostSettings, ToneMapper } from './render/post-settings.ts';
export type { CutoffDesc } from './render/cutoff.ts';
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
  /**
   * False draws a canvas view without the upscaler of zorzajs/upscale, for a map or HUD that needs its exact pixels.
   * By default it upscales every canvas view that has no temporalScale of its own.
   */
  readonly upscale?: boolean;
  readonly camera: Camera;
  /** CANVAS (−1, the default) or a view target: the scene's TextureDesc.target textures, numbered 0, 1, … in content order. */
  readonly destination?: number;
  /** Where in the destination, output pixels from its top left (default all of it); its aspect is the camera's. */
  readonly rect?: ViewRect | null;
  /** The camera's visibility mask (default all bits): it draws and picks the placements whose bits overlap it. */
  readonly mask?: number;
  /**
   * A world plane [nx, ny, nz, d]: the view draws only what has n·p + d > 0, as a mirror leaves out what stands behind
   * it. Read every frame, so writing into the array moves the plane. The camera stands on the other side
   * (n·eye + d < 0), as reflectCamera's does; on a frame where it does not, the view is drawn unclipped. Only for a
   * view into a texture, through a perspective camera, without temporalScale. Volumes are drawn in it from the plane on:
   * the medium behind the plane is not seen. Soft particles are drawn hard in it.
   */
  readonly clip?: ArrayLike<number>;
  /**
   * False leaves the scene's volumes out of this view, so that a mirror over a floor does not lay the mist twice. Its
   * volumeFade materials and glass then draw as in a scene without medium. Read every frame from the object given to
   * prepareViews. Default true.
   */
  readonly volumes?: boolean;
  /**
   * A factor on Scene.exposure in this view (default 1), on top of automatic exposure where that is on: the meter reads
   * the light before exposure, so it does not undo the factor. Canvas views only. Read every frame from the object given
   * to prepareViews, as are hookShared, screenParams and post: name a field there for the list to read it at all.
   */
  exposure?: number;
  /**
   * Values the hooks share (HookDesc.shared, by name) that replace the scene's while this view is drawn. For colour
   * (surface): a shadow drawn during the view reads them too, and a kept one keeps what it was drawn with.
   */
  hookShared?: Readonly<Record<string, number | ArrayLike<number>>>;
  /** Parameters of screen passes that replace the scene's in this view, by pass name (a single hook: the hook's name). */
  screenParams?: Readonly<Record<string, Readonly<Record<string, number | ArrayLike<number>>>>>;
  /** Fields of engine.post that replace the engine's in this view. Canvas views only. */
  post?: Partial<Pick<PostSettings, ViewPostField>>;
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
  /**
   * View `index`'s GPU span, a live record filled a few frames late: the frame and view it belongs to, its time and the
   * spans dropped or expired. Null with timestamps off (EngineOptions.timestamps) or without the adapter's or
   * context's timer queries.
   */
  gpu(index: number): Readonly<GpuViewSample> | null;
  /**
   * View `index`'s record, live: the current and previous rectangles, matrices and jitter of its last frame, and
   * whether its colour and visibility histories are usable, with why they last were not.
   */
  record(index: number): Readonly<ViewRecord>;
  /** A camera cut in view `index`: its frame count and any temporal history restart and the others keep theirs. */
  cut(index: number): void;
  /**
   * View `index` draws with `mask` from the next frame (CameraView.mask; `views[index].mask` reads it back). Targets,
   * histories and pipelines stay, so a temporal view keeps the history of what stays visible; a surface newly shown or
   * hidden fails the history's depth test. Allocation-free unless the view then samples other view targets: a mask under
   * which the list no longer holds is refused and changes nothing.
   */
  setMask(index: number, mask: number): void;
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
  /**
   * Single settings of the tier, merged over it once at the start; engine.knobs shows the result. createEngine refuses
   * an unknown name, a value out of range and settings that do not fit each other. From 0.9.0.
   *
   * ```ts
   * createEngine(canvas, { tier: 'low', knobs: { shadowMapSize: 512, shadowCascades: 1 } });
   * ```
   */
  knobs?: Partial<QualityKnobs>;
  /**
   * 1 draws the main pass with one sample, whatever the tier ('low' has one, the others 4). Temporal upscaling
   * (zorzajs/upscale) needs it. createEngine refuses any other value. From 0.9.0.
   */
  msaa?: 1;
  /** Finite and nonnegative. When positive, each frame advances the simulation by this many seconds. */
  fixedDt?: number;
  /** false turns GPU timing off even where the device or context offers it. */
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

export type { BodyPoseSource } from './scene/body-bindings.ts';

import type { GroupOptions, SceneNode, Taggable, TagQuery, Tags } from './scene/groups.ts';
export type {
  AuthoredNode, GroupOptions, Linkable, LinkOptions, NodePosition, NodeQuaternion, NodeRotation, NodeScale, NodeWorldPosition,
  SceneNode, Taggable, TagQuery, Tags,
} from './scene/groups.ts';

import type { ModelInstance, SceneModels } from './engine-models.ts';
// development only {
import { checkNames } from './core/check-names.ts';
import { ENGINE_KEYS, GPU_KEYS, SCENE_KEYS } from './option-keys.ts';
import { checkLightNames } from './scene/light-names.ts';
// } development only
export type { ModelInstance, ModelJoint } from './engine-models.ts';
export type { PlayOptions as ClipPlayOptions, StopOptions, AnimEvent } from './anim/player.ts';

export type ModelScene<K extends string> = {
  add(model: K, options?: AddOptions): ModelInstance;
} & Scene;

export interface SceneInput extends Omit<NamedContent, 'meshes' | 'statics'> {
  readonly meshes?: NamedContent['meshes'];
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
   * A new group: a node without a mesh that instances, lights, cameras, packed nodes and other groups hang from
   * (SceneNode.add). Throws in a scene created without SceneOptions.groups, as the other group and tag members do.
   * @example
   * const hinge = scene.createGroup({ name: 'hinge', position: [1, 0, 0] });
   * hinge.add(scene.add('door', { position: [0.5, 0, 0] }));
   * hinge.rotation.y = Math.PI / 2;
   */
  createGroup(options?: GroupOptions): SceneNode;
  /** The first node of this name in creation order, or null. */
  findByName(name: string): SceneNode | null;
  /** Every node of this name in creation order. */
  findAllByName(name: string): SceneNode[];
  findById(id: string): SceneNode | null;
  /** The live groups, instances, lights and cameras that match, in the order each got its first tag. */
  findByTag(query: TagQuery): Taggable[];
  /** The tags of a group, instance, light or camera. Instances, lights and nodes also have them as `object.tags`. */
  tags(object: Taggable): Tags;
  /** SceneOptions.maxInstances as used (the handle's slot bits allow this many live instances). */
  readonly maxInstances: number;
  /** Reuses of one slot before its handles repeat. */
  readonly generationLimit: number;
  /** Live instances. */
  readonly instancesAlive: number;
  /**
   * Bulk access for many movers: 8 floats per slot, [px, py, pz, scale, qx, qy, qz, qw]
   * at transforms[object.slot * 8]. Write them, then call markMoved for the slot range. The
   * array is replaced when spawning grows storage, so read it after spawning. Attached children
   * are written by the resolver; move them through their offset.
   */
  readonly transforms: Float32Array;
  markMoved(firstSlot: number, count: number): void;
  /**
   * Bulk per-axis scale of stretch-capable instances: 4 floats per slot, [rx, ry, rz, 0] at stretch[object.slot * 4],
   * each axis scale divided by the slot's word 3 (transforms[slot * 8 + 3]), which must be the largest |axis scale|:
   * ratios in [−1, 1], negative on a mirrored axis (writeScale splits a scale). Unchecked, as `transforms` is: a ratio
   * beyond 1 can let the cull drop a visible part. Write, then call markStretched. Set `stretch: true` on each
   * mesh that needs per-axis scale, or on the scene for all meshes. Statics drawn as instances with per-axis or
   * negative scale also use this array. Read it again when adding instances grows storage.
   */
  readonly stretch: Float32Array;
  /** Uploads the ratios of slots [firstSlot, firstSlot + count) and counts them as moved; a slot whose mirror changed is re-sorted. */
  markStretched(firstSlot: number, count: number): void;
  /**
   * Bulk instance fields: `fieldStride` floats per slot, field `name` at fields[object.slot * fieldStride +
   * fieldOffset(name)]. Write, then call markFields. Empty in a scene without SceneOptions.instanceFields; replaced
   * when spawning grows storage. A spawn sets its slot's block to the defaults and its AddOptions.params.
   */
  readonly fields: Float32Array;
  /** Floats per slot of `fields` (0 in a scene without instance fields). */
  readonly fieldStride: number;
  /** Where field `name` starts in a slot's block of `fields`, or −1 when the scene does not declare it. */
  fieldOffset(name: string): number;
  /** Slots [firstSlot, firstSlot + count) of `fields` were written: they go up with the next frame. */
  markFields(firstSlot: number, count: number): void;
  /** Shared materials by name or content index. */
  readonly materials: import('./scene/named.ts').NamedObjects<import('./scene/material-object.ts').Material>;
  /**
   * The custom screen hook, or the passes of a list, or null without one, with water alone or after destruction.
   * `params` is the one pass's with parameters; with several, `pass(name)` gives each its own. Assign a number or an array
   * of the declared width. Vector reads return copies. Only changed float32 values trigger a block upload.
   * A pass of a list with `enabled` false rests from the next frame: it draws nothing, and what reads it finds
   * nothing in it.
   */
  readonly screen: {
    readonly params: import('./scene/params-object.ts').Params;
    pass(name: string): { readonly params: import('./scene/params-object.ts').Params; enabled: boolean };
  } | null;
  /** Intensity multiplier of light layer 0–7 (direct and baked light). */
  setLayerIntensity(layer: number, value: number): void;
  /**
   * Local light lookup ('auto' | 'flat' | 'clustered', from SceneOptions.lightCulling; may be changed
   * at any time). 'clustered' needs cluster buffers, which a scene has when it was created with
   * 'clustered' or with a light capacity of at least CLUSTER_THRESHOLD (on WebGL 2 a maxLights named, or content
   * lights, of at least that).
   */
  lightCulling: LightCulling;
  /** Reserves `count` joint matrices (identity); returns the first joint index for AddOptions.jointOffset. Reuses freed ranges first. */
  allocateJoints(count: number): number;
  /** Gives joints back to the allocator (freeing twice or a range never allocated is ignored). */
  freeJoints(first: number, count: number): void;
  /** Joint matrices, 12 floats (three rows of a 3×4) per joint. Write, then markJoints. Replaced when allocateJoints grows it. */
  readonly joints: Float32Array;
  markJoints(first: number, count: number): void;
  /**
   * Nearest triangle along a ray (Float32Array(6): origin, direction; rayFromCss and rayFromCamera in zorzajs/input
   * give one from the near plane with a unit direction) among the static placements and the live, visible dynamic
   * instances of the meshes that say `pick: true`. Writes it to hit (createMeshHit) and
   * returns whether there was one; hit.object is the object of scene.add that was hit, or null (hit.block and
   * blockIndex name an instance of addMany, hit.sourceNode and sourceInstance an imported instanced copy).
   * Allocation-free. Instances are tested where their transforms are now, attached children where the last frame put
   * them. Throws in a scene where no mesh says `pick: true`; false once the scene is destroyed. From 0.9.0 statics
   * placed by scene edits are among them, and only hits with t below `maxDistance` count (default all).
   */
  pick(ray: ArrayLike<number>, hit: MeshHit, mask?: number, maxDistance?: number): boolean;
  /**
   * From 0.9.0. Every triangle along the ray that pick could hit, nearest first, written into `hits` (createMeshHit
   * each). Returns how many there are: more than hits.length means only the nearest hits.length were kept. The entries
   * of `hits` are reordered, and those past the count are reset. Allocates only for a longer array than any before.
   * @example
   * const hits = Array.from({ length: 8 }, createMeshHit);
   * const found = scene.pickAll(ray, hits);
   * for (let i = 0; i < Math.min(found, hits.length); i++) use(hits[i]);
   */
  pickAll(ray: ArrayLike<number>, hits: MeshHit[], mask?: number, maxDistance?: number): number;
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
   * Visual helpers made of line sets: a grid, axes, instance bounds, camera frusta, light cones and ranges, skeletons
   * and vertex normals (Guides). The first call loads their code. Guides are never picked, cast no shadow and take no
   * fog; `mask` keeps them to the camera views that overlap it and `onTop` draws them over everything. Load-time work:
   * each guide makes buffers. Needs SceneOptions.lines.
   * @example
   * const guides = await scene.createGuides({ mask: 2 });
   * const box = guides.bounds(crate, { oriented: true });
   * box.update(); // after the crate moved
   * @throws {EngineError} In a scene without SceneOptions.lines, and on a destroyed one.
   */
  createGuides(options?: GuidesOptions): Promise<Guides>;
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
   */
  readonly irradianceGridCaps: IrradianceGridCaps | null;
  /**
   * Update a consecutive probe range, or change a grid’s weight within a set.
   */
  updateIrradianceGrid(update: IrradianceGridChange): void;
  /** Density boxes by name or declaration index. @experimental */
  readonly volumes: import('./scene/named.ts').NamedObjects<import('./scene/volume-object.ts').Volume>;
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
   * publish point, or, when no frame came for 50 ms (a loading screen, an application that draws on demand), by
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
   * between scenes (pipelines, layouts, the environment) stays. Afterwards an instance reports alive === false,
   * and accessing its pose throws. The joint and transform arrays are empty. Calls that create something (add,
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
   * Builds a scene from meshes, textures, materials, statics, lights and loaded models. Lights may be a list or
   * a record. With `lights: { sun: daylight }`, update the light through `scene.lights.sun`.
   *
   * With `models: { hero: await loadModel('hero.zpack') }`, the engine prefixes the model's resource names with
   * `hero/` and selects texture formats the device supports. A static `{ model: 'room', position }` places every
   * mesh of a model that is neither skinned nor animated.
   * @throws {EngineError} If a light name is empty, numeric or reserved, or if `screenParams` stands beside a list of
   * passes.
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
   * Prepares an ordered list of camera views of `scene` (src/scene-contract/views.ts): each a camera drawing into the canvas or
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

// development only {
/** The engines on each canvas, oldest first: the last one holds it. */
const holders = new WeakMap<object, object[]>();
// } development only

/** A live scene has `destroyed === false`: anything else is a destroyed one, or no scene (a promise, mostly). */
function checkScene(what: string, scene: Scene | null | undefined): void {
  if (scene?.destroyed === false) return;
  if (scene?.destroyed) fail(`${what}: the scene was destroyed`);
  fail(`${what}: expected a Scene; did you await engine.createScene()?`);
}

/** What a live engine's methods reach; destroy() sets it to null. */
interface EngineState {
  readonly backend: RenderBackend;
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
}

function destroyedEngine(what: string): never {
  return fail(`${what}: the engine was destroyed`);
}

// Instanced statics can need the per-axis store too. WebGPU bakes ordinary statics into the static world.
function mayStretch(content: SceneContent, options: SceneOptions | undefined, webgl2: boolean): boolean {
  if (options?.stretch === true || content.meshes.some(m => m.stretch)) return true;
  if (!content.statics?.some(s => s.scale !== undefined && (typeof s.scale !== 'number' || s.scale <= 0))) return false;
  return webgl2 || !!content.materials?.some(m => m.glass != null || m.volumeFade);
}

async function loadStretchAttachments(): Promise<void> {
  useStretchAttachments((await import('./scene/attachments-stretch.ts')).STRETCH_ATTACHMENTS);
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
  // development only {
  checkNames(options, ENGINE_KEYS, 'createEngine', '', 'option');
  if (options.gpu !== undefined && options.gpu !== null) checkNames(options.gpu, GPU_KEYS, 'createEngine', 'gpu.', 'option');
  // } development only
  if (options.onError !== undefined && typeof options.onError !== 'function') fail('createEngine: onError must be a function');
  const fixedDt = options.fixedDt === undefined ? 0 : options.fixedDt;
  if (!Number.isFinite(fixedDt) || fixedDt < 0) fail('createEngine: fixedDt must be finite and nonnegative');
  if ((options.msaa ?? 1) !== 1) fail('createEngine: msaa must be 1 or left out');
  const output = takeRenderOutput(options);
  const tier = knobsFor(options.tier), one = options.msaa === 1 ? { ...tier, msaa: 1 as const } : tier;
  const own = options.knobs ? await import('./render/knobs.ts') : undefined;
  const knobs = own ? own.mergeKnobs(one, options.knobs!, options.msaa) : one;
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
  // development only {
  // The later engine holds a canvas that two share: the older one's frames are refused while it does.
  const claim = {}, claimed = holders.get(canvas) ?? [];
  holders.set(canvas, claimed);
  claimed.push(claim);
  const unclaim = (): void => { claimed.splice(claimed.indexOf(claim), 1); };
  // } development only
  let backend: RenderBackend;
  try {
    own?.checkKnobLimits(options.knobs!, opened);
    backend = opened.gpu
      ? await (await (gpuModule ?? import('./render/webgpu-backend.ts'))).createWebGpuBackend(opened.gpu, knobs, { timestamps: options.timestamps, transparent })
      : await opened.glModule.createGlBackend(opened.gl, knobs, { transparent, timestamps: options.timestamps });
  } catch (e) {
    // A failed start-up keeps no device and lets go of the context (gpu.ts is loaded: it started the device).
    if (opened.gpu) (await import('./gpu/gpu.ts')).destroyGpu(opened.gpu);
    else opened.glModule.destroyGl(opened.gl);
    // development only {
    unclaim();
    // } development only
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
  const projection = { invViewProj: new Float32Array(16), mask: -1 };
  let shownScene: Scene | null = null, shownCamera: typeof projection | PointerViews | null = null;
  const showCanvas = (scene: Scene, camera: typeof shownCamera): void => {
    if (shownScene !== scene) shownScene?.labelHost.labels?.hide();
    shownScene = scene;
    shownCamera = camera;
  };
  let loopAfter: (() => void) | undefined;
  // Canvas CSS size from the last resize or the followed canvas (labels are in CSS pixels); the backing store until then.
  const view: Viewport = { get canvas() { return st!.canvas; }, width: canvas.width, height: canvas.height, device: opened.gpu ?? opened.gl };
  // A canvas without size attributes follows its CSS size and pixel ratio until resize() (src/core/canvas-size.ts).
  let follow: CanvasSize | null = followsCanvas(canvas)
    ? new CanvasSize(canvas, {
        knobs, pending() { view.resized?.wake?.(); },
        css(width, height) { view.width = width; view.height = height; view.resized?.(); },
      })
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
    // A kept Scene object is the editor's key: the entry would keep the editor, and through it the scene's content.
    sceneEditors.delete(scene);
    if (shownScene === scene) { shownScene = null; shownCamera = null; }
    if (st === null) return;
    // Its view lists go with it.
    cameraViews?.releaseScene(scene, st.backend);
    st.backend.releaseScene(internal);
    syncMemory(st.backend);
  };

  // The game, physics followers, model players and attachment resolver advance once per frame, even for a view list.
  const advanceScene = (scene: Scene, now: number, update?: (dt: number, time: number) => void, list?: ViewList): number | null => {
    tick(clock, now);
    const t0 = performance.now();
    if (update) {
      update(clock.dt, clock.time);
      // The update may have destroyed the scene or the engine: the frame ends here, before anything reads them.
      if (st === null || scene.destroyed || list?.released) return null;
    }
    // World-space animation targets and joint queries need this frame's interpolated body poses.
    scene.internal.dynamic.syncFollowers?.();
    scene.internal.dynamic.syncGroups?.();
    const models = modelScenes.get(scene);
    if (models) {
      models.update(clock.dt);
      if (st === null || scene.destroyed || list?.released) return null;
    }
    const t1 = performance.now();
    // An edit prepared since the last frame goes in now, before anything reads the scenes (RFC 22). The queue keeps the
    // frame's time: without frames it publishes by itself (src/scene/edits.ts).
    if (editing !== null) {
      editing.queue.framed = t1;
      if (editing.queue.head !== null) editing.edits.publishEdits(editing.queue);
    }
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
    stats.cpuMs.update = t1 - t0;
    stats.cpuMs.lifecycle = t2 - t1;
    stats.attachments = att.count;
    stats.attachmentsVisited = att.visited;
    stats.attachmentsResolved = att.resolved;
    stats.attachmentsSheared = att.sheared;
    return t0;
  };

  // development only {
  let refused = false, sizeless = 0;
  /** What a frame checks of the canvas in the development copy; true when nothing may be drawn. */
  const unusableCanvas = (what: string): boolean => {
    const canvas = st!.canvas as Partial<HTMLCanvasElement>;
    if (sizeless >= 0) {
      // A canvas whose size the page or resize() set draws at that size, on the page or not.
      if (follow === null || (canvas.clientWidth !== 0 && canvas.clientHeight !== 0)) sizeless = -1;
      else if (++sizeless === 60) console.warn('[zorza] the canvas still has no size after 60 frames; give it a width and a height in CSS');
    }
    if (claimed[claimed.length - 1] === claim) return (refused = false);
    if (!refused) {
      refused = true;
      fail(`${what}: another engine took this canvas after this one; destroy the older engine, or give each engine its own canvas`);
    }
    return true;
  };
  // } development only

  const frame = (scene: Scene, camera: Camera, now: number, update?: (dt: number, time: number) => void): void => {
    if (st === null) destroyedEngine('frame');
    checkScene('frame', scene);
    // development only {
    if (unusableCanvas('frame')) return;
    // } development only
    const r = st.backend;
    follow?.apply();
    if (!st || scene.destroyed) return;
    const t0 = advanceScene(scene, now, update);
    if (t0 === null) return;
    const rs = scene.internal;
    r.renderFrame(rs, camera, time, output);
    if (rs.mem.released) return;
    // The same camera can render to a texture later without changing what the canvas shows.
    if (scene.pickBytes) { projection.invViewProj.set(camera.invViewProj); projection.mask = camera.mask; }
    showCanvas(scene, projection);
    const t3 = performance.now();
    // The camera is final now (renderFrame updated it for the canvas aspect).
    let t4 = t3;
    // The labels (createLabels) move with this camera, over the whole canvas.
    const labels = scene.labelHost.labels;
    if (labels !== null) {
      labels.frame(camera, 0, 0, view.width, view.height);
      t4 = performance.now();
    }
    stats.cpuMs.lifecycle += t4 - t3;
    stats.cpuMs.total = t4 - t0;
    stats.anchors = labels?.count ?? 0;
    stats.anchorsVisible = labels?.visible ?? 0;
    r.finishFrameStats(clock);
  };

  const prepareViews = async (scene: Scene, views: readonly CameraView[]): Promise<ViewList> => {
    if (st === null) destroyedEngine('prepareViews');
    checkScene('prepareViews', scene);
    const { createEngineViews } = await import('./engine-views.ts');
    if (st === null || scene.destroyed) fail('prepareViews: the engine or the scene was destroyed while the views were prepared');
    cameraViews ??= createEngineViews(() => st?.backend ?? null, clock, time, syncMemory, advanceScene);
    return cameraViews.prepareViews(scene, views);
  };

  const frameViews = (scene: Scene, list: ViewList, now: number, update?: (dt: number, time: number) => void): void => {
    if (st === null) destroyedEngine('frameViews');
    checkScene('frameViews', scene);
    if (cameraViews === null) fail('frameViews: the view list was released, or is not this engine\'s');
    // development only {
    if (unusableCanvas('frameViews')) return;
    // } development only
    follow?.apply();
    if (!st || scene.destroyed) return;
    const rendered = cameraViews.frameViews(scene, list, now, update);
    if (rendered !== null) {
      const shown = cameraViews.pointerViews(rendered);
      if (shown !== undefined) showCanvas(scene, shown);
    }
    const labels = scene.destroyed ? null : scene.labelHost.labels;
    stats.anchors = labels?.count ?? 0;
    stats.anchorsVisible = 0;
    if (labels !== null && rendered !== null) cameraViews!.labelsInViews(view, stats, labels, list, rendered.canvasWidth, rendered.canvasHeight);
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
  const buildScene = async (e: EngineState, given: SceneInput, options: SceneOptions | undefined): Promise<Scene> => {
    const particles = options?.particles;
    const kinds = particles === undefined ? undefined : (await import('./fx/particle-system.ts')).particleList(particles);
    const reserve = options?.reserveVolumes, boxes = options?.volumes ?? (reserve ? [] : undefined);
    const volumeModule = boxes === undefined ? null : await import('./scene/volume-object.ts');
    const volumes = boxes === undefined ? undefined : volumeModule!.volumeList(boxes, reserve);
    const sceneOptions = options && { ...options, volumes, particles: kinds };
    // Records and names (src/scene/named.ts), loaded only for content that has one.
    const input = (given.meshes === undefined ? { ...given, meshes: [] } : given) as NamedContent;
    let content = input as SceneContent, lightsByName = false;
    if (hasNames(input)) {
      // Only raw geometry needs the builder. Fetch it in the same round as the name resolver.
      const raw = !Array.isArray(input.meshes) && Object.values(input.meshes).some(m => m && typeof m === 'object' && !('vertices' in m) && 'positions' in m);
      const [names, build] = await Promise.all([
        import('./scene/named.ts'),
        raw ? import('./asset/mesh-builder.ts').then(m => m.buildMesh) : undefined,
      ]);
      ({ content, lightsByName } = names.resolveNames(input, build));
    }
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
    const pickMeshes = content.meshes.some((m) => m.pick);
    const wantsPicking = pickMeshes || sceneOptions?.lines === true;
    const [meshPicking, linePicking] = wantsPicking ? await Promise.all([
      pickMeshes ? import('./scene/mesh-picking.ts') : null,
      sceneOptions?.lines === true ? import('./scene/line-picking.ts') : null,
    ]) : [null, null];
    const picker = meshPicking !== null ? meshPicking.createMeshPicker(content, undefined, sceneOptions?.pickUv) : null;
    // Scene edits' code (engine-edits.ts) likewise, only for an editable scene; its backend loads its applier.
    if (sceneOptions?.editable === true && editing === null) {
      const edits = await import('./engine-edits.ts');
      editing ??= { edits, queue: edits.createEditQueue() };
    }
    const groupModule = sceneOptions?.groups === true ? await import('./scene/groups.ts') : undefined;
    // Fetch the scene methods and texture decoder alongside the build (createScene holds the environment meanwhile).
    const runtime = import('./engine-scene.ts');
    void runtime.catch(() => {}); // handled below even when the backend takes longer to build
    const screenObjects = sceneOptions?.screen === undefined ? undefined : import('./scene/screen-object.ts');
    void screenObjects?.catch(() => {});
    // Start the optional module in the same round as the scene methods. The final store decides if we need it.
    const stretch = mayStretch(content, sceneOptions, e.backend.backend === 'webgl2') ? loadStretchAttachments() : null;
    void stretch?.catch(() => {});
    let internal: SceneCore | undefined, wrapScene: typeof import('./engine-scene.ts').wrapScene;
    let screenModule: typeof import('./scene/screen-object.ts') | undefined;
    try {
      internal = await e.backend.createScene(content, sceneOptions, runtime);
      internal.host = [e.backend, time];
      if (sceneOptions?.clusterVisibility || content.meshes.some(m => m.clusterLod)) {
        internal.dynamic.clusterDraws = new (await import('./render/cluster-draws.ts')).ClusterDraws(content.meshes, sceneOptions?.clusterVisibility);
      }
      ({ wrapScene } = await runtime);
      screenModule = await screenObjects;
      if (internal.dynamic.st !== null) await (stretch ?? loadStretchAttachments());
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
    // Picking's copies follow the meshes edits add, replace, update and release.
    // Not a closure here: it would share this call's scope with the closures the Scene keeps, and so hand them `internal`.
    if (editor !== null && picker !== null && meshPicking !== null) meshPicking.followEdits(editor, picker, internal.meshArena!);
    const scene = wrapScene(e.backend, internal, releaseScene, fx, picker, editor, meshPicking, linePicking, {
      canvas, camera: (s) => (shownScene === s ? shownCamera : null),
    }, lightsByName, content.materials?.map(m => m.name), models, volumeModule?.volumeObjects, editor ? editing!.edits.editableMaterials : undefined, groupModule, screenModule);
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
        // development only {
        checkNames(sceneOptions, SCENE_KEYS, 'createScene', '', 'option');
        // } development only
      }
      // development only {
      for (const [name, light] of Object.entries(content?.lights ?? {})) checkLightNames(light, `createScene: light ${name}`);
      // } development only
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
      view.width = positiveOrOne(width); view.height = positiveOrOne(height);
      const dpr = Math.min(positiveOrOne(devicePixelRatio), knobs.maxDpr);
      const w = Math.max(1, Math.round(view.width * dpr)), h = Math.max(1, Math.round(view.height * dpr));
      if (c.width !== w) c.width = w;
      if (c.height !== h) c.height = h;
      view.resized?.();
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
      checkScene('start', scene);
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
      // development only {
      unclaim();
      // } development only
      view.resized = undefined;
      view.device = undefined;
      viewports.delete(engine);
      cameraViews = null;
      submissions?.destroy();
      submissions = undefined;
      e.backend.release();
      follow?.end(true);
      follow = null;
      syncMemory(e.backend);
    },
  };
  viewports.set(engine, view);
  return engine;
}
