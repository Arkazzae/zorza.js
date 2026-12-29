// The public types of compute passes (zorzajs/compute). Types only: createCompute (src/compute/index.ts) loads the code
// that checks and runs them (compute-plan.ts, compute-webgpu.ts, gl/compute.ts).

import type { GpuViewSample } from '../gpu/gpu-sample.ts';
import type { TextureDesc } from '../scene-contract/content-types.ts';
import type { HookParamType } from './hook-core.ts';
import type { LineSet, LineSetOptions } from './line-pass.ts';

export type ComputeScalarType =
  | 'f32' | 'u32' | 'i32'
  | 'vec2f' | 'vec3f' | 'vec4f'
  | 'vec2u' | 'vec3u' | 'vec4u'
  | 'vec2i' | 'vec3i' | 'vec4i'
  | 'mat4x4f';

/** A WGSL type of a buffer field: a scalar, vector or matrix, [type, length] for an array, or an object for a struct. */
export type ComputeFieldType = ComputeScalarType | readonly [ComputeFieldType, number] | ComputeFields;

/** The fields of a struct, in declaration order. */
export interface ComputeFields { readonly [name: string]: ComputeFieldType }

export interface ComputeBufferDesc {
  /** A WGSL identifier: what the pass bodies call the buffer. */
  readonly name: string;
  /** The fields of one element. Offsets and the array stride follow the WGSL storage (std430) rules. */
  readonly fields: ComputeFields;
  /** Elements. */
  readonly count: number;
  /**
   * Initial values by field path ('position', 'body.velocity'): a flat list over all elements in order, each element's
   * array entries and components in turn. Fields not given start at 0.
   */
  readonly data?: Readonly<Record<string, ArrayLike<number>>>;
}

export type ComputeAccess = 'read' | 'read-write';

/** How a pass binds a storage texture. One pass cannot read and write one texture: WebGPU has no such rgba16float binding. */
export type ComputeTextureAccess = 'read' | 'write';

/** A buffer's bytes on the CPU, as a CPU function sees them. Offsets and strides are in 32-bit words. */
export interface ComputeView {
  readonly count: number;
  /** Words from one element to the next. */
  readonly stride: number;
  /** The same bytes, three ways. */
  readonly f32: Float32Array;
  readonly u32: Uint32Array;
  readonly i32: Int32Array;
  /** Words from an element's start to each leaf field (the first entry of an array). */
  readonly offsets: Readonly<Record<string, number>>;
}

/** What a CPU function is called with: once per dispatch, so it loops over `count` itself. */
export interface ComputeCpuIn {
  /** The pass's dispatch size. */
  readonly count: number;
  /** Each parameter's values, live (an f32 is element 0). */
  readonly params: Readonly<Record<string, Float32Array>>;
  /** The pass's buffers by name. */
  readonly buffers: Readonly<Record<string, ComputeView>>;
}

export type ComputeCpu = (c: ComputeCpuIn) => void;

export interface ComputePassDesc {
  readonly name: string;
  /** The buffers the pass binds, and how: this declares its reads and writes. `{}` for a pass of textures alone. */
  readonly buffers: Readonly<Record<string, ComputeAccess>>;
  /**
   * The textures of ComputeDesc.textures the pass binds, by name. 'write' declares
   * `var <name>: texture_storage_3d<rgba16float, write>`, 'read' declares `var <name>: texture_3d<f32>` with a linear,
   * clamped `computeSampler` beside it. A pass that writes one gets `c.cell`, the texel of the first it writes.
   */
  readonly textures?: Readonly<Record<string, ComputeTextureAccess>>;
  /** WGSL declaring `fn compute(c: ComputeIn)` and its helpers. No bindings or entry points: the engine writes them. */
  readonly wgsl: string;
  /** Parameters by name and type, 16 floats at most, read as `c.params.<name>`. */
  readonly params?: Readonly<Record<string, HookParamType>>;
  /** Their initial values; the others are 0. */
  readonly values?: Readonly<Record<string, number | readonly number[]>>;
  /**
   * Invocations (`c.count`). @default the texels of the first texture the pass writes, else the element count of the
   * first 'read-write' buffer, else of the first buffer, else the texels of the first texture it reads
   */
  readonly dispatch?: number;
  /** @default 64 */
  readonly workgroupSize?: number;
  /** 'frame': once a frame, before the scene is drawn. 'manual': only when Compute.run names it. @default 'frame' */
  readonly when?: 'frame' | 'manual';
  /** Frame passes this one runs after, besides what its reads and writes already order. */
  readonly after?: readonly string[];
  /**
   * What happens on WebGL 2, which has no compute shaders: createCompute fails ('refuse'), the pass never runs ('skip'),
   * or this function runs in its place. @default 'refuse'
   */
  readonly compat?: 'refuse' | 'skip' | ComputeCpu;
}

