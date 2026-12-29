/**
 * The GPU side of a TraceScene: buffers, the upload of what changed, and the batch pipeline. Bottom trees and triangle
 * records go up once; an update writes the instance records and top-tree nodes that differ from what the GPU holds.
 */
import { rayQueryWgsl, RAY_BATCH_WGSL } from '../../../shaders/ray-query.wgsl.ts';
import { fail } from '../../core/assert.ts';
import { createBuffer } from '../../gpu/resources-webgpu.ts';
import { createMemory, release, releaseScope, type GpuMemory } from '../../gpu/resources.ts';
import { checkShader } from '../../gpu/pipeline-compile.ts';
import { NODE_WORDS } from '../trace/layout.ts';
import { writeInstanceRecords, type TraceScene } from '../trace/scene.ts';
import {
  RayBatchStruct, RayInstanceStruct, RaySceneStruct, RAY_BATCH_ANY, RAY_BATCH_ORIGIN_FRONT, RAY_HIT_WORDS,
  RAY_WORDS, RAY_WORKGROUP,
} from './records.ts';

export interface GpuRaysOptions {
  /** Count node visits, triangle tests and the deepest stack of every ray (GpuRayHits.stats). For checks. */
  readonly stats?: boolean;
}

export interface GpuRayTraceOptions {
  /** Shadow rays: whether anything lies in (minimum, maximum). The hit names a blocker and has no distance. */
  readonly any?: boolean;
  /** Closest hit only: a front face through the ray origin is a hit at distance 0 when the minimum is 0. */
  readonly originFront?: boolean;
}

/** The results of one batch: `RAY_HIT_WORDS` words per ray, in the order of RayHit. */
export interface GpuRayHits {
  readonly count: number;
  /** distance, u and v are at words 0 to 2 of a record. */
  readonly floats: Float32Array;
  /** The same bytes: instance (−1 for a miss, read through `| 0`), record, triangle, front, flags at words 3 to 7. */
  readonly words: Uint32Array;
  /** Visits, triangle tests, deepest stack and 0 per ray, with GpuRaysOptions.stats; null otherwise. */
  readonly stats: Uint32Array | null;
}

export interface GpuRays {
  /** Bindings of the scene group: uniform, nodes, triangles, instances. */
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly bindGroup: GPUBindGroup;
  /** The WGSL of the queries with the scene at `group`, for a shader of the caller's own. */
  wgsl(group: number): string;
  /**
   * Uploads the instances that moved since the last call, and the top-tree nodes their move changed. Returns the bytes
   * written: 0 when nothing moved. Call it before encoding queries.
   */
  update(): number;
  /**
   * Records the batch pass into `encoder`: the first `count` rays of `rays` (32 B each, maximum finite) into `hits`
   * (32 B each). Both buffers are the caller's, with STORAGE usage. An encoder can take any number of batches.
   */
  encode(encoder: GPUCommandEncoder, rays: GPUBuffer, hits: GPUBuffer, count: number, options?: GpuRayTraceOptions): void;
  /**
   * Updates, traces `rays` (8 floats each: origin, minimum, direction, maximum; an infinite maximum is allowed) and
   * reads the results back. One call at a time.
   */
  trace(rays: Float32Array, options?: GpuRayTraceOptions): Promise<GpuRayHits>;
  /** Releases every buffer. Later calls throw. */
  destroy(): void;
}

/** The largest finite f32. */
const MAX_FLOAT = (2 - 2 ** -23) * 2 ** 127;

