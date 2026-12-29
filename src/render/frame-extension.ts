// Frame sets with a group 0 of their own: how an optional entry gives a scene's forward variants more bindings there
// (zorzajs/decals). An extension is a frame set bit, the bindings it adds and its edit of the forward modules; a scene
// may take several, and its set holds the bits of those it has. The engine's start loads none of this.
//
// extendFrame compiles the set's variants, then points the scene's draw resources at them and at a group made from the
// entries the engine made its own from, and records the static bundles again, all while the scene loads. Whatever
// compiles a variant for such a set later (an edit, the direct way, an upscaler's biased texts) comes through
// ensureForwardVariants, which asks ForwardPipelines.alt for the pipelines to compile with.

import { fail } from '../core/assert.ts';
import { beginLoad, endLoad, pipelineLayout, bindGroupLayout, type PipelineCache } from '../gpu/pipeline-cache.ts';
import {
  CLEARCOAT_TEXTURES, FRAME_GROUP, GLASS_TEXTURES, hookTextureBindings, layoutEntries, MATERIAL_GROUP, SPECULAR_TEXTURES, TARGETS_GROUP, VOLUME_FADE_GROUP, VOLUME_GLASS_GROUP,
  type BindingDef,
} from './bindings.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { DrawList, DrawResources } from './draw-list.ts';
import { FRAME_NO_SHADOWS, FRAME_VOLUME_FADE, FRAME_VOLUME_GLASS } from './forward-frame.ts';
import { DEPTH_FORMAT, ensureForwardVariants, ensureMorphLayouts, pipelinesFor, type ForwardPipelines } from './forward-pipelines.ts';
import {
  FEATURE_GLASS, FEATURE_GLASS_FALLBACK, FEATURE_VOLUME_FADE, GROUP_ABSENT_SHIFT, GROUP_CLEARCOAT, GROUP_GLASS, GROUP_SPECULAR, groupFeatures, hookGroupOf, optional,
  type MaterialSet,
} from './materials.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { joinSceneLine } from './scene-line.ts';

export interface FrameExtension {
  /** Its bit of the frame set, one that neither the sets of forward-frame.ts and cutoff.ts nor another extension has. */
  readonly bit: number;
  /** What a refusal calls it, such as 'the decals'. */
  readonly label: string;
  /** Names its group layout. */
  readonly name: string;
  /** What it adds to group 0: bindings past the engine's, none that another extension takes. */
  readonly bindings: readonly GPUBindGroupLayoutEntry[];
  /** `code`, a forward module's composed WGSL, with the feature in; null where the module does not take it. */
  module(label: string, code: string): string | null;
  /** The descriptor of a pipeline over a module it edited, where it changes any. */
  pipeline?(d: GPURenderPipelineDescriptor): GPURenderPipelineDescriptor;
}

/** The engine's device, compiling forward modules with `active`'s edits in. */
function editingDevice(real: GPUDevice, active: readonly FrameExtension[]): GPUDevice {
  const edited = new WeakMap<GPUShaderModule, readonly FrameExtension[]>();
  return {
    queue: real.queue, limits: real.limits, features: real.features,
    createShaderModule: (d: GPUShaderModuleDescriptor) => {
      let code = d.code;
      const took = active.filter((extension) => {
        const next = extension.module(d.label ?? '', code);
        if (next === null) return false;
        code = next;
        return true;
      });
      const module = real.createShaderModule({ label: d.label, code });
      edited.set(module, took);
      return module;
    },
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => {
      const took = d.fragment === undefined ? undefined : edited.get(d.fragment.module);
      return real.createRenderPipelineAsync(took?.reduce((made, extension) => extension.pipeline?.(made) ?? made, d) ?? d);
    },
    createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => real.createBindGroupLayout(d),
    createPipelineLayout: (d: GPUPipelineLayoutDescriptor) => real.createPipelineLayout(d),
  } as unknown as GPUDevice;
}

/**
 * A cache with modules, pipelines and pipeline layouts of its own (their names are those of `base`'s, their contents
 * are not) that shares the group layouts, the load bracket and the counts.
 */
function ownCache(base: PipelineCache, device: GPUDevice): PipelineCache {
  return {
    device, shaderModules: new Map(), renderPipelines: new Map(), pipelineLayouts: new Map(),
    bindGroupLayouts: base.bindGroupLayouts, checks: base.checks,
    get frozen() { return base.frozen; }, set frozen(v) { base.frozen = v; },
    get loading() { return base.loading; }, set loading(v) { base.loading = v; },
    get lateCreations() { return base.lateCreations; }, set lateCreations(v) { base.lateCreations = v; },
    get pipelineCount() { return base.pipelineCount; }, set pipelineCount(v) { base.pipelineCount = v; },
  };
}

