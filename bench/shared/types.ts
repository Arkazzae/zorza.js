// Engine-neutral scene description shared by every adapter. Everything is
// plain typed arrays so each engine receives exactly the same triangles,
// transforms, colours and lights; adapters only translate.
//
// Conventions (same as ARCHITECTURE §2): metres, right-handed, +Y up, −Z
// forward, counter-clockwise front faces, quaternions [x, y, z, w], colours
// linear, UV origin top-left (texture row 0 is v = 0 in every engine).

import type { HemisphereLight, ImageBasedLight } from './lighting.ts';
import type { ShadowLighting } from './shadow-lighting.ts';
import type { FogSpec } from '../quality/fit.ts';
import type { PostEffects } from './post-scene.ts';
import type { ChurnSpec } from './churn.ts';
import type { ClosedFormParticles } from './closed-form-particles.ts';

export interface MeshData {
  readonly name: string;
  /** xyz per vertex. */
  readonly positions: Float32Array;
  /** Unit xyz per vertex. */
  readonly normals: Float32Array;
  /** xyz + w (bitangent sign) per vertex; only needed for engines whose vertex format stores it. */
  readonly tangents: Float32Array;
  /** uv per vertex, glTF convention. */
  readonly uvs: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  /** Skinned meshes: 4 joint indices and 4 weights (sum 1) per vertex. */
  readonly joints?: Uint8Array;
  readonly weights?: Float32Array;
  /** Local AABB. */
  readonly min: Float32Array;
  readonly max: Float32Array;
}

export interface TextureData {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  /** RGBA8, rows top to bottom. */
  readonly pixels: Uint8Array;
  readonly srgb: boolean;
}

export interface MaterialData {
  readonly name: string;
  /** Linear RGB. */
  readonly color: readonly [number, number, number];
  readonly roughness: number;
  readonly metallic: number;
  readonly alpha?: { mode: 'blend'; opacity: number } | { mode: 'mask'; cutoff: number };
  /** Scene-linear RGB emitted before tone mapping. */
  readonly emissive?: readonly [number, number, number];
  /** Index into Scene.textures (sRGB base colour), multiplied by color. */
  readonly map?: number;
}

export interface LightData {
  /** Linear RGB. */
  readonly color: readonly [number, number, number];
  /**
   * Luminous intensity: radiance = color × intensity / d² × window(d / range),
   * window(x) = saturate(1 − x⁴)² (zorza, three.js decay 2, Babylon FALLOFF_GLTF,
   * glTF KHR_lights_punctual). Lambert diffuse divides by π.
   */
  readonly intensity: number;
  readonly range: number;
}

/** Static placements: placed once, never moved. */
export interface StaticSet {
  readonly count: number;
  readonly mesh: Int32Array;
  readonly material: Int32Array;
  /** 8 floats per placement: px py pz scale qx qy qz qw. */
  readonly trs: Float32Array;
}

/** Dynamic instances whose transforms the scene rewrites every frame. */
export interface InstanceSet {
  readonly count: number;
  /** Mesh index per instance (into Scene.meshes); instances are grouped by mesh, ascending. */
  readonly mesh: Int32Array;
  /** Material per mesh index (Scene.meshes length; -1 for meshes not instanced). */
  readonly materialOfMesh: Int32Array;
  /** Linear RGBA per instance, multiplied with the material colour. */
  readonly tint: Float32Array;
  /** Index into `palette` per instance (tint = palette[paletteIndex]); lets engines that group by colour do so. */
  readonly paletteIndex: Uint8Array;
  readonly palette: readonly (readonly [number, number, number, number])[];
}

/** Skinned characters sharing one mesh, each with its own pose. */
export interface SkinnedSet {
  readonly mesh: number;
  readonly material: number;
  readonly count: number;
  readonly jointCount: number;
  /** Parent of each joint (−1 for the root); parents precede children. */
  readonly parents: Int16Array;
  /** Rest translation of each joint relative to its parent (3 floats). */
  readonly restTranslation: Float32Array;
  /** Inverse bind matrix per joint, column-major mat4 (16 floats). */
  readonly inverseBind: Float32Array;
  /** Character placement: px py pz yaw per character. */
  readonly placement: Float32Array;
}

/**
 * Particle fountains (scene particles100k): one effect every engine draws its own usual way (ARCHITECTURE §18 for
 * Zorza's; Babylon.js's GPUParticleSystem; three.js particles moved on the CPU). Each fountain spawns `rate` particles a
 * second at its position, each living a uniform time in `life`, leaving in a cone of half-angle `spread` around +Y at a
 * uniform speed in `speed`, falling under `gravity` with no drag and no collision, its size and colour linear over its
 * life from the first to the second value; additive blending; the sprite is a round soft dot, alpha (1 − r²)².
 */
