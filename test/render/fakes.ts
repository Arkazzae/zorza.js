// A fake GPU device and fake scene content for the dynamic-set and shadow
// tests that run under node --test (no WebGPU): buffers and textures are plain
// objects, writeBuffer only counts calls and bytes, so it allocates nothing itself.
// countingDevice also counts what is destroyed and throws on a write to a
// destroyed buffer. installFakeWebGpu (below) is a whole fake WebGPU for
// createEngine: it keeps a census of every buffer, texture and query set
// alive, and throws on any use of a destroyed object or device.

import type { MeshArena } from '../../src/render/meshes.ts';
import type { MaterialSet } from '../../src/render/materials.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { PROBE_RGBA8 } from '../../src/gpu/gpu.ts';

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
g.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
g.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
g.GPUMapMode ??= { READ: 1, WRITE: 2 };
g.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

export interface CountingDevice {
  device: GPUDevice;
  /** writeBuffer calls and bytes per buffer label, and buffers created and destroyed. */
  counts: { writes: number; bytes: number; buffers: number; destroyed: number; transformBytes: number; recordBytes: number; orderBytes: number };
}

export function countingDevice(): CountingDevice {
  // −0 gives the fields a double representation from the start: byte totals pass 2^31 in long runs, and an
  // integer field would then deoptimise every function this writeBuffer is inlined into.
  const counts = { writes: -0, bytes: -0, buffers: 0, destroyed: 0, transformBytes: -0, recordBytes: -0, orderBytes: -0 };
  const resource = (label: string, size: number) => {
    const r = { label, size, destroyed: false, createView: () => ({}), destroy() { if (!r.destroyed) { r.destroyed = true; counts.destroyed++; } } };
    return r;
  };
  const device = {
    createBuffer: (d: { label: string; size: number }) => { counts.buffers++; return resource(d.label, d.size); },
    createBindGroup: () => ({}),
    // For the shadow atlases (shadow-maps.ts): nothing is drawn, only views are taken.
    createTexture: (d: { label: string }) => resource(d.label, 0),
    queue: {
      writeBuffer: (buffer: { label: string; destroyed?: boolean }, _offset: number, _data: unknown, _dataOffset: number, size: number) => {
        if (buffer.destroyed) throw new Error(`fake device: write to destroyed buffer ${buffer.label}`);
        counts.writes++;
        counts.bytes += size;
        const l = buffer.label;
        if (l === 'dynamic transforms') counts.transformBytes += size;
        else if (l === 'dynamic records') counts.recordBytes += size;
        else if (l === 'dynamic draw order') counts.orderBytes += size;
      },
    },
  };
  return { device: device as unknown as GPUDevice, counts };
}

/**
 * Meshes with the given submesh counts; geometry i has 3·(i + 1)·4 indices.
 * Submeshes listed in `blend` (geometry indices) use material 1 (blended),
 * the rest material 0 (opaque). Unit bounding spheres at the origin.
 */
export function fakeContent(submeshes: number[], blend: number[] = []): { arena: MeshArena<GPUBuffer>; materials: MaterialSet<GPUBuffer, GPUBindGroup> } {
  const meshes = submeshes.length;
  const geometries = submeshes.reduce((a, b) => a + b, 0);
  const firstGeometry = new Uint32Array(meshes);
  for (let m = 1; m < meshes; m++) firstGeometry[m] = firstGeometry[m - 1] + submeshes[m - 1];
  const material = new Uint32Array(geometries);
  for (const gi of blend) material[gi] = 1;
  const indexCount = new Uint32Array(geometries);
  for (let i = 0; i < geometries; i++) indexCount[i] = 12 * (i + 1);
  const arena = {
    submeshCount: Uint16Array.from(submeshes),
    firstGeometry,
    geometry: { count: geometries, material, layout: new Uint8Array(geometries), indexCount, features: new Uint32Array(geometries), morph: new Uint8Array(geometries), vertexSlot: new Uint16Array(geometries), indexSlot: new Uint16Array(geometries) },
    meshInfo: new Float32Array(meshes * 12).fill(1),
    bounds: new Float32Array(meshes * 4).map((_, i) => (i % 4 === 3 ? 1 : 0)),
    cullRadius: new Float32Array(meshes).fill(1),
    uploaded: new Uint8Array(meshes).fill(1),
    meshLayout: new Uint8Array(meshes),
  } as unknown as MeshArena<GPUBuffer>;
  const materials = {
    alphaOf: new Uint8Array([0, 2]), doubleSidedOf: new Uint8Array(2), featuresOf: new Uint32Array(2), features2Of: new Uint32Array(2), bindGroupOf: new Uint16Array([0, 1]), bindGroups: [{}, {}],
    uvFold: new Uint8Array(2), uv: new Float32Array([1, 1, 0, 0, 1, 1, 0, 0]), uvBakeOf: new Uint16Array(2), names: ['a', 'b'],
  } as unknown as MaterialSet<GPUBuffer, GPUBindGroup>;
  return { arena, materials };
}

