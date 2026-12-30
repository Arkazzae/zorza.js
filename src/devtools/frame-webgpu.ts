// Recording on WebGPU. Nothing in the renderer knows of it: the device's own methods are replaced on the one object,
// so encoders, passes and bundles are seen as the engine makes them and names are what WebGPU was given. WebGPU
// (https://www.w3.org/TR/webgpu/) cannot be asked what a bind group or a view holds, so those are noted as they are
// made, from the debugger's creation on; what was made before is reported as unavailable, never guessed.
import { fail } from '../core/assert.ts';
import type { Gpu } from '../gpu/gpu.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import type { CaptureMemory } from './capture-memory.ts';
import { SKINNED_STRIDE, STATIC_STRIDE } from '../render/vertex-layout.ts';
import { encodeDraws } from '../render/draw-list-webgpu.ts';
import type { DrawList, DrawResources } from '../render/draw-list.ts';
import type { RenderScene } from '../render/renderer.ts';
import { featureNames, type FrameAttachment, type FrameBinding, type FrameDraw, type FrameObject, type FrameResource, type RawPass } from './frame-record.ts';
import { dynamicEntry, geometryAt, groupMaterials, instancesAt, meshOf, wordsOf } from './frame-scene.ts';
import { openPass, override, selects, type Session } from './frame-session.ts';
import { tapQueueUploads } from './upload-bytes.ts';
import type { CappedCapture, CapturedAttachment } from './frame-debugger.ts';

/** What a view looks at: its texture, and the first mip level and array layer of it. */
interface ViewNote {
  readonly texture: GPUTexture;
  readonly mip: number;
  readonly layer: number;
}

/** What was noted as the engine made it. */
interface Notes {
  readonly groups: WeakMap<object, readonly GPUBindGroupEntry[]>;
  readonly views: WeakMap<object, ViewNote>;
  readonly samplers: WeakSet<object>;
  readonly bundles: WeakMap<object, readonly Command[]>;
}

type Command = readonly [keyof PassSink, ...unknown[]];

const SINK = [
  'setPipeline', 'setBindGroup', 'setVertexBuffer', 'setIndexBuffer', 'draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect',
] as const;

const ids = new WeakMap<object, number>();
let nextId = 0;
/** A number standing for an object's identity, for keys made of several objects. */
function idOf(object: unknown): number {
  if (typeof object !== 'object' || object === null) return 0;
  let id = ids.get(object);
  if (id === undefined) ids.set(object, id = ++nextId);
  return id;
}

/** Bytes a texel of the formats a capture can copy. */
const TEXEL_BYTES: Partial<Record<GPUTextureFormat, number>> = {
  'r8unorm': 1, 'rg8unorm': 2, 'r16float': 2, 'r16uint': 2, 'rgba8unorm': 4, 'rgba8unorm-srgb': 4, 'bgra8unorm': 4, 'bgra8unorm-srgb': 4,
  'rg11b10ufloat': 4, 'rgb10a2unorm': 4, 'rg16float': 4, 'r32float': 4, 'depth32float': 4, 'rgba16float': 8, 'rg32float': 8, 'rgba32float': 16,
};

/** The WebGPU recorder of one device. */
export interface WebGpuWatch {
  /** Records from now until the returned call, which gives the attachments asked for. */
  record(session: Session, capture: CappedCapture | undefined): () => Promise<CapturedAttachment[]>;
  detach(): void;
}

/**
 * Notes what the device makes from here on. With `attachments`, render targets and the canvas are also made copyable
 * (COPY_SRC), which changes no picture; targets made before stay as they are.
 */