export interface ParticleSet {
  readonly count: number;
  /** Fountain positions, 3 floats each. */
  readonly positions: Float32Array;
  readonly rate: number;
  /** The most alive at once per fountain: rate × the longest life, rounded up, and a margin. */
  readonly capacity: number;
  readonly life: readonly [number, number];
  readonly speed: readonly [number, number];
  readonly spread: number;
  readonly gravity: readonly [number, number, number];
  /** World size (the billboard's width) at birth and at death. */
  readonly size: readonly [number, number];
  /** Linear RGB and alpha at birth and at death. */
  readonly colorStart: readonly [number, number, number, number];
  readonly colorEnd: readonly [number, number, number, number];
  /** The dot as RGBA8 (white, straight alpha), for engines that draw particles from a texture. */
  readonly sprite: TextureData;
}

export interface CameraPose {
  eye: Float64Array;
  target: Float64Array;
}

/**
 * Arrays the scene's per-frame update writes. The adapter may supply its own
 * storage for `instanceTrs` (zorza hands over its transform array) as long
 * as the layout is the neutral one.
 */
export interface FrameArrays {
  /** 8 floats per instance: px py pz scale qx qy qz qw. */
  instanceTrs: Float32Array;
  /** 4 floats per joint per character (local rotation quaternion), character-major. */
  jointRotations: Float32Array;
  /** 3 floats per light (position). */
  lightPositions: Float32Array;
}

/**
 * `count` foliage cards of `mesh` and `material`, placed by `trs` (8 floats each, as StaticSet.trs) and never moved,
 * each deformed in its own space by the sway of sway-scene.ts with its `phase` and `amp`, at time frame / 60. They
 * cast and receive shadows. Not in Scene.statics: each engine draws them its own way (Zorza as statics, three.js as an
 * InstancedMesh, Babylon.js as thin instances). `deform` false: drawn still (the hook=0 control).
 */
export interface SwaySpec {
  readonly mesh: number;
  readonly material: number;
  readonly count: number;
  readonly trs: Float32Array;
  readonly phase: Float32Array;
  readonly amp: Float32Array;
  readonly deform: boolean;
}

export interface Scene {
  readonly name: string;
  readonly meshes: readonly MeshData[];
  readonly textures: readonly TextureData[];
  readonly materials: readonly MaterialData[];
  readonly statics: StaticSet;
  readonly lights: readonly LightData[];
  /** Initial light positions (3 floats per light). */
  readonly lightPositions: Float32Array;
  /** True when update() moves lights every frame. */
  readonly lightsMove: boolean;
  readonly instances: InstanceSet | null;
  readonly skinned: SkinnedSet | null;
  /** Optional shared HDR source prepared before timing. */
  readonly ibl?: ImageBasedLight;
  /** World-space xyz positions of live HTML labels. */
  readonly anchors?: Float32Array;
  /** Individual dynamic drawables whose material changes every frame. */
  readonly materialSwaps?: { mesh: number; positions: Float32Array };
  /** A fixed live population with replaced instance identities every frame. */
  readonly churn?: ChurnSpec;
  /** Shared exp² fog over the entire procedural scene. */
  readonly fog?: Pick<FogSpec, 'color' | 'density'>;
  /** Post-processing toggles on the shared S6 fixture. */
  readonly post?: PostEffects;
  /** Optional diffuse sky and ground contribution. */
  readonly ambient?: HemisphereLight;
  /** Directional and spot lighting for the shadow workload and its control. */
  readonly shadowLighting?: ShadowLighting;
  /** Particle fountains (scene particles100k only). */
  readonly particles?: ParticleSet;
  /** S16 foliage swayed in its vertex shader, shadows included (scene sway only; sway-scene.ts). */
  readonly sway?: SwaySpec;
  /**
   * A viewer demo scene Zorza draws as the viewer does (examples/shared; scene `viewer-materials`, plan-0.6.0's
   * playability check): the data here is empty and only Zorza's rows run it (tools/bench/engines.ts).
   */
  readonly viewer?: 'materials';
  /** S5 burst population, whose absolute clock is a function of the benchmark frame. */
  readonly closedFormParticles?: ClosedFormParticles;
  /** Vertical field of view in radians, near plane; far is engine-chosen when it needs one. */
  readonly fovY: number;
  readonly near: number;
  readonly far: number;
  /** Linear RGB clear colour. */
  readonly clear: readonly [number, number, number];
  /** Static chunk edge for engines that merge statics spatially (zorza's default). */
  readonly chunkSize: number;
  /** Deterministic camera for frame `frame` (60 frames per simulated second). */
  camera(frame: number, out: CameraPose): void;
  /**
   * Advances the simulation to frame `frame` (called exactly once per frame,
   * in order). Allocation-free; writes only into `arrays`.
   */
  update(frame: number, arrays: FrameArrays): void;
  /** Static triangle count, for checking what engines report. */
  readonly triangles: number;
}