/**
 * ForwardPipelines.alt over `extensions`: for a frame set with any of their bits, `fp` with a cache and a group-0 layout
 * of its own; everything else (the tables by frame set, the loaders' text edits) is read through from `fp`.
 */
function alternative(extensions: readonly FrameExtension[]): (fp: ForwardPipelines, frame: number) => ForwardPipelines {
  const made = new WeakMap<ForwardPipelines, Map<number, ForwardPipelines>>();
  return (fp, frame) => {
    const active = extensions.filter((extension) => (frame & extension.bit) !== 0);
    if (active.length === 0) return fp;
    let sets = made.get(fp);
    if (sets === undefined) made.set(fp, sets = new Map());
    const mask = active.reduce((bits, extension) => bits | extension.bit, 0);
    let wrapped = sets.get(mask);
    if (wrapped !== undefined) return wrapped;
    const cache = ownCache(fp.cache, editingDevice(fp.cache.device, active));
    const frameLayout = bindGroupLayout(cache, `forward.frame.${active.map((extension) => extension.name).join('.')}`, [
      ...layoutEntries(FRAME_GROUP), ...active.flatMap((extension) => extension.bindings),
    ]);
    const layout = pipelineLayout(cache, 'forward', [frameLayout, fp.materialLayout, fp.drawLayout]);
    wrapped = Object.create(fp, {
      alt: { value: undefined },
      cache: { value: cache },
      frameLayout: { value: frameLayout },
      layout: { value: layout },
      // The morph layouts are `fp`'s to make; this set's pipeline layout over them is its own.
      morphDrawLayout: { get: () => ensureMorphLayouts(fp) },
      morphLayout: { get: () => pipelineLayout(cache, 'forward.morph', [frameLayout, fp.materialLayout, ensureMorphLayouts(fp)]) },
    }) as ForwardPipelines;
    sets.set(mask, wrapped);
    return wrapped;
  };
}

/** The extensions of an engine, by its pipelines, in the order of their bits: the order of their edits. */
const installed = new WeakMap<ForwardPipelines, FrameExtension[]>();
/** What each extension of a scene added to its group 0. */
const added = new WeakMap<RenderScene, Map<number, readonly GPUBindGroupEntry[]>>();

/** The textures of an extension's entries: they are the fragment stage's. */
const ownTextures = (extension: FrameExtension): number => extension.bindings.filter((entry) => entry.texture !== undefined).length;

/** The textures of `defs` the fragment stage samples. */
const textures = (defs: readonly BindingDef[]): number => defs.filter((b) => b.entry.texture !== undefined && (b.visibility & 2) !== 0).length;

/** The textures of group 1 for a set of group features, as materialLayoutFor (forward-pipelines.ts) lays it out. */
function materialTextures(features: number): number {
  // Less the maps glass does not sample (GROUP_ABSENT_SHIFT).
  const maps = [...(features & GROUP_SPECULAR ? SPECULAR_TEXTURES : []), ...(features & GROUP_GLASS ? GLASS_TEXTURES : []), ...(features & GROUP_CLEARCOAT ? CLEARCOAT_TEXTURES : [])]
    .filter((_, k) => !((features >>> (GROUP_ABSENT_SHIFT + k)) & 1));
  return textures(MATERIAL_GROUP) + textures(maps) + textures(optional.m?.bindings(features) ?? []) + textures(hookTextureBindings(features));
}

/** What of a material decides how many textures its pipelines sample: a scene's material set, or an edit's tables. */
type Words = Pick<MaterialSet, 'featuresOf' | 'features2Of' | 'hookOf'>;

/**
 * Fails, naming `who` and the material, where a pipeline of one of `slots` would sample more textures than a fragment
 * stage takes once `extensions` add theirs to group 0. Every pipeline of the frame set has them in its layout.
 */