export function watchWebGpu(gpu: Gpu, attachments: boolean, memory: CaptureMemory): WebGpuWatch {
  const device = gpu.device;
  const notes: Notes = { groups: new WeakMap(), views: new WeakMap(), samplers: new WeakSet(), bundles: new WeakMap() };
  let attached = true, recording = false;
  // The canvas gives one texture to every view of a frame: it is wrapped once.
  const wrapped = new WeakSet<GPUTexture>();
  const noteViews = (texture: GPUTexture): GPUTexture => {
    if (wrapped.has(texture)) return texture;
    wrapped.add(texture);
    override(texture, 'createView', create => (descriptor?: GPUTextureViewDescriptor) => {
      const view = create(descriptor);
      if (attached) notes.views.set(view, { texture, mip: descriptor?.baseMipLevel ?? 0, layer: descriptor?.baseArrayLayer ?? 0 });
      return view;
    });
    return texture;
  };
  const undo = [
    override(device, 'createBindGroup', create => (descriptor) => {
      const group = create(descriptor);
      notes.groups.set(group, [...descriptor.entries]);
      return group;
    }),
    override(device, 'createSampler', create => (descriptor) => {
      const sampler = create(descriptor);
      notes.samplers.add(sampler);
      return sampler;
    }),
    override(device, 'createTexture', create => (descriptor) => {
      const copyable = attachments && (descriptor.usage & GPUTextureUsage.RENDER_ATTACHMENT) !== 0 && (descriptor.sampleCount ?? 1) === 1;
      return noteViews(create(copyable ? { ...descriptor, usage: descriptor.usage | GPUTextureUsage.COPY_SRC } : descriptor));
    }),
    override(device, 'createRenderBundleEncoder', create => (descriptor) => {
      const encoder = create(descriptor), commands: Command[] = [];
      for (const name of SINK) {
        const original = (encoder as unknown as Record<string, ((...a: unknown[]) => void) | undefined>)[name];
        if (original === undefined) continue;
        (encoder as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
          commands.push([name, ...args]);
          original.apply(encoder, args);
        };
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
  // The canvas is configured without COPY_SRC, so its frames cannot be copied until it is.
  let restoreCanvas: (() => void) | null = null;
  if (attachments) {
    const configuration = gpu.context.getConfiguration?.();
    if (configuration) {
      gpu.context.configure({ ...configuration, usage: (configuration.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC });
      restoreCanvas = () => gpu.context.configure(configuration);
    }
  }

  return {
    record(session, capture) {
      if (recording) fail('capture: a frame is being recorded');
      recording = true;
      return recordFrame(gpu, notes, session, capture, memory, () => { recording = false; }, noteViews);
    },
    detach() {
      if (!attached) return;
      attached = false;
      for (const off of undo) off();
      if (!gpu.lost) restoreCanvas?.();
    },
  };
}

/** The state of one pass as it is encoded, and its draws. A bundle's commands are replayed into one of its own. */
class PassSink {
  private pipeline: GPURenderPipeline | null = null;
  private readonly groups: (GPUBindGroup | null)[] = [null, null, null, null];
  private readonly vertex: (GPUBuffer | null)[] = [];
  private index: GPUBuffer | null = null;
  private indexFormat = 0;
  private vertexOffset = 0;
  private readonly frame: Frame;
  private readonly pass: RawPass;
  private readonly source: FrameDraw['source'];
  private readonly bundle: string | null;
  private readonly chunk: number | null;

  constructor(frame: Frame, pass: RawPass, source: FrameDraw['source'], bundle: string | null = null, chunk: number | null = null) {
    this.frame = frame; this.pass = pass; this.source = source; this.bundle = bundle; this.chunk = chunk;
  }

  setPipeline(pipeline: GPURenderPipeline | null): void { this.pipeline = pipeline; }
  setBindGroup(index: number, group: GPUBindGroup): void { this.groups[index] = group; if (group) this.frame.use(group); }
  setVertexBuffer(slot: number, buffer: GPUBuffer, offset = 0): void {
    this.vertex[slot] = buffer;
    if (slot === 0) this.vertexOffset = offset;
    if (buffer) this.frame.session.used.add(buffer);
  }
  setIndexBuffer(buffer: GPUBuffer, format: GPUIndexFormat): void {
    this.index = buffer; this.indexFormat = format === 'uint32' ? 1 : 0;
    this.frame.session.used.add(buffer);
  }
  /** executeBundles leaves the pass with no state. */
  reset(): void {
    this.pipeline = null;
    this.groups.fill(null);
    this.vertex.length = 0;
    this.vertexOffset = 0;
    this.index = null;
  }
  draw(vertexCount: number, instanceCount = 1, _firstVertex = 0, firstInstance = 0): void {
    this.add('draw', null, vertexCount, instanceCount, firstInstance, 0, 0);
  }
  drawIndexed(indexCount: number, instanceCount = 1, firstIndex = 0, baseVertex = 0, firstInstance = 0): void {
    this.add('drawIndexed', indexCount, null, instanceCount, firstInstance, firstIndex, baseVertex);
  }
  drawIndirect(): void { this.add('drawIndirect', null, null, null, null, 0, 0); }
  drawIndexedIndirect(): void { this.add('drawIndexedIndirect', null, null, null, null, 0, 0); }

  private add(
    call: FrameDraw['call'], indexCount: number | null, vertexCount: number | null, instanceCount: number | null,
    firstInstance: number | null, firstIndex: number, baseVertex: number,
  ): void {
    const { frame, pass } = this, scene = frame.scene, pipeline = this.pipeline, label = pipeline?.label || null;
    const material = this.groups[1];
    const unavailable: string[] = [];
    if (instanceCount === null) unavailable.push('the counts of an indirect draw are on the GPU');
    let object: FrameObject | null = null, features: string[] | null = null;
    let group = -1;
    if (scene !== null) {
      group = material === null ? -1 : scene.materials.bindGroups.indexOf(material);
      if (group < 0 && material !== null) group = scene.materials.shadowBindGroups.indexOf(material);
    }
    if (scene !== null && group >= 0 && call.startsWith('drawIndexed') && this.index !== null) {
      // The mesh from the buffers and arguments, the material from the group.
      const layout = this.vertex[0] === null || this.vertex[0] === undefined ? -1 : scene.arena.vertexBuffers.indexOf(this.vertex[0]);
      const base = baseVertex + this.vertexOffset / (layout === 0 ? STATIC_STRIDE : SKINNED_STRIDE);
      const geo = indexCount === null || layout < 0 ? -1 : geometryAt(scene, layout, this.indexFormat, firstIndex, base);
      let materials = groupMaterials(scene, group);
      let slots: number[] | null = null, statics: boolean | null = this.chunk === null ? null : true;
      const bound = this.groups[2];
      const dynamic = bound !== null && (bound === scene.dynamic.stores.bindGroup || bound === scene.dynamic.stores.morphBindGroup);
      if (dynamic && instanceCount !== null && dynamicEntry(scene, firstInstance!, instanceCount) >= 0) {
        ({ slots, materials, static: statics } = instancesAt(scene, firstInstance!, instanceCount));
      }
      const mesh = geo < 0 ? { mesh: null, submesh: null } : meshOf(scene, geo);
      if (geo < 0) unavailable.push('the mesh of these arguments is not in the arena\'s first page');
      object = { ...mesh, materials, static: statics, chunk: this.chunk, slots };
      if (geo >= 0 && label?.startsWith('forward.')) {
        const m = scene.materials.bindGroupOf.indexOf(group);
        if (m >= 0) features = featureNames(...wordsOf(scene, m, geo));
      }
    }
    const bindings: FrameBinding[] = [];
    this.groups.forEach((g, i) => { if (g !== null) bindings.push({ group: i, ...frame.describeGroup(g) }); });
    pass.draws.push({
      index: 0, call, indexCount, vertexCount, instanceCount, firstInstance, source: this.source, bundle: this.bundle, object,
      pipeline: { label, features },
      vertexBuffers: this.vertex.filter(b => !!b).map(b => b!.label), indexBuffer: call.startsWith('drawIndexed') ? this.index?.label ?? null : null,
      bindings, batchBreak: null, unavailable,
    });
    pass.keys.push({
      // One sink reads one execution of a bundle.
      view: pass.view, pass: 0, bundle: this.source === 'pass' ? null : this, pipeline, material, textures: material === null ? null : frame.textureKey(material),
      page: `${this.vertex.map(idOf).join()}/${call.startsWith('drawIndexed') ? idOf(this.index) : 0}`,
      range: `${call}:${firstIndex}:${indexCount ?? vertexCount}:${baseVertex}:${this.vertexOffset}`,
      blended: label !== null && /\.blend\./.test(label), firstInstance, instanceCount,
    });
  }
}

/** One recording: what the sinks reach. */
interface Frame {
  readonly session: Session;
  readonly scene: RenderScene | null;
  describeGroup(group: GPUBindGroup): Omit<FrameBinding, 'group'>;
  textureKey(group: GPUBindGroup): string | null;
  use(group: GPUBindGroup): void;
}

interface Copy {
  readonly image: Omit<CapturedAttachment, 'data'>;
  readonly buffer: GPUBuffer;
  readonly bytesPerRow: number;
}

function recordFrame(
  gpu: Gpu, notes: Notes, session: Session, capture: CappedCapture | undefined, memory: CaptureMemory,
  done: () => void, noteViews: (texture: GPUTexture) => GPUTexture,
): () => Promise<CapturedAttachment[]> {
  const device = gpu.device;
  const descriptions = new Map<GPUBindGroup, Omit<FrameBinding, 'group'>>();
  const canvas = new WeakSet<object>();
  const copies: Copy[] = [];
  let wanted = 0;
  let mem: GpuMemory | null = null;

  const viewOf = (view: unknown): ViewNote | null => {
    if (typeof view !== 'object' || view === null) return null;
    // A texture itself may stand where a view is wanted: its first level and layer.
    return notes.views.get(view) ?? ('format' in view ? { texture: view as GPUTexture, mip: 0, layer: 0 } : null);
  };
  const textureOf = (view: unknown): GPUTexture | null => viewOf(view)?.texture ?? null;
  /** The width or height of mip `level` (https://www.w3.org/TR/webgpu/#abstract-opdef-logical-miplevel-specific-texture-extent). */
  const levelSize = (size: number, level: number): number => Math.max(1, size >>> level);
  const describeTexture = (texture: GPUTexture): FrameResource => {
    const out: FrameResource = { kind: 'texture', label: canvas.has(texture) ? 'canvas' : texture.label };
    // Only what the object says: the record stays plain JSON.
    if (texture.width !== undefined) {
      out.format = texture.format;
      out.width = texture.width;
      out.height = texture.height;
      out.samples = texture.sampleCount;
    }
    return out;
  };
  const describeResource = (binding: number, resource: GPUBindingResource): FrameResource => {
    const buffer = (resource as GPUBufferBinding).buffer;
    if (buffer !== undefined) {
      session.used.add(buffer);
      return { kind: 'buffer', label: buffer.label, bytes: (resource as GPUBufferBinding).size ?? buffer.size, binding };
    }
    const texture = textureOf(resource);
    if (texture !== null) {
      session.used.add(texture);
      return { ...describeTexture(texture), binding };
    }
    const label = (resource as { label?: string }).label ?? '';
    return notes.samplers.has(resource as object) ? { kind: 'sampler', label, binding }
      : { kind: 'unknown', label, binding, unavailable: 'a view or sampler made before the debugger' };
  };

  const frame: Frame = {
    session,
    get scene() { return session.scene as RenderScene | null; },
    describeGroup(group) {
      let d = descriptions.get(group);
      if (d === undefined) {
        const entries = notes.groups.get(group);
        d = entries === undefined
          ? { label: group.label, entries: null, unavailable: 'the bind group was made before the debugger' }
          : { label: group.label, entries: entries.map(e => describeResource(e.binding, e.resource)) };
        descriptions.set(group, d);
      }
      return d;
    },
    textureKey(group) {
      const entries = notes.groups.get(group);
      if (entries === undefined) return null;
      return entries.map(e => textureOf(e.resource)).filter(t => t !== null).map(idOf).join();
    },
    use(group) { frame.describeGroup(group); },
  };

  /** A bundle's draws: as recorded under the debugger, else the scene's draw list it was recorded from. */
  const expand = (pass: RawPass, bundle: GPURenderBundle): void => {
    const scene = frame.scene, label = bundle.label;
    let chunk: number | null = null, list: DrawList | null = null, resources: DrawResources | null = null;
    if (scene !== null) {
      const w = scene.world;
      const opaque = w.opaqueBundles.findIndex(b => b !== null && b[0] === bundle);
      const blend = w.blendBundles.findIndex(b => b !== null && b[0] === bundle);
      const shadow = w.shadowBundles.findIndex(b => b !== null && b[0] === bundle);
      const direct = scene.direct === null ? -1 : scene.direct.bundles.indexOf(bundle);
      if (opaque >= 0) { chunk = opaque; list = w.casterLists[opaque]; resources = w.resources; }
      else if (blend >= 0) { chunk = blend; list = w.blendLists[blend]; resources = w.resources; }
      else if (direct >= 0) { chunk = direct; list = w.casterLists[direct]; resources = scene.direct!.resources; }
      else if (shadow >= 0) {
        chunk = shadow; list = w.casterLists[shadow];
        // The depth pipelines are the shadow pass's own: the pipeline of these draws is not readable here.
        resources = {
          ...w.resources, pipelines: { get: () => null } as unknown as DrawResources['pipelines'],
          materialBindGroups: scene.materials.shadowBindGroups, frameBindGroup: null as unknown as GPUBindGroup,
        };
      }
    }
    const commands = notes.bundles.get(bundle);
    if (commands !== undefined) {
      const sink = new PassSink(frame, pass, 'bundle', label, chunk);
      for (const [name, ...args] of commands) (sink[name] as (...a: unknown[]) => void).apply(sink, args);
      return;
    }
    if (list === null || resources === null) {
      pass.unavailable.push(`bundle '${label}': recorded before the debugger and not one of the scene's chunks; its draws are not listed`);
      return;
    }
    const first = pass.draws.length;
    const sink = new PassSink(frame, pass, 'scene-list', label, chunk);
    encodeDraws(sink as unknown as GPURenderBundleEncoder, list, 0, list.count, resources);
    if (resources.pipelines !== scene!.world.resources.pipelines && scene!.direct?.resources !== resources) {
      for (let i = first; i < pass.draws.length; i++) pass.draws[i].unavailable.push('the depth pipeline of a bundle recorded before the debugger');
    }
  };

  const attachment = (slot: string, a: GPURenderPassColorAttachment | GPURenderPassDepthStencilAttachment): FrameAttachment => {
    const viewed = viewOf(a.view), texture = viewed?.texture ?? null, depth = slot === 'depth';
    const out: FrameAttachment = texture === null
      ? { slot, kind: 'unknown', label: (a.view as GPUTextureView).label ?? '', unavailable: 'a view made before the debugger' }
      : { slot, ...describeTexture(texture) };
    if (texture !== null) session.used.add(texture);
    if (viewed !== null) {
      // What the pass draws into is one level and one layer (a slice of a 3D texture), not the whole texture.
      const layer = (a as GPURenderPassColorAttachment).depthSlice ?? viewed.layer;
      if (out.width !== undefined) out.width = levelSize(out.width, viewed.mip);
      if (out.height !== undefined) out.height = levelSize(out.height, viewed.mip);
      if (viewed.mip > 0) out.mipLevel = viewed.mip;
      if (layer > 0) out.layer = layer;
    }
    const d = a as GPURenderPassDepthStencilAttachment, c = a as GPURenderPassColorAttachment;
    const load = depth ? d.depthLoadOp : c.loadOp, store = depth ? d.depthStoreOp : c.storeOp;
    if (load !== undefined) out.loadOp = load;
    if (store !== undefined) out.storeOp = store;
    if (!depth && c.resolveTarget !== undefined) {
      const target = textureOf(c.resolveTarget);
      if (target !== null) session.used.add(target);
      out.resolve = target === null ? { kind: 'unknown', label: '', unavailable: 'a view made before the debugger' } : describeTexture(target);
    }
    return out;
  };

  /** Encodes the copy of one attachment of a pass that just ended into a staging buffer, or says why not. */
  const copy = (
    toBuffer: GPUCommandEncoder['copyTextureToBuffer'], pass: RawPass, slot: string, view: unknown, slice: number | undefined,
  ): void => {
    const viewed = viewOf(view), where = `capture of ${slot}`;
    const texture = viewed?.texture ?? null;
    if (texture === null) { pass.unavailable.push(`${where}: a view made before the debugger`); return; }
    if (texture.sampleCount > 1) { pass.unavailable.push(`${where}: a multisampled texture cannot be copied`); return; }
    const bpp = TEXEL_BYTES[texture.format];
    if (bpp === undefined || (texture.usage !== undefined && (texture.usage & GPUTextureUsage.COPY_SRC) === 0)) {
      pass.unavailable.push(`${where}: ${texture.label || 'the texture'} cannot be copied (made before the debugger, or without its attachments option)`);
      return;
    }
    const { mip } = viewed!, layer = slice ?? viewed!.layer, { format } = texture;
    const width = levelSize(texture.width, mip), height = levelSize(texture.height, mip);
    const bytesPerRow = Math.ceil(width * bpp / 256) * 256, size = bytesPerRow * height;
    wanted += size;
    if (wanted > capture!.maxBytes) return;
    const buffer = createBuffer(device, mem ??= memory.open(session.scene?.mem.parent ?? null), 'frame capture', size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    toBuffer(
      { texture, mipLevel: mip, origin: { x: 0, y: 0, z: layer }, aspect: slot === 'depth' ? 'depth-only' : 'all' },
      { buffer, bytesPerRow, rowsPerImage: height }, { width, height },
    );
    copies.push({
      image: {
        pass: pass.index, slot, label: canvas.has(texture) ? 'canvas' : texture.label, format, width, height, bytesPerPixel: bpp,
        ...(mip > 0 ? { mipLevel: mip } : {}), ...(layer > 0 ? { layer } : {}),
      },
      buffer, bytesPerRow,
    });
  };

  const selected = (pass: RawPass): boolean => selects(capture, pass);
  const open = (label: string, type: RawPass['type']): RawPass => openPass(session, label, type);

  const wrapPass = (
    toBuffer: GPUCommandEncoder['copyTextureToBuffer'], real: GPURenderPassEncoder, pass: RawPass, desc: GPURenderPassDescriptor,
  ): void => {
    const sink = new PassSink(frame, pass, 'pass');
    const methods = real as unknown as Record<string, ((...a: unknown[]) => void) | undefined>;
    for (const name of SINK) {
      const original = methods[name];
      if (original === undefined) continue;
      methods[name] = (...args: unknown[]) => {
        (sink[name] as (...a: unknown[]) => void).apply(sink, args);
        original.apply(real, args);
      };
    }
    const execute = real.executeBundles.bind(real);
    real.executeBundles = (bundles: Iterable<GPURenderBundle>) => {
      const list = [...bundles];
      for (const bundle of list) expand(pass, bundle);
      sink.reset();
      execute(list);
    };
    const end = real.end.bind(real);
    real.end = () => {
      end();
      if (!selected(pass)) return;
      let slot = 0;
      for (const c of desc.colorAttachments) {
        const name = `color${slot++}`;
        if (c) copy(toBuffer, pass, name, c.resolveTarget ?? c.view, c.resolveTarget === undefined ? c.depthSlice : undefined);
      }
      const depth = desc.depthStencilAttachment;
      if (depth) {
        if (depth.depthStoreOp === 'discard') pass.unavailable.push('capture of depth: the pass discards it');
        else copy(toBuffer, pass, 'depth', depth.view, undefined);
      }
    };
  };

  const wrapEncoder = (encoder: GPUCommandEncoder): GPUCommandEncoder => {
    // The capture's own copies go through the method as it was: through the recording one below, each would list as a
    // pass of the engine's and shift the number of every pass after it.
    const toBuffer = encoder.copyTextureToBuffer?.bind(encoder);
    const beginRender = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (desc: GPURenderPassDescriptor) => {
      const real = beginRender(desc), pass = open(desc.label ?? '', 'render');
      pass.main = /^forward\b/.test(pass.label);
      [...desc.colorAttachments].forEach((c, i) => { if (c) pass.color.push(attachment(`color${i}`, c)); });
      if (desc.depthStencilAttachment) pass.depth = attachment('depth', desc.depthStencilAttachment);
      wrapPass(toBuffer, real, pass, desc);
      return real;
    };
    const beginCompute = encoder.beginComputePass.bind(encoder);
    encoder.beginComputePass = (desc?: GPUComputePassDescriptor) => {
      const real = beginCompute(desc), label = desc?.label ?? '';
      let pass: RawPass | null = null;
      const dispatch = real.dispatchWorkgroups?.bind(real);
      // An empty pass (a timestamp) is not part of the picture.
      if (dispatch) real.dispatchWorkgroups = (x, y = 1, z = 1) => {
        (pass ??= open(label, 'compute')).operations.push(`dispatch ${x} × ${y} × ${z}`);
        dispatch(x, y, z);
      };
      return real;
    };
    let copyPass: RawPass | null = null;
    for (const name of ['copyTextureToTexture', 'copyBufferToTexture', 'copyTextureToBuffer'] as const) {
      const original = (encoder[name] as ((...a: unknown[]) => void) | undefined)?.bind(encoder);
      if (original === undefined) continue;
      (encoder as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        if (copyPass === null || copyPass !== session.passes.at(-1)) copyPass = open('copies', 'copy');
        const side = (a: unknown) => {
          const t = (a as { texture?: GPUTexture }).texture, b = (a as { buffer?: GPUBuffer }).buffer;
          if (t) session.used.add(t);
          if (b) session.used.add(b);
          return t?.label ?? b?.label ?? '?';
        };
        copyPass.operations.push(`${name}: ${side(args[0])} → ${side(args[1])}`);
        original(...args);
      };
    }
    return encoder;
  };

  const restore = [
    ...tapQueueUploads(device.queue, bytes => { session.uploaded += bytes; }),
    override(device, 'createCommandEncoder', create => (desc) => wrapEncoder(create(desc))),
    override(gpu.context, 'getCurrentTexture', current => () => {
      const texture = current();
      canvas.add(texture);
      return noteViews(texture);
    }),
  ];

  return async () => {
    for (const off of restore) off();
    done();
    const scope = mem;
    if (capture !== undefined && wanted > capture.maxBytes) {
      if (scope !== null) memory.close(scope);
      fail(`capture: the attachments asked for need ${wanted} bytes of staging memory, over the cap of ${capture.maxBytes}; raise maxBytes or ask for fewer passes`);
    }
    if (scope === null) return [];
    try {
      // Every map settles before the scope goes, so that one failure does not take the others' buffers away.
      const settled = await Promise.allSettled(copies.map(async ({ image, buffer, bytesPerRow }) => {
        try {
          await buffer.mapAsync(GPUMapMode.READ);
          if (scope.released) fail('capture: the engine was destroyed before the pixels were read');
          const mapped = new Uint8Array(buffer.getMappedRange()), row = image.width * image.bytesPerPixel;
          const data = new Uint8Array(row * image.height);
          for (let y = 0; y < image.height; y++) data.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + row), y * row);
          buffer.unmap();
          return { ...image, data };
        } finally {
          release(scope, buffer);
        }
      }));
      if (scope.released) fail('capture: the engine was destroyed before the pixels were read');
      return settled.map((r) => {
        if (r.status === 'rejected') throw r.reason;
        return r.value;
      });
    } finally {
      memory.close(scope);
    }
  };
}
