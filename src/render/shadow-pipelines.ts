// Depth-only pipelines for shadow maps, created with the forward pipelines at
// load (through the same cache) when the tier has shadows:
//   depth[variant]  indexed like the forward pipelines (forward-pipelines.ts:
//                   index × 12 + base variant; the feature word matters here
//                   only through its morph bit), so
//                   the static chunks' forward draw lists and the dynamic state
//                   order are replayed unchanged. Every
//                   variant draws both faces (thin single-sided geometry must
//                   still cast) with a slope-scaled bias that pushes occluder
//                   depth away from the light (negative under reverse-Z).
//                   Opaque variants are vertex-only; mask variants alpha-test.
//                   Blend variants are never used (blended surfaces do not cast).
//                   Stretched casters (feature word bit 30) take the stretch
//                   depth pipelines; their mirror twins (bit 31) the same ones,
//                   since no depth pipeline culls a face, so winding does not
//                   matter to shadows.
//   clear           a tile back to depth 0 (reverse-Z far) under a viewport.

import { PipelineTable } from './pipeline-table.ts';
import {
  shadowDepthMorphStretchWgsl, shadowDepthMorphWgsl, shadowDepthStretchWgsl, shadowDepthWgsl, shadowTileWgsl,
} from '../../shaders/shadow.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { SHADOW_CONSTANT_BIAS } from './shadow-views.ts';
import { vertexBufferLayout } from './vertex-layout.ts';
import { ALPHA_MASK } from './materials.ts';
import { LAYOUT_SKINNED } from './meshes.ts';
import { FEATURE_MORPH, FEATURE_STRETCH, hookGroupOf } from './materials.ts';
import {
  BASE_VARIANTS, baseVariant, DEPTH_FORMAT, ensureMorphLayouts, FEATURE_INDEX_FIRST, materialLayoutFor, PIPELINE_VARIANTS,
  type ForwardPipelines,
} from './forward-pipelines.ts';
import { FEATURE_INDICES } from './forward-variants.ts';
import { hookStreamLayout, isShaderDef, type HookDef } from './hook-core.ts';
import { hookTools } from './hook-tools.ts';

const VERTEX = 1;

// Caster-side bias (shadow-views.ts, shared with the WebGL 2 depth pass).
export { SHADOW_CONSTANT_BIAS };

export interface ShadowPipelines {
  /** Group 0 of the depth pipelines: one uniform view matrix. */
  readonly viewLayout: GPUBindGroupLayout;
  /**
   * By forward variant (pipeline-table.ts): the variants of words that are their own index from the
   * start, those of words the engine's table gives an index to by fillShadowDepth.
   */
  readonly depth: PipelineTable;
  /** The depth pipelines by base variant (12; four distinct). */
  readonly byBase: readonly GPURenderPipeline[];
  /** Feature indices from FEATURE_INDEX_FIRST whose depth pipelines are set (fillShadowDepth). */
  filled: number;
  readonly clear: GPURenderPipeline;
  readonly cache: PipelineCache;
  readonly forward: ForwardPipelines;
  /** Settles when the four morph depth pipelines exist; null until a scene with morph targets asks. */
  morphReady: Promise<void> | null;
  /** The morph depth pipelines by base variant (12), once morphReady has settled. */
  readonly morphDepth: GPURenderPipeline[];
  /** Settles when the stretch depth pipelines exist (4, and 4 for morph targets); null until a scene with stretched instances asks. */
  stretchReady: Promise<void> | null;
  morphStretchReady: Promise<void> | null;
  /** The stretch depth pipelines by base variant (12), and those of casters with morph targets, once ready. */
  readonly stretchDepth: GPURenderPipeline[];
  readonly morphStretchDepth: GPURenderPipeline[];
  /**
   * Per hook id and stretch bit: its depth pipelines by base variant (12), from the depth module
   * with the hook composed (hooks.ts hookDepthWgsl), once its promise in hookReady has settled.
   */
  readonly hookDepth: Map<number, GPURenderPipeline[]>;
  readonly hookReady: Map<number, Promise<void>>;
  /** Custom indices from FEATURE_INDICES whose depth pipelines are set (fillShadowDepth). */
  filledCustom: number;
}

