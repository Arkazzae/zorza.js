// The engine's view of a 3D renderer: what src/engine.ts calls on
// WebGPU (webgpu-backend.ts) or WebGL 2 (gl/renderer.ts). The engine opens one backend at creation, loads only that
// renderer's module and drives it through RenderBackend. What a frame shares between backends (the dynamic set
// with its culling and sorting, attachments, lifecycles, the joint allocator) works on SceneCore, the part of a
// scene both renderers build alike. It shares guards and the benchmark's output handoff without loading either renderer.

import type { WebGpuWater } from './water-webgpu.ts';
import type { GlWater } from './gl/water.ts';
import type { TextureDecoder } from './texture-decode.ts';
import { fail } from '../core/assert.ts';
import type { PipelineLookup } from './pipeline-table.ts';
import type { Backend } from '../gpu/backend.ts';
import type { Caps } from '../gpu/caps.ts';
import { checkOpen, type GpuMemory } from '../gpu/resources.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { CaptureTarget } from './cube-capture-types.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import type { ViewDesc, ViewRect } from '../scene-contract/views.ts';
import type { Ambient } from './environment.ts';
import type { LightCulling } from './cluster-lights.ts';
import type { SceneContent } from '../scene-contract/content-types.ts';
import type { DynamicSet, JointState } from './dynamic-draws.ts';
import type { Environment, EnvironmentOptions, EnvironmentSource } from './environments.ts';
import type { Fog, FogSpace } from './fog.ts';
import type { HookDef } from './hook-core.ts';
import type { InstanceFieldLayout } from './instance-fields.ts';
import type { LightList } from './lights.ts';
import type { LineSet, LineSetOptions } from './line-pass.ts';
import type { LinesDesc } from './lines.ts';
import type { MaterialSet } from './materials.ts';
import type { MeshArena } from './meshes.ts';
import type { ColorLut } from './post-lut.ts';
import type { PostSettings } from './post-settings.ts';
import type { SceneChain } from './screen-chain-shared.ts';
import type { ScreenParamValues } from './screen-hooks.ts';
import type { SceneOptions } from './renderer.ts';
import type { SplitRequest } from './environment.ts';
import type { Stats } from './stats.ts';
import type { IrradianceGridResource } from './irradiance-grid.ts';
import type { VolumeStorage } from './volume-fields.ts';

/**
 * Minimum local-light capacity for clustered culling in 'auto' mode. The threshold trades CPU cluster build
 * cost against fewer fragment light evaluations (ARCHITECTURE §7).
 */
export const CLUSTER_THRESHOLD = 12;

export function checkLightCulling(mode: LightCulling): void {
  if (mode !== 'auto' && mode !== 'flat' && mode !== 'clustered') fail('lightCulling must be auto, flat or clustered');
}

/** A pending scene or edit can outlive the parent scope while a driver or decoder finishes. */
export function checkSceneOpen(mem: GpuMemory, what: string): void {
  for (let m: GpuMemory | null = mem; m !== null; m = m.parent) checkOpen(m, what);
}

/** The part of a scene both renderers build alike: what the engine and its scene methods reach. */
export interface SceneCore extends JointState {
  readonly backend: Backend;
  /** The scene's memory scope: everything the scene created, released with it. */
  readonly mem: GpuMemory;
  readonly arena: MeshArena;
  readonly materials: MaterialSet;
  /** Its textures, the backend's own objects, in content order. */
  readonly textures: readonly unknown[];
  /** Its view targets (TextureDesc.target): each one's index in `textures`. */
  readonly viewTargets: readonly { readonly index: number }[];
  /** What optional entries do as a frame starts (render/frame-hooks.ts); absent until one is made. */
  onFrame?: (backend: unknown, view: unknown) => boolean;
  readonly dynamic: DynamicSet;
  readonly lights: LightList;
  /** The light culling mode Scene.lightCulling reads and writes. */
  readonly clusters: { mode: LightCulling };
  readonly layers: Float32Array;
  readonly clearColor: Float64Array;
  /**
   * The renderer that made the scene and the engine's frame time, set by the engine: how an entry called with a scene
   * (zorzajs/background, zorzajs/capture) reaches them.
   */
  host?: readonly [backend: RenderBackend, time: FrameTime];
  readonly fog: Fog | null;
  readonly volumes?: VolumeStorage;
  /** Set by createWaters (zorzajs/water); null while it loads. */
  water?: WebGpuWater | GlWater | null;
  readonly irradianceGrid?: IrradianceGridResource;
  readonly ambient: Ambient;
  /** Its points and lines (SceneOptions.lines): the live sets, in creation order, as picking walks them; else null. */
  readonly lines: { readonly sets: readonly LineSet[] } | null;
  /** What asks its frames to split the main pass around an opaque colour capture (environment.ts SplitRequest; test switches for now). */
  readonly split: SplitRequest;
  /** Its screen hook's parameter values (SceneOptions.screen; scene.screen.params), or null; absent where screen hooks are refused. */
  readonly screen?: { readonly values: ScreenParamValues } | null;
  /** Its screen pass chain (SceneOptions.screen as a list), or null. */
  readonly chain?: SceneChain | null;
  /** The forward variants by number (Scene.setMaterial checks the one it needs exists). */
  readonly dynamicResources: { readonly pipelines: PipelineLookup };
  exposure: number;
  envIntensity: number;
  readonly buildMs: number;
  /**
   * An editable scene's content mesh index → arena mesh index (RFC 22): the arena keeps the build's merged meshes after
   * the content's, so meshes edits add take arena indices of their own. −1 for a mesh not in the scene. Absent: the
   * same index.
   */
  readonly meshArena?: readonly number[];
  /** Names of the meshes edits added, to their content indices (Scene.meshIndex); the build's are arena.names. */
  readonly meshNames?: ReadonlyMap<string, number>;
  /**
   * An editable scene's content material index → slot in its material set (RFC 22): content indices are never reused,
   * so a material an edit adds takes a slot a released one gave back, and the set holds only live materials. −1 for
   * a material not in the scene. Absent: the same index.
   */
  readonly materialSlot?: readonly number[];
  /** An editable scene's hooks and what their use depends on: what a hooked material an edit adds is checked against. */
  readonly editHooks?: EditHooks;
}

