// The experiment's own WebGPU renderer, three ways over one set of buffers and one shading function:
//   'lod'         the engine's CPU cut (cpu-cut.ts), one indexed draw per range, shaded where rasterised;
//   'forward'     the cut in compute, one indirect draw of the visible clusters, shaded where rasterised;
//   'visibility'  the cut in compute, the clusters into an id buffer, shaded once per pixel by a resolve; one box
//                 outside the cluster path shows the hybrid: it writes id 0 into the buffer and is shaded forward.
// Each draws colour and motion vectors into textures of its own, which a check reads back.

import { createCpuCut, type CpuDraw } from './cpu-cut.ts';
import { CLUSTER_WORDS, errorFactor, VERTEX_FLOATS, type MeshletInstance, type MeshletMesh } from './meshlets.ts';
import { ARGS, BOX, FORWARD_INDEXED, FORWARD_MESHLETS, LEVELS, RESOLVE, SELECT, VISIBILITY } from './shaders.ts';
import type { ClusterMesh } from '../../src/cluster-lod/index.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';

export type Mode = 'lod' | 'forward' | 'visibility';

export interface DrawOptions {
  readonly mode: Mode;
  /** Frustum culling: 1 of instances, 2 of clusters (the compute paths only). */
  readonly cull: number;
  /** Count the levels first and raise the pixel error until the cut fits the capacity. */
  readonly guard?: boolean;
  /** Colour clusters instead of texturing them. */
  readonly debug?: boolean;
  /** The forward box: centre and half size. */
  readonly box?: readonly [number, number, number, number, number, number];
}

export interface Counters {
  readonly opaque: number;
  readonly masked: number;
  readonly dropped: number;
  /** The multiplier exponent the guard chose. */
  readonly level: number;
  readonly counts: readonly number[];
}

export interface Timings {
  /** GPU milliseconds; 0 without timestamp queries. */
  readonly select: number;
  readonly raster: number;
  readonly shade: number;
}

const FRAME_BYTES = 272, BATCH_BYTES = 256, INSTANCE_FLOATS = 16;
const BACKGROUND = { r: 0.02, g: 0.025, b: 0.035, a: 1 };