export async function createRayHost(device: GPUDevice, scene: TraceScene, options: GpuRaysOptions): Promise<GpuRays> {
  const limit = device.limits.maxStorageBufferBindingSize;
  const instanceBytes = scene.instanceCount * RayInstanceStruct.size;
  for (const [name, bytes] of [['nodes', scene.nodes.byteLength], ['triangles', scene.triangles.byteLength], ['instances', instanceBytes]] as const) {
    if (bytes > limit) fail(`createGpuRays: the scene's ${name} take ${bytes} bytes, above the device's storage binding limit of ${limit}`);
  }
  const stats = options.stats === true;

  const storage = GPUShaderStage.COMPUTE;
  const sceneLayout = device.createBindGroupLayout({
    label: 'rays.scene',
    entries: [
      { binding: 0, visibility: storage, buffer: { type: 'uniform' } },
      { binding: 1, visibility: storage, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: storage, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: storage, buffer: { type: 'read-only-storage' } },
    ],
  });
  const batchLayout = device.createBindGroupLayout({
    label: 'rays.batch',
    entries: [
      { binding: 0, visibility: storage, buffer: { type: 'uniform' } },
      { binding: 1, visibility: storage, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: storage, buffer: { type: 'storage' } },
      { binding: 3, visibility: storage, buffer: { type: 'storage' } },
    ],
  });
  const module = device.createShaderModule({ label: 'rays.batch', code: RAY_BATCH_WGSL });
  await checkShader(module, 'rays.batch', RAY_BATCH_WGSL);
  const pipeline = await device.createComputePipelineAsync({
    label: 'rays.batch',
    layout: device.createPipelineLayout({ bindGroupLayouts: [sceneLayout, batchLayout] }),
    compute: { module, entryPoint: 'trace', constants: { RAY_STATS: stats ? 1 : 0 } },
  });
  return new RayHost(device, scene, stats, sceneLayout, batchLayout, pipeline);
}

class RayHost implements GpuRays {
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly bindGroup: GPUBindGroup;
  readonly #device: GPUDevice;
  readonly #scene: TraceScene;
  readonly #stats: boolean;
  readonly #batchLayout: GPUBindGroupLayout;
  readonly #pipeline: GPUComputePipeline;
  readonly #memory: GpuMemory = createMemory();
  readonly #nodes: GPUBuffer;
  readonly #instances: GPUBuffer;
  /** One uniform per mode, written once: queue writes would reach every batch of an encoder alike. */
  readonly #modes: readonly GPUBuffer[];
  /** Instance records and top-tree node words as the GPU holds them, and scratch for the new records. */
  readonly #sent: Uint32Array;
  readonly #next: Uint32Array;
  readonly #nextFloats: Float32Array;
  readonly #sentTop: Uint32Array;
  #revision = -1;
  #destroyed = false;
  #busy = false;
  // trace()'s buffers, grown to the largest batch.
  #capacity = 0;
  #rayBuffer: GPUBuffer | null = null;
  #hitBuffer: GPUBuffer | null = null;
  #statBuffer: GPUBuffer | null = null;
  #readBuffer: GPUBuffer | null = null;
  #readStats: GPUBuffer | null = null;
  readonly #noStats: GPUBuffer;