/** SceneCore.editHooks (edit-checks.ts editDescChecks). */
export interface EditHooks {
  /** SceneOptions.hooks by name. Shader definitions, which an edit's material cannot name yet, are not among them. */
  readonly byName: ReadonlyMap<string, HookDef>;
  /** What the material tables were built with (buildResolvedMaterialTables). */
  readonly fog: FogSpace | null;
  readonly glassFallback: boolean;
  /** The scene's instance fields, of which a hook reads the first ones. */
  readonly fields: InstanceFieldLayout | null;
}

/** The arena mesh index of content mesh `index` (SceneCore.meshArena), −1 for one not in the scene. */
export function arenaMesh(scene: Pick<SceneCore, 'meshArena'>, index: number): number {
  const map = scene.meshArena;
  return map === undefined ? index : (map[index] ?? -1);
}

/** The slot of content material `index` in the scene's material set (SceneCore.materialSlot), −1 for one not in the scene. */
export function materialSlot(scene: Pick<SceneCore, 'materialSlot'>, index: number): number {
  const map = scene.materialSlot;
  return map === undefined ? index : (map[index] ?? -1);
}

/** What a backend's prepareEdit made, as far as the engine reads it. */
export interface PreparedEdit {
  /** Bytes the prepare wrote to the GPU: buffers, texture levels, staged region texels (EditReport.uploadBytes). */
  readonly uploadBytes: number;
  /**
   * The slices of plan.budgetMs its CPU work ran in, and the longest of them in ms (edit-slice.ts; EditReport), timed
   * from the end of its loading (textures, pipelines, materials, added meshes), which is not counted.
   */
  readonly slices?: number;
  readonly longestSliceMs?: number;
  /** The statics publish spawns into the dynamic set: it needs as many free instance slots. */
  readonly spawns?: number;
}

export interface FrameTime {
  time: number;
  dt: number;
  frame: number;
}

