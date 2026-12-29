/**
 * The diffuse producer's probe field, traced and reduced in compute. It publishes the grid of createDiffuseGi: the same
 * directions, lobe, relocation and bounce generations, so the receiver and the grid's readers need no change. The CPU
 * keeps the normalisation, the relocation rule and the generations; only per-probe sums come back from the GPU.
 */
import { fail } from '../../core/assert.ts';
import { pathProbeReduceWgsl, pathProbeTraceWgsl } from '../../../shaders/path-probe.wgsl.ts';
import { createBuffer } from '../../gpu/resources-webgpu.ts';
import { createDiffuseGi, MAX_RADIANCE } from '../producer.ts';
import type { DiffuseGiGrid, DiffuseGiOptions, DiffuseGiUpdate, DiffuseGiUpdateTarget } from '../types.ts';
import { bindBuffers, computePipeline, PathTransport, storageLayout, type PathSceneSetters } from './transport.ts';
import { PATH_WORKGROUP, PROBE_FIELD_FLOATS, PROBE_RESULT_VECTORS, PathProbeStruct } from './probe-records.ts';

/** A probe field updated on the GPU. */
export interface GpuDiffuseGi extends PathSceneSetters {
  /** The grid of createDiffuseGi. Its arrays stay the same objects; updates rewrite them. */
  readonly grid: DiffuseGiGrid;
  readonly raysPerProbe: number;
  /** Probe solves and bounce gathers that the latest scene still needs. */
  readonly pendingProbes: number;
  /**
   * Publishes the batch the GPU has finished, if any, into `grid` and returns its probe range, then submits the next
   * batch of at most `maxProbes` probes. While the GPU is busy it returns a count of 0 and submits nothing.
   * `rays` counts primary rays; shadow rays are not counted.
   */
  update(maxProbes?: number, out?: DiffuseGiUpdateTarget): DiffuseGiUpdate;
  /** Resolves when the submitted batch is ready for update to publish. */
  settle(): Promise<void>;
  /** Computes the whole grid for the latest scene and resolves with it. */
  bake(): Promise<DiffuseGiGrid>;
  destroy(): void;
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
// The producer's relocation: the margin past a back face in probe spacings, the packed offset steps and their limit.
const MARGIN = 0.1, MOVE_STEPS = 254, MOVE_LIMIT = 114;
// Rays of one batch: 16 MiB of samples.
const BATCH_RAYS = 2 ** 20;

export async function createProbeHost(device: GPUDevice, options: DiffuseGiOptions): Promise<GpuDiffuseGi> {
  // The CPU producer validates the options and lays out the grid. It traces nothing until updated.
  const shape = createDiffuseGi(options);
  const { grid, raysPerProbe } = shape;
  const transport = await PathTransport.create(device,
    { meshes: options.meshes, lights: options.lights, sky: options.sky ?? [0, 0, 0] });
  try {
    const run = 'uniform', read = 'read-only-storage', write = 'storage';
    const traceLayout = storageLayout(device, 'path.probe.trace', [run, read, read, write, read]);
    const reduceLayout = storageLayout(device, 'path.probe.reduce', [run, read, read, read, write]);
    const traceWgsl = pathProbeTraceWgsl();
    const traceLayouts = [transport.rays.bindGroupLayout, transport.layout, traceLayout];
    const [trace, faces, reduce] = await Promise.all([
      computePipeline(device, 'path.probe.trace', traceWgsl, traceLayouts, 'trace'),
      computePipeline(device, 'path.probe.faces', traceWgsl, traceLayouts, 'faces'),
      computePipeline(device, 'path.probe.reduce', pathProbeReduceWgsl(),
        [emptyLayout(device), emptyLayout(device), reduceLayout], 'reduce'),
    ]);
    return new ProbeHost(device, transport, grid, raysPerProbe, options, trace, faces, reduce, traceLayout, reduceLayout);
  } catch (error) {
    transport.destroy();
    throw error;
  }
}

function emptyLayout(device: GPUDevice): GPUBindGroupLayout {
  return device.createBindGroupLayout({ label: 'path.probe.empty', entries: [] });
}

class ProbeHost implements GpuDiffuseGi {
  readonly grid: DiffuseGiGrid;
  readonly raysPerProbe: number;
  readonly #device: GPUDevice;
  readonly #transport: PathTransport;
  readonly #trace: GPUComputePipeline;
  readonly #faces: GPUComputePipeline;
  readonly #reduce: GPUComputePipeline;
  readonly #emptyGroup: GPUBindGroup;
  readonly #traceGroup: GPUBindGroup;
  readonly #reduceGroup: GPUBindGroup;
  readonly #run: GPUBuffer;
  readonly #jobs: GPUBuffer;
  readonly #field: GPUBuffer;
  readonly #results: GPUBuffer;
  readonly #staging: GPUBuffer;
  readonly #probes: number;
  readonly #bounces: number;
  readonly #cycle: number;
  /** Probes of one batch: each takes two jobs when it has moved. */
  readonly #batch: number;
  readonly #runData = new ArrayBuffer(PathProbeStruct.size);
  readonly #jobData: Float32Array<ArrayBuffer>;
  readonly #fieldData: Float32Array<ArrayBuffer>;
  /** The result words of the last readback, and the probe of each job. */
  readonly #resultData: Float32Array;
  readonly #jobProbe: Int32Array;
  readonly #follow: Int32Array;
  readonly #shift: Float64Array;
  /** Direct lobes, last bounce lobes and one source per earlier generation, as in the CPU producer. */
  readonly #direct: Float64Array;
  readonly #bounced: Float64Array;
  readonly #sources: Float32Array[] = [];
  readonly #target = new Float64Array(3);
  readonly #lattice: Float64Array[];
  readonly #inverse: number[];
  readonly #margin: number;
  #cursor = 0;
  #remaining: number;
  // The batch in flight.
  #pending: Promise<void> | null = null;
  #ready = false;
  #error: Error | null = null;
  #start = 0;
  #count = 0;
  #generation = 0;
  #version = 0;
  #jobCount = 0;
  #followCount = 0;
  #following = false;
  #rays = 0;
  /** The generation whose source the field buffer holds, -1 for none. */
  #uploaded = -1;
  #destroyed = false;