  constructor(device: GPUDevice, scene: TraceScene, stats: boolean, sceneLayout: GPUBindGroupLayout,
    batchLayout: GPUBindGroupLayout, pipeline: GPUComputePipeline) {
    this.#device = device;
    this.#scene = scene;
    this.#stats = stats;
    this.#batchLayout = batchLayout;
    this.#pipeline = pipeline;
    this.bindGroupLayout = sceneLayout;
    const mem = this.#memory, storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const uniform = createBuffer(device, mem, 'rays.scene', RaySceneStruct.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.#nodes = createBuffer(device, mem, 'rays.nodes', scene.nodes.byteLength, storage);
    const triangles = createBuffer(device, mem, 'rays.triangles', scene.triangles.byteLength, storage);
    this.#instances = createBuffer(device, mem, 'rays.instances', Math.max(1, scene.instanceCount) * RayInstanceStruct.size, storage);
    this.#modes = [0, 1, 2, 3].map(mode => {
      const buffer = createBuffer(device, mem, 'rays.batch', RayBatchStruct.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(buffer, 0, new Uint32Array([mode, 0, 0, 0]));
      return buffer;
    });
    this.#noStats = createBuffer(device, mem, 'rays.no-stats', 16, GPUBufferUsage.STORAGE);
    device.queue.writeBuffer(uniform, 0, new Uint32Array([scene.topRoot, scene.instanceCount, 0, 0]));
    // Bottom trees and triangles never change. The top tree behind them goes up with the first update.
    if (scene.topRoot > 0) device.queue.writeBuffer(this.#nodes, 0, scene.nodes.buffer as ArrayBuffer, 0, scene.topRoot * NODE_WORDS * 4);
    if (scene.triangles.byteLength > 0) device.queue.writeBuffer(triangles, 0, scene.triangles.buffer as ArrayBuffer);
    this.#sent = new Uint32Array(scene.instanceCount * RayInstanceStruct.size / 4);
    this.#next = new Uint32Array(this.#sent.length);
    this.#nextFloats = new Float32Array(this.#next.buffer);
    this.#sentTop = new Uint32Array(scene.nodes.length - scene.topRoot * NODE_WORDS);
    this.bindGroup = device.createBindGroup({
      label: 'rays.scene', layout: sceneLayout,
      entries: [uniform, this.#nodes, triangles, this.#instances].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    this.update();
  }

  wgsl(group: number): string {
    return rayQueryWgsl(group);
  }

  update(): number {
    this.#check();
    const scene = this.#scene;
    if (scene.dirty) scene.commit();
    if (scene.revision === this.#revision) return 0;
    const first = this.#revision < 0;
    this.#revision = scene.revision;
    writeInstanceRecords(scene, this.#nextFloats, this.#next);
    let bytes = this.#upload(this.#instances, 0, this.#next, this.#sent, RayInstanceStruct.size / 4, first);
    const base = scene.topRoot * NODE_WORDS;
    bytes += this.#upload(this.#nodes, base, scene.nodeWords, this.#sentTop, NODE_WORDS, first);
    return bytes;
  }

  /**
   * Writes each run of `stride`-word records of `source` from word `base` that differs from `sent`, to the same word
   * of `target`, and records it in `sent`.
   */
  #upload(target: GPUBuffer, base: number, source: Uint32Array, sent: Uint32Array, stride: number, all: boolean): number {
    const queue = this.#device.queue, count = sent.length / stride;
    let start = -1, bytes = 0;
    for (let r = 0; r <= count; r++) {
      let changed = false;
      if (r < count) {
        for (let w = r * stride, end = w + stride; w < end; w++) {
          if (all || source[base + w] !== sent[w]) { changed = true; break; }
        }
      }
      if (changed) {
        for (let w = r * stride, end = w + stride; w < end; w++) sent[w] = source[base + w];
        if (start < 0) start = r;
      } else if (start >= 0) {
        const from = start * stride, size = (r - start) * stride;
        // Offsets into a typed array source are in elements, the destination's in bytes.
        queue.writeBuffer(target, (base + from) * 4, source.buffer as ArrayBuffer, source.byteOffset + (base + from) * 4, size * 4);
        bytes += size * 4;
        start = -1;
      }
    }
    return bytes;
  }

  encode(encoder: GPUCommandEncoder, rays: GPUBuffer, hits: GPUBuffer, count: number, options: GpuRayTraceOptions = {}): void {
    this.#check();
    if (this.#stats) fail('GpuRays.encode: a host that counts statistics traces through trace() only');
    this.#encode(encoder, rays, hits, this.#noStats, count, options);
  }

  #encode(encoder: GPUCommandEncoder, rays: GPUBuffer, hits: GPUBuffer, stats: GPUBuffer, count: number, options: GpuRayTraceOptions): void {
    if (!Number.isInteger(count) || count < 0) fail('GpuRays: the ray count must be a whole number');
    const perPass = this.#device.limits.maxComputeWorkgroupsPerDimension * RAY_WORKGROUP;
    if (count > perPass) fail(`GpuRays: one batch holds at most ${perPass} rays`);
    const mode = (options.any === true ? RAY_BATCH_ANY : 0) | (options.originFront === true ? RAY_BATCH_ORIGIN_FRONT : 0);
    if (count === 0) return;
    const group = this.#device.createBindGroup({
      label: 'rays.batch', layout: this.#batchLayout,
      entries: [
        { binding: 0, resource: { buffer: this.#modes[mode] } },
        { binding: 1, resource: { buffer: rays, size: count * RAY_WORDS * 4 } },
        { binding: 2, resource: { buffer: hits, size: count * RAY_HIT_WORDS * 4 } },
        { binding: 3, resource: { buffer: stats } },
      ],
    });
    const pass = encoder.beginComputePass({ label: 'rays.batch' });
    pass.setPipeline(this.#pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.setBindGroup(1, group);
    pass.dispatchWorkgroups(Math.ceil(count / RAY_WORKGROUP));
    pass.end();
  }

  async trace(rays: Float32Array, options: GpuRayTraceOptions = {}): Promise<GpuRayHits> {
    this.#check();
    if (rays.length % RAY_WORDS !== 0) fail(`GpuRays.trace needs ${RAY_WORDS} floats per ray`);
    if (this.#busy) fail('GpuRays.trace: the previous call has not finished');
    const count = rays.length / RAY_WORDS;
    const empty = new ArrayBuffer(0);
    if (count === 0) return { count, floats: new Float32Array(empty), words: new Uint32Array(empty), stats: this.#stats ? new Uint32Array(empty) : null };
    this.update();
    this.#grow(count);
    const data = new Float32Array(rays);
    for (let i = 7; i < data.length; i += RAY_WORDS) if (data[i] > MAX_FLOAT) data[i] = MAX_FLOAT;
    const device = this.#device, hitBytes = count * RAY_HIT_WORDS * 4, statBytes = count * 16;
    device.queue.writeBuffer(this.#rayBuffer!, 0, data);
    const encoder = device.createCommandEncoder({ label: 'rays.trace' });
    this.#encode(encoder, this.#rayBuffer!, this.#hitBuffer!, this.#statBuffer ?? this.#noStats, count, options);
    encoder.copyBufferToBuffer(this.#hitBuffer!, 0, this.#readBuffer!, 0, hitBytes);
    if (this.#stats) encoder.copyBufferToBuffer(this.#statBuffer!, 0, this.#readStats!, 0, statBytes);
    device.queue.submit([encoder.finish()]);
    this.#busy = true;
    try {
      const results = await this.#read(this.#readBuffer!, hitBytes);
      const stats = this.#stats ? new Uint32Array(await this.#read(this.#readStats!, statBytes)) : null;
      return { count, floats: new Float32Array(results), words: new Uint32Array(results), stats };
    } finally {
      this.#busy = false;
    }
  }

  async #read(buffer: GPUBuffer, bytes: number): Promise<ArrayBuffer> {
    await buffer.mapAsync(GPUMapMode.READ, 0, bytes);
    const copy = buffer.getMappedRange(0, bytes).slice(0);
    buffer.unmap();
    return copy;
  }

  #grow(count: number): void {
    if (count <= this.#capacity) return;
    const device = this.#device, mem = this.#memory;
    const hitBytes = count * RAY_HIT_WORDS * 4;
    const limit = device.limits.maxStorageBufferBindingSize;
    if (hitBytes > limit) fail(`GpuRays.trace: ${count} rays take ${hitBytes} bytes, above the storage binding limit of ${limit}`);
    for (const old of [this.#rayBuffer, this.#hitBuffer, this.#statBuffer, this.#readBuffer, this.#readStats]) release(mem, old);
    this.#rayBuffer = createBuffer(device, mem, 'rays.rays', count * RAY_WORDS * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    this.#hitBuffer = createBuffer(device, mem, 'rays.hits', hitBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    this.#readBuffer = createBuffer(device, mem, 'rays.read', hitBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    if (this.#stats) {
      this.#statBuffer = createBuffer(device, mem, 'rays.stats', count * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      this.#readStats = createBuffer(device, mem, 'rays.read-stats', count * 16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    }
    this.#capacity = count;
  }

  readonly destroy = (): void => {
    if (this.#destroyed) return;
    this.#destroyed = true;
    releaseScope(this.#memory);
  };

  #check(): void {
    if (this.#destroyed) fail('GpuRays was destroyed');
  }
}
