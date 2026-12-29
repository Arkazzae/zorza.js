// The waters' WebGPU half (water.ts has their data, shaders/water.wgsl.ts draws them), loaded by zorzajs/water. On a
// frame with a water in view the main pass splits (forward-pass.ts), and between its parts, after the depth resolve,
// each water's polygon is drawn into the scene colour, depth tested against the opaque surfaces and, under MSAA,
// writing its depth: volumes, glass, blended surfaces and particles then meet the surface. Without MSAA the depth it
// reads is the depth it tests against, so it is attached read-only. A view that starts under a water takes the
// absorption in two blended draws. A frame allocates nothing once its targets' bindings exist.

import waterWgsl from '../../shaders/water.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule } from '../gpu/pipeline-cache.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import { executeDepthResolve, type DepthResolvePass } from './post-depth-pass.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import type { ForwardPass } from './forward-pass.ts';
import { executeGlassMipChain } from './glass-mip-pass.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { setSceneViewport, type RenderTargets } from './targets.ts';
import { WATER_FLOATS, WATER_VERTEX_FLOATS, type WaterCamera, type WaterSet, type WaterState, type WaterView } from './water.ts';

const VERTEX = 1, FRAGMENT = 2;

/** What the renderer calls on a scene with waters. */
export interface WebGpuWater {
  /** Before the frame decides its passes: whether the view holds a water. */
  prepare(camera: WaterCamera, view: WaterView | null | undefined, time: number): boolean;
  /** A depth resolve of its own for a camera view's post chain, which has none until something there reads depth. */
  resolve(): DepthResolvePass;
  /** Between the parts of a split main pass, after the depth resolve. */
  encode(encoder: GPUCommandEncoder, pass: ForwardPass, t: RenderTargets, dyn: DynamicSet): void;
}

interface Bindings {
  color: GPUTextureView;
  depth: GPUTextureView;
  readonly groups: GPUBindGroup[];
}

