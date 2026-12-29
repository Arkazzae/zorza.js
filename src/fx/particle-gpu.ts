// The GPU side of a scene's particles (ARCHITECTURE §18): one shader module for every kind, a pipeline per set of
// kind features (and its soft twin on tiers with scene depth), and per kind a record buffer for all its emitters'
// rings, its parameter block and a bind group. Everything is made while the scene loads, into the scene's memory
// scope (src/gpu/resources.ts), so a frame creates nothing but the soft particles' depth bind group (and, with one
// sample, the depth copy of particle-depth.ts), the first frame part A's depth exists and after a resize. The draw is
// encoded at the end of the main pass (forward-pass.ts LateDraws).

import { fail } from '../core/assert.ts';
import type { HeldTextures } from '../render/texture-holders.ts';
import { checkSceneOpen } from '../render/backend.ts';
import particlesWgsl, {
  PARTICLE_DEPTH_GROUP, PARTICLE_FRAGMENT_CONSTANTS, PARTICLE_GROUP, PARTICLE_RECORD_FLOATS, PARTICLE_VERTEX_CONSTANTS, ParticleFrameStruct,
} from '../../shaders/particles.wgsl.ts';
import { bindGroupLayout, beginLoad, endLoad, pipelineLayout, renderPipeline, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { createBuffer, createBufferWithData } from '../gpu/resources-webgpu.ts';
import { VOLUME_FADE_GROUP, layoutEntries, type BindingDef } from '../render/bindings.ts';
import { DEPTH_FORMAT } from '../render/forward-pipelines.ts';
import type { Renderer, RenderScene } from '../render/renderer.ts';
import type { Kind } from './particle-kinds.ts';

/** The engine's one blend state (ARCHITECTURE §20): premultiplied colour; additive particles return alpha 0. */
const PREMULTIPLIED: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

export interface KindGpu {
  /** maxEmitters × capacity records (PARTICLE_RECORD_FLOATS floats each). */
  readonly records: GPUBuffer;
  readonly params: GPUBuffer;
  /** Sorted kinds: maxEmitters × capacity ring positions; else null (the stand-in is bound). */
  readonly order: GPUBuffer | null;
  group: GPUBindGroup;
  /** Makes `group` again, on the scene's texture as it is now: a scene edit may replace the sprite. */
  readonly bind: () => GPUBindGroup;
  /** The kind's scene texture (−1: none), and the one `group` was made with. */
  readonly texture: number;
  sprite: GPUTexture | undefined;
  /** Group 0: the scene's, or a lit kind's with its lamps. */
  readonly frameGroup: GPUBindGroup;
  /** Lit kinds: each emitter's light mask; else null. */
  readonly masks: GPUBuffer | null;
  readonly pipeline: GPURenderPipeline;
  readonly volumeFade: boolean;
  /** On tiers with scene depth, for a kind with `soft`: the pipeline that reads part A's depth. */
  readonly softPipeline: GPURenderPipeline | null;
}

export interface ParticleGpu {
  readonly device: GPUDevice;
  readonly kinds: KindGpu[];
  /** The scene's forces (particle-forces.ts), when a kind takes them. */
  readonly forces: GPUBuffer | null;
  /** The particle clock (ParticleFrameStruct), written every frame. */
  readonly clock: GPUBuffer;
  readonly depthLayout: GPUBindGroupLayout | null;
  readonly emptyGroup: GPUBindGroup | null;
  /** Group 2 of the soft pipelines for each depth view it was made for (a camera view has its own). */
  readonly depthGroups: WeakMap<GPUTextureView, GPUBindGroup>;
  /** Shader modules and pipelines this scene's kinds use (named from their features, shared across scenes). */
  readonly pipelineNames: string[];
}

/** Whether this tier can draw soft particles: it has scene depth (depth of field) and the exact split. */
export function softCapable(r: Renderer): boolean {
  return r.knobs.depthOfField && r.knobs.opaqueColor === 'exact';
}

function constants(names: readonly string[], k: Kind): Record<string, number> {
  const f = k.features;
  const all: Record<string, number> = {
    SORTED: f.sorted ? 1 : 0, VELOCITY: f.velocity ? 1 : 0, SHEET: f.sheet ? 1 : 0, GROUND: f.ground, DRAG: f.drag ? 1 : 0,
    TURBULENCE: f.turbulence ? 1 : 0, LIT: f.lit ? 1 : 0, TEXTURED: f.textured ? 1 : 0, FOG: f.fog ? 1 : 0,
  };
  const out: Record<string, number> = {};
  for (const n of names) out[n] = all[n];
  return out;
}

/**
 * Compiles the pipelines of `kinds` and creates their buffers and bind groups in the scene's scope. Load work
 * (beginLoad/endLoad): a scene built after the first frame adds no late compile. A module whose WGSL fails reports
 * its errors here.
 */
export async function createParticleGpu(r: Renderer, rs: RenderScene, kinds: readonly Kind[]): Promise<ParticleGpu> {
  const device = r.device, cache = r.cache, mem = rs.mem;
  checkSceneOpen(mem, 'particles');
  const displayColor = rs.fog?.space === 'srgb';
  // Loaded with the first scene that has a lit kind.
  const lamps = kinds.some(k => k.features.lit) ? await (await import('./particle-lamps.ts')).loadParticleLamps(r, rs) : null;
  // Loaded with the first scene that has a kind with forces.
  const push = kinds.some(k => k.features.forces) ? await import('../../shaders/particles-forces.wgsl.ts') : null;
  checkSceneOpen(mem, 'particles');
  beginLoad(cache);
  try {
    const anySoft = kinds.some(k => k.features.soft);
    const depthLayout = anySoft ? bindGroupLayout(cache, 'particles.depth', layoutEntries(PARTICLE_DEPTH_GROUP)) : null;
    const anyFade = rs.volumes?.fadeGroup !== undefined && kinds.some(k => k.volumeFade);
    const fadeBind = anyFade ? bindGroupLayout(cache, 'forward.volume-fade', layoutEntries(VOLUME_FADE_GROUP)) : null;
    const empty = fadeBind ? bindGroupLayout(cache, 'particles.empty', []) : null;
    // A family of kinds: the plain ones, or the lit ones with their lamps (particle-lamps.ts).
    const family = (suffix: string, text: string, frameLayout: GPUBindGroupLayout, kindDefs: readonly BindingDef[]) => {
      const kindLayout = bindGroupLayout(cache, `particles.kind${suffix}`, layoutEntries(kindDefs));
      return {
        suffix, kindLayout,
        module: shaderModule(cache, `particles${suffix}`, text),
        fadeModule: anyFade ? shaderModule(cache, `particles${suffix}.volume-fade`, r.forward.volumeText!.volumeParticleWgsl(text)) : null,
        layout: pipelineLayout(cache, `particles${suffix}`, [frameLayout, kindLayout]),
        softLayout: depthLayout !== null ? pipelineLayout(cache, `particles${suffix}.soft`, [frameLayout, kindLayout, depthLayout]) : null,
        fadeLayout: fadeBind !== null ? pipelineLayout(cache, `particles${suffix}.volume-fade`, [frameLayout, kindLayout, empty!, fadeBind]) : null,
        softFadeLayout: fadeBind !== null && depthLayout !== null ? pipelineLayout(cache, `particles${suffix}.soft.volume-fade`,
          [frameLayout, kindLayout, depthLayout, fadeBind]) : null,
      };
    };
    // One family for each pair a kind asks: lit or not, with forces or not.
    const families: ReturnType<typeof family>[] = [];
    const familyIndex = (k: Kind) => (k.features.lit ? 1 : 0) + (k.features.forces ? 2 : 0);
    for (const k of kinds) {
      const at = familyIndex(k);
      if (families[at] !== undefined) continue;
      const suffix = k.features.lit ? lamps!.suffix : '', text = k.features.lit ? lamps!.wgsl : particlesWgsl;
      const defs = k.features.lit ? lamps!.kindDefs : PARTICLE_GROUP;
      const frameLayout = k.features.lit ? lamps!.frameLayout(cache) : r.forward.frameLayout;
      families[at] = k.features.forces
        ? family(`${suffix}.forces`, push!.particlesForcesWgsl(text), frameLayout, [...defs, push!.PARTICLE_FORCE_BINDING])
        : family(suffix, text, frameLayout, defs);
    }
    const familyOf = (k: Kind) => families[familyIndex(k)];
    const names: string[] = [];
    const pipeline = (k: Kind, soft: boolean): Promise<GPURenderPipeline> => {
      const fade = anyFade && k.volumeFade, f = familyOf(k);
      const kindModule = fade ? f.fadeModule! : f.module;
      const name = `particles${k.features.lit ? lamps!.suffix : ''}${k.pipelineKey}${fade ? '.volume-fade' : ''}${soft ? '.soft' : ''}.${rs.colorFormat}.x${r.knobs.msaa}${displayColor ? '.srgb' : ''}`;
      names.push(name);
      return renderPipeline(cache, name, {
        layout: fade ? (soft ? f.softFadeLayout! : f.fadeLayout!) : soft ? f.softLayout! : f.layout,
        vertex: { module: kindModule, entryPoint: 'vs_particle', constants: constants(PARTICLE_VERTEX_CONSTANTS, k) },
        fragment: {
          module: kindModule, entryPoint: soft ? 'fs_particle_soft' : 'fs_particle',
          constants: { ...constants(PARTICLE_FRAGMENT_CONSTANTS, k), DISPLAY_COLOR: displayColor ? 1 : 0,
            ...(fade ? { VOLUME_DIVISOR: r.knobs.msaa === 1 ? 4 : 2 } : {}) },
          targets: [{ format: rs.colorFormat, blend: PREMULTIPLIED }],
        },
        // Four vertices per particle; billboards face the camera, so neither side is culled.
        primitive: { topology: 'triangle-strip', cullMode: 'none' },
        depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater-equal' },
        multisample: { count: r.knobs.msaa },
      });
    };
    const compiling = Promise.all(kinds.map(k => Promise.all([pipeline(k, false), k.features.soft ? pipeline(k, true) : Promise.resolve(null)])));
    compiling.catch(() => {}); // awaited below, after the compilation report
    await shaderChecks(cache);
    const pipelines = await compiling;
    checkSceneOpen(mem, 'particles');

    const clock = createBuffer(device, mem, 'particles.clock', ParticleFrameStruct.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const standIn = kinds.some(k => !k.features.sorted) ? createBuffer(device, mem, 'particles.order (none)', 16, GPUBufferUsage.STORAGE) : null;
    const sampler = device.createSampler({
      label: 'particles', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
    });
    const white = r.defaults.white.createView();
    const lampGroup = lamps !== null ? lamps.frameGroup(r, rs, lamps.frameLayout(cache)) : null;
    const forces = push !== null ? createBuffer(device, mem, 'particles.forces', 128, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST) : null;
    const sprite = (kind: string, texture: GPUTexture): GPUTextureView => {
      if ('writeLayer' in texture) fail(`particles: kind ${kind}'s texture is a typed texture; a sprite takes a 2D one`);
      return texture.createView();
    };
    const gpuKinds = kinds.map((k, i): KindGpu => {
      const particles = k.maxEmitters * k.capacity;
      const records = createBuffer(device, mem, `particles.${k.name}.records`, particles * PARTICLE_RECORD_FLOATS * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      const params = createBufferWithData(device, mem, `particles.${k.name}.params`, k.params, GPUBufferUsage.UNIFORM);
      const order = k.features.sorted ? createBuffer(device, mem, `particles.${k.name}.order`, particles * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) : null;
      const masks = k.features.lit ? createBuffer(device, mem, `particles.${k.name}.masks`, k.maxEmitters * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) : null;
      // An edit may not release the sprite, and may replace it: the draws make the group again (particles.ts).
      if (k.texture >= 0) ((rs.textures as HeldTextures).holders ??= []).push({ texture: k.texture, what: `particle kind '${k.name}'`, follows: true });
      const bind = (): GPUBindGroup => device.createBindGroup({
        label: `particles.${k.name}`, layout: familyOf(k).kindLayout,
        entries: [
          { binding: 0, resource: { buffer: records } },
          { binding: 1, resource: { buffer: params } },
          { binding: 2, resource: { buffer: clock } },
          { binding: 3, resource: k.texture >= 0 ? sprite(k.name, rs.textures[k.texture]) : white },
          { binding: 4, resource: sampler },
          { binding: 5, resource: { buffer: order ?? standIn! } },
          ...(masks !== null ? [{ binding: 6, resource: { buffer: masks } }] : []),
          ...(k.features.forces ? [{ binding: 7, resource: { buffer: forces! } }] : []),
        ],
      });
      return { records, params, order, group: bind(), bind, texture: k.texture, sprite: rs.textures[k.texture], masks, frameGroup: masks !== null ? lampGroup! : rs.frameBindGroup, volumeFade: anyFade && k.volumeFade, pipeline: pipelines[i][0], softPipeline: pipelines[i][1] };
    });
    return {
      device, kinds: gpuKinds, clock, forces, depthLayout, depthGroups: new WeakMap(), pipelineNames: names,
      emptyGroup: empty && device.createBindGroup({ label: 'particles.empty', layout: empty, entries: [] }),
    };
  } finally {
    endLoad(cache);
  }
}

/** Group 2 of the soft pipelines for this depth view: made the first time it is asked for (first soft frame, resize). */
export function depthGroupFor(g: ParticleGpu, view: GPUTextureView): GPUBindGroup {
  let group = g.depthGroups.get(view);
  if (group === undefined) {
    g.depthGroups.set(view, group = g.device.createBindGroup({ label: 'particles.depth', layout: g.depthLayout!, entries: [{ binding: 0, resource: view }] }));
  }
  return group;
}