/**
 * fakeContent's two materials and three more to override with: 2 is opaque with a texture set of
 * its own (another state key than material 0's), 3 alpha-tests material 0's texture set (mask),
 * 4 is opaque on material 0's texture set (material 0's state key, another material).
 */
export function fakeMaterials(): MaterialSet {
  return {
    alphaOf: new Uint8Array([0, 2, 0, 1, 0]), doubleSidedOf: new Uint8Array(5), featuresOf: new Uint32Array(5), features2Of: new Uint32Array(5),
    bindGroupOf: new Uint16Array([0, 1, 2, 0, 0]), bindGroups: [{}, {}, {}],
    uvFold: new Uint8Array(5), uv: new Float32Array(20).map((_, i) => (i % 4 < 2 ? 1 : 0)), uvBakeOf: new Uint16Array(5), names: ['a', 'b', 'c', 'd', 'e'],
  } as unknown as MaterialSet;
}

/** Frustum planes of a 90° camera at (0, 0, eyeZ) looking at the origin. */
export function frustum(eyeZ = 10): Float32Array {
  const view = mat4.lookAt(mat4.create(), [0, 0, eyeZ], [0, 0, 0], [0, 1, 0]);
  const proj = mat4.perspectiveReverseZ(mat4.create(), Math.PI / 2, 1, 0.1);
  return mat4.frustumPlanes(new Float32Array(24), mat4.mul(mat4.create(), proj, view));
}

// ---- A whole fake WebGPU for createEngine under Node ----

/** What can be destroyed: the objects the census follows. */
export interface FakeResource {
  readonly kind: 'buffer' | 'texture' | 'querySet';
  readonly label: string;
  destroyed: boolean;
}

/** Anything a command can reference: resources, views (→ their texture), bind groups and bundles (→ what they bound). */
interface Refs { readonly kind: string; readonly label?: string; destroyed?: boolean; readonly texture?: Refs; readonly refs?: readonly Refs[] }

export interface FakeWebGpu {
  /** Buffers, textures and query sets created and not yet destroyed. */
  readonly live: Set<FakeResource>;
  /** Objects created so far, by kind (buffer, texture, querySet, bindGroup, bundle, pipeline, shaderModule, sampler, view, …). */
  readonly created: Record<string, number>;
  /** Resources destroyed so far, by kind. */
  readonly destroyed: Record<string, number>;
  /** Queue submissions so far. */
  readonly submits: number;
  /** Every use of a destroyed object or device (each one also threw where it happened). */
  readonly misuse: string[];
  readonly canvas: HTMLCanvasElement;
  /** True while the canvas context is configured with a device. */
  contextConfigured(): boolean;
  /** The format and alpha mode of the last canvas configuration (null before the first; the device is not kept). */
  canvasConfig(): { format: GPUTextureFormat; alphaMode: GPUCanvasAlphaMode | undefined } | null;
  /** Runs the animation-frame callbacks queued so far with timestamp `now`; returns how many ran. */
  stepFrame(now: number): number;
  /** Animation-frame callbacks waiting. */
  pendingFrames(): number;
  /** The device of the last requestDevice, weakly held (the census keeps no device alive). */
  device(): (GPUDevice & { destroyed: boolean; listeners(type: string): number }) | undefined;
  /** Removes the globals it installed. */
  restore(): void;
}

/**
 * Installs navigator.gpu, requestAnimationFrame and cancelAnimationFrame. Nothing is drawn; every
 * object records what it references, so a submit that reaches a destroyed buffer or texture (also
 * through a bind group, a bundle or a view), a write to one, a null where a pass expects an object,
 * or any call on a destroyed device throws and is listed in `misuse`. With `lostDeviceNoOps` a
 * destroyed device behaves as a browser's does instead: its calls go on returning (invalid) objects.
 * With `slowPipelines` a pipeline resolves a macrotask later, so a scene build pauses where it awaits them, and with
 * `slowWork` so does the queue's onSubmittedWorkDone.
 */
