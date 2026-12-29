// The WebGPU half of zorzajs/tone (tone.ts). The meter swaps the exposure pass's pipeline in the post chain of each
// frame it sees; the film curve gives the scene an output pipeline of its own, composed with its screen hook when it has
// one, through the field the output pass already reads for that hook.

import { EXPOSURE_WEIGHTED_TRANSPARENT_WGSL, EXPOSURE_WEIGHTED_WGSL } from '../../shaders/exposure-weighted.wgsl.ts';
import outputWgsl, { OUTPUT_TRANSPARENT_WGSL } from '../../shaders/output.wgsl.ts';
import { editText } from '../../shaders/edit-text.ts';
import { fail } from '../core/assert.ts';
import {
  beginLoad, bindGroupLayout, endLoad, issueChecked, pipelineLayout, renderPipeline, shaderModule, type PipelineCache,
} from '../gpu/pipeline-cache.ts';
import { COUNT_NONE, record, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import { createBufferWithData } from '../gpu/resources-webgpu.ts';
import { addFrameHook } from './frame-hooks.ts';
import { SCREEN_PARAMS_GROUP } from './hook-core.ts';
import type { PostChain } from './post-chain.ts';
import { postFloat } from './post-floats.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { checkScreenHookCompiles, composeScreenHook, OUTPUT_ENTRY_ANCHOR, type ScreenHookDef } from './screen-hooks.ts';
import type { SceneScreen } from './screen-output.ts';
import type { FilmDef, FilmHalf, MeterValues } from './tone-shared.ts';

const FRAGMENT = 2;
const STRENGTH = postFloat('adapt.w'), CENTER = postFloat('dof.w');

/** post-exposure-pass.ts's own layout, which the cache holds under this name: its bind groups serve both pipelines. */
function meterLayout(cache: PipelineCache): GPUBindGroupLayout {
  return bindGroupLayout(cache, 'post.exposure.group0', [
    { binding: 0, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 1, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 2, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 3, visibility: FRAGMENT, buffer: { type: 'storage' } },
  ]);
}

/** Loads the weighted meter and draws `scene`'s frames with it; the returned call gives every chain its own back. */
export async function attachMeter(r: Renderer, scene: RenderScene, values: MeterValues): Promise<() => void> {
  const cache = r.cache, name = `post.exposure.weighted${r.transparent ? '.transparent' : ''}`;
  let made: Promise<GPURenderPipeline>;
  beginLoad(cache);
  try {
    const module = shaderModule(cache, name, r.transparent ? EXPOSURE_WEIGHTED_TRANSPARENT_WGSL : EXPOSURE_WEIGHTED_WGSL);
    made = renderPipeline(cache, name, {
      layout: pipelineLayout(cache, 'post.exposure', [meterLayout(cache)]),
      vertex: { module, entryPoint: 'vs_fullscreen' },
      fragment: { module, entryPoint: 'fs_exposure', targets: [{ format: 'r8unorm', writeMask: 0 }] },
      primitive: { topology: 'triangle-list' },
    });
  } finally {
    endLoad(cache);
  }
  const pipeline = await made;
  /** The chains drawn with it: the stock pipeline each had, and the entry in its scope that forgets it. */
  const stock = new Map<PostChain, { pipeline: GPURenderPipeline; mem: GpuMemory; gone: OwnedGpuObject }>();
  let live = true;
  const unhook = addFrameHook(scene as never, (backend) => {
    const { post: chain, mem } = backend as Renderer, pass = chain.exposure;
    if (pass === null) return;
    if (pass.pipeline !== pipeline) {
      // A view list's chains go with its scope: held here, they would outlive every released list.
      if (!stock.has(chain)) {
        const gone = record(mem, { label: 'exposure meter', destroy: () => stock.delete(chain) } as unknown as OwnedGpuObject, COUNT_NONE, 0);
        stock.set(chain, { pipeline: pass.pipeline, mem, gone });
      }
      chain.exposure = { ...pass, pipeline };
      // The next metering snaps, as when the effect is turned on: the old state was corrected in full.
      chain.exposureOn = false;
    }
    chain.f32[STRENGTH] = values.strength;
    chain.f32[CENTER] = values.centerWeight;
  }, () => {
    live = false;
    for (const [chain, { pipeline: original, mem, gone }] of stock) {
      mem.owned.delete(gone);
      if (chain.exposure?.pipeline !== pipeline) continue;
      chain.exposure = { ...chain.exposure, pipeline: original };
      chain.exposureOn = false;
    }
    stock.clear();
  });
  return () => { if (live) unhook(); };
}

/** fs_output's tone mapping, which the film curve takes the place of. */
const MAP_LINE = '  if (!displayColor) { srgb = sceneToDisplay(hdr, expo, post.mode.x); }\n';

/** The output module `base` (with the scene's screen hook composed in, if any) drawing through `film`. */
export function composeFilm(base: string, film: FilmDef): string {
  const p = film.params.length > 0;
  const fields = film.params.map(q => `filmValues[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`);
  const text = `// ---- film curve
${p ? `struct FilmParams { ${film.params.map(q => `${q.name}: ${q.type}`).join(', ')} }
@group(${SCREEN_PARAMS_GROUP}) @binding(1) var<uniform> filmValues: array<vec4f, ${film.blocks}>;\n` : ''}
${film.wgsl}

fn filmed(color: vec3f) -> vec3f {
  return linearToSrgb(clamp(film(color${p ? `, FilmParams(${fields.join(', ')})` : ''}), vec3f(0.0), vec3f(1.0)));
}

`;
  return editText(base, [
    [OUTPUT_ENTRY_ANCHOR, `${text}${OUTPUT_ENTRY_ANCHOR}`, 1],
    [MAP_LINE, '  if (!displayColor) { srgb = filmed(max(hdr * expo, vec3f(0.0))); }\n', 1],
  ], 'film curve');
}

let films = 0;

/** Compiles the scene's output pipeline with the film curve. `mem`: the curve's own scope. */
export async function attachFilm(r: Renderer, scene: RenderScene, mem: GpuMemory, film: FilmDef): Promise<FilmHalf> {
  const { device, cache, output } = r;
  const owner = scene as { screen: SceneScreen | null };
  const before = owner.screen;
  const hook = before !== null && !before.values.def.depth ? before.values.def : null;
  const stock = output.transparent ? OUTPUT_TRANSPARENT_WGSL : outputWgsl;
  const clash = hook?.module.decls.find(d => !d.env && film.module.decls.some(f => !f.env && f.name === d.name));
  if (clash !== undefined) fail(`createFilmCurve: '${clash.name}' is also a name of the scene's screen hook; rename it`);
  // The source alone first, so that the device's messages have its own line numbers.
  const struct = film.params.length > 0 ? `struct FilmParams { ${film.params.map(q => `${q.name}: ${q.type}`).join(', ')} }\n` : '';
  await checkScreenHookCompiles(device, { name: 'film curve', wgsl: film.wgsl, params: [], depth: false } as unknown as ScreenHookDef, struct);
  const entries: GPUBindGroupLayoutEntry[] = [];
  const hookBlock = hook !== null && hook.blocks > 0, filmBlock = film.blocks > 0;
  if (hookBlock) entries.push({ binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } });
  if (filmBlock) entries.push({ binding: 1, visibility: FRAGMENT, buffer: { type: 'uniform' } });
  const name = `output.film.${films++}`, pipelineKey = `${name}.${output.canvasFormat}`;
  const key = `output.film${hookBlock ? '.hook' : ''}${filmBlock ? '.params' : ''}`;
  const layout = entries.length > 0 ? bindGroupLayout(cache, key, entries) : null;
  // Its own text under a name of its own: nothing else would find them, so they leave the cache with the curve.
  const drop = (): void => { cache.shaderModules.delete(name); cache.renderPipelines.delete(pipelineKey); };
  const made = issueChecked(cache, () => {
    const module = shaderModule(cache, name, composeFilm(hook === null ? stock : composeScreenHook(stock, hook), film));
    return renderPipeline(cache, pipelineKey, {
      layout: layout === null ? pipelineLayout(cache, 'output', [output.layout]) : pipelineLayout(cache, key, [output.layout, layout]),
      vertex: { module, entryPoint: 'vs_fullscreen' },
      fragment: { module, entryPoint: 'fs_output', targets: [{ format: output.canvasFormat }] },
      primitive: { topology: 'triangle-list' },
    });
  });
  made.catch(drop);
  const pipeline = await made;
  const buffer = filmBlock
    ? createBufferWithData(device, mem, 'film.params', film.data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST) : null;
  const bindings: GPUBindGroupEntry[] = [];
  if (hookBlock) bindings.push({ binding: 0, resource: { buffer: before!.buffer! } });
  if (buffer !== null) bindings.push({ binding: 1, resource: { buffer } });
  const group = layout === null ? null : device.createBindGroup({ label: name, layout, entries: bindings });
  // Without a hook of its own the scene gets an empty record: what the frame reads of a screen hook, and nothing more.
  const screen: SceneScreen = {
    pipeline, group,
    values: before?.values ?? { def: { name: 'film curve', depth: false } as ScreenHookDef, data: new Float32Array(0), dirty: false },
    buffer: before?.buffer ?? null,
    depthPass: before?.depthPass ?? null,
  };
  return {
    use(on) { owner.screen = on ? screen : before; },
    write() { if (buffer !== null) device.queue.writeBuffer(buffer, 0, film.data); },
    release() { owner.screen = before; drop(); },
  };
}
