// What the volume passes ask of a volume whose medium is a function (VolumeDesc.hook). The code behind it belongs to
// zorzajs/volume-hooks and travels with the object, so the passes hold none of it. Types only.

/** What a hook's textures are taken from: a scene of either backend. */
export interface VolumeHookScene<Texture> {
  readonly textures: readonly (Texture | undefined)[];
  /** Textures that camera views draw into, which the march may not sample: a view draws the volumes too. */
  readonly viewTargets?: readonly { readonly index: number }[];
}

/** What a hook reads of its box each frame: the box's own ambient light, if it has one (VolumeDesc.ambient). */
export interface VolumeHookBox {
  readonly ownAmbient: boolean;
  readonly ambient: Float32Array;
}

/** One box's hook on WebGPU. */
export interface GpuMedium {
  /** Group 1 of the march. */
  readonly layout: GPUBindGroupLayout;
  /** The march module with the hook composed in. */
  wgsl(march: string): string;
  /** Makes the box's block in `memory`. The result writes it and sets group 1, once a frame the box is marched. */
  bind(memory: import('../gpu/resources.ts').GpuMemory): (pass: GPURenderPassEncoder, frame: Float32Array, box: VolumeHookBox) => void;
}

/** One box's hook on WebGL 2. */
export interface GlMedium {
  glsl(march: string): string;
  /** Points the linked march program's samplers and block at the units and binding the hook takes. */
  program(program: WebGLProgram): void;
  /** Makes the box's block and samplers in `memory`. The result writes and binds them, before the box's march draws. */
  bind(memory: import('../gpu/resources.ts').GpuMemory): (frame: Float32Array, box: VolumeHookBox) => void;
  /** Takes the samplers off the units, after the march has drawn. */
  unbind(): void;
}

/** One box's medium that is a function, as the `volume` call of volumeHook makes it. */
export interface VolumeHook {
  /** Equal for equal shader text and texture shapes, from 1: it names the march pipelines of the hook. */
  readonly id: number;
  gpu(cache: import('../gpu/pipeline-cache.ts').PipelineCache, scene: VolumeHookScene<GPUTexture>): GpuMedium;
  gl(owner: import('../gpu/resources.ts').GlOwner, scene: VolumeHookScene<import('../gpu/resources.ts').GlTexture>): GlMedium;
}
