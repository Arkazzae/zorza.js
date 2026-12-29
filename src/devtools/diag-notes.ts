// What the diagnostic views need to have seen being made: on WebGPU the shader texts, pipeline descriptions, bundle
// commands and views, on WebGL 2 each program's two sources. Noting starts with createDiagnostics; the views'
// own modules and shaders load when the first one is opened.
import type { Gl } from '../gpu/gl.ts';
import type { Gpu } from '../gpu/gpu.ts';
import { REPLAYED, type Command } from './diag-types.ts';
import type { DiagnosticBackend } from './diag-webgpu.ts';
import { override } from './frame-session.ts';

/** What a WebGPU device cannot be asked for later: shader text, pipeline descriptors, bundle commands, view textures. */
export interface WebGpuNotes {
  readonly code: WeakMap<object, string>;
  readonly pipelines: Map<GPURenderPipeline, GPURenderPipelineDescriptor>;
  readonly bundles: WeakMap<object, readonly Command[]>;
  /** A view's texture. */
  readonly textures: WeakMap<object, GPUTexture>;
  /** Called with each pipeline as it is noted. */
  readonly listeners: Set<(pipeline: GPURenderPipeline) => void>;
  noteViews(texture: GPUTexture): void;
}

/** The shader text of each linked program. */
export interface GlNotes {
  readonly programs: Map<WebGLProgram, { readonly vertex: string; readonly fragment: string }>;
}

/** The noting of one engine's device, and the views built on it. */
export interface Notes {
  load(): Promise<DiagnosticBackend>;
  detach(): void;
}

function noteGpu(gpu: Gpu): Notes {
  const device = gpu.device;
  // The canvas gives one texture to every view of a frame: it is wrapped once.
  const wrapped = new WeakSet<GPUTexture>();
  const notes: WebGpuNotes = {
    code: new WeakMap(), pipelines: new Map(), bundles: new WeakMap(), textures: new WeakMap(), listeners: new Set(),
    noteViews(texture) {
      if (wrapped.has(texture)) return;
      wrapped.add(texture);
      override(texture, 'createView', create => (descriptor?: GPUTextureViewDescriptor) => {
        const view = create(descriptor);
        notes.textures.set(view, texture);
        return view;
      });
    },
  };
  const note = (pipeline: GPURenderPipeline, descriptor: GPURenderPipelineDescriptor): GPURenderPipeline => {
    // A view's own pipelines are not the engine's: replacing them would never end.
    if (descriptor.label?.startsWith('diagnostic ')) return pipeline;
    notes.pipelines.set(pipeline, descriptor);
    for (const listener of notes.listeners) listener(pipeline);
    return pipeline;
  };
  const undo = [
    override(device, 'createShaderModule', create => (descriptor) => {
      const module = create(descriptor);
      notes.code.set(module, descriptor.code);
      return module;
    }),
    override(device, 'createRenderPipeline', create => descriptor => note(create(descriptor), descriptor)),
    override(device, 'createRenderPipelineAsync', create => descriptor => create(descriptor).then(p => note(p, descriptor))),
    override(device, 'createTexture', create => (descriptor) => {
      // The velocity target (the resolve's or the upscaler's) is read back for the motion view, which changes no picture.
      const texture = create(descriptor.label === 'taa velocity' || descriptor.label === 'upscale velocity' ? { ...descriptor, usage: descriptor.usage | GPUTextureUsage.COPY_SRC } : descriptor);
      notes.noteViews(texture);
      return texture;
    }),
    override(device, 'createRenderBundleEncoder', create => (descriptor) => {
      const encoder = create(descriptor), commands: Command[] = [];
      const methods = encoder as unknown as Record<string, ((...a: unknown[]) => void) | undefined>;
      for (const name of REPLAYED) {
        const original = methods[name];
        if (original === undefined) continue;
        methods[name] = (...args: unknown[]) => { commands.push([name, ...args]); original.apply(encoder, args); };
      }
      const finish = encoder.finish.bind(encoder);
      encoder.finish = (d?: GPURenderBundleDescriptor) => {
        const bundle = finish(d);
        notes.bundles.set(bundle, commands);
        return bundle;
      };
      return encoder;
    }),
  ];
  return {
    load: async () => (await import('./diag-webgpu.ts')).diagnoseWebGpu(gpu, notes),
    detach() {
      for (const off of undo) off();
      notes.pipelines.clear();
    },
  };
}

function noteGl(record: Gl): Notes {
  const gl = record.gl;
  const notes: GlNotes = { programs: new Map() };
  const off = override(gl, 'linkProgram', link => (program) => {
    let vertex = '', fragment = '';
    for (const shader of gl.getAttachedShaders(program) ?? []) {
      const source = gl.getShaderSource(shader) ?? '';
      if (gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.VERTEX_SHADER) vertex = source; else fragment = source;
    }
    notes.programs.set(program, { vertex, fragment });
    link(program);
  });
  return {
    load: async () => (await import('./diag-webgl.ts')).diagnoseWebGl(record, notes),
    detach() {
      off();
      notes.programs.clear();
    },
  };
}

/** Starts noting on the device (`webgpu`) or context; `load` imports that backend's views. */
export function noteBackend(device: Gpu | Gl, webgpu: boolean): Notes {
  return webgpu ? noteGpu(device as Gpu) : noteGl(device as Gl);
}
