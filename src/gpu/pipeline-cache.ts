// Pipelines, shader modules and layouts behind one cache keyed by stable
// strings. Everything is created during load: engine start-up, and each scene
// build (beginLoad/endLoad), which compiles the variants its materials need
// and awaits them before the scene exists. freeze() marks the first frame;
// any creation after it outside a scene build is counted as a late compile
// (a bug to fix, since it means a hitch during gameplay).

import { EngineError } from '../core/assert.ts';

export interface PipelineCache {
  readonly device: GPUDevice;
  readonly shaderModules: Map<string, GPUShaderModule>;
  readonly bindGroupLayouts: Map<string, GPUBindGroupLayout>;
  readonly pipelineLayouts: Map<string, GPUPipelineLayout>;
  readonly renderPipelines: Map<string, Promise<GPURenderPipeline>>;
  frozen: boolean;
  /** Scene builds in progress (beginLoad/endLoad); creation during one is load, not late. */
  loading: number;
  /** Pipelines or shader modules created after freeze() outside a scene build. */
  lateCreations: number;
  pipelineCount: number;
}

export function createPipelineCache(device: GPUDevice): PipelineCache {
  return {
    device,
    shaderModules: new Map(), bindGroupLayouts: new Map(), pipelineLayouts: new Map(), renderPipelines: new Map(),
    frozen: false, loading: 0, lateCreations: 0, pipelineCount: 0,
  };
}

/** Compiles WGSL and fails loudly on errors (with line numbers) at load time. */
export async function shaderModule(cache: PipelineCache, key: string, code: string): Promise<GPUShaderModule> {
  const hit = cache.shaderModules.get(key);
  if (hit) return hit;
  if (cache.frozen && cache.loading === 0) cache.lateCreations++;
  const module = cache.device.createShaderModule({ label: key, code });
  cache.shaderModules.set(key, module);
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter(m => m.type === 'error');
  if (errors.length > 0) {
    const lines = code.split('\n');
    const text = errors.map(m => `${key}:${m.lineNum}:${m.linePos} ${m.message}\n  ${lines[m.lineNum - 1] ?? ''}`).join('\n');
    throw new EngineError(`WGSL compilation failed:\n${text}`);
  }
  return module;
}

export function bindGroupLayout(cache: PipelineCache, key: string, entries: GPUBindGroupLayoutEntry[]): GPUBindGroupLayout {
  let layout = cache.bindGroupLayouts.get(key);
  if (!layout) {
    layout = cache.device.createBindGroupLayout({ label: key, entries });
    cache.bindGroupLayouts.set(key, layout);
  }
  return layout;
}

export function pipelineLayout(cache: PipelineCache, key: string, layouts: GPUBindGroupLayout[]): GPUPipelineLayout {
  let layout = cache.pipelineLayouts.get(key);
  if (!layout) {
    layout = cache.device.createPipelineLayout({ label: key, bindGroupLayouts: layouts });
    cache.pipelineLayouts.set(key, layout);
  }
  return layout;
}

/** Asynchronous creation so the driver compiles off the main thread during load. */
export function renderPipeline(cache: PipelineCache, key: string, desc: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
  let p = cache.renderPipelines.get(key);
  if (!p) {
    if (cache.frozen && cache.loading === 0) cache.lateCreations++;
    cache.pipelineCount++;
    p = cache.device.createRenderPipelineAsync({ ...desc, label: key }).catch((e: unknown) => {
      throw new EngineError(`pipeline ${key}: ${e instanceof Error ? e.message : String(e)}`);
    });
    cache.renderPipelines.set(key, p);
  }
  return p;
}

export function freeze(cache: PipelineCache): void {
  cache.frozen = true;
}

/** A scene build starts: what it creates is load work. */
export function beginLoad(cache: PipelineCache): void {
  cache.loading++;
}

export function endLoad(cache: PipelineCache): void {
  cache.loading--;
}