  constructor(device: GPUDevice, transport: PathTransport, grid: DiffuseGiGrid, raysPerProbe: number,
    options: DiffuseGiOptions, trace: GPUComputePipeline, faces: GPUComputePipeline, reduce: GPUComputePipeline,
    traceLayout: GPUBindGroupLayout, reduceLayout: GPUBindGroupLayout) {
    this.#device = device;
    this.#transport = transport;
    this.#trace = trace;
    this.#faces = faces;
    this.#reduce = reduce;
    this.grid = grid;
    this.raysPerProbe = raysPerProbe;
    const size = grid.size, probes = size[0] * size[1] * size[2];
    this.#probes = probes;
    this.#bounces = options.bounces ?? 0;
    this.#cycle = (this.#bounces + 1) * probes;
    this.#remaining = this.#cycle;
    this.#batch = Math.min(probes, Math.floor(BATCH_RAYS / raysPerProbe / 2));
    const jobs = this.#batch * 2, mem = transport.memory;
    this.#jobData = new Float32Array(jobs * 8);
    this.#fieldData = new Float32Array(this.#bounces ? probes * PROBE_FIELD_FLOATS : PROBE_FIELD_FLOATS);
    this.#resultData = new Float32Array(jobs * PROBE_RESULT_VECTORS * 4);
    this.#jobProbe = new Int32Array(jobs);
    this.#follow = new Int32Array(this.#batch);
    this.#shift = new Float64Array(probes * 3);
    this.#direct = new Float64Array(probes * 18);
    this.#bounced = new Float64Array(probes * 18);
    for (let k = 0; k < this.#bounces; k++) this.#sources.push(new Float32Array(probes * 18));
    // Probes are traced from their authored positions; the grid publishes float32 bounds.
    this.#lattice = [0, 1, 2].map(a => {
      const min = options.bounds.min[a], max = options.bounds.max[a], count = size[a];
      return Float64Array.from({ length: count }, (_, i) => (i === count - 1 ? max : min + i / (count - 1) * (max - min)));
    });
    this.#inverse = [0, 1, 2].map(a => Math.fround((size[a] - 1) / Math.fround(grid.bounds.max[a] - grid.bounds.min[a])));
    this.#margin = MARGIN / Math.max(...this.#inverse);