function checkTextures(
  r: Renderer, words: Words, names: readonly string[], slots: Iterable<number>, frame: number, extensions: readonly FrameExtension[], who: string, first?: number,
): void {
  const limit = r.device.limits.maxSampledTexturesPerShaderStage ?? 16;
  const shared = textures(FRAME_GROUP) + extensions.reduce((n, extension) => n + ownTextures(extension), 0);
  let k = 0;
  for (const i of slots) {
    const word = words.featuresOf[i], h = words.hookOf?.[i] ?? 0, hook = h === 0 ? null : r.forward.hooks.list[h]!;
    let n = shared + materialTextures(groupFeatures(word, words.features2Of[i]) | (hook === null ? 0 : hookGroupOf(hook)));
    if ((word & FEATURE_GLASS) !== 0 && (word & FEATURE_GLASS_FALLBACK) === 0) n += textures((frame & FRAME_VOLUME_GLASS) !== 0 ? VOLUME_GLASS_GROUP : TARGETS_GROUP);
    if ((word & FEATURE_VOLUME_FADE) !== 0 && (frame & FRAME_VOLUME_FADE) !== 0) n += textures(VOLUME_FADE_GROUP);
    else if (hook?.sceneDepth) n++;
    const id = first === undefined ? i : first + k;
    k++;
    if (n <= limit) continue;
    const adding = extensions.map((extension) => extension.label).join(' and ');
    // The material group's own textures are bound with or without maps: only what is beyond them can be given up.
    const own = materialTextures(groupFeatures(word, words.features2Of[i]) | (hook === null ? 0 : hookGroupOf(hook))) > textures(MATERIAL_GROUP);
    const help = own ? 'give up one of its maps' : `it has no map to give up, so draw it without ${adding}${(word & FEATURE_GLASS) !== 0 && (frame & FRAME_VOLUME_GLASS) !== 0 ? ' or without volumetric glass' : ''}`;
    fail(`${who}: material ${id} (${names[i]}) would sample ${n} textures with ${adding}, more than the ${limit} one shader stage takes here; ${help}`);
  }
}

/** The variants a table holds. */
function variantsOf(fp: ForwardPipelines, frame: number): number[] {
  const out: number[] = [];
  pipelinesFor(fp, frame).pages.forEach((page, p) => page.forEach((pipeline, i) => {
    if (pipeline !== undefined) out.push(p * 256 + i);
  }));
  return out;
}

/** Points everything that draws the scene's forward variants at `frame`'s pipelines and `group`, and records the chunks again. */
function swap(r: Renderer, scene: RenderScene, frame: number, group: GPUBindGroup): void {
  const pipelines = pipelinesFor(r.forward, frame);
  const world = scene.world, statics = scene.edits?.statics;
  const holders = new Set<object>([scene.dynamicResources, world.resources]);
  for (const resources of statics?.chunkResources ?? []) if (resources !== undefined) holders.add(resources);
  // What an edit records its chunks with.
  if (statics !== undefined) holders.add(statics.world);
  for (const holder of holders) Object.assign(holder, { pipelines, frameBindGroup: group } satisfies Partial<DrawResources>);
  // scene.frameBindGroup stays: the pipelines of particles and lines are made for the engine's layout of group 0.
  Object.assign(scene, { frameSet: frame });
  const record = (list: DrawList, label: string, resources: DrawResources, colorFormats = [scene.colorFormat]): GPURenderBundle[] => {
    const encoder = r.device.createRenderBundleEncoder({ label, colorFormats, depthStencilFormat: DEPTH_FORMAT, sampleCount: r.forward.sampleCount });
    encodeDraws(encoder, list, 0, list.count, resources);
    // A new array: occlusion culling records its own draws again when it sees one (occlusion.ts).
    return [encoder.finish({ label })];
  };
  for (let c = 0; c < world.chunkCount; c++) {
    const resources = statics?.chunkResources[c] ?? world.resources;
    if (world.opaqueBundles[c] !== null) world.opaqueBundles[c] = record(world.casterLists[c], `static.chunk${c}.opaque`, resources, pipelines.inputs?.formats(scene.colorFormat));
    if (world.blendBundles[c] !== null) world.blendBundles[c] = record(world.blendLists[c], `static.chunk${c}.blend`, resources);
  }
}

/**
 * Moves `scene` to the frame set with `extension`'s bit, its group 0 holding what `entries` gives beside the engine's
 * entries. A load step: `entries` runs once the pipelines are made. `who` names the caller in a refusal, `adds` what the
 * extension costs a shader stage.
 */
export async function extendFrame(
  r: Renderer, scene: RenderScene, extension: FrameExtension, entries: () => readonly GPUBindGroupEntry[], who: string, adds: string,
): Promise<void> {
  // Behind the edit that is being prepared, a streamed region's among them, and ahead of the next one (scene-line.ts).
  const place = joinSceneLine(scene);
  try {
    if (place.ahead !== null) {
      await place.ahead;
      if (scene.mem.released || r.mem.released) fail(`${who}: the scene was destroyed while it loaded`);
    }
    await extendNow(r, scene, extension, entries, who, adds);
  } finally {
    place.leave();
  }
}

/**
 * Compiles the scene's variants for the frame set `moved` makes of its own, and again where another caller moved the
 * scene while they compiled, so that what it swaps in holds both.
 */