/** Compiles the pipelines (load time) and makes the scene's buffers in `mem`. */
export async function webgpuWater(r: Renderer, scene: RenderScene, set: WaterSet, mem: GpuMemory): Promise<WebGpuWater> {
  const { device, cache } = r;
  const format = scene.colorFormat, samples = r.forward.sampleCount, msaa = samples > 1;
  const module = shaderModule(cache, 'water', waterWgsl);
  const layout = bindGroupLayout(cache, 'water', [
    { binding: 0, visibility: VERTEX | FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 2, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 3, visibility: FRAGMENT, texture: { sampleType: 'depth' } },
    { binding: 4, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
    { binding: 5, visibility: VERTEX | FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 6, visibility: FRAGMENT, texture: { sampleType: 'float' } },
  ]);
  const pipelines = pipelineLayout(cache, 'water', [layout]);
  const make = (name: string, vertex: string, fragment: string, depthWrite: boolean, depthCompare: GPUCompareFunction, blend?: GPUBlendComponent): Promise<GPURenderPipeline> =>
    renderPipeline(cache, `water.${name}.${format}.${samples}`, {
      layout: pipelines,
      vertex: {
        module, entryPoint: vertex,
        buffers: vertex === 'vs_water' ? [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }] : [],
      },
      // The scene's alpha, a transparent canvas's coverage, is covered by a surface and left alone under water.
      fragment: {
        module, entryPoint: fragment,
        targets: [blend ? { format, blend: { color: blend, alpha: { srcFactor: 'zero', dstFactor: 'one' } } } : { format }],
      },
      primitive: { topology: 'triangle-list' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: depthWrite, depthCompare },
      multisample: { count: samples },
    });
  const [surface, absorb, haze] = await Promise.all([
    make('surface', 'vs_water', 'fs_water', msaa, 'greater-equal'),
    make('under.absorb', 'vs_fullscreen', 'fs_under_absorb', false, 'always', { srcFactor: 'zero', dstFactor: 'src' }),
    make('under.haze', 'vs_fullscreen', 'fs_under_haze', false, 'always', { srcFactor: 'one', dstFactor: 'one' }),
  ]);
  const sampler = device.createSampler({
    label: 'water', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
  });
  const uniforms: GPUBuffer[] = [], corners: GPUBuffer[] = [];
  let blank: GPUTextureView | null = null;
  const mirrors = set.list.map((water: WaterState, i) => {
    uniforms.push(createBuffer(device, mem, 'water.uniform', WATER_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST));
    corners.push(createBuffer(device, mem, 'water.outline', WATER_VERTEX_FLOATS * 4, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST));
    water.dirty = water.shapeDirty = true;
    if (water.mirror === null) {
      return blank ??= createTexture(device, mem, { label: 'water.blank', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING }).createView();
    }
    const target = scene.viewTargets.find((v) => v.index === water.mirror!.texture)!;
    set.targets[i] = target.texture;
    water.hasMirror();
    return target.texture.createView();
  });
  const kept = new WeakMap<RenderTargets, Bindings>();
  const color: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' };
  const depth: GPURenderPassDepthStencilAttachment = { view: undefined as unknown as GPUTextureView };
  if (msaa) { depth.depthLoadOp = 'load'; depth.depthStoreOp = 'store'; } else depth.depthReadOnly = true;
  const desc: GPURenderPassDescriptor = { label: 'water', colorAttachments: [color], depthStencilAttachment: depth };
  const picture: GPURenderPassColorAttachment = { view: color.view, loadOp: 'load', storeOp: 'store' };
  const pictureDesc: GPURenderPassDescriptor = { label: 'water picture', colorAttachments: [picture] };

  const bind = (t: RenderTargets): GPUBindGroup[] => {
    const opaque = t.opaqueColorView!, sceneDepth = t.sceneDepthView!;
    let b = kept.get(t);
    if (b !== undefined && b.color === opaque && b.depth === sceneDepth) return b.groups;
    b = {
      color: opaque, depth: sceneDepth,
      groups: mirrors.map((mirror, i) => device.createBindGroup({
        label: 'water', layout,
        entries: [
          { binding: 0, resource: { buffer: r.frame.buffer } }, { binding: 1, resource: opaque }, { binding: 2, resource: sampler },
          { binding: 3, resource: sceneDepth }, { binding: 4, resource: scene.environment.specular },
          { binding: 5, resource: { buffer: uniforms[i] } }, { binding: 6, resource: mirror },
        ],
      })),
    };
    kept.set(t, b);
    return b.groups;
  };

  return {
    prepare: (camera, view, time) => set.select(camera, view, time),
    resolve() {
      const made = r.post.depth!, depth = { ...made.depth };
      return { ...made, depth, desc: { ...made.desc, depthStencilAttachment: depth }, bindGroup: null, source: null };
    },
    encode(encoder, pass, t, dyn) {
      const list = set.list;
      let any = 0;
      for (let i = 0; i < list.length; i++) any |= set.surface[i] | set.under[i];
      // Nothing to read without the opaque picture and, under MSAA, the resolved depth.
      if (any === 0 || !pass.captureOpaque || (msaa && !pass.opaqueDepth) || t.sceneDepthView === null) return;
      for (let i = 0; i < list.length; i++) {
        const water = list[i];
        if (water.dirty) { device.queue.writeBuffer(uniforms[i], 0, water.data); water.dirty = false; }
        if (water.shapeDirty) { device.queue.writeBuffer(corners[i], 0, water.vertices); water.shapeDirty = false; }
      }
      const groups = bind(t);
      color.view = msaa ? t.msaaView! : t.sceneView!;
      depth.view = t.depthView!;
      const p = encoder.beginRenderPass(desc);
      setSceneViewport(p, t);
      p.setPipeline(surface);
      for (let i = 0; i < list.length; i++) {
        if (set.surface[i] === 0) continue;
        p.setBindGroup(0, groups[i]);
        p.setVertexBuffer(0, corners[i]);
        p.draw(list[i].vertexCount);
      }
      for (let i = 0; i < list.length; i++) {
        if (set.under[i] === 0) continue;
        p.setBindGroup(0, groups[i]);
        p.setPipeline(absorb);
        p.draw(3);
        p.setPipeline(haze);
        p.draw(3);
      }
      p.end();
      // Glass refracts the opaque picture, which so far has no water in it: take it again, with its smaller levels.
      if (dyn.glassStart < dyn.opaqueEnd || dyn.blendedGlassVisible) {
        if (msaa) {
          picture.view = color.view;
          picture.resolveTarget = t.opaqueColorLevel0!;
          encoder.beginRenderPass(pictureDesc).end();
        } else encoder.copyTextureToTexture(pass.copySrc, pass.copyDst, pass.copySize);
        if (pass.glassMips !== null) executeGlassMipChain(pass.glassMips, encoder);
      }
      // Volumes and soft particles that follow read the depth: again, with the surfaces in it.
      if (msaa && (pass.volumes !== null || pass.late !== null)) executeDepthResolve(pass.depthResolve!, encoder, t);
    },
  };
}
