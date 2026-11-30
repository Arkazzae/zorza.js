// Depth of field (shaders/post-dof.wgsl.ts): prefilter → tiles → gather at
// half the canvas resolution; the output pass blends the premultiplied result
// over the full-resolution scene. Pipelines exist only when the tier allows
// depth of field (QualityKnobs.depthOfField); textures are allocated the first
// time a game switches it on. Reads the shared single-sample scene depth.

import dofWgsl from '../../shaders/post-dof.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createTexture, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { DOF_TILE } from './post-settings.ts';

const FRAGMENT = 2;
const COC_FORMAT: GPUTextureFormat = 'rgba16float';
const TILE_FORMAT: GPUTextureFormat = 'r16float';

export interface DofPass {
  readonly prefilter: GPURenderPipeline;
  readonly tiles: GPURenderPipeline;
  readonly gather: GPURenderPipeline;
  /** prefilter, tiles, gather: the execution order. */
  readonly pipelines: readonly GPURenderPipeline[];
  readonly prefilterLayout: GPUBindGroupLayout;
  readonly tilesLayout: GPUBindGroupLayout;
  readonly gatherLayout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
  readonly postBuffer: GPUBuffer;
  canvasWidth: number;
  canvasHeight: number;
  /** Half-resolution CoC + colour, tile reach, and the blurred (premultiplied) result. */
  textures: (GPUTexture | null)[];
  descs: (GPUTextureDescriptor | null)[];
  resultView: GPUTextureView | null;
  passes: GPURenderPassDescriptor[];
  groups: GPUBindGroup[];
  sceneView: GPUTextureView | null;
  depthView: GPUTextureView | null;
}

export async function initDofPass(cache: PipelineCache, postBuffer: GPUBuffer): Promise<DofPass> {
  const device = cache.device;
  const module = await shaderModule(cache, 'post.dof', dofWgsl);
  const uniform: GPUBindGroupLayoutEntry = { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } };
  const float = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } });
  const unfilterable = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } });
  const prefilterLayout = bindGroupLayout(cache, 'post.dof.prefilter', [
    uniform, float(1),
    { binding: 2, visibility: FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d' } },
    { binding: 3, visibility: FRAGMENT, sampler: { type: 'filtering' } },
  ]);
  const tilesLayout = bindGroupLayout(cache, 'post.dof.tiles', [uniform, unfilterable(4)]);
  const gatherLayout = bindGroupLayout(cache, 'post.dof.gather', [uniform, unfilterable(4), unfilterable(5)]);
  const make = (entry: string, layout: GPUBindGroupLayout, format: GPUTextureFormat): Promise<GPURenderPipeline> => renderPipeline(cache, `post.dof.${entry}`, {
    layout: pipelineLayout(cache, `post.dof.${entry}`, [layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: `fs_dof_${entry}`, targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });
  const [prefilter, tiles, gather] = await Promise.all([
    make('prefilter', prefilterLayout, COC_FORMAT), make('tiles', tilesLayout, TILE_FORMAT), make('gather', gatherLayout, COC_FORMAT),
  ]);
  return {
    prefilter, tiles, gather, pipelines: [prefilter, tiles, gather], prefilterLayout, tilesLayout, gatherLayout, postBuffer,
    sampler: device.createSampler({ label: 'dof', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' }),
    canvasWidth: 0, canvasHeight: 0, textures: [null, null, null], descs: [null, null, null], resultView: null,
    passes: [], groups: [], sceneView: null, depthView: null,
  };
}

/** Half-resolution and tile sizes for a canvas. */
export function dofSizes(canvasWidth: number, canvasHeight: number): { half: [number, number]; tiles: [number, number] } {
  const hw = Math.max(1, Math.floor(canvasWidth / 2)), hh = Math.max(1, Math.floor(canvasHeight / 2));
  return { half: [hw, hh], tiles: [Math.ceil(hw / DOF_TILE), Math.ceil(hh / DOF_TILE)] };
}

/** (Re)allocates for a canvas size and rebinds the scene colour and depth. Resize/enable time only. */
export function resizeDofPass(
  device: GPUDevice, mem: GpuMemory, pass: DofPass, canvasWidth: number, canvasHeight: number,
  sceneView: GPUTextureView, depthView: GPUTextureView,
): boolean {
  const sizeChanged = canvasWidth !== pass.canvasWidth || canvasHeight !== pass.canvasHeight || pass.textures[0] === null;
  if (!sizeChanged && sceneView === pass.sceneView && depthView === pass.depthView) return false;
  if (sizeChanged) {
    for (let i = 0; i < 3; i++) releaseTexture(mem, pass.textures[i], pass.descs[i], true);
    const { half, tiles } = dofSizes(canvasWidth, canvasHeight);
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    pass.descs = [
      { label: 'dof coc', size: half, format: COC_FORMAT, usage },
      { label: 'dof tiles', size: tiles, format: TILE_FORMAT, usage },
      { label: 'dof result', size: half, format: COC_FORMAT, usage },
    ];
    pass.textures = pass.descs.map(d => createTexture(device, mem, d!, true));
    pass.canvasWidth = canvasWidth; pass.canvasHeight = canvasHeight;
    const views = pass.textures.map(t => t!.createView());
    pass.resultView = views[2];
    pass.passes = ['dof prefilter', 'dof tiles', 'dof gather'].map((label, i) => ({
      label, colorAttachments: [{ view: views[i], loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    } as GPURenderPassDescriptor));
  }
  pass.sceneView = sceneView; pass.depthView = depthView;
  const coc = pass.textures[0]!.createView(), tile = pass.textures[1]!.createView();
  const post = { buffer: pass.postBuffer };
  pass.groups = [
    device.createBindGroup({ label: 'dof prefilter', layout: pass.prefilterLayout, entries: [
      { binding: 0, resource: post }, { binding: 1, resource: sceneView }, { binding: 2, resource: depthView }, { binding: 3, resource: pass.sampler },
    ] }),
    device.createBindGroup({ label: 'dof tiles', layout: pass.tilesLayout, entries: [{ binding: 0, resource: post }, { binding: 4, resource: coc }] }),
    device.createBindGroup({ label: 'dof gather', layout: pass.gatherLayout, entries: [
      { binding: 0, resource: post }, { binding: 4, resource: coc }, { binding: 5, resource: tile },
    ] }),
  ];
  return true;
}

export function executeDofPass(pass: DofPass, encoder: GPUCommandEncoder): void {
  for (let i = 0; i < 3; i++) {
    const p = encoder.beginRenderPass(pass.passes[i]);
    p.setPipeline(pass.pipelines[i]);
    p.setBindGroup(0, pass.groups[i]);
    p.draw(3);
    p.end();
  }
}