async function compileMoved(r: Renderer, scene: RenderScene, moved: (from: number) => number, who: string, why: string) {
  // Drawing straight into the canvas may have been prepared, or be preparing, with the pipelines of before.
  const direct = scene.directStarted || scene.direct !== null ? await import('./direct-pass.ts') : null;
  let from: number, directly: boolean;
  do {
    from = scene.frameSet;
    const frame = moved(from), first = r.cache.checks.length;
    directly = false;
    beginLoad(r.cache);
    try {
      const variants = variantsOf(r.forward, from);
      // What screen-space effects make the scene's pipelines write holds in every set the scene moves to.
      pipelinesFor(r.forward, frame).inputs = pipelinesFor(r.forward, from).inputs;
      const jobs: Promise<unknown>[] = [ensureForwardVariants(r.forward, variants, frame)];
      const compiled = direct !== null && scene.directVariants !== null ? direct.compileDirect(r.forward, scene.directVariants, frame) : null;
      if (compiled !== null) { jobs.push(compiled); directly = true; }
      jobs.push(...r.cache.checks.splice(first));
      await Promise.all(jobs);
    } catch (error) {
      fail(`${who}: the pipelines could not be made (${why}): ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      endLoad(r.cache);
    }
    if (scene.mem.released || r.mem.released) fail(`${who}: the scene was destroyed while it loaded`);
  } while (scene.frameSet !== from);
  return { from, direct, directly };
}

/**
 * Takes FRAME_NO_SHADOWS from the frame set of a scene that has no shadow view of its own but is about to be drawn with
 * some (zorzajs/first-person): its pipelines read info.z again. A load step; later edits compile for the new set.
 */
export async function shadowFrameSet(r: Renderer, scene: RenderScene, who: string): Promise<void> {
  const place = joinSceneLine(scene);
  try {
    if (place.ahead !== null) {
      await place.ahead;
      if (scene.mem.released || r.mem.released) fail(`${who}: the scene was destroyed while it loaded`);
    }
    if ((scene.frameSet & FRAME_NO_SHADOWS) === 0) return;
    refuseUpscaler(r, who);
    const { from, direct, directly } = await compileMoved(r, scene, (from) => from & ~FRAME_NO_SHADOWS, who, 'its pipelines were made without shadows');
    swap(r, scene, from & ~FRAME_NO_SHADOWS, scene.dynamicResources.frameBindGroup);
    if (direct !== null) scene.direct = directly ? direct.directScene(r, scene) : null;
  } finally {
    place.leave();
  }
}

/**
 * An upscaler compiles the scene's variants again with a mip bias and records its bundles; recording them here would
 * drop that. It composes the other way round.
 */
function refuseUpscaler(r: Renderer, who: string): void {
  if ((r.post.taa as { views?: unknown } | null | undefined)?.views !== undefined) {
    fail(`${who}: an upscaler is attached; call ${who} before createUpscaler`);
  }
}

async function extendNow(
  r: Renderer, scene: RenderScene, extension: FrameExtension, entries: () => readonly GPUBindGroupEntry[], who: string, adds: string,
): Promise<void> {
  refuseUpscaler(r, who);
  let extensions = installed.get(r.forward);
  if (extensions === undefined) {
    installed.set(r.forward, extensions = []);
    r.forward.alt = alternative(extensions);
  }
  if (!extensions.some((other) => other.bit === extension.bit)) extensions.push(extension);
  extensions.sort((a, b) => a.bit - b.bit);
  // Before anything is made or compiled, so that a refusal leaves the scene as it was.
  const mine = extensions.filter((other) => ((scene.frameSet | extension.bit) & other.bit) !== 0);
  const set = scene.materials, live = [...set.names.keys()].filter((i) => scene.edits == null || scene.edits.materials[i] !== undefined);
  checkTextures(r, set, set.names, live, scene.frameSet, mine, who);
  const { from, direct, directly } = await compileMoved(r, scene, (from) => from | extension.bit, who, `it adds ${adds} to the forward shader`);
  let made = added.get(scene);
  if (made === undefined) added.set(scene, made = new Map());
  made.set(extension.bit, entries());
  const frame = from | extension.bit;
  const layout = r.forward.alt!(r.forward, frame).frameLayout, all = [...scene.frameEntries, ...[...made.values()].flat()];
  const group = r.device.createBindGroup({ label: 'frame.extended', layout, entries: all });
  // For a pass that draws the same pipelines with a group of its own (zorzajs/first-person).
  scene.frameExtended = { layout, entries: all };
  swap(r, scene, frame, group);
  // For the materials a scene edit adds from here on.
  const holding = extensions.filter((other) => (frame & other.bit) !== 0);
  scene.extensionTextures = {
    count: holding.reduce((n, other) => n + ownTextures(other), 0),
    check: (tables, slots, first) => checkTextures(r, tables, tables.names, slots, frame, holding, 'scene edit', first),
  };
  if (direct !== null) scene.direct = directly ? direct.directScene(r, scene) : null;
}
