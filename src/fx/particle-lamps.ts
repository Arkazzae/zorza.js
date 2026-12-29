// What `lit` kinds need on WebGPU beyond the other kinds (particle-gpu.ts): their module, with the scene's lamps and
// irradiance grid (shaders/particles-lit.wgsl.ts), and a group 0 that the vertex stage reads them from. The scene's
// own group 0 shows the light list and the clusters to fragments only, and adding them to the vertex stage there
// would pass the eight storage buffers a stage may have in the forward pipelines.

import { particlesLitWgsl, PARTICLE_LIT_FRAME_GROUP, PARTICLE_MASK_BINDING } from '../../shaders/particles-lit.wgsl.ts';
import { PARTICLE_GROUP } from '../../shaders/particles.wgsl.ts';
import { bindGroupLayout, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { layoutEntries, type BindingDef } from '../render/bindings.ts';
import { FRAME_IRRADIANCE_BOXES, FRAME_IRRADIANCE_SET } from '../render/forward-frame.ts';
import type { Renderer, RenderScene } from '../render/renderer.ts';

// The lines irradiance-grid.wgsl.ts irradianceGridWgsl edits, after the mark.
const GRID_SKELETON = `//#
  if (!lightmapped && frame.time.w == 0.0)
  indirectDiffuse = lm;
  indirectDiffuse = textureSampleLevel(ambientCube, envSampler, N, 0.0).rgb;`;

export interface ParticleLamps {
  /** What the lit modules, layouts and pipelines are named after: the scene's grid changes their text. */
  readonly suffix: string;
  readonly wgsl: string;
  /** Group 1 of lit kinds. */
  readonly kindDefs: readonly BindingDef[];
  frameLayout(cache: PipelineCache): GPUBindGroupLayout;
  frameGroup(r: Renderer, rs: RenderScene, layout: GPUBindGroupLayout): GPUBindGroup;
}

export async function loadParticleLamps(r: Renderer, rs: RenderScene): Promise<ParticleLamps> {
  const mode = rs.irradianceGrid?.mode ?? 0;
  // The scene's grid has set the forward pass's edit, which puts the grid's functions before the text it is given:
  // what stands before the mark are those functions. Importing their module here would split it off every page with
  // a grid.
  const grid = mode === 0 ? '' : r.forward.irradianceText!(GRID_SKELETON, mode).split('//#')[0];
  // The shadow views are fixed at load, so a sun that casts has its cascades now or never.
  const sun = rs.shadows.cascadeEntry >= 0;
  const suffix = mode === 0 ? '.lamps' : (mode & FRAME_IRRADIANCE_BOXES) !== 0 ? '.lamps.boxes'
    : (mode & FRAME_IRRADIANCE_SET) !== 0 ? '.lamps.grids' : '.lamps.grid';
  // A scene with a lamp of another decay has a text and a name of its own.
  const decayed = rs.lights.decay ?? String;
  return {
    suffix: decayed(sun ? `${suffix}.sun` : suffix),
    wgsl: decayed(particlesLitWgsl(grid, sun)),
    kindDefs: [...PARTICLE_GROUP, PARTICLE_MASK_BINDING],
    frameLayout: cache => bindGroupLayout(cache, 'particles.lamps.frame', layoutEntries(PARTICLE_LIT_FRAME_GROUP)),
    frameGroup: (r, scene, layout) => r.device.createBindGroup({
      label: 'particles.lamps', layout,
      entries: [
        { binding: 0, resource: { buffer: r.frame.buffer } },
        { binding: 1, resource: { buffer: scene.lights.buffer } },
        { binding: 2, resource: scene.shadows.atlasView },
        { binding: 3, resource: r.res.shadowSampler },
        { binding: 5, resource: r.res.envSampler },
        { binding: 7, resource: { buffer: scene.irradianceGrid?.buffer ?? r.res.emptyProbes } },
        { binding: 8, resource: { buffer: scene.clusters.gridBuffer } },
        { binding: 9, resource: { buffer: scene.clusters.listBuffer } },
        { binding: 10, resource: scene.ambientCube.view },
      ],
    }),
  };
}
