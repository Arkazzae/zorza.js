// The scene depth a blended hook reads (sceneDepthAt): the frame's opaque depth between the two parts of a split main
// pass. With MSAA it is the resolved scene depth (post-depth-pass.ts); with one sample the depth target stays attached
// in part B, so it is copied, once a frame for hooks and soft particles (fx/particle-depth.ts) together. Loaded only for a
// scene that registers such a hook.

import { bindGroupLayout } from '../gpu/pipeline-cache.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { layoutEntries } from './bindings.ts';
import { variantHook, variantWord } from './forward-variants.ts';
import { initDepthResolve } from './post-depth-pass.ts';
import { FEATURE_GLASS } from './materials.ts';
import type { RenderScene, Renderer } from './renderer.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import type { ForwardPass } from './forward-pass.ts';
import type { RenderTargets } from './targets.ts';
import { D_PIPELINE, DRAW_FIELDS } from './draw-list.ts';
import { addFrameHook } from './frame-hooks.ts';
import { drawsReadDepth } from './hook-streams.ts';

export interface SceneDepth {
  /** After culling: itself when a blended item drawn this frame reads the depth, which then splits the pass. */
  frame(scene: RenderScene): SceneDepth | undefined;
  /** Between the parts of a split pass, after the depth resolve: sets the group 3 the depth-reading variants take. */
  encode(encoder: GPUCommandEncoder, t: RenderTargets, pass: ForwardPass): void;
  /**
   * Load time, after whatever else binds group 3: sets group 3 per variant in the scene's dynamic draws, and asks each
   * of its frames for targets whose depth can be read (frame-hooks.ts).
   */
  bind(scene: RenderScene): void;
  /** The one-sample copy of the hooks, for another reader of the same frame: it copies only once. */
  readonly copy: DepthCopy;
}

/** Copies `t`'s depth with `encoder` and returns the copy's view. */
export type DepthCopy = (encoder: GPUCommandEncoder, t: RenderTargets, memory: GpuMemory) => GPUTextureView;

/** A copy of one depth target, for targets of one sample. */
interface Copy {
  readonly source: GPUTexture;
  /** The scope the copy is in: the view list's for a view's targets, else the scene's. */
  readonly memory: GpuMemory;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly from: GPUTexelCopyTextureInfo;
  readonly to: GPUTexelCopyTextureInfo;
  readonly size: GPUExtent3DDict;
  /** The encoder of the last copy: a frame, and each camera view of one, has its own. */
  encoder: GPUCommandEncoder | null;
}

export async function createSceneDepth(r: Renderer, mem: GpuMemory): Promise<SceneDepth> {
  const device = r.device;
  // Startup sets post.depth when it settles (null for a tier without depth of field): after it, this one stays.
  await r.startup;
  if (r.forward.sampleCount > 1 && r.post.depth === null) r.post.depth = await initDepthResolve(r.cache);
  const groups = new WeakMap<GPUTextureView, GPUBindGroup>(), copies = new WeakMap<RenderTargets, Copy>();
  let layout: GPUBindGroupLayout | null = null;
  const groupOf = (view: GPUTextureView): GPUBindGroup => device.createBindGroup({
    label: 'forward.scene-depth', layout: layout!, entries: [{ binding: 0, resource: view }],
  });
  const copy: DepthCopy = (encoder, t, memory) => {
    const source = t.depth!;
    let c = copies.get(t);
    if (c?.source !== source) {
      if (c !== undefined) release(c.memory, c.texture);
      const size = { width: source.width, height: source.height };
      const texture = createTexture(device, memory, {
        label: 'scene depth (copy)', size, format: DEPTH_FORMAT, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }, true);
      c = { source, memory, texture, view: texture.createView(), from: { texture: source }, to: { texture }, size, encoder: null };
      copies.set(t, c);
    }
    if (c.encoder !== encoder) {
      encoder.copyTextureToTexture(c.from, c.to, c.size);
      c.encoder = encoder;
    }
    return c.view;
  };
  const reads = (variant: number): boolean => r.forward.hooks.list[variantHook(r.forward.features, variant)]?.sceneDepth !== undefined;
  const self: SceneDepth = {
    frame: scene => (!scene.split.skipBlended && drawsReadDepth(scene.dynamic, DRAW_FIELDS, D_PIPELINE, reads) ? self : undefined),
    encode(encoder, t, pass) {
      // A view's copy goes with its view list, as the pass's other memory does.
      const view = t.sampleCount === 1 ? copy(encoder, t, pass.volumeMemory ?? mem) : t.sceneDepthView!;
      let group = groups.get(view);
      if (group === undefined) groups.set(view, group = groupOf(view));
      pass.drawTargets.depth = group;
    },
    copy,
    bind(scene) {
      const inner = scene.dynamicResources.bindCoverage, features = r.forward.features, hooks = r.forward.hooks;
      // The layout forward-pipelines.ts gave the variants: the cache keeps one of a name.
      const def = hooks.list.find(h => h?.sceneDepth)!;
      layout = bindGroupLayout(r.cache, 'forward.scene-depth', layoutEntries(def.sceneDepth!.group));
      addFrameHook(scene, () => true, () => {});
      scene.dynamicResources.bindCoverage = (encoder, variant, targets) => {
        if (reads(variant)) encoder.setBindGroup(3, targets.depth!);
        else if (inner !== undefined) inner(encoder, variant, targets);
        else if (variantWord(features, variant) & FEATURE_GLASS) {
          const group = targets.glass ?? targets.opaque;
          if (group !== null) encoder.setBindGroup(3, group);
        }
      };
    },
  };
  return self;
}
