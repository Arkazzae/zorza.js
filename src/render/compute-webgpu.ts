// Compute passes on WebGPU (zorzajs/compute): the declared buffers as storage buffers of the scene's memory scope, a
// pipeline a pass, compiled by createCompute, and the frame passes encoded into the frame's command buffer before
// anything is drawn, a compute pass each (one for a whole group of repeats), so a capture names them and a timestamp
// pair times them. A frame allocates the pass encoders the API returns and, with timers on, the readback's promise.
// Storage textures are the scene's: made with its textures, or here if it lists none, and freed with it.

import { fail } from '../core/assert.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createBufferWithData } from '../gpu/resources-webgpu.ts';
import { afterSubmitTimer, createGpuTimer, resolveTimer, type GpuTimer } from '../gpu/timestamps.ts';
import type { PipelineCache } from '../gpu/pipeline-cache.ts';
import { planCompute, type ComputePlan, type PlannedPass, type PlannedTexture } from './compute-plan.ts';
import { bufferLines, computeFront, lookup, passStates, writtenElements, type PassHandle } from './compute-shared.ts';
import type { ComputeDesc, ComputeGpuSample, Compute } from './compute-types.ts';
import type { LineRenderer, LineSet } from './line-pass.ts';

/** The handle but for remove, which createCompute adds, plus what it needs to do both ends. */
export interface GpuCompute extends Omit<Compute, 'remove'> {
  /** Encodes the frame passes, once per frame number: what the renderer calls (RenderScene.compute). */
  frame(encoder: GPUCommandEncoder, frame: number): void;
  /** Releases everything made here; nothing on a released scene. */
  free(): void;
}

interface Built {
  readonly state: PassHandle;
  readonly pipeline: GPUComputePipeline;
  readonly group: GPUBindGroup;
  readonly uniform: GPUBuffer;
  /** The uniform block: the dispatch count, then the values. */
  readonly block: Uint32Array;
}

export interface ComputeHost {
  readonly device: GPUDevice;
  readonly cache: PipelineCache;
  readonly mem: GpuMemory;
  readonly lines: LineRenderer | null;
  readonly timestamps: boolean;
}

/** Compiles one pass; throws with WebGPU's messages at the lines of the game's WGSL. */
async function compile(device: GPUDevice, pass: PlannedPass, layout: GPUBindGroupLayout): Promise<GPUComputePipeline> {
  const label = `compute ${pass.name}`;
  // In a scope of its own: the refusal is createCompute's error, not one of the engine's uncaught ones.
  device.pushErrorScope('validation');
  const module = device.createShaderModule({ label, code: pass.code });
  const scope = device.popErrorScope();
  const info = await module.getCompilationInfo();
  await scope;
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    fail(`compute pass ${pass.name}: WebGPU refuses it: ${errors.map((m) => `${m.lineNum - pass.bodyLine}:${m.linePos}: ${m.message}`).join('; ')}`);
  }
  return device.createComputePipelineAsync({
    label, layout: device.createPipelineLayout({ label, bindGroupLayouts: [layout] }), compute: { module, entryPoint: 'zorza_main' },
  }).catch((e: unknown) => fail(`compute pass ${pass.name}: ${e instanceof Error ? e.message : String(e)}`));
}

/** The layout entries of a pass's textures, after its buffers, and of computeSampler where it reads one. */
function textureEntries(p: PlannedPass): GPUBindGroupLayoutEntry[] {
  const visibility = GPUShaderStage.COMPUTE, first = p.buffers.length + 1;
  const entries: GPUBindGroupLayoutEntry[] = p.textures.map((t, i) => t.access === 'read'
    ? { binding: first + i, visibility, texture: { viewDimension: '3d' } }
    : { binding: first + i, visibility, storageTexture: { format: 'rgba16float', viewDimension: '3d' } });
  if (p.textures.some((t) => t.access === 'read')) entries.push({ binding: first + entries.length, visibility, sampler: {} });
  return entries;
}

