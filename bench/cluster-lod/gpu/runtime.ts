// Decision C6 on WebGPU: a compute cull and one indirect draw per bucket, with no readback on the frame path.
//
// Per view and frame:
// 1. cullInstances, one thread per instance: frustum test of the instance's sphere; an instance whose root
//    groups all accept appends its root clusters and stops; any other becomes a survivor and raises the y of
//    the two indirect dispatches below.
// 2. cullGroups, indirect (groups / 64, survivors): one C4 projection per survivor and group.
// 3. cullClusters, indirect (clusters / 64, survivors): the per-cluster rule from two group bits, an optional
//    frustum test of the cluster's sphere, and a workgroup-aggregated append of {instance, cluster} into the
//    instance's bucket. The bucket's append counter is the instanceCount word of its drawIndirect arguments.
// 4. clampDraws: copies each raw count for the delayed read and clamps the instance count to the capacity.
// Then each bucket is one drawIndirect of 384 vertices per visible pair (clusterVertex in draw.wgsl.ts).
//
// Buckets are material × {static, moving}; bucket b holds `capacity` pairs. A raw count above the capacity
// is an overflow: the excess pairs are not drawn this frame. The stats copy is mapped a few frames later
// without the frame waiting for it, and a larger capacity takes effect at the next cull.
//
// Storage buffers per stage: the cull's largest entry point binds 7 (pool, instances, args, survivors, draws,
// visible, stats; or pool, instances, survivors, accepted, draws, visible, stats), the vertex stage 3 (pool,
// instances, visible). Default limits throughout; the indirect argument buffers are never bound as storage
// in the dispatch or draw that reads them.
import { CLUSTER_VERTICES, clusterDrawSource, cullSource, FRAME_BYTES, STATS_HEAD } from './draw.wgsl.ts';
import type { PoolView } from './pool.ts';

export interface ClusterRuntimeOptions {
  readonly pool: PoolView;
  /** LodInstance records (draw.wgsl.ts): 64 bytes each, bucket in bitcast(c1.w). */
  readonly instances: GPUBuffer;
  readonly instanceCount: number;
  /** The Frame uniform. The caller writes it before cull(); cull() then writes flags.y and flags.z itself. */
  readonly frame: GPUBuffer;
  readonly buckets: number;
  /** Initial pairs per bucket, a multiple of 32 so each bucket's range binds at a 256-byte offset. */
  readonly capacity: number;
  /** Off for the overflow check's broken variant: overflow is then never repaired. */
  readonly grow?: boolean;
  readonly fault?: string | null;
}

export interface ClusterRuntimeCounts {
  /** Frame number the counts belong to. */
  frame: number;
  culled: number;
  coarse: number;
  tested: number;
  /** Raw appended pairs and triangles per bucket. */
  readonly pairs: number[];
  readonly triangles: number[];
}

const RING = 3;

export interface ClusterRuntime {
  capacity: number;
  readonly buckets: number;
  /** Counts of the most recent frame whose delayed read completed. */
  readonly counts: ClusterRuntimeCounts;
  /** Every completed read, when the caller wants a history (set to an array). */
  history: ClusterRuntimeCounts[] | null;
  overflows: number;
  grownTo: number[];
  /** Records the cull of one view. `timestampWrites` times the compute pass. */
  cull(encoder: GPUCommandEncoder, frameNumber: number, timestampWrites?: GPUComputePassTimestampWrites): void;
  /** Call after submitting the encoder given to cull(): starts the delayed read without waiting for it. */
  submitted(): void;
  /** One drawIndirect per bucket. */
  draw(pass: GPURenderPassEncoder, format: GPUTextureFormat, samples: number): void;
  readonly drawBuffer: GPUBuffer;
  readonly visibleBuffer: () => GPUBuffer;
  readonly poolBuffer: GPUBuffer;
  destroy(): void;
}

