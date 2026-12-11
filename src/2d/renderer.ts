// What the 2D engine (engine.ts) needs from a backend. engine.ts validates every call, keeps the scenes, the
// camera maths and the stats; a renderer owns the GPU objects: textures, quad buffers, programs and submission.
// webgpu.ts and webgl2.ts implement it, and the factory loads only the one it selected.

import type { BloomConfig2D, BloomMode2D } from './bloom-options.ts';
import type { Backend } from '../gpu/backend.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { SpriteHookBackend, SpriteHookDef2D } from './sprite-hook-record.ts';
import type { ColorMapBackend } from './color-map.ts';
import type { TextureFormat2D } from './texture-formats.ts';
import type { DrawScene, Pixels2D, TextureRecord } from './scene.ts';

export interface RendererOptions2D {
  /** Sample GPU pass time where the backend can. */
  timestamps?: boolean;
  bloom?: BloomConfig2D;
  spriteHookDefinitions?: ReadonlyMap<string, SpriteHookDef2D>;
}

export interface Renderer2D<R extends TextureRecord = TextureRecord, B = unknown> extends ColorMapBackend<R>, SpriteHookBackend<R> {
  readonly backend: Backend;
  readonly bloomMode: BloomMode2D;
  readonly bloomRadius: number;
  readonly passCount: number;
  configureBloom(strength: number, radius: number): void;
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
  readonly software: boolean;
  readonly gpuPassMs: number | null;
  readonly gpuSamples: number;
  readonly gpuSampleFrame: number;
  /** A zero-filled RGBA texture. */
  makeTexture(width: number, height: number, renderTarget?: boolean, format?: TextureFormat2D): R;
  /** Writes a validated rectangle; the caller may reuse `data` afterwards. */
  writeTexture(record: R, data: Pixels2D, x: number, y: number, width: number, height: number, stride: number, offset: number): void;
  releaseTexture(record: R): void;
  /** A quad buffer of `bytes` in the scene's scope (released with it). */
  createQuadBuffer(mem: GpuMemory, bytes: number): B;
  /** Prepare only the extra pipelines a scene declares, before its first draw. */
  prepareStyles(blendMask: number, emission: boolean, shapeBlendMask: number): void;
  /**
   * Clears the canvas to the scene's colour and draws its prepared batches; the first `upload` bytes of
   * scene.upload changed since the last draw of this scene. `frame` is the number this frame will have.
   * `readback` marks a private target read immediately by the caller before yielding.
   * Returns additional bytes uploaded for shape and emission records.
   */
  draw(scene: DrawScene<R, B>, projection: Float32Array, upload: number, frame: number, target?: R, pixelWorld?: number, readback?: boolean): number;
  /** Reads the target to a tightly packed RGBA8 array without waiting on the CPU. */
  readTexture(target: R, out: Uint8Array): Promise<Uint8Array>;
  /** Releases everything and lets go of the device or context. Scenes are destroyed first. */
  destroy(): void;
}