/** A group of frame passes that runs several times over: the rounds of a solver. */
export interface ComputeRepeat {
  /** Frame passes that stand one after another in ComputeDesc.passes, in that order. */
  readonly passes: readonly string[];
  /** How often the group runs a frame, from 1 to 1000. */
  readonly times: number;
}

/** What createCompute takes. */
export interface ComputeDesc {
  readonly buffers: readonly ComputeBufferDesc[];
  readonly passes: readonly ComputePassDesc[];
  /**
   * 3D textures the passes read and write, by the name their WGSL calls them: each one a storageTexture, which the
   * scene samples too. Passes that share one run in the order of `passes`.
   */
  readonly textures?: Readonly<Record<string, TextureDesc>>;
  /** Groups of passes that run several times over. */
  readonly repeats?: readonly ComputeRepeat[];
}

export interface ComputePass {
  readonly name: string;
  /** Live parameter values: an f32 is a number, a vector a fresh array on each read. */
  readonly params: Record<string, number | readonly number[]>;
  /** Invocations; writable. */
  dispatch: number;
}

/** A leaf field of a buffer's element layout. Offsets and strides are in bytes. */
export interface ComputeLeaf {
  readonly offset: number;
  readonly type: ComputeScalarType;
  /** Outermost first: the arrays it lies in. */
  readonly arrays: readonly { readonly length: number; readonly stride: number }[];
}

export interface ComputeLayout {
  /** Bytes from one element to the next. */
  readonly stride: number;
  readonly count: number;
  readonly fields: Readonly<Record<string, ComputeLeaf>>;
}

/** Draws a buffer's elements as points or segments (Compute.lines). */
export interface ComputeLinesOptions extends Omit<LineSetOptions, 'pickable'> {
  /**
   * 'points': 32-byte elements { position (vec3f or vec4f) at 0, color (vec4f) at 16 }. 'segments': 64-byte elements
   * { a at 0, b at 16, colorA at 32, colorB at 48 }. Colours are linear RGBA. @default 'points'
   */
  readonly kind?: 'points' | 'segments';
  /** Point size or line width in output pixels. @default 1 */
  readonly size?: number;
  /** Points: round dots, or squares. @default true */
  readonly round?: boolean;
  /** Translucent: blended by the colour's alpha and writes no depth. @default false */
  readonly blend?: boolean;
  /** Records drawn. @default the buffer's count */
  readonly count?: number;
}

/**
 * The GPU time of the frame passes, from timestamp queries: `spanMs` from the first pass's start to the last one's end,
 * `passMs` each pass's own. A sample arrives a frame or two after its frame; run is not timed.
 */
export interface ComputeGpuSample extends GpuViewSample {
  /** Milliseconds by pass name; 0 for a pass that did not run in the sampled frame. */
  readonly passMs: Readonly<Record<string, number>>;
}

/** What createCompute resolves to. */
export interface Compute {
  pass(name: string): ComputePass;
  /** Runs one pass now, outside the frame. */
  run(name: string): void;
  /**
   * Replaces elements from `first` on: raw bytes (whole elements), or values by field path as ComputeBufferDesc.data
   * takes them (every list the same number of elements; fields not named become 0). It lands before the next frame's
   * passes and before any run called after it.
   */
  write(buffer: string, data: ArrayBuffer | ArrayBufferView | Readonly<Record<string, ArrayLike<number>>>, first?: number): void;
  /** A copy of a buffer's bytes, read back from the GPU. Allocates: for tools and checks. */
  read(buffer: string): Promise<ArrayBuffer>;
  layout(buffer: string): ComputeLayout;
  /** A line set whose records are the buffer itself (SceneOptions.lines): nothing passes through the CPU on WebGPU. */
  lines(buffer: string, options?: ComputeLinesOptions): LineSet;
  /** The frame passes' GPU time, live; null on WebGL 2 and where timestamps are off (EngineOptions.timestamps). */
  readonly gpu: ComputeGpuSample | null;
  /** Releases the passes, their buffers and the line sets drawn from them. The scene's destroy() does it too. */
  remove(): void;
}
