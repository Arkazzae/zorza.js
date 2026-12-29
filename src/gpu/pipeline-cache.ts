// Pipelines, shader modules and layouts behind one cache keyed by stable
// strings. Everything is created during load: engine start-up, and each scene
// build (beginLoad/endLoad), which compiles the variants its materials need
// and awaits them before the scene exists. freeze() marks the first frame;
// any creation after it outside a scene build is counted as a late compile
// (a bug to fix, since it means a hitch during gameplay).

import { checkShader, compilePipeline } from './pipeline-compile.ts';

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
  /** Compilation reports not yet awaited (shaderChecks). */
  readonly checks: Promise<void>[];
}

/** The shader inspector (devtools/shaders.ts) while one runs: told each creation, with what settles once it is built. */
export type CompileWatch = (cache: PipelineCache, key: string, built: Promise<unknown>, module?: true) => void;
let watch: CompileWatch | undefined;
export function watchCompiles(next: CompileWatch | undefined): void {
  watch = next;
}

export function createPipelineCache(device: GPUDevice): PipelineCache {
  return {
    device,
    shaderModules: new Map(), bindGroupLayouts: new Map(), pipelineLayouts: new Map(), renderPipelines: new Map(),
    frozen: false, loading: 0, lateCreations: 0, pipelineCount: 0, checks: [],
  };
}

/**
 * Creates a shader module. Pipelines can be created from it at once, so their compilation is not
 * held up by the compilation report; the report is checked by shaderChecks, which fails loudly on
 * errors (with line numbers) at load time.
 */
export function shaderModule(cache: PipelineCache, key: string, code: string): GPUShaderModule {
  const hit = cache.shaderModules.get(key);
  if (hit) return hit;
  if (cache.frozen && cache.loading === 0) cache.lateCreations++;
  const module = cache.device.createShaderModule({ label: key, code });
  cache.shaderModules.set(key, module);
  const check = checkShader(module, key, code);
  check.catch(() => {}); // reported by shaderChecks
  cache.checks.push(check);
  watch?.(cache, key, check, true);
  return module;
}

/** Waits for the compilation reports of the modules created so far; throws the first module's errors. Load time. */
export async function shaderChecks(cache: PipelineCache): Promise<void> {
  await Promise.all(cache.checks.splice(0));
}

// development only {
/** The textures the fragment stage samples from each layout, and whether that has been said. */
const fragmentTextures = new WeakMap<GPUBindGroupLayout, number>();
let toldTextures = false;
// } development only

export function bindGroupLayout(cache: PipelineCache, key: string, entries: GPUBindGroupLayoutEntry[]): GPUBindGroupLayout {
  let layout = cache.bindGroupLayouts.get(key);
  if (!layout) {
    layout = cache.device.createBindGroupLayout({ label: key, entries });
    cache.bindGroupLayouts.set(key, layout);
    // development only {
    fragmentTextures.set(layout, entries.filter((e) => e.texture !== undefined && (e.visibility & 2) !== 0).length);
    // } development only
  }
  return layout;
}

export function pipelineLayout(cache: PipelineCache, key: string, layouts: GPUBindGroupLayout[]): GPUPipelineLayout {
  let layout = cache.pipelineLayouts.get(key);
  if (!layout) {
    layout = cache.device.createPipelineLayout({ label: key, bindGroupLayouts: layouts });
    cache.pipelineLayouts.set(key, layout);
    // development only {
    // A material's shaders (the forward keys) may pass the 16 textures every device takes where this one takes more:
    // said once, so that the author of a game learns it on the desktop.
    const n = layouts.reduce((sum, l) => sum + (fragmentTextures.get(l) ?? 0), 0);
    if (n > 16 && key.startsWith('forward') && !toldTextures) {
      toldTextures = true;
      console.warn(`[zorza] a material's shader samples ${n} textures (${key}), which this device takes. A device that takes only 16 in one stage draws such a material without some of its maps, or refuses it`);
    }
    // } development only
  }
  return layout;
}

/** Asynchronous creation so the driver compiles off the main thread during load. */
export function renderPipeline(cache: PipelineCache, key: string, desc: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
  let p = cache.renderPipelines.get(key);
  if (!p) {
    if (cache.frozen && cache.loading === 0) cache.lateCreations++;
    cache.pipelineCount++;
    p = compilePipeline(cache.device, key, desc);
    cache.renderPipelines.set(key, p);
    watch?.(cache, key, p);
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

/**
 * How a pass's init issues each of its pipelines (with the shader module it needs): at once, or later, one at a time
 * (renderer.ts ensureEffects spreads the effects nobody asked for over frames). Settles with the pipeline.
 */
export type Issue = <T>(make: () => Promise<T>) => Promise<T>;
export const issueNow: Issue = (make) => make();

/**
 * A deferred load issues its modules synchronously, sometimes after the scene has already collected its reports.
 * Take only the reports this call produced before yielding to the next load. Prefer the WGSL diagnostic to a
 * pipeline rejection, and keep both promises observed even when both fail.
 */
export function issueChecked<T>(cache: PipelineCache, make: () => Promise<T>): Promise<T> {
  const first = cache.checks.length;
  beginLoad(cache);
  let made: Promise<T>;
  try { made = make(); } catch (error) { made = Promise.reject(error); } finally { endLoad(cache); }
  made.catch(() => {});
  return Promise.all(cache.checks.splice(first)).then(() => made);
}