/** A 3D renderer as the engine drives it. Every method but the frame ones is load-time work. */
export interface RenderBackend<S extends SceneCore = SceneCore, E extends PreparedEdit = PreparedEdit> {
  readonly backend: Backend;
  readonly stats: Stats;
  /** The renderer's memory scope (its scenes' scopes are children of it). */
  readonly mem: GpuMemory;
  readonly caps: Caps;
  readonly post: PostSettings;
  readonly defaultEnvironment: Environment;
  createEnvironment(source: EnvironmentSource, options?: EnvironmentOptions): Promise<Environment>;
  setColorLut(lut: ColorLut | null): void;
  /**
   * Counts `environment` (default the studio) as used by a scene that is loading, at once, so that destroying it while
   * createScene awaits anything throws as it does for a live scene. The returned call lets it go, once. Throws as
   * createScene does for one that is not live in this engine.
   */
  holdEnvironment(environment?: Environment): () => void;
  createScene(content: SceneContent, options: SceneOptions | undefined, decoder: Promise<TextureDecoder>): Promise<S>;
  /** Scene.allocateJoints: hands out `count` joints, growing the scene's palette on the GPU when needed. */
  allocateJoints(scene: S, count: number): number;
  /** Scene.createLines, on a scene created with SceneOptions.lines (the engine checks that first). */
  createLines(scene: S, desc: LinesDesc, options?: LineSetOptions): LineSet;
  /** Renders one frame of `scene` from `camera` into the canvas. Allocation-free. */
  renderFrame(scene: S, camera: Camera, t: FrameTime, output?: RenderOutputOverride): void;
  /** Ordered camera views (Engine.frameViews): views-webgpu.ts or gl/views-gl.ts, loaded on first use (lazyViews). */
  readonly views?: ViewBackend<S>;
  /** Closes the frame's stats after the engine has filled its CPU times. */
  finishFrameStats(clock: { frame: number; frameMs: number }): void;
  /** Engine.cut: the next frame's temporal history starts afresh (a backend without TAA ignores it). */
  cut?(): void;
  /**
   * The load phase of an edit (RFC 22) of a scene created with SceneOptions.editable: makes what `plan` needs in a
   * child scope of the scene's, changing nothing that draws. Rejects after freeing what it made.
   */
  prepareEdit(scene: S, plan: EditPlan): Promise<E>;
  /** Installs a prepared edit between frames, before the frame reads the scene. Synchronous; does not fail. */
  publishEdit(scene: S, prepared: E, plan: EditPlan): void;
  /** Frees a prepared edit that will not be published; safe after releaseScene. */
  discardEdit(prepared: E): void;
  /**
   * The size of texture `index` of `scene` as uploaded (decoded, and downsized to the tier's limit), which a texture
   * region write addresses (RFC 22); null for an index the scene does not hold.
   */
  textureSize(scene: S, index: number): readonly [width: number, height: number] | null;
  /** Releases what the scene owns; shared objects stay with the renderer. */
  releaseScene(scene: S): void;
  /** Releases the renderer, then the device or context it started on. Release its scenes first. */
  release(): void;
}

/** One camera view a backend draws (src/scene-contract/views.ts ViewDesc and its camera). */
export interface ViewSpec extends ViewDesc {
  readonly pointerMatrix?: Float32Array;
  readonly camera: Camera;
  /** A target of the caller's own at ordinal `destination`, just past the scene's (cube-capture.ts). */
  readonly lent?: CaptureTarget;
  /** Whether this frame's draw leaves the scene's volumes out (CameraView.volumes). */
  readonly hideVolumes?: boolean;
  /** CameraView.clip as view-clip.ts made it. */
  readonly clip?: { enter(): void; leave(): void };
  /** The view's own values (CameraView.exposure, .post and the like) as view-values.ts made them. */
  readonly values?: { enter(): void; leave(): void; readonly bloom: boolean };
}

/** A backend's camera views: a list prepared at load, drawn each frame in order, released when done. */
export interface ViewBackend<S> {
  prepare(scene: S, views: readonly ViewSpec[]): Promise<ViewListCore>;
  render(list: ViewListCore, t: FrameTime): void;
  release(list: ViewListCore): void;
}

/**
 * A backend's camera views whose code loads with the first list a scene prepares: `load` imports the module and `make`
 * makes the views from it. The import is awaited before the views are looked at, and nothing is awaited between that
 * look and their making, so first prepare calls racing each other make them once. A list is rendered and released only
 * once prepared, so render and release find them made.
 */
export function lazyViews<S, M>(load: () => Promise<M>, make: (module: M) => ViewBackend<S>): ViewBackend<S> {
  let views: ViewBackend<S> | null = null;
  return {
    async prepare(scene, specs) {
      const module = await load();
      views ??= make(module);
      return views.prepare(scene, specs);
    },
    render: (list, t) => views!.render(list, t),
    release: (list) => views!.release(list),
  };
}

/** A prepared view list as the backend keeps it: its plan's rectangles and each view's history. */
export interface ViewListCore {
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly plan: { readonly rects: readonly ViewRect[] };
  readonly released: boolean;
  /** ViewList.setMask: the named view draws with `mask` from the next frame. */
  setMask(index: number, mask: number): void;
}

/** Internal alternate output for benchmark runs with single-sample HDR targets (WebGPU only). */
export interface RenderOutputOverride {
  readonly depth: boolean;
  encode(encoder: GPUCommandEncoder, canvas: GPUTextureView, color: GPUTextureView, depth?: GPUTextureView): void;
}

// Engine creation consumes this internal handoff before the first await.
const outputOverrides = new WeakMap<object, RenderOutputOverride>();

export function attachRenderOutput(options: object, output: RenderOutputOverride): void {
  outputOverrides.set(options, output);
}

export function takeRenderOutput(options: object): RenderOutputOverride | undefined {
  const output = outputOverrides.get(options);
  if (output) outputOverrides.delete(options);
  return output;
}