// No slope bias on the casters, on either backend: the receivers' offset towards the light scales with their slope
// instead (shaders/shadow-sample.wgsl.ts, shaders/gl/shadow-sample.glsl.ts), which a caster nearly edge-on to the light
// cannot push out of reach.
const DEPTH_STATE: GPUDepthStencilState = {
  format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'greater-equal',
  depthBias: SHADOW_CONSTANT_BIAS, depthBiasSlopeScale: 0, depthBiasClamp: 0,
};

/**
 * The depth pipeline of every variant in [from, to): four distinct ones, {static, skinned} × {opaque, mask}, from
 * `module` (entry points named with `suffix`) under `layout`.
 */
function depthJobs(
  cache: PipelineCache, module: GPUShaderModule, layout: GPUPipelineLayout, suffix: string, from: number, to: number, nameSuffix = suffix,
  stream: GPUVertexBufferLayout | null = null, maskEntry = 'fs_depth_mask',
): Promise<GPURenderPipeline>[] {
  const distinct = new Map<string, Promise<GPURenderPipeline>>();
  const jobs: Promise<GPURenderPipeline>[] = [];
  for (let variant = from; variant < to; variant++) {
    const base = baseVariant(variant);
    const vlayout = (base / 6) | 0;
    const alpha = ((base % 6) / 2) | 0;
    const skinned = vlayout === LAYOUT_SKINNED;
    const mask = alpha === ALPHA_MASK;
    const name = `shadow.depth.${skinned ? 'skinned' : 'static'}.${mask ? 'mask' : 'opaque'}${nameSuffix ? `.${nameSuffix}` : ''}`;
    let job = distinct.get(name);
    if (!job) {
      job = renderPipeline(cache, name, {
        layout,
        vertex: {
          module, entryPoint: (skinned ? 'vs_depth_skinned' : 'vs_depth_static') + (suffix ? `_${suffix}` : ''),
          buffers: stream === null ? [vertexBufferLayout(skinned ? 'skinned' : 'static')] : [vertexBufferLayout(skinned ? 'skinned' : 'static'), stream],
        },
        fragment: mask ? { module, entryPoint: maskEntry, targets: [] } : undefined,
        primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
        depthStencil: DEPTH_STATE,
      });
      distinct.set(name, job);
    }
    jobs.push(job);
  }
  return jobs;
}

export async function createShadowPipelines(cache: PipelineCache, forward: ForwardPipelines): Promise<ShadowPipelines> {
  const depthModule = shaderModule(cache, 'shadow.depth', shadowDepthWgsl);
  const tileModule = shaderModule(cache, 'shadow.tile', shadowTileWgsl);
  const viewLayout = bindGroupLayout(cache, 'shadow.view', [{ binding: 0, visibility: VERTEX, buffer: { type: 'uniform' } }]);
  const layout = pipelineLayout(cache, 'shadow.depth', [viewLayout, forward.materialLayout, forward.drawLayout]);
  // Four distinct pipelines: {static, skinned} × {opaque, mask}; variants map onto them through their base variant, so
  // the table is built from the 12 base variants and spread over every variant number, not by walking all of them.
  // Variants of words with an index from the engine's table get theirs from fillShadowDepth (and those of meshes with
  // morph targets from ensureShadowMorph's pipelines), once a scene has such a word.
  const jobs = depthJobs(cache, depthModule, layout, '', 0, BASE_VARIANTS);
  const tileState: GPUDepthStencilState = { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'always' };
  const [clear, ...byBase] = await Promise.all([
    renderPipeline(cache, 'shadow.clear', {
      layout: pipelineLayout(cache, 'shadow.clear', []),
      vertex: { module: tileModule, entryPoint: 'vs_tile' },
      primitive: { topology: 'triangle-list' },
      depthStencil: tileState,
    }),
    ...jobs,
  ]);
  // The variants of the words that are their own index take their base variant's pipeline without being stored
  // (pipeline-table.ts); the custom range stays empty.
  const depth = new PipelineTable(PIPELINE_VARIANTS, byBase);
  return {
    viewLayout, depth, byBase, filled: FEATURE_INDEX_FIRST, clear, cache, forward, morphReady: null, morphDepth: [],
    stretchReady: null, morphStretchReady: null, stretchDepth: [], morphStretchDepth: [],
    hookDepth: new Map(), hookReady: new Map(), filledCustom: FEATURE_INDICES,
  };
}

