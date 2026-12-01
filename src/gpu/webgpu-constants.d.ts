// The WebGPU flag namespaces the browser exposes as globals. TypeScript's
// lib.dom (6.0 and 7.0) types every WebGPU interface but declares none of
// these, and a game type-checks the engine's sources with its own compiler
// (package.json "exports" point at src/), so the engine carries them:
// src/gpu/gpu.ts references this file, which brings it into every program
// that imports the renderer.
//
// Written as an interface and a var of that interface, the shape
// @webgpu/types uses (and lib.dom would), so a game that also installs
// @webgpu/types gets the two merged instead of a conflict.

interface GPUBufferUsage {
  readonly MAP_READ: number;
  readonly MAP_WRITE: number;
  readonly COPY_SRC: number;
  readonly COPY_DST: number;
  readonly INDEX: number;
  readonly VERTEX: number;
  readonly UNIFORM: number;
  readonly STORAGE: number;
  readonly INDIRECT: number;
  readonly QUERY_RESOLVE: number;
}
declare var GPUBufferUsage: GPUBufferUsage;

interface GPUTextureUsage {
  readonly COPY_SRC: number;
  readonly COPY_DST: number;
  readonly TEXTURE_BINDING: number;
  readonly STORAGE_BINDING: number;
  readonly RENDER_ATTACHMENT: number;
  readonly TRANSIENT_ATTACHMENT: number;
}
declare var GPUTextureUsage: GPUTextureUsage;

interface GPUShaderStage {
  readonly VERTEX: number;
  readonly FRAGMENT: number;
  readonly COMPUTE: number;
}
declare var GPUShaderStage: GPUShaderStage;

interface GPUMapMode {
  readonly READ: number;
  readonly WRITE: number;
}
declare var GPUMapMode: GPUMapMode;

interface GPUColorWrite {
  readonly RED: number;
  readonly GREEN: number;
  readonly BLUE: number;
  readonly ALPHA: number;
  readonly ALL: number;
}
declare var GPUColorWrite: GPUColorWrite;
