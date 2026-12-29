// Diagnostic views on WebGPU. The draws of the main scene pass of one recorded frame are encoded again into a target
// of this module's own, with the engine's vertex stage, bindings and buffers and a replacement fragment stage
// (WebGPU, https://www.w3.org/TR/webgpu/: a fragment stage may read a subset of the vertex outputs). Nothing of the
// engine's passes changes. Replacement pipelines are made when a view is opened, never inside a frame.
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import type { Gpu } from '../gpu/gpu.ts';
import { materialSamples, REPLAYED, type Command, type DiagnosticKind, type RawImage } from './diag-types.ts';
import type { WebGpuNotes } from './diag-notes.ts';
import { override, type Session } from './frame-session.ts';

/** A view opened on this backend. */
export interface DiagnosticRecorder {
  /** Records from now until the returned call, which gives the pictures. */
  /** `scope` gives the ledger scope of this recording; the caller releases it when the pixels are read. */
  record(session: Session, scope: () => GpuMemory): () => Promise<RawImage[]>;
  close(): void;
}

/** Notes what the device makes from here on; views are opened on it later. */
export interface DiagnosticBackend {
  open(kind: DiagnosticKind, hidden: boolean): Promise<DiagnosticRecorder>;
}

interface Replacement {
  readonly pipeline: GPURenderPipeline;
  readonly label: string;
  readonly value: number;
}

interface View {
  readonly kind: DiagnosticKind;
  readonly hidden: boolean;
  readonly replacements: Map<GPURenderPipeline, Replacement | string>;
  readonly pending: Set<Promise<void>>;
}

const FORWARD_ONLY: ReadonlySet<DiagnosticKind> = new Set(['lightCount', 'shaderComplexity', 'mipLevel']);

const OUT = '@fragment fn zz_diag() -> @location(0) vec4f';
/** Fragment stages that read nothing of the material. */
const CONSTANT_WGSL = `override ZZ_VALUE: f32 = 1.0;\n${OUT} { return vec4f(ZZ_VALUE, 0.0, 0.0, 1.0); }\n`;
/** Appended to the pipeline's own forward module, whose declarations and bindings they use. */
const APPENDED: Partial<Record<DiagnosticKind, string>> = {
  lightCount: '\n@fragment fn zz_diag(in: VsOut) -> @location(0) vec4f { return vec4f(f32(lightRange(in.clip).y), 0.0, 0.0, 1.0); }\n',
  // The level of a square filter footprint: half the log of the longer derivative, squared, in texels.
  mipLevel: `
@fragment fn zz_diag(in: VsOut) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(baseColorTex));
  let dx = dpdx(in.uv.xy * size);
  let dy = dpdy(in.uv.xy * size);
  if (!MAP_BASE) { return vec4f(0.0); }
  let top = floor(log2(max(size.x, size.y)));
  return vec4f(clamp(0.5 * log2(max(max(dot(dx, dx), dot(dy, dy)), 1e-20)), 0.0, top), 0.0, 0.0, 1.0);
}
`,
};

const ADD: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } };
const counts = (kind: DiagnosticKind): boolean => kind === 'overdraw' || kind === 'triangleDensity';
const depthTested = (view: View): boolean => !(view.kind === 'triangleDensity' || (view.kind === 'overdraw' && view.hidden));