/**
 * The depth pipelines of a hook's casters: with a vertex hook, four from the depth module with it composed (the
 * shadow follows the deformed mesh, at the frame's time); without one, the engine's (a surface hook does not reach the
 * depth pass yet). Made once per hook, by the first scene whose hooked materials cast shadows, while it loads.
 */
export async function ensureShadowHook(sp: ShadowPipelines, def: HookDef, stretched = false): Promise<void> {
  const ordinary = hookDepth(sp, def, false);
  if (!stretched || isShaderDef(def)) return ordinary;
  await Promise.all([ordinary, hookDepth(sp, def, true)]);
}

// Mirrored casters share the stretch pipeline. Depth never culls a face.
function hookDepth(sp: ShadowPipelines, def: HookDef, stretch: boolean): Promise<void> {
  const key = def.id * 2 + Number(stretch);
  let ready = sp.hookReady.get(key);
  if (ready === undefined) {
    // The material's group 1 for the hook (materials.ts hookGroupOf): the engine's, or one that also makes the hook
    // block visible to the vertex stage and binds the hook's textures, which the shadow pass binds as the forward does.
    const group = hookGroupOf(def);
    if (!def.vertex && group === 0) {
      ready = (stretch ? ensureShadowStretch(sp, false) : Promise.resolve()).then(() => {
        sp.hookDepth.set(key, stretch ? sp.stretchDepth : [...sp.byBase]);
      });
    } else {
      // A surface hook alone does not reach the depth pass, but its materials' groups have its layout: the engine's depth
      // text is compiled again with that layout.
      // A rung-2 definition's casters: the depth text with its vertex program and entry points appended (material-shaders.ts).
      const shader = isShaderDef(def) ? def : null;
      const text = stretch ? shadowDepthStretchWgsl : shadowDepthWgsl;
      const suffix = stretch ? '.stretch' : '';
      const module = shader !== null ? shaderModule(sp.cache, `shadow.depth.shader${def.id}`, hookTools().shaders.shaderDepthWgsl(shadowDepthWgsl, shader))
        : def.vertex ? shaderModule(sp.cache, `shadow.depth.hook${def.id}${suffix}`, hookTools().hooks.hookDepthWgsl(text, def))
        : shaderModule(sp.cache, 'shadow.depth' + suffix, text);
      const layout = pipelineLayout(sp.cache, group === 0 ? 'shadow.depth' : `shadow.depth.hook${group === 4 ? '' : `.g${group}`}`, [
        sp.viewLayout, group === 0 ? sp.forward.materialLayout : materialLayoutFor(sp.forward, group), sp.forward.drawLayout,
      ]);
      // A hook that reads mesh vertex attributes takes its stream at slot 1, as its forward pipelines do. A masked
      // definition's casters meet its coverage (fs_depth_shader_mask).
      // A vertex hook composes the scale into the base entries. A surface-only hook uses the stock stretch entries.
      const entry = shader !== null ? 'shader' : stretch && !def.vertex ? 'stretch' : '';
      const jobs = depthJobs(sp.cache, module, layout, entry, 0, BASE_VARIANTS, `${shader !== null ? 'shader' : 'hook'}-${def.name}${suffix}`,
        def.attributes.length > 0 ? hookStreamLayout(def) : null, shader?.shader.blend === 'mask' ? 'fs_depth_shader_mask' : 'fs_depth_mask');
      ready = Promise.all(jobs).then(pipelines => { sp.hookDepth.set(key, pipelines); });
    }
    sp.hookReady.set(key, ready);
  }
  return ready;
}

/**
 * The depth pipelines of the variants of meshes with morph targets (4 more: shadows/morph module, the forward
 * morph draw group), made once by the first scene with such a mesh, while it loads.
 */
export function ensureShadowMorph(sp: ShadowPipelines): Promise<void> {
  if (sp.morphReady === null) {
    const module = shaderModule(sp.cache, 'shadow.depth.morph', shadowDepthMorphWgsl);
    const drawLayout = ensureMorphLayouts(sp.forward);
    const layout = pipelineLayout(sp.cache, 'shadow.depth.morph', [sp.viewLayout, sp.forward.materialLayout, drawLayout]);
    // One per base variant; four distinct pipelines.
    const jobs = depthJobs(sp.cache, module, layout, 'morph', 0, BASE_VARIANTS);
    sp.morphReady = Promise.all(jobs).then(pipelines => { for (let b = 0; b < BASE_VARIANTS; b++) sp.morphDepth[b] = pipelines[b]; });
  }
  return sp.morphReady;
}