export function createClusterRuntime(device: GPUDevice, options: ClusterRuntimeOptions): ClusterRuntime {
  const { pool, instances, instanceCount, frame, buckets } = options;
  if (options.capacity % 32 !== 0 || options.capacity <= 0) throw new RangeError('Cluster runtime: capacity must be a positive multiple of 32');
  if (buckets < 1 || buckets > 64) throw new RangeError('Cluster runtime: 1 to 64 buckets');
  const G = pool.groupCount, C = pool.clusterCount;
  const fault = options.fault ?? null;
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const poolBuffer = device.createBuffer({ label: 'cluster pool', size: pool.words.byteLength, usage: storage });
  device.queue.writeBuffer(poolBuffer, 0, pool.words);
  const args = device.createBuffer({ label: 'cull dispatch args', size: 32, usage: storage | GPUBufferUsage.INDIRECT });
  const survivors = device.createBuffer({ label: 'cull survivors', size: 4 * Math.max(1, instanceCount), usage: storage });
  const accepted = device.createBuffer({ label: 'cull accepted groups', size: 4 * Math.max(1, instanceCount * G), usage: storage });
  const drawBuffer = device.createBuffer({ label: 'bucket draw args', size: 16 * buckets, usage: storage | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC });
  const statsBytes = 4 * (STATS_HEAD + 4 * buckets);
  const stats = device.createBuffer({ label: 'cull stats', size: statsBytes, usage: storage | GPUBufferUsage.COPY_SRC });
  const ring = Array.from({ length: RING }, (_, i) => device.createBuffer({ label: `cull stats read ${i}`, size: statsBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }));
  const ringFrame = new Float64Array(RING), busy = new Uint8Array(RING);
  let pendingSlot = -1, nextCapacity = options.capacity;

  // Per-frame resets, written through the queue before the cull runs.
  const argsReset = Uint32Array.of(Math.ceil(G / 64), 0, 1, 0, Math.ceil(C / 64), 0, 1, 0);
  const drawReset = new Uint32Array(4 * buckets);
  for (let b = 0; b < buckets; b++) drawReset[4 * b] = CLUSTER_VERTICES;
  const statsReset = new Uint32Array(statsBytes / 4);

  const cullModule = device.createShaderModule({ label: 'cluster cull', code: cullSource(fault) });
  const pipeline = (entryPoint: string) => device.createComputePipeline({ label: entryPoint, layout: 'auto', compute: { module: cullModule, entryPoint } });
  const instancePipeline = pipeline('cullInstances'), groupPipeline = pipeline('cullGroups');
  const clusterPipeline = pipeline('cullClusters'), clampPipeline = pipeline('clampDraws');
  const drawModule = device.createShaderModule({ label: 'cluster draw', code: clusterDrawSource(fault) });
  const drawPipelines = new Map<string, GPURenderPipeline>();

  let visible: GPUBuffer, instanceGroup: GPUBindGroup, groupGroup: GPUBindGroup, clusterGroup: GPUBindGroup, clampGroup: GPUBindGroup;
  let drawGroups: GPUBindGroup[] = [], drawKey = '';
  const bind = (p: GPUComputePipeline | GPURenderPipeline, entries: [number, GPUBuffer, number?, number?][]) => device.createBindGroup({
    layout: p.getBindGroupLayout(0),
    entries: entries.map(([binding, buffer, offset, size]) => ({ binding, resource: { buffer, offset: offset ?? 0, size } })),
  });
  const runtime: ClusterRuntime = {
    capacity: 0, buckets, overflows: 0, grownTo: [], history: null,
    counts: { frame: -1, culled: 0, coarse: 0, tested: 0, pairs: new Array(buckets).fill(0), triangles: new Array(buckets).fill(0) },
    cull, submitted, draw, drawBuffer, poolBuffer, visibleBuffer: () => visible, destroy,
  };

  function allocate(capacity: number): void {
    visible?.destroy();
    runtime.capacity = capacity;
    visible = device.createBuffer({ label: 'visible pairs', size: 8 * capacity * buckets, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    instanceGroup = bind(instancePipeline, [[0, frame], [1, poolBuffer], [2, instances], [3, args], [4, survivors], [6, drawBuffer], [7, visible], [8, stats]]);
    groupGroup = bind(groupPipeline, [[0, frame], [1, poolBuffer], [2, instances], [4, survivors], [5, accepted]]);
    clusterGroup = bind(clusterPipeline, [[0, frame], [1, poolBuffer], [2, instances], [4, survivors], [5, accepted], [6, drawBuffer], [7, visible], [8, stats]]);
    clampGroup = bind(clampPipeline, [[0, frame], [6, drawBuffer], [8, stats]]);
    drawKey = '';
  }
  allocate(options.capacity);

  function cull(encoder: GPUCommandEncoder, frameNumber: number, timestampWrites?: GPUComputePassTimestampWrites): void {
    if (nextCapacity > runtime.capacity) allocate(nextCapacity);
    // flags.y and flags.z: the capacity this frame's buffers have, which only the runtime knows after growing.
    device.queue.writeBuffer(frame, FRAME_BYTES - 12, Uint32Array.of(runtime.capacity, buckets));
    device.queue.writeBuffer(args, 0, argsReset);
    device.queue.writeBuffer(drawBuffer, 0, drawReset);
    device.queue.writeBuffer(stats, 0, statsReset);
    const pass = encoder.beginComputePass(timestampWrites ? { timestampWrites } : {});
    pass.setPipeline(instancePipeline);
    pass.setBindGroup(0, instanceGroup);
    pass.dispatchWorkgroups(Math.ceil(instanceCount / 64));
    pass.setPipeline(groupPipeline);
    pass.setBindGroup(0, groupGroup);
    pass.dispatchWorkgroupsIndirect(args, 0);
    pass.setPipeline(clusterPipeline);
    pass.setBindGroup(0, clusterGroup);
    pass.dispatchWorkgroupsIndirect(args, 16);
    pass.setPipeline(clampPipeline);
    pass.setBindGroup(0, clampGroup);
    pass.dispatchWorkgroups(1);
    pass.end();
    pendingSlot = -1;
    for (let s = 0; s < RING; s++) {
      if (busy[s]) continue;
      encoder.copyBufferToBuffer(stats, 0, ring[s], 0, statsBytes);
      busy[s] = 1;
      ringFrame[s] = frameNumber;
      pendingSlot = s;
      break;
    }
  }

  function submitted(): void {
    if (pendingSlot < 0) return;
    const s = pendingSlot, buffer = ring[s];
    pendingSlot = -1;
    // Not awaited: the frame goes on, and the counts arrive a few frames later.
    buffer.mapAsync(GPUMapMode.READ).then(() => {
      const words = new Uint32Array(buffer.getMappedRange());
      const counts: ClusterRuntimeCounts = { frame: ringFrame[s], culled: words[0], coarse: words[1], tested: words[2], pairs: [], triangles: [] };
      let largest = 0;
      for (let b = 0; b < buckets; b++) {
        counts.pairs.push(words[STATS_HEAD + 4 * b]);
        counts.triangles.push(words[STATS_HEAD + 4 * b + 1]);
        largest = Math.max(largest, words[STATS_HEAD + 4 * b]);
      }
      buffer.unmap();
      busy[s] = 0;
      if (counts.frame > runtime.counts.frame) Object.assign(runtime.counts, counts);
      runtime.history?.push(counts);
      if (largest > runtime.capacity) {
        runtime.overflows++;
        if (options.grow !== false && largest > nextCapacity) {
          // A quarter of headroom, rounded to the bind offset's 32 pairs.
          nextCapacity = Math.ceil(largest * 1.25 / 32) * 32;
          runtime.grownTo.push(nextCapacity);
        }
      }
    }, () => { busy[s] = 0; });
  }

  function draw(pass: GPURenderPassEncoder, format: GPUTextureFormat, samples: number): void {
    const key = `${format}/${samples}`;
    let p = drawPipelines.get(key);
    if (!p) {
      p = device.createRenderPipeline({
        label: `cluster draw ${key}`, layout: 'auto',
        vertex: { module: drawModule, entryPoint: 'clusterVertex' },
        fragment: { module: drawModule, entryPoint: 'fragment', targets: [{ format }] },
        primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
        multisample: { count: samples },
      });
      drawPipelines.set(key, p);
    }
    if (drawKey !== key) {
      drawGroups = Array.from({ length: buckets }, (_, b) => bind(p, [[0, frame], [1, poolBuffer], [2, instances], [3, visible, 8 * runtime.capacity * b, 8 * runtime.capacity]]));
      drawKey = key;
    }
    pass.setPipeline(p);
    for (let b = 0; b < buckets; b++) {
      pass.setBindGroup(0, drawGroups[b]);
      pass.drawIndirect(drawBuffer, 16 * b);
    }
  }

  function destroy(): void {
    for (const b of [poolBuffer, args, survivors, accepted, drawBuffer, stats, visible, ...ring]) b.destroy();
  }

  return runtime;
}