export function installFakeWebGpu(options: {
  timestamps?: boolean; width?: number; height?: number; lostDeviceNoOps?: boolean; slowPipelines?: boolean; slowWork?: boolean;
  validationErrorAt?: number;
  /** Further optional features the adapter offers (texture-compression-bc, …). */
  features?: readonly string[];
} = {}): FakeWebGpu {
  const live = new Set<FakeResource>();
  const created: Record<string, number> = {};
  const destroyed: Record<string, number> = {};
  const misuse: string[] = [];
  const bump = (to: Record<string, number>, kind: string): void => { to[kind] = (to[kind] ?? 0) + 1; };
  const misused = (what: string): never => {
    misuse.push(what);
    throw new Error(`fake WebGPU: ${what}`);
  };
  const check = (r: Refs | undefined | null, where: string): void => {
    if (!r) return;
    if (r.destroyed === true) misused(`${where} uses destroyed ${r.kind} '${r.label}'`);
    if (r.texture) check(r.texture, where);
    if (r.refs) for (const x of r.refs) check(x, where);
  };
  const view = (texture: Refs): Refs => { bump(created, 'view'); return { kind: 'view', texture }; };
  let lastDevice: WeakRef<object> | null = null;
  let submitCount = 0;

  const makeDevice = (features: Set<string>) => {
    let dead = false;
    const alive = (call: string): void => { if (dead && !options.lostDeviceNoOps) misused(`${call} on a destroyed device`); };
    // A lost device reports no errors: with lostDeviceNoOps, what it is asked to do after destroy() is not checked.
    const checked = (r: Refs | undefined | null, where: string): void => { if (!(dead && options.lostDeviceNoOps)) check(r, where); };
    const listeners = new Map<string, Set<unknown>>();
    const errorScopes: string[] = [];
    let validationScopes = 0;
    let resolveLost: (info: { reason: string; message: string }) => void = () => {};
    const lost = new Promise<{ reason: string; message: string }>((resolve) => { resolveLost = resolve; });
    const resource = <T extends object>(kind: FakeResource['kind'], label: string, extra: T): FakeResource & T => {
      const r = Object.assign({
        kind, label, destroyed: false,
        destroy(): void {
          if (r.destroyed) return;
          r.destroyed = true;
          live.delete(r);
          bump(destroyed, kind);
        },
      }, extra);
      live.add(r);
      bump(created, kind);
      return r;
    };
    const present = (r: Refs | null | undefined, call: string): Refs => r ?? misused(`${call} with ${String(r)}`);
    const recorder = (refs: Refs[]) => ({
      setPipeline(p: unknown): void { present(p as Refs, 'setPipeline'); },
      setBindGroup(_i: number, group: Refs): void { refs.push(present(group, 'setBindGroup')); },
      setVertexBuffer(_slot: number, buffer: Refs): void { refs.push(present(buffer, 'setVertexBuffer')); },
      setIndexBuffer(buffer: Refs): void { refs.push(present(buffer, 'setIndexBuffer')); },
      draw(): void {},
      drawIndexed(): void {},
      drawIndexedIndirect(args: Refs): void { refs.push(present(args, 'drawIndexedIndirect')); },
      setViewport(): void {},
      setScissorRect(): void {},
      setBlendConstant(): void {},
      setStencilReference(): void {},
      executeBundles(bundles: Refs[]): void { for (const b of bundles) refs.push(present(b, 'executeBundles')); },
      dispatchWorkgroups(): void { bump(created, 'dispatch'); },
      end(): void {},
    });
    const device = {
      label: 'fake', features, limits, lost,
      get destroyed() { return dead; },
      listeners: (type: string): number => listeners.get(type)?.size ?? 0,
      addEventListener(type: string, fn: unknown): void { alive('addEventListener'); (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn); },
      removeEventListener(type: string, fn: unknown): void { listeners.get(type)?.delete(fn); },
      destroy(): void {
        if (dead) return;
        dead = true;
        resolveLost({ reason: 'destroyed', message: '' });
      },
      pushErrorScope(scope: string): void { alive('pushErrorScope'); errorScopes.push(scope); },
      popErrorScope(): Promise<{ message: string } | null> {
        alive('popErrorScope');
        const scope = errorScopes.pop() ?? misused('popErrorScope without a scope');
        const injected = scope === 'validation' && ++validationScopes === options.validationErrorAt;
        return Promise.resolve(injected ? { message: 'injected environment validation error' } : null);
      },
      createShaderModule(d: { label?: string }) {
        alive('createShaderModule');
        bump(created, 'shaderModule');
        return { label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) };
      },
      createBindGroupLayout(d: { label?: string }) { alive('createBindGroupLayout'); bump(created, 'bindGroupLayout'); return { label: d.label }; },
      createPipelineLayout(d: { label?: string }) { alive('createPipelineLayout'); bump(created, 'pipelineLayout'); return { label: d.label }; },
      createRenderPipelineAsync(d: { label?: string }) {
        alive('createRenderPipelineAsync');
        bump(created, 'pipeline');
        const pipeline = { label: d.label };
        return options.slowPipelines ? new Promise((resolve) => setTimeout(() => resolve(pipeline), 0)) : Promise.resolve(pipeline);
      },
      createComputePipelineAsync(d: { label?: string }) {
        alive('createComputePipelineAsync');
        bump(created, 'computePipeline');
        return Promise.resolve({ label: d.label });
      },
      createSampler(d: { label?: string } = {}) { alive('createSampler'); bump(created, 'sampler'); return { kind: 'sampler', label: d.label, descriptor: { ...d } }; },
      createBuffer(d: { label?: string; size: number; usage: number; mappedAtCreation?: boolean }) {
        alive('createBuffer');
        const b = resource('buffer', d.label ?? '', {
          size: d.size, usage: d.usage,
          // The start-up probe's readback (src/gpu/gpu.ts probeDevice) holds the pixel it drew: this GPU draws right.
          getMappedRange(): ArrayBuffer {
            if (b.destroyed) misused(`getMappedRange of destroyed buffer '${b.label}'`);
            return d.label === 'zorza.probe' ? new Uint8Array(PROBE_RGBA8).buffer : new ArrayBuffer(d.size);
          },
          unmap(): void {},
          mapAsync(): Promise<void> {
            if (b.destroyed) misused(`mapAsync of destroyed buffer '${b.label}'`);
            return Promise.resolve().then(() => { if (b.destroyed) throw new Error('AbortError: buffer destroyed while mapping'); });
          },
        });
        return b;
      },
      createTexture(d: { label?: string; size: number[] | { width: number; height?: number; depthOrArrayLayers?: number }; format: string; mipLevelCount?: number; sampleCount?: number; dimension?: string }) {
        alive('createTexture');
        const s = Array.isArray(d.size) ? d.size : [d.size.width, d.size.height ?? 1, d.size.depthOrArrayLayers ?? 1];
        const t = resource('texture', d.label ?? '', {
          format: d.format, width: s[0], height: s[1] ?? 1, depthOrArrayLayers: s[2] ?? 1,
          mipLevelCount: d.mipLevelCount ?? 1, sampleCount: d.sampleCount ?? 1, dimension: d.dimension ?? '2d', usage: (d as { usage?: number }).usage ?? 0,
          createView: (): Refs => view(t),
        });
        return t;
      },
      createQuerySet(d: { label?: string; count: number }) {
        alive('createQuerySet');
        return resource('querySet', d.label ?? '', { count: d.count });
      },
      createBindGroup(d: { label?: string; entries: { resource: Refs | { buffer: Refs } }[] }) {
        alive('createBindGroup');
        const refs: Refs[] = [];
        for (const e of d.entries) {
          const r = e.resource as Refs & { buffer?: Refs };
          refs.push(r.buffer ?? r);
        }
        for (const r of refs) checked(r, `bind group '${d.label ?? ''}'`);
        bump(created, 'bindGroup');
        return { kind: 'bindGroup', label: d.label, refs };
      },
      createRenderBundleEncoder(d: { label?: string }) {
        alive('createRenderBundleEncoder');
        const refs: Refs[] = [];
        return {
          ...recorder(refs),
          finish(f: { label?: string } = {}) { bump(created, 'bundle'); return { kind: 'bundle', label: f.label ?? d.label, refs }; },
        };
      },
      createCommandEncoder() {
        alive('createCommandEncoder');
        const refs: Refs[] = [];
        return {
          beginRenderPass(p: { colorAttachments: ({ view: Refs; resolveTarget?: Refs } | null)[]; depthStencilAttachment?: { view: Refs }; timestampWrites?: { querySet: Refs } }) {
            for (const c of p.colorAttachments) if (c) { refs.push(c.view); if (c.resolveTarget) refs.push(c.resolveTarget); }
            if (p.depthStencilAttachment) refs.push(p.depthStencilAttachment.view);
            if (p.timestampWrites) refs.push(p.timestampWrites.querySet);
            return recorder(refs);
          },
          beginComputePass(p: { timestampWrites?: { querySet: Refs } } = {}) {
            if (p.timestampWrites) refs.push(p.timestampWrites.querySet);
            return recorder(refs);
          },
          clearBuffer(b: Refs): void { refs.push(b); },
          copyBufferToBuffer(a: Refs, _ao: number, b: Refs): void { refs.push(a, b); },
          copyBufferToTexture(a: { buffer: Refs }, b: { texture: Refs }): void { refs.push(a.buffer, b.texture); },
          copyTextureToTexture(a: { texture: Refs }, b: { texture: Refs }): void { refs.push(a.texture, b.texture); },
          copyTextureToBuffer(a: { texture: Refs }, b: { buffer: Refs }): void { refs.push(a.texture, b.buffer); },
          resolveQuerySet(q: Refs, _first: number, _count: number, b: Refs): void { refs.push(q, b); },
          finish() { return { kind: 'commandBuffer', refs }; },
        };
      },
      queue: {
        writeBuffer(b: Refs): void { alive('writeBuffer'); checked(b, 'writeBuffer'); },
        writeTexture(dst: { texture: Refs }): void { alive('writeTexture'); checked(dst.texture, 'writeTexture'); },
        copyExternalImageToTexture(_src: unknown, dst: { texture: Refs }): void { alive('copyExternalImageToTexture'); checked(dst.texture, 'copyExternalImageToTexture'); },
        submit(list: Refs[]): void {
          alive('submit');
          for (const cb of list) checked(cb, 'submit');
          submitCount++;
        },
        onSubmittedWorkDone(): Promise<void> {
          alive('onSubmittedWorkDone');
          return options.slowWork ? new Promise((resolve) => setTimeout(resolve, 0)) : Promise.resolve();
        },
      },
    };
    lastDevice = new WeakRef(device);
    return device;
  };

  const features = [...(options.timestamps === false ? [] : ['timestamp-query', 'rg11b10ufloat-renderable']), ...(options.features ?? [])];
  const limits = { maxBufferSize: 2 ** 30, maxStorageBufferBindingSize: 2 ** 30, maxTextureDimension2D: 16384, maxTextureArrayLayers: 2048, maxUniformBufferBindingSize: 65536 };
  const gpu = {
    requestAdapter: () => Promise.resolve({
      features: new Set(features), limits, info: { vendor: 'fake', architecture: 'fake', isFallbackAdapter: false },
      requestDevice: (d: { requiredFeatures?: string[] } = {}) => Promise.resolve(makeDevice(new Set(d.requiredFeatures ?? []))),
    }),
    getPreferredCanvasFormat: () => 'bgra8unorm',
  };

  let configured: object | null = null, lastConfig: { format: GPUTextureFormat; alphaMode: GPUCanvasAlphaMode | undefined } | null = null;
  const canvasTextures: Refs[] = [0, 1, 2].map((i) => ({ kind: 'canvas texture', label: `canvas ${i}` }));
  for (const t of canvasTextures) (t as Refs & { createView(): Refs }).createView = () => view(t);
  let canvasFrame = 0;
  const context = {
    configure(c: GPUCanvasConfiguration): void { configured = c.device; lastConfig = { format: c.format, alphaMode: c.alphaMode }; },
    unconfigure(): void { configured = null; },
    getCurrentTexture(): Refs {
      if (configured === null) misused('getCurrentTexture on an unconfigured canvas');
      return canvasTextures[canvasFrame++ % 3];
    },
  };
  const canvas = { width: options.width ?? 64, height: options.height ?? 48, getContext: (kind: string) => (kind === 'webgpu' ? context : null) };

  const frames = new Map<number, (now: number) => void>();
  let nextFrame = 0;
  const nav = navigator as unknown as Record<string, unknown>;
  nav.gpu = gpu;
  g.requestAnimationFrame = (fn: (now: number) => void): number => { frames.set(++nextFrame, fn); return nextFrame; };
  g.cancelAnimationFrame = (id: number): void => { frames.delete(id); };

  return {
    live, created, destroyed, misuse,
    get submits() { return submitCount; },
    canvas: canvas as unknown as HTMLCanvasElement,
    contextConfigured: () => configured !== null,
    canvasConfig: () => lastConfig,
    stepFrame(now: number): number {
      const due = [...frames.values()];
      frames.clear();
      for (const fn of due) fn(now);
      return due.length;
    },
    pendingFrames: () => frames.size,
    device: () => lastDevice?.deref() as ReturnType<FakeWebGpu['device']>,
    restore(): void {
      delete nav.gpu;
      delete g.requestAnimationFrame;
      delete g.cancelAnimationFrame;
    },
  };
}