export async function createGpuCompute(host: ComputeHost, desc: ComputeDesc, alive: (what: string) => void): Promise<GpuCompute> {
  const { device, cache, mem, lines } = host;
  const plan: ComputePlan = planCompute(desc, device.limits);
  const states = passStates(plan, alive);
  const layouts = new Map([...plan.passes.values()].map((p): [PlannedPass, GPUBindGroupLayout] => [p, device.createBindGroupLayout({
    label: `compute ${p.name}`,
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      ...p.buffers.map((b, i): GPUBindGroupLayoutEntry => ({
        binding: i + 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: b.access === 'read' ? 'read-only-storage' : 'storage' },
      })),
      ...textureEntries(p),
    ],
  })]));
  const pipelines = new Map(await Promise.all([...layouts].map(async ([p, layout]) => {
    cache.pipelineCount++;
    return [p, await compile(device, p, layout)] as const;
  })));
  // Nothing is in the scene's scope yet: a scene destroyed by now leaves nothing to release.
  alive('createCompute');

  const views = new Map([...plan.textures.values()].map((t): [PlannedTexture, GPUTextureView] => [
    t, (t.desc.texels!.make(device, mem, t.desc) as GPUTexture).createView(),
  ]));
  const sampler = [...plan.passes.values()].some((p) => p.textures.some((t) => t.access === 'read'))
    ? device.createSampler({ label: 'compute', magFilter: 'linear', minFilter: 'linear' }) : null;

  const owned: (GPUBuffer | GPUQuerySet)[] = [];
  const keep = <T extends GPUBuffer | GPUQuerySet>(object: T): T => { owned.push(object); return object; };
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
  const buffers = new Map([...plan.buffers.values()].map((b): [string, GPUBuffer] => [
    b.name, keep(createBufferWithData(device, mem, `compute ${b.name}`, new Uint8Array(b.data), usage)),
  ]));
  const built = new Map([...states.values()].map((state): [string, Built] => {
    const p = state.pass, block = new Uint32Array(4 + state.values.length);
    const uniform = keep(createBuffer(device, mem, `compute ${p.name} uniforms`, block.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST));
    const resources: GPUBindingResource[] = [
      ...[uniform, ...p.buffers.map((b) => buffers.get(b.buffer.name)!)].map((buffer) => ({ buffer })),
      ...p.textures.map((t) => views.get(t.texture)!),
    ];
    if (p.textures.some((t) => t.access === 'read')) resources.push(sampler!);
    const group = device.createBindGroup({
      label: `compute ${p.name}`, layout: layouts.get(p)!, entries: resources.map((resource, binding) => ({ binding, resource })),
    });
    return [p.name, { state, pipeline: pipelines.get(p)!, group, uniform, block }];
  }));
  const steps = plan.steps.map((s) => ({ passes: s.passes.map((p) => built.get(p.name)!), times: s.times }));
  const timer: GpuTimer | null = host.timestamps && steps.length > 0 ? createGpuTimer(device, mem, true, steps.length) : null;
  if (timer !== null) {
    keep(timer.querySet!);
    keep(timer.resolveBuffer!);
    timer.readback.forEach(keep);
    // A readback that lands after the scene released its buffers is left alone.
    for (const list of [timer.onMapped, timer.onFailed]) for (const [i, then] of list.entries()) list[i] = () => { if (!mem.released) then(); };
  }
  const passes: GPUComputePassDescriptor[] = steps.map((s, i) => ({
    label: `compute ${s.passes.map((b) => b.state.pass.name).join('+')}`, ...(timer === null ? {} : { timestampWrites: timer.writes[i] }),
  }));

  const upload = (b: Built): void => {
    if (!b.state.dirty) return;
    b.block[0] = b.state.dispatch;
    // The float bytes as they are.
    new Float32Array(b.block.buffer, 16).set(b.state.values);
    device.queue.writeBuffer(b.uniform, 0, b.block);
    b.state.dirty = false;
  };
  const dispatch = (pass: GPUComputePassEncoder, b: Built): void => {
    pass.setPipeline(b.pipeline);
    pass.setBindGroup(0, b.group);
    pass.dispatchWorkgroups(Math.ceil(b.state.dispatch / b.state.pass.workgroupSize));
  };
  const sample: ComputeGpuSample | null = timer === null ? null : {
    get view() { return timer.view; },
    get sampleFrame() { return timer.sampleFrame; },
    get spanMs() { return timer.spanMs; },
    get beginNs() { return timer.beginNs; },
    get endNs() { return timer.endNs; },
    get samples() { return timer.samples; },
    get dropped() { return timer.dropped; },
    get expired() { return timer.expired; },
    // A group of repeats is timed whole, under its first pass's name.
    passMs: Object.defineProperties({}, Object.fromEntries(steps.flatMap((s, i) => s.passes.map((b, k) => [
      b.state.pass.name, { enumerable: true, get: () => k === 0 ? timer.ms[i] : 0 },
    ])))),
  };
  const sets = new Set<LineSet>();
  let encoded = -1;

  return {
    ...computeFront(plan, states),
    gpu: sample,
    frame(encoder, number) {
      if (number === encoded) return;
      encoded = number;
      // The frame before was submitted by now: its readback can be mapped.
      if (timer !== null) afterSubmitTimer(timer);
      let ran = 0;
      for (let i = 0; i < steps.length; i++) {
        const { passes: group, times } = steps[i];
        let due = false;
        for (let k = 0; k < group.length; k++) {
          upload(group[k]);
          if (group[k].state.dispatch !== 0) due = true;
        }
        if (!due) continue;
        // One compute pass for all the rounds: each dispatch is a usage scope of its own, so they may swap textures.
        const pass = encoder.beginComputePass(passes[i]);
        for (let round = 0; round < times; round++) {
          for (let k = 0; k < group.length; k++) if (group[k].state.dispatch !== 0) dispatch(pass, group[k]);
        }
        pass.end();
        ran |= 1 << i;
      }
      if (timer === null) return;
      timer.pendingSlot = -1;
      if (ran === 0) return;
      timer.frameMask = ran >>> 0;
      resolveTimer(timer, encoder, number);
    },
    run(name) {
      alive('compute.run');
      const b = lookup(built, name, 'pass');
      upload(b);
      if (b.state.dispatch === 0) return;
      const encoder = device.createCommandEncoder({ label: `compute ${name} run` });
      const pass = encoder.beginComputePass({ label: `compute ${name} run` });
      dispatch(pass, b);
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
    write(name, data, first = 0) {
      alive('compute.write');
      const { bytes, offset } = writtenElements(lookup(plan.buffers, name, 'buffer'), data, first);
      if (bytes.length > 0) device.queue.writeBuffer(buffers.get(name)!, offset, bytes);
    },
    async read(name) {
      alive('compute.read');
      const source = lookup(buffers, name, 'buffer'), bytes = lookup(plan.buffers, name, 'buffer').bytes;
      const staging = createBuffer(device, mem, `compute ${name} readback`, bytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      try {
        const encoder = device.createCommandEncoder({ label: `compute ${name} readback` });
        encoder.copyBufferToBuffer(source, 0, staging, 0, bytes);
        device.queue.submit([encoder.finish()]);
        await staging.mapAsync(GPUMapMode.READ, 0, bytes);
        const copy = staging.getMappedRange(0, bytes).slice(0);
        staging.unmap();
        return copy;
      } finally {
        release(mem, staging);
      }
    },
    lines(name, options) {
      alive('compute.lines');
      if (lines === null) fail('compute.lines: the scene was created without SceneOptions.lines');
      const set = bufferLines(lookup(plan.buffers, name, 'buffer'), options);
      const made = lines.ops.createLineSet(lines, set.desc, set.options, { buffer: buffers.get(name)!, count: set.count, blend: set.blend });
      const remove = made.remove.bind(made);
      made.remove = () => {
        sets.delete(made);
        remove();
      };
      sets.add(made);
      return made;
    },
    free() {
      if (mem.released) return;
      for (const set of [...sets]) set.remove();
      if (timer !== null) timer.released = true;
      for (const object of owned.splice(0)) release(mem, object);
    },
  };
}
