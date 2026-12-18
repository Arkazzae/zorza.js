// What the 2D engine (engine.ts) needs from a backend. engine.ts validates every call, keeps the scenes, the
// camera maths and the stats; a renderer owns the GPU objects: textures, quad buffers, programs and submission.
// webgpu.ts and webgl2.ts implement it, and the factory loads only the one it selected.

import type { BloomConfig2D, BloomMode2D } from './bloom-options.ts';
import type { Backend } from '../gpu/backend.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { SpriteHookDef2D } from './sprite-hook-record.ts';
import type { EffectBackend2D } from './scene-effects.ts';
import type { TextureFormat2D } from './texture-formats.ts';
import type { DrawScene, Pixels2D, TextureRecord } from './scene.ts';

/** Bitmap upload operations supplied by the image loader, absent on a procedural-texture start. */
export interface ImageCopies2D {
  webgpu(queue: GPUQueue, texture: GPUTexture, extent: GPUExtent3DDict, bitmap: ImageBitmap): void;
  webgl2(gl: WebGL2RenderingContext, texture: WebGLTexture, bitmap: ImageBitmap): void;
}

export interface RendererOptions2D {
  /** Sample GPU pass time where the backend can. */
  timestamps?: boolean;
  bloom?: BloomConfig2D;
  spriteHookDefinitions?: ReadonlyMap<string, SpriteHookDef2D>;
  /** Render targets and capture were declared: their pipelines compile at creation. */
  renderTargets?: boolean;
  /** Supplied by optional.ts when an engine needs WebGL variants at startup. */
  loadGlVariants?: typeof import('./scene-features.ts').loadGlVariants;
  transparent?: boolean;
  present?: string;
  resolveLayer?: import('./target-layer.ts').Resolve;
}

/** What a scene declared that selects pipeline variants. */
export interface SceneStyles2D {
  /** Bit per blend code (shapes.ts blendCode) of retained items; bit 0 (alpha) is always set. */
  readonly blends: number;
  readonly emission: boolean;
  /** Bit per blend code of the scene's shape batches; zero without batches. */
  readonly shapeBlends: number;
  /** colorMapSamples bits (color-map.ts) of the colour-mapped source formats. */
  readonly maps: number;
  /** Feature bits (scene-features.ts) of the scene's other declarations; zero for a stock scene. */
  readonly features?: number;
}

/** Output options can only be declared at engine creation. Their operations live with the variants. */
export interface Outputs2D<R extends TextureRecord> {
  readonly bloomMode: BloomMode2D;
  readonly bloomRadius: number;
  configureBloom(strength: number, radius: number): void;
  /** Reads the target to a tightly packed RGBA8 array without waiting on the CPU. */
  readTexture(target: R, out: Uint8Array): Promise<Uint8Array>;
}

export interface Renderer2D<R extends TextureRecord = TextureRecord, B = unknown> {
  /** Shared by optional render paths that prepare their own vertex stream. */
  readonly base: import('./webgl2.ts').GlBase2D | import('./webgpu.ts').GpuBase2D;
  /** WebGPU prepares bind groups for effects. WebGL binds textures and uniforms directly at draw time. */
  readonly effects?: EffectBackend2D<R>;
  readonly backend: Backend;
  readonly outputs?: Outputs2D<R>;
  readonly passCount: number;
  /** The engine's root scope; scene scopes are its children. */
  readonly mem: GpuMemory;
  /** Largest texture edge in texels. */
  readonly maxTextureSize: number;
  /** Largest canvas edge in physical pixels. */
  readonly maxCanvasSize: number;
  /** Largest quad buffer in bytes. */
  readonly maxBufferBytes: number;
  /** The 1×1 white texture that lines draw with. */
  readonly white: R;
  readonly lost: boolean;
  /** What lost means on this backend, for errors ('GPU device', 'WebGL 2 context'). */
  readonly lostWhat: string;
  readonly gpuErrors: number;
  readonly lateCompiles: number;
  /** A software adapter or renderer. */
  readonly fallbackAdapter: boolean;
  readonly timer: { readonly samples: number; readonly spanMs: number; readonly sampleTag: number } | null;
  /** A zero-filled RGBA texture. */
  makeTexture(width: number, height: number, renderTarget?: boolean, format?: TextureFormat2D, image?: boolean): R;
  /** Copy into an RGBA8 texture made for an image. The loader owns and closes the bitmap. */
  copyImage(record: R, bitmap: ImageBitmap, copies: ImageCopies2D): void;
  /** Writes a validated rectangle; the caller may reuse `data` afterwards. */
  writeTexture(record: R, data: Pixels2D, x: number, y: number, width: number, height: number, stride: number, offset: number): void;
  releaseTexture(record: R): void;
  /** A quad buffer of `bytes` in the scene's scope (released with it). */
  createQuadBuffer(mem: GpuMemory, bytes: number): B;
  /**
   * Starts compiling the variants a scene declared that no earlier engine or scene start compiled: its blend modes,
   * emission, shape batches and colour maps, each for every declared hook, render targets and bloom. Called while a
   * scene is created; the scene draws once the promise settles. Null when every variant it needs is compiled already.
   */
  prepareStyles(styles: SceneStyles2D, prepareGl?: typeof import('./scene-features.ts').prepareGlStyles): Promise<void> | null;
  /**
   * Clears the canvas to the scene's colour and draws its prepared batches; the `upload` bytes starting at
   * scene.firstUpload in the quad stream changed since the last draw of this scene. `frame` is the number this frame will have.
   * Returns additional bytes uploaded for shape and emission records.
   */
  draw(scene: DrawScene<R, B>, projection: Float32Array, upload: number, frame: number, target?: R, pixelWorld?: number): number;
  /** Releases everything and lets go of the device or context. Scenes are destroyed first. */
  destroy(): void;
}