export async function createMeshletRenderer(device: GPUDevice, content: {
  readonly sources: readonly ClusterMesh[];
  readonly meshes: readonly MeshletMesh[];
  /** Grouped by mesh. */
  readonly instances: readonly MeshletInstance[];
  readonly width: number;
  readonly height: number;
  /** Entries of the visible list. */
  readonly capacity: number;
  readonly pixelError: number;
}) {
  const { meshes, instances, width, height, capacity, pixelError } = content;
  const made: { destroy(): void }[] = [];
  const buffer = (data: ArrayBufferView | number, usage: number): GPUBuffer => {
    const size = typeof data === 'number' ? data : data.byteLength;
    const out = device.createBuffer({ size: Math.ceil(size / 4) * 4, usage: usage | GPUBufferUsage.COPY_DST });
    if (typeof data !== 'number') device.queue.writeBuffer(out, 0, data as BufferSource & ArrayBufferView<ArrayBuffer>);
    made.push(out);
    return out;
  };
  const texture = (format: GPUTextureFormat, usage: number, w = width, h = height, mips = 1): GPUTexture => {
    const out = device.createTexture({ size: [w, h], format, usage, mipLevelCount: mips });
    made.push(out);
    return out;
  };

  // One vertex, index and cluster buffer for every mesh, each mesh's numbers moved to its place.
  const vertexBase: number[] = [], indexBase: number[] = [], clusterBase: number[] = [];
  let vertexCount = 0, indexCount = 0, clusterCount = 0;
  for (const m of meshes) {
    vertexBase.push(vertexCount); indexBase.push(indexCount); clusterBase.push(clusterCount);
    vertexCount += m.vertices.length / VERTEX_FLOATS; indexCount += m.indices.length; clusterCount += m.clusterCount;
  }
  const vertexData = new Float32Array(vertexCount * VERTEX_FLOATS), indexData = new Uint32Array(indexCount);
  const clusterData = new Uint32Array(clusterCount * CLUSTER_WORDS);
  meshes.forEach((m, i) => {
    vertexData.set(m.vertices, vertexBase[i] * VERTEX_FLOATS);
    for (let k = 0; k < m.indices.length; k++) indexData[indexBase[i] + k] = m.indices[k] + vertexBase[i];
    clusterData.set(new Uint32Array(m.clusters), clusterBase[i] * CLUSTER_WORDS);
    for (let k = 0; k < m.clusterCount; k++) clusterData[(clusterBase[i] + k) * CLUSTER_WORDS + 14] += indexBase[i];
  });

  const STORAGE = GPUBufferUsage.STORAGE;
  const frame = buffer(FRAME_BYTES, GPUBufferUsage.UNIFORM);
  const instanceData = new Float32Array(instances.length * INSTANCE_FLOATS);
  const instanceBuffer = buffer(instanceData.byteLength, STORAGE);
  const clusters = buffer(clusterData, STORAGE), vertices = buffer(vertexData, STORAGE);
  const indices = buffer(indexData, STORAGE | GPUBufferUsage.INDEX);
  const visible = buffer(capacity * 8, STORAGE | GPUBufferUsage.COPY_SRC);
  const counters = buffer((4 + LEVELS) * 4, STORAGE | GPUBufferUsage.COPY_SRC);
  const draws = buffer(32, STORAGE | GPUBufferUsage.INDIRECT);
  const boxBuffer = buffer(32, GPUBufferUsage.UNIFORM);

  // One batch per mesh: its run of instances and its clusters.
  const batches: { first: number; count: number; groups: number }[] = [];
  const batchData = new ArrayBuffer(BATCH_BYTES * meshes.length);
  meshes.forEach((m, i) => {
    const first = instances.findIndex((x) => x.mesh === i), count = instances.filter((x) => x.mesh === i).length;
    if (instances.slice(Math.max(first, 0), first + count).some((x) => x.mesh !== i)) throw new Error('meshlets: instances must be grouped by mesh');
    batches.push({ first: Math.max(first, 0), count, groups: Math.ceil(count * m.clusterCount / 64) });
    new Uint32Array(batchData, i * BATCH_BYTES, 5).set([Math.max(first, 0), count, clusterBase[i], m.clusterCount, m.masked ? 1 : 0]);
    new Float32Array(batchData, i * BATCH_BYTES + 20, 4).set([m.bounds[3], m.bounds[0], m.bounds[1], m.bounds[2]]);
  });
  const batchBuffer = buffer(new Uint8Array(batchData), GPUBufferUsage.UNIFORM);

  // A checked cloth whose holes only the masked mesh cuts out, with its mip chain.
  const SIZE = 256, levels = 9;
  const albedo = texture('rgba8unorm', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, SIZE, SIZE, levels);
  let texels = new Uint8Array(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const check = ((x >> 4) + (y >> 4)) & 1, hole = Math.hypot((x % 32) - 16, (y % 32) - 16) < 9;
      texels.set([check ? 225 : 120, check ? 215 : 135, check ? 200 : 160, hole ? 0 : 255], (y * SIZE + x) * 4);
    }
  }
  for (let level = 0, w = SIZE; level < levels; level++, w >>= 1) {
    device.queue.writeTexture({ texture: albedo, mipLevel: level }, texels, { bytesPerRow: w * 4 }, [w, w]);
    if (w === 1) break;
    const next = new Uint8Array(w * w);
    for (let y = 0; y < w / 2; y++) {
      for (let x = 0; x < w / 2; x++) {
        for (let c = 0; c < 4; c++) {
          const at = (xx: number, yy: number): number => texels[(yy * w + xx) * 4 + c];
          next[(y * w / 2 + x) * 4 + c] = (at(2 * x, 2 * y) + at(2 * x + 1, 2 * y) + at(2 * x, 2 * y + 1) + at(2 * x + 1, 2 * y + 1) + 2) >> 2;
        }
      }
    }
    texels = next;
  }
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });

  const colour = texture('rgba8unorm', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC);
  const motion = texture('rg16float', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC);
  const depth = texture('depth32float', GPUTextureUsage.RENDER_ATTACHMENT);
  const ids = texture('r32uint', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);

  // Explicit layouts, so that one bind group serves every pipeline of a kind.
  const V = GPUShaderStage.VERTEX, F = GPUShaderStage.FRAGMENT, C = GPUShaderStage.COMPUTE;
  const entry = (binding: number, visibility: number, type: GPUBufferBindingType, hasDynamicOffset = false): GPUBindGroupLayoutEntry =>
    ({ binding, visibility, buffer: { type, hasDynamicOffset } });
  const selectLayout = device.createBindGroupLayout({ entries: [entry(0, C, 'uniform'), entry(1, C, 'read-only-storage'), entry(2, C, 'read-only-storage'), entry(3, C, 'storage'), entry(4, C, 'storage')] });
  const batchLayout = device.createBindGroupLayout({ entries: [entry(0, C, 'uniform', true)] });
  const argsLayout = device.createBindGroupLayout({ entries: [entry(0, C, 'read-only-storage'), entry(1, C, 'storage')] });
  const geometryLayout = device.createBindGroupLayout({
    entries: [
      entry(0, V | F, 'uniform'), entry(1, V | F, 'read-only-storage'), entry(2, V | F, 'read-only-storage'),
      entry(3, V | F, 'read-only-storage'), entry(4, V | F, 'read-only-storage'), entry(5, V | F, 'read-only-storage'),
      { binding: 6, visibility: F, texture: {} }, { binding: 7, visibility: F, sampler: {} },
    ],
  });
  const idLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: F, texture: { sampleType: 'uint' } }] });
  const boxLayout = device.createBindGroupLayout({ entries: [entry(0, V, 'uniform'), entry(1, V, 'uniform')] });
  const layout = (...bindGroupLayouts: GPUBindGroupLayout[]): GPUPipelineLayout => device.createPipelineLayout({ bindGroupLayouts });
  const module = (code: string): GPUShaderModule => device.createShaderModule({ code });

  const selectModule = module(SELECT), selectPipelines = layout(selectLayout, batchLayout);
  const compute = (entryPoint: string): Promise<GPUComputePipeline> => device.createComputePipelineAsync({ layout: selectPipelines, compute: { module: selectModule, entryPoint } });
  const [count, choose, emit] = await Promise.all([compute('countCut'), compute('chooseLevel'), compute('emitCut')]);
  const args = await device.createComputePipelineAsync({ layout: layout(argsLayout), compute: { module: module(ARGS), entryPoint: 'main' } });

  const COLOUR: GPUColorTargetState[] = [{ format: 'rgba8unorm' }, { format: 'rg16float' }];
  const depthState = (write: boolean, compare: GPUCompareFunction): GPUDepthStencilState => ({ format: 'depth32float', depthWriteEnabled: write, depthCompare: compare });
  const render = (code: string, pipelineLayout: GPUPipelineLayout, vertex: string, fragment: string, targets: GPUColorTargetState[], state: GPUDepthStencilState, constants?: Record<string, number>): Promise<GPURenderPipeline> => {
    const shader = module(code);
    return device.createRenderPipelineAsync({
      layout: pipelineLayout, vertex: { module: shader, entryPoint: vertex, ...(constants ? { constants } : {}) },
      fragment: { module: shader, entryPoint: fragment, targets, ...(constants ? { constants } : {}) },
      primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: state,
    });
  };
  const geometry = layout(geometryLayout), ID: GPUColorTargetState[] = [{ format: 'r32uint' }];
  const front = { fromBack: 0 }, back = { fromBack: 1 }, write = depthState(true, 'greater');
  const [idOpaque, idMasked, forwardOpaque, forwardMasked, lodOpaque, lodMasked, resolve, idBox, colourBox, lodBox] = await Promise.all([
    render(VISIBILITY, geometry, 'vs', 'fsOpaque', ID, write, front),
    render(VISIBILITY, geometry, 'vs', 'fsMasked', ID, write, back),
    render(FORWARD_MESHLETS, geometry, 'vs', 'fsOpaque', COLOUR, write, front),
    render(FORWARD_MESHLETS, geometry, 'vs', 'fsMasked', COLOUR, write, back),
    render(FORWARD_INDEXED, geometry, 'vs', 'fsOpaque', COLOUR, write),
    render(FORWARD_INDEXED, geometry, 'vs', 'fsMasked', COLOUR, write),
    render(RESOLVE, layout(geometryLayout, idLayout), 'vs', 'fsMain', COLOUR, depthState(false, 'always')),
    render(BOX, layout(boxLayout), 'vs', 'fsId', ID, write),
    render(BOX, layout(boxLayout), 'vs', 'fsColor', COLOUR, depthState(false, 'equal')),
    render(BOX, layout(boxLayout), 'vs', 'fsColor', COLOUR, write),
  ]);

  const group = (of: GPUBindGroupLayout, resources: GPUBindingResource[]): GPUBindGroup =>
    device.createBindGroup({ layout: of, entries: resources.map((resource, binding) => ({ binding, resource })) });
  const selectGroup = group(selectLayout, [frame, instanceBuffer, clusters, counters, visible].map((b) => ({ buffer: b })));
  const batchGroup = group(batchLayout, [{ buffer: batchBuffer, size: 48 }]);
  const argsGroup = group(argsLayout, [{ buffer: counters }, { buffer: draws }]);
  const geometryGroup = group(geometryLayout, [...[frame, instanceBuffer, clusters, vertices, indices, visible].map((b) => ({ buffer: b })), albedo.createView(), sampler]);
  const idGroup = group(idLayout, [ids.createView()]);
  const boxGroup = group(boxLayout, [{ buffer: frame }, { buffer: boxBuffer }]);

  const timed = device.features.has('timestamp-query');
  const queries = timed ? device.createQuerySet({ type: 'timestamp', count: 6 }) : null;
  if (queries) made.push(queries);
  const resolved = timed ? buffer(48, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC) : null;
  const writes = (i: number): { timestampWrites?: { querySet: GPUQuerySet; beginningOfPassWriteIndex: number; endOfPassWriteIndex: number } } =>
    queries ? { timestampWrites: { querySet: queries, beginningOfPassWriteIndex: 2 * i, endOfPassWriteIndex: 2 * i + 1 } } : {};

  const cpu = createCpuCut(content.sources, meshes, instances, indexBase, pixelError);
  const uniforms = new ArrayBuffer(FRAME_BYTES), f32 = new Float32Array(uniforms), u32 = new Uint32Array(uniforms);
  const before = new Float32Array(16);
  const shown: number[] = [];
  let cpuMs = 0, cpuDraws: CpuDraw[] = [], first = true;

  /** Instances whose sphere reaches into the view, as the engine culls before it selects. */
  function inView(camera: Camera, cull: boolean): number[] {
    shown.length = 0;
    const p = camera.planes;
    for (let h = 0; h < instances.length; h++) {
      const i = instances[h], [cx, cy, cz, r] = meshes[i.mesh].bounds, [qx, qy, qz, qw] = i.quaternion;
      const tx = 2 * (qy * cz - qz * cy), ty = 2 * (qz * cx - qx * cz), tz = 2 * (qx * cy - qy * cx);
      const x = i.position[0] + i.scale * (cx + qw * tx + qy * tz - qz * ty);
      const y = i.position[1] + i.scale * (cy + qw * ty + qz * tx - qx * tz);
      const z = i.position[2] + i.scale * (cz + qw * tz + qx * ty - qy * tx);
      let inside = true;
      for (let k = 0; cull && inside && k < 5; k++) inside = p[4 * k] * x + p[4 * k + 1] * y + p[4 * k + 2] * z + p[4 * k + 3] >= -r * i.scale;
      if (inside) shown.push(h);
    }
    return shown;
  }

  return {
    batches,
    /** Bytes of the buffers and textures that only the compute and visibility paths need. */
    bytes: { visible: capacity * 8, clusters: clusterData.byteLength, ids: width * height * 4 },
    get cpuMs() { return cpuMs; },
    get cpuDraws() { return cpuDraws; },
    clusterBase, indexBase,

    /** The instances' poses, and the ones of the frame before, which motion vectors are made from. */
    setInstances(now: readonly MeshletInstance[], previous: readonly MeshletInstance[]): void {
      now.forEach((i, h) => {
        const p = previous[h];
        instanceData.set([...i.position, i.scale, ...i.quaternion, ...p.position, p.scale, ...p.quaternion], h * INSTANCE_FLOATS);
      });
      device.queue.writeBuffer(instanceBuffer, 0, instanceData);
    },

    /** Draws a frame; `previous` is the view and projection the motion vectors point back to. */
    draw(camera: Camera, options: DrawOptions, previous: Float32Array = camera.viewProj, into?: GPUTexture): void {
      f32.set(camera.viewProj, 0);
      before.set(first ? camera.viewProj : previous);
      first = false;
      f32.set(before, 16);
      f32.set(camera.planes.subarray(0, 20), 32);
      f32.set([...camera.position, camera.near], 52);
      const v = camera.view;
      f32.set([-v[2], -v[6], -v[10], errorFactor(width, height, camera.fovY), width, height, pixelError], 56);
      u32.set([capacity, options.cull, options.debug ? 1 : 0], 63);
      device.queue.writeBuffer(frame, 0, uniforms);
      device.queue.writeBuffer(boxBuffer, 0, new Float32Array([...(options.box?.slice(0, 3) ?? [0, 0, 0]), 0, ...(options.box?.slice(3) ?? [0, 0, 0]), 0]));

      const encoder = device.createCommandEncoder();
      if (options.mode !== 'lod') {
        encoder.clearBuffer(counters);
        const pass = encoder.beginComputePass(writes(0));
        pass.setBindGroup(0, selectGroup);
        const each = (pipeline: GPUComputePipeline): void => {
          pass.setPipeline(pipeline);
          batches.forEach((b, i) => {
            if (b.count === 0) return;
            pass.setBindGroup(1, batchGroup, [i * BATCH_BYTES]);
            const x = Math.min(b.groups, 65535);
            pass.dispatchWorkgroups(x, Math.ceil(b.groups / x));
          });
        };
        if (options.guard) {
          each(count);
          pass.setPipeline(choose);
          pass.setBindGroup(1, batchGroup, [0]);
          pass.dispatchWorkgroups(1);
        }
        each(emit);
        pass.setPipeline(args);
        pass.setBindGroup(0, argsGroup);
        pass.dispatchWorkgroups(1);
        pass.end();
      } else {
        const started = performance.now();
        cpuDraws = cpu.select(camera, width, height, inView(camera, (options.cull & 1) !== 0));
        cpuMs = performance.now() - started;
      }

      const clear = (view: GPUTexture, value: GPUColor): GPURenderPassColorAttachment => ({ view: view.createView(), clearValue: value, loadOp: 'clear', storeOp: 'store' });
      const attachment = (load: GPULoadOp): GPURenderPassDepthStencilAttachment => ({ view: depth.createView(), depthClearValue: 0, depthLoadOp: load, depthStoreOp: 'store' });
      const colours = [clear(colour, BACKGROUND), clear(motion, { r: 0, g: 0, b: 0, a: 0 })];
      const meshlets = (pass: GPURenderPassEncoder, opaque: GPURenderPipeline, masked: GPURenderPipeline): void => {
        pass.setBindGroup(0, geometryGroup);
        pass.setPipeline(opaque);
        pass.drawIndirect(draws, 0);
        pass.setPipeline(masked);
        pass.drawIndirect(draws, 16);
      };
      const box = (pass: GPURenderPassEncoder, pipeline: GPURenderPipeline): void => {
        if (!options.box) return;
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, boxGroup);
        pass.draw(36);
      };

      if (options.mode === 'visibility') {
        const raster = encoder.beginRenderPass({ colorAttachments: [clear(ids, { r: 0, g: 0, b: 0, a: 0 })], depthStencilAttachment: attachment('clear'), ...writes(1) });
        meshlets(raster, idOpaque, idMasked);
        box(raster, idBox);
        raster.end();
        const shade = encoder.beginRenderPass({ colorAttachments: colours, depthStencilAttachment: attachment('load'), ...writes(2) });
        shade.setPipeline(resolve);
        shade.setBindGroup(0, geometryGroup);
        shade.setBindGroup(1, idGroup);
        shade.draw(3);
        box(shade, colourBox);
        shade.end();
      } else {
        const pass = encoder.beginRenderPass({ colorAttachments: colours, depthStencilAttachment: attachment('clear'), ...writes(1) });
        if (options.mode === 'forward') meshlets(pass, forwardOpaque, forwardMasked);
        else {
          pass.setBindGroup(0, geometryGroup);
          pass.setIndexBuffer(indices, 'uint32');
          let masked: boolean | null = null;
          for (const d of cpuDraws) {
            const cut = meshes[instances[d.instance].mesh].masked;
            if (cut !== masked) pass.setPipeline((masked = cut) ? lodMasked : lodOpaque);
            pass.drawIndexed(d.count, 1, d.first, 0, d.instance);
          }
        }
        box(pass, lodBox);
        pass.end();
      }
      if (into) encoder.copyTextureToTexture({ texture: colour }, { texture: into }, [width, height]);
      if (queries) {
        encoder.resolveQuerySet(queries, 0, 6, resolved!, 0);
      }
      device.queue.submit([encoder.finish()]);
    },

    /** The bytes of a buffer or of a colour texture of the last frame. */
    async read(what: 'colour' | 'motion' | 'counters' | 'visible'): Promise<ArrayBuffer> {
      const image = what === 'colour' ? colour : what === 'motion' ? motion : null;
      const stride = Math.ceil(width * 4 / 256) * 256;
      const source = what === 'counters' ? counters : visible;
      const size = image ? stride * height : source.size;
      const out = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const encoder = device.createCommandEncoder();
      if (image) encoder.copyTextureToBuffer({ texture: image }, { buffer: out, bytesPerRow: stride }, [width, height]);
      else encoder.copyBufferToBuffer(source, 0, out, 0, size);
      device.queue.submit([encoder.finish()]);
      await out.mapAsync(GPUMapMode.READ);
      let bytes = out.getMappedRange().slice(0);
      out.destroy();
      if (image && stride !== width * 4) {
        const tight = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) tight.set(new Uint8Array(bytes, y * stride, width * 4), y * width * 4);
        bytes = tight.buffer;
      }
      return bytes;
    },

    async counts(): Promise<Counters> {
      const u = new Uint32Array(await this.read('counters'));
      return { opaque: u[0], masked: u[1], dropped: u[2], level: u[3], counts: Array.from(u.subarray(4)) };
    },

    /** Pass times of the last frame. A mode's unused passes read 0. */
    async timings(mode: Mode): Promise<Timings> {
      if (!queries) return { select: 0, raster: 0, shade: 0 };
      const out = device.createBuffer({ size: 48, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(resolved!, 0, out, 0, 48);
      device.queue.submit([encoder.finish()]);
      await out.mapAsync(GPUMapMode.READ);
      const t = new BigInt64Array(out.getMappedRange().slice(0));
      out.destroy();
      const span = (i: number): number => Number(t[2 * i + 1] - t[2 * i]) / 1e6;
      return { select: mode === 'lod' ? 0 : span(0), raster: span(1), shade: mode === 'visibility' ? span(2) : 0 };
    },

    destroy(): void { for (const x of made) x.destroy(); },
  };
}