/** The views of a WebGPU device, from what was noted on it. */
export function diagnoseWebGpu(gpu: Gpu, notes: WebGpuNotes): DiagnosticBackend {
  const device = gpu.device;
  const { code, pipelines, bundles, textures } = notes;
  const views = new Set<View>();

  const build = (view: View, pipeline: GPURenderPipeline): void => {
    const desc = pipelines.get(pipeline)!, label = desc.label ?? '';
    // What a main pass can draw with: colour and depth. Shadow and depth pipelines have no colour target.
    if (!desc.depthStencil || !desc.fragment || [...desc.fragment.targets].length === 0) return;
    const forward = label.startsWith('forward.');
    if (FORWARD_ONLY.has(view.kind) && !forward) return;
    const constants = desc.fragment.constants ?? {};
    const value = view.kind === 'shaderComplexity' ? materialSamples(constants) : 1;
    let module: GPUShaderModule, own: Record<string, number> = {};
    const appended = APPENDED[view.kind];
    if (appended === undefined) {
      module = device.createShaderModule({ label: `diagnostic ${view.kind}`, code: CONSTANT_WGSL });
      own = { ZZ_VALUE: value };
    } else {
      const source = code.get(desc.fragment.module);
      if (source === undefined) { view.replacements.set(pipeline, `${label}: its shader was made before the diagnostics`); return; }
      module = device.createShaderModule({ label: `diagnostic ${view.kind}`, code: source + appended });
      own = constants as Record<string, number>;
    }
    const depth = desc.depthStencil, compare = depth.depthCompare ?? 'always';
    const request: GPURenderPipelineDescriptor = {
      label: `diagnostic ${view.kind} ${label}`,
      layout: desc.layout,
      vertex: desc.vertex,
      primitive: view.kind === 'triangleDensity' ? { topology: 'point-list' } : desc.primitive ?? {},
      ...(depthTested(view) ? {
        // The material's depth bias with the rest of its state: without it a surface laid on another loses to it here.
        depthStencil: { ...depth, format: 'depth32float' as const, depthWriteEnabled: compare === 'equal' || (depth.depthWriteEnabled ?? false), depthCompare: compare === 'equal' ? 'greater-equal' as const : compare },
      } : {}),
      fragment: { module, entryPoint: 'zz_diag', constants: own, targets: [counts(view.kind) ? { format: 'rgba16float', blend: ADD } : { format: 'rgba16float' }] },
    };
    const made = device.createRenderPipelineAsync(request).then(
      (out) => { view.replacements.set(pipeline, { pipeline: out, label, value }); },
      (error: unknown) => { view.replacements.set(pipeline, `${label}: no diagnostic pipeline (${error instanceof Error ? error.message : String(error)})`); },
    ).then(() => { view.pending.delete(made); });
    view.pending.add(made);
  };

  const listener = (pipeline: GPURenderPipeline): void => {
    for (const view of views) build(view, pipeline);
  };
  notes.listeners.add(listener);

  interface Target {
    readonly view: number;
    readonly width: number;
    readonly height: number;
    readonly colour: GPUTexture;
    readonly depth: GPUTexture | null;
    readonly buffer: GPUBuffer;
    readonly unavailable: Set<string>;
    readonly seen: Map<string, number>;
    used: boolean;
  }

  const channelsOf = (velocity: GPUTexture): number => (velocity.label === 'upscale velocity' ? 4 : 2);

  const record = (view: View, session: Session, scope: () => GpuMemory): (() => Promise<RawImage[]>) => {
    const targets = new Map<string, Target>();
    const velocity = new Map<string, { view: number; texture: GPUTexture; buffer: GPUBuffer; row: number }>();
    const motion = view.kind === 'motion';

    const target = (at: number, width: number, height: number): Target => {
      const key = `${at}:${width}x${height}`;
      let t = targets.get(key);
      if (t === undefined) {
        const size = [width, height];
        const colour = createTexture(device, scope(), { label: 'diagnostic', size, format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }, true);
        const depth = depthTested(view) ? createTexture(device, scope(), { label: 'diagnostic depth', size, format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT }, true) : null;
        const buffer = createBuffer(device, scope(), 'diagnostic', Math.ceil(width * 8 / 256) * 256 * height, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
        targets.set(key, t = { view: at, width, height, colour, depth, buffer, unavailable: new Set(), seen: new Map(), used: false });
      }
      return t;
    };

    /** Encodes the logged draws of one main pass again, into the view's own target. */
    const replay = (encoder: GPUCommandEncoder, commands: readonly Command[], at: number, texture: GPUTexture, clearDepth: number, missing: readonly string[]): void => {
      const t = target(at, texture.width, texture.height);
      for (const why of missing) t.unavailable.add(why);
      const load: GPULoadOp = t.used ? 'load' : 'clear';
      t.used = true;
      const pass = encoder.beginRenderPass({
        label: 'diagnostic',
        colorAttachments: [{ view: t.colour.createView(), loadOp: load, storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
        ...(t.depth ? { depthStencilAttachment: { view: t.depth.createView(), depthLoadOp: load, depthStoreOp: 'store' as const, depthClearValue: clearDepth } } : {}),
      });
      const methods = pass as unknown as Record<string, (...a: unknown[]) => void>;
      let usable = false;
      for (const [name, ...args] of commands) {
        if (name === 'setPipeline') {
          const made = view.replacements.get(args[0] as GPURenderPipeline);
          usable = typeof made === 'object';
          if (typeof made === 'object') {
            pass.setPipeline(made.pipeline);
            t.seen.set(made.label, made.value);
          } else {
            const label = (args[0] as GPURenderPipeline).label;
            t.unavailable.add(made ?? `${label || 'a pipeline'}: not part of this view`);
          }
        } else if (!name.startsWith('draw') || usable) methods[name](...args);
      }
      pass.end();
      encoder.copyTextureToBuffer({ texture: t.colour }, { buffer: t.buffer, bytesPerRow: Math.ceil(t.width * 8 / 256) * 256 }, { width: t.width, height: t.height });
    };

    const restore = [
      override(gpu.context, 'getCurrentTexture', current => () => {
        const texture = current();
        notes.noteViews(texture);
        return texture;
      }),
      override(device, 'createCommandEncoder', create => (desc) => {
        const encoder = create(desc), begin = encoder.beginRenderPass.bind(encoder);
        encoder.beginRenderPass = (d: GPURenderPassDescriptor) => {
          const real = begin(d), colour = [...d.colorAttachments][0];
          if (!colour || (session.only !== 'all' && session.only !== session.view)) return real;
          const texture = textures.get((colour.resolveTarget ?? colour.view) as object), at = session.view;
          const main = !motion && /^forward\b/.test(d.label ?? ''), velocityPass = motion && (texture?.label === 'taa velocity' || texture?.label === 'upscale velocity');
          if (!texture || (!main && !velocityPass)) return real;
          const end = real.end.bind(real);
          if (velocityPass) {
            real.end = () => {
              end();
              // Two half floats a pixel from the resolve, four from the upscaler, which keeps depth beside the motion.
              const key = `${at}:${texture.width}x${texture.height}`, row = Math.ceil(texture.width * 2 * channelsOf(texture) / 256) * 256;
              let v = velocity.get(key);
              if (v === undefined) velocity.set(key, v = { view: at, texture, row, buffer: createBuffer(device, scope(), 'diagnostic', row * texture.height, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ) });
              encoder.copyTextureToBuffer({ texture }, { buffer: v.buffer, bytesPerRow: row }, { width: texture.width, height: texture.height });
            };
            return real;
          }
          const commands: Command[] = [], missing: string[] = [];
          const methods = real as unknown as Record<string, ((...a: unknown[]) => void) | undefined>;
          for (const name of REPLAYED) {
            const original = methods[name];
            if (original === undefined) continue;
            methods[name] = (...args: unknown[]) => { commands.push([name, ...args]); original.apply(real, args); };
          }
          const execute = real.executeBundles.bind(real);
          real.executeBundles = (list: Iterable<GPURenderBundle>) => {
            const all = [...list];
            for (const bundle of all) {
              const noted = bundles.get(bundle);
              if (noted) commands.push(...noted);
              else missing.push(`bundle '${bundle.label}': recorded before the diagnostics, so its draws are not counted`);
            }
            execute(all);
          };
          real.end = () => {
            end();
            replay(encoder, commands, at, texture, d.depthStencilAttachment?.depthClearValue ?? 0, missing);
          };
          return real;
        };
        return encoder;
      }),
    ];

    const half = (h: number): number => {
      const exponent = (h >> 10) & 31, mantissa = h & 1023, sign = h & 0x8000 ? -1 : 1;
      if (exponent === 31) return mantissa ? NaN : sign * Infinity;
      return sign * (exponent === 0 ? mantissa * 2 ** -24 : (1024 + mantissa) * 2 ** (exponent - 25));
    };

    /** Reads rows of `channels` half floats into four floats a pixel. */
    const read = async (buffer: GPUBuffer, width: number, height: number, row: number, channels: number): Promise<Float32Array> => {
      await buffer.mapAsync(GPUMapMode.READ);
      const data = new Uint16Array(buffer.getMappedRange()), out = new Float32Array(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          for (let c = 0; c < channels; c++) out[(y * width + x) * 4 + c] = half(data[y * row / 2 + x * channels + c]);
        }
      }
      buffer.unmap();
      return out;
    };

    return () => {
      for (const off of restore) off();
      const images: Promise<RawImage>[] = [...targets.values()].map(async (t) => {
        const rgba = await read(t.buffer, t.width, t.height, Math.ceil(t.width * 8 / 256) * 256, 4);
        return { view: t.view, width: t.width, height: t.height, rgba, unavailable: [...t.unavailable], pipelines: [...t.seen].map(([label, value]) => ({ label, value })) };
      });
      for (const v of velocity.values()) {
        const { width, height } = v.texture;
        images.push(read(v.buffer, width, height, v.row, channelsOf(v.texture)).then(rgba => ({ view: v.view, width, height, rgba, unavailable: [], pipelines: [] })));
      }
      return Promise.all(images);
    };
  };

  return {
    async open(kind, hidden) {
      const view: View = { kind, hidden, replacements: new Map(), pending: new Set() };
      if (kind !== 'motion') {
        views.add(view);
        for (const pipeline of pipelines.keys()) build(view, pipeline);
      }
      const ready = async (): Promise<void> => { while (view.pending.size > 0) await Promise.all(view.pending); };
      await ready();
      return {
        record: (session, scope) => record(view, session, scope),
        close() { views.delete(view); view.replacements.clear(); },
      };
    },
  };
}