/**
 * The depth pipelines of stretched casters (shadows/stretch module; with `morph`, those of stretched casters with
 * morph targets, under the morph draw group), made once by the first scene that has such content, while it loads.
 * Their mirror twins draw with the same ones: depth pipelines cull no face.
 */
export function ensureShadowStretch(sp: ShadowPipelines, morph: boolean): Promise<void> {
  if (!morph && sp.stretchReady === null) {
    const module = shaderModule(sp.cache, 'shadow.depth.stretch', shadowDepthStretchWgsl);
    const layout = pipelineLayout(sp.cache, 'shadow.depth', [sp.viewLayout, sp.forward.materialLayout, sp.forward.drawLayout]);
    const jobs = depthJobs(sp.cache, module, layout, 'stretch', 0, BASE_VARIANTS);
    sp.stretchReady = Promise.all(jobs).then(pipelines => { for (let b = 0; b < BASE_VARIANTS; b++) sp.stretchDepth[b] = pipelines[b]; });
  }
  if (morph && sp.morphStretchReady === null) {
    const module = shaderModule(sp.cache, 'shadow.depth.morph.stretch', shadowDepthMorphStretchWgsl);
    const drawLayout = ensureMorphLayouts(sp.forward);
    const layout = pipelineLayout(sp.cache, 'shadow.depth.morph', [sp.viewLayout, sp.forward.materialLayout, drawLayout]);
    const jobs = depthJobs(sp.cache, module, layout, 'morph_stretch', 0, BASE_VARIANTS);
    sp.morphStretchReady = Promise.all(jobs).then(pipelines => { for (let b = 0; b < BASE_VARIANTS; b++) sp.morphStretchDepth[b] = pipelines[b]; });
  }
  return (morph ? sp.morphStretchReady : sp.stretchReady)!;
}

/**
 * Points the variants of every word the engine's table has given an index since the last call (forward-pipelines.ts
 * featureIndex) at their depth pipelines, so the shadow views replay the forward lists' draws of them: those of meshes
 * with morph targets at the morph depth pipelines, which a scene with such a mesh has awaited (ensureShadowMorph)
 * before it calls this, and those of stretch twin rows (and their mirrors) at the stretch ones (ensureShadowStretch).
 * Load time.
 */
export function fillShadowDepth(sp: ShadowPipelines): void {
  const table = sp.forward.features;
  // A concurrent or rejected load can reserve a word before its depth module is ready. Fill later
  // entries now, but keep the cursor at the first gap so the original load or a retry can finish it.
  for (let i = sp.filled; i < table.next; i++) {
    const word = table.words[i];
    const morph = (word & FEATURE_MORPH) !== 0, stretch = (word & FEATURE_STRETCH) !== 0;
    const source = stretch ? (morph ? sp.morphStretchDepth : sp.stretchDepth) : morph ? sp.morphDepth : sp.byBase;
    if (source.length === 0) continue;
    for (let b = 0; b < BASE_VARIANTS; b++) sp.depth.set(i * BASE_VARIANTS + b, source[b]);
    if (i === sp.filled) sp.filled++;
  }
  // Hooked words: the hook's depth pipelines, which a scene whose hooked materials cast has awaited (ensureShadowHook).
  // A hook that casts no shadow leaves its variants without one: its items never reach the depth pass.
  for (let i = sp.filledCustom; i < table.customNext; i++) {
    const id = table.customHook[i - FEATURE_INDICES];
    if (sp.forward.hooks.list[id]!.castShadows) {
      const stretch = (table.words[i] & FEATURE_STRETCH) !== 0;
      const source = sp.hookDepth.get(id * 2 + Number(stretch));
      if (source === undefined) continue;
      for (let b = 0; b < BASE_VARIANTS; b++) sp.depth.set(i * BASE_VARIANTS + b, source[b]);
    }
    if (i === sp.filledCustom) sp.filledCustom++;
  }
}