    const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    this.#run = createBuffer(device, mem, 'path.probe.run', PathProbeStruct.size, uniform);
    this.#jobs = createBuffer(device, mem, 'path.probe.jobs', this.#jobData.byteLength, storage);
    const directions = createBuffer(device, mem, 'path.probe.directions', raysPerProbe * 16, storage);
    const directionData = new Float32Array(raysPerProbe * 4);
    for (let i = 0; i < raysPerProbe; i++) {
      const y = 1 - 2 * (i + 0.5) / raysPerProbe, radial = Math.sqrt(1 - y * y), angle = i * GOLDEN_ANGLE;
      directionData.set([radial * Math.cos(angle), y, radial * Math.sin(angle)], i * 4);
    }
    device.queue.writeBuffer(directions, 0, directionData);
    const samples = createBuffer(device, mem, 'path.probe.samples', jobs * raysPerProbe * 16, GPUBufferUsage.STORAGE);
    this.#field = createBuffer(device, mem, 'path.probe.field', this.#fieldData.byteLength, storage);
    this.#results = createBuffer(device, mem, 'path.probe.results', this.#resultData.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    this.#staging = createBuffer(device, mem, 'path.probe.read', this.#resultData.byteLength,
      GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    this.#traceGroup = bindBuffers(device, 'path.probe.trace', traceLayout,
      [this.#run, this.#jobs, directions, samples, this.#field]);
    this.#reduceGroup = bindBuffers(device, 'path.probe.reduce', reduceLayout,
      [this.#run, this.#jobs, directions, samples, this.#results]);
    this.#emptyGroup = device.createBindGroup({ label: 'path.probe.empty', layout: emptyLayout(device), entries: [] });

    const run = new Float32Array(this.#runData), words = new Uint32Array(this.#runData);
    for (let a = 0; a < 3; a++) {
      run[a] = Math.fround(grid.bounds.min[a]);
      run[4 + a] = Math.fround(grid.bounds.max[a]);
      run[8 + a] = this.#inverse[a];
      run[12 + a] = size[a];
    }
    words[7] = raysPerProbe;
    run[11] = grid.includesSky ? Math.fround(1 / Math.max(...this.#inverse)) : 0;
    run[16] = grid.maxRayDistance;
    run[17] = Math.fround(1 / grid.maxRayDistance);
    run[18] = 1e-3 * Math.min(...[0, 1, 2].map(a => (grid.bounds.max[a] - grid.bounds.min[a]) / (size[a] - 1)));
    // A hit this near along its normal is on a face the probe lies on: a quarter of the producer's shadow lift.
    run[19] = 0.25e-6 * Math.min(grid.maxRayDistance, 1);
  }

  get pendingProbes(): number {
    return this.#remaining;
  }

  update(maxProbes = 8, out?: DiffuseGiUpdateTarget): DiffuseGiUpdate {
    this.#check();
    if (!Number.isInteger(maxProbes) || maxProbes < 0) fail('GI update budget must be a nonnegative integer');
    const result: DiffuseGiUpdateTarget = out ?? { start: 0, count: 0, complete: false, rays: 0 };
    result.start = result.count = result.rays = 0;
    if (this.#ready) {
      this.#ready = false;
      this.#pending = null;
      this.#apply();
      if (this.#followCount && !this.#following) {
        // Probes that move now are traced once more from their new origin before the range is reported.
        this.#submit(true);
      } else {
        this.#following = false;
        result.start = this.#start;
        result.count = this.#count;
        result.rays = this.#rays;
        this.#rays = 0;
        // Results of a scene that has changed since do not count toward the new one.
        if (this.#version === this.#transport.version) this.#remaining -= this.#count;
      }
    }
    if (!this.#pending && this.#remaining > 0 && maxProbes > 0) {
      const generation = Math.floor(this.#cursor / this.#probes), start = this.#cursor - generation * this.#probes;
      this.#generation = generation;
      this.#start = start;
      this.#count = Math.min(maxProbes, this.#remaining, this.#probes - start, this.#batch);
      this.#cursor = (this.#cursor + this.#count) % this.#cycle;
      this.#version = this.#transport.version;
      this.#submit(false);
    }
    result.complete = this.#remaining === 0;
    return result;
  }

  async settle(): Promise<void> {
    this.#check();
    await this.#pending;
    this.#check();
  }

  async bake(): Promise<DiffuseGiGrid> {
    await this.settle();
    // Drops the batch just settled, so the sweep starts at probe 0 of generation 0.
    this.#pending = null;
    this.#ready = this.#following = false;
    this.#followCount = this.#rays = 0;
    this.#cursor = 0;
    this.#remaining = this.#cycle;
    while (this.#remaining > 0) {
      this.update(this.#batch);
      await this.settle();
    }
    return this.grid;
  }

  setMeshTransform(index: number, position: ArrayLike<number>, rotation?: ArrayLike<number>): void {
    this.#check();
    this.#transport.setMeshTransform(index, position, rotation);
    this.#restart();
  }

  setLight(index: number, light: Parameters<PathSceneSetters['setLight']>[1]): void {
    this.#check();
    this.#transport.setLight(index, light);
    this.#restart();
  }

  setSky(radiance: ArrayLike<number>): void {
    this.#check();
    this.#transport.setSky(radiance);
    this.#restart();
  }

  setMeshEmission(index: number, emission: ArrayLike<number>): void {
    this.#check();
    this.#transport.setMeshEmission(index, emission);
    this.#restart();
  }

  readonly destroy = (): void => {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#transport.destroy();
  };

  #check(): void {
    if (this.#destroyed) fail('The GPU probe producer was destroyed');
    if (this.#error) throw this.#error;
  }

  /** As the CPU producer: a bounce generation must follow a whole generation 0. The cursor keeps its place. */
  #restart(): void {
    this.#remaining = this.#bounces === 0 ? this.#probes : (this.#cycle - this.#cursor) % this.#cycle + this.#cycle;
  }

  #job(probe: number, moved: boolean): void {
    const o = this.#jobCount * 8, size = this.grid.size, data = this.#jobData, shift = moved ? 1 : 0;
    data[o] = this.#lattice[0][probe % size[0]] + shift * this.#shift[probe * 3];
    data[o + 1] = this.#lattice[1][Math.floor(probe / size[0]) % size[1]] + shift * this.#shift[probe * 3 + 1];
    data[o + 2] = this.#lattice[2][Math.floor(probe / (size[0] * size[1]))] + shift * this.#shift[probe * 3 + 2];
    data[o + 4] = Math.cos(probe * GOLDEN_ANGLE);
    data[o + 5] = Math.sin(probe * GOLDEN_ANGLE);
    this.#jobProbe[this.#jobCount++] = probe;
  }

  #moved(probe: number): boolean {
    const s = this.#shift;
    return s[probe * 3] !== 0 || s[probe * 3 + 1] !== 0 || s[probe * 3 + 2] !== 0;
  }

  #submit(follow: boolean): void {
    const device = this.#device, words = new Uint32Array(this.#runData), generation = this.#generation;
    this.#jobCount = 0;
    this.#following = follow;
    if (follow) {
      for (let i = 0; i < this.#followCount; i++) this.#job(this.#follow[i], true);
    } else {
      // Generation 0 traces each lattice point, and each moved origin beside it; a gather traces only the origin.
      for (let p = this.#start; p < this.#start + this.#count; p++) this.#job(p, generation > 0);
      if (generation === 0) {
        for (let p = this.#start; p < this.#start + this.#count; p++) if (this.#moved(p)) this.#job(p, true);
      }
      if (generation > 0 && this.#uploaded !== generation) this.#uploadField(generation);
    }
    this.#rays += this.#jobCount * this.raysPerProbe;
    words[3] = this.#jobCount;
    words[15] = generation;
    this.#transport.flush();
    device.queue.writeBuffer(this.#run, 0, this.#runData);
    device.queue.writeBuffer(this.#jobs, 0, this.#jobData, 0, this.#jobCount * 8);
    const encoder = device.createCommandEncoder({ label: 'path.probe' });
    const pass = encoder.beginComputePass({ label: 'path.probe' });
    pass.setPipeline(this.#trace);
    pass.setBindGroup(0, this.#transport.rays.bindGroup);
    pass.setBindGroup(1, this.#transport.bindGroup);
    pass.setBindGroup(2, this.#traceGroup);
    pass.dispatchWorkgroups(Math.ceil(this.#jobCount * this.raysPerProbe / PATH_WORKGROUP));
    // The hits at probes that lie on faces are lit once all of a probe's rays have told which faces.
    if (generation === 0) {
      pass.setPipeline(this.#faces);
      pass.dispatchWorkgroups(Math.ceil(this.#jobCount / PATH_WORKGROUP));
    }
    pass.setPipeline(this.#reduce);
    pass.setBindGroup(0, this.#emptyGroup);
    pass.setBindGroup(1, this.#emptyGroup);
    pass.setBindGroup(2, this.#reduceGroup);
    pass.dispatchWorkgroups(Math.ceil(this.#jobCount / PATH_WORKGROUP));
    pass.end();
    const bytes = this.#jobCount * PROBE_RESULT_VECTORS * 16;
    encoder.copyBufferToBuffer(this.#results, 0, this.#staging, 0, bytes);
    device.queue.submit([encoder.finish()]);
    this.#pending = this.#staging.mapAsync(GPUMapMode.READ, 0, bytes).then(() => {
      this.#resultData.set(new Float32Array(this.#staging.getMappedRange(0, bytes)));
      this.#staging.unmap();
      this.#ready = true;
    }, (error: unknown) => {
      // destroy() rejects the map of a buffer it releases.
      if (!this.#destroyed) this.#error = error instanceof Error ? error : new Error(String(error));
    });
  }

  /** The source a gather of `generation` reads: the lobes of the generation before, with visibility and offsets. */
  #uploadField(generation: number): void {
    const data = this.#fieldData, source = this.#sources[generation - 1];
    const { visibility, offsets } = this.grid;
    for (let p = 0; p < this.#probes; p++) {
      const o = p * PROBE_FIELD_FLOATS;
      for (let i = 0; i < 18; i++) data[o + i] = source[p * 18 + i];
      for (let i = 0; i < 12; i++) data[o + 18 + i] = visibility[p * 12 + i];
      for (let i = 0; i < 3; i++) data[o + 30 + i] = offsets![p * 3 + i];
    }
    this.#device.queue.writeBuffer(this.#field, 0, data);
    this.#uploaded = generation;
  }

  /** Writes the batch's results into the grid and lists the probes that must be traced again. */
  #apply(): void {
    // A generation 0 result changes the source, so the next gather uploads it anew.
    if (this.#generation === 0) this.#uploaded = -1;
    if (this.#following) {
      for (let j = 0; j < this.#jobCount; j++) this.#publish(this.#jobProbe[j], j);
      this.#followCount = 0;
      return;
    }
    this.#followCount = 0;
    if (this.#generation > 0) {
      for (let j = 0; j < this.#jobCount; j++) this.#gathered(this.#jobProbe[j], j);
      return;
    }
    // Lattice jobs come first, one per probe, then those of the moved origins in probe order.
    let moved = this.#count;
    const target = this.#target, shift = this.#shift;
    for (let j = 0; j < this.#count; j++) {
      const probe = this.#jobProbe[j], was = this.#moved(probe), movedJob = was ? moved++ : j;
      this.#place(j);
      const fresh = target[0] !== shift[probe * 3] || target[1] !== shift[probe * 3 + 1] || target[2] !== shift[probe * 3 + 2];
      if (!fresh) this.#publish(probe, movedJob);
      else {
        shift.set(target, probe * 3);
        if (this.#moved(probe)) this.#follow[this.#followCount++] = probe;
        else this.#publish(probe, j);
      }
    }
  }

  /** The producer's relocation from the job of a lattice point. */
  #place(job: number): void {
    const data = this.#resultData, o = job * PROBE_RESULT_VECTORS * 4, target = this.#target;
    target.fill(0);
    if (data[o + 48] * 2 <= this.raysPerProbe) return;
    const reach = data[o + 49] + this.#margin;
    for (let a = 0; a < 3; a++) {
      const step = Math.round(data[o + 52 + a] * reach * MOVE_STEPS * this.#inverse[a]);
      if (step > MOVE_LIMIT || step < -MOVE_LIMIT) {
        target.fill(0);
        return;
      }
      target[a] = step === 0 ? 0 : Math.fround(step / (MOVE_STEPS * this.#inverse[a]));
    }
  }

  #publish(probe: number, job: number): void {
    const data = this.#resultData, start = job * PROBE_RESULT_VECTORS * 4, { irradiance, visibility, offsets } = this.grid;
    const inside = data[start + 48] * 2 > this.raysPerProbe ? 0 : 1;
    for (let a = 0; a < 3; a++) offsets![probe * 3 + a] = this.#shift[probe * 3 + a];
    for (let face = 0; face < 6; face++) {
      const o = start + face * 8, norm = 1 / data[o + 3], color = probe * 18 + face * 3;
      for (let c = 0; c < 3; c++) {
        const value = data[o + c] * norm;
        this.#direct[color + c] = value;
        irradiance[color + c] = Math.min(MAX_RADIANCE, value + this.#bounced[color + c]);
        if (this.#bounces) this.#sources[0][color + c] = value;
      }
      visibility[probe * 12 + face * 2] = data[o + 4] * norm * inside;
      visibility[probe * 12 + face * 2 + 1] = data[o + 5] * norm * inside;
    }
  }

  #gathered(probe: number, job: number): void {
    const data = this.#resultData, start = job * PROBE_RESULT_VECTORS * 4, generation = this.#generation;
    const last = generation === this.#bounces;
    for (let face = 0; face < 6; face++) {
      const o = start + face * 8, norm = 1 / data[o + 3], color = probe * 18 + face * 3;
      for (let c = 0; c < 3; c++) {
        const gathered = data[o + c] * norm, value = this.#direct[color + c] + gathered;
        if (last) {
          this.#bounced[color + c] = gathered;
          this.grid.irradiance[color + c] = Math.min(MAX_RADIANCE, value);
        } else this.#sources[generation][color + c] = value;
      }
    }
  }
}
