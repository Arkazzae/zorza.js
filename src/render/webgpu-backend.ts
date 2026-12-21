// The WebGPU renderer (renderer.ts) behind the engine's RenderBackend interface (backend.ts): pass-throughs, made
// once at engine creation, so a frame allocates nothing here. src/engine.ts loads this module only when WebGPU
// started.

import { destroyGpu, type Gpu } from '../gpu/gpu.ts';
import { lazyViews, type RenderBackend } from './backend.ts';
import type { WebGpuPreparedEdit } from './edit-webgpu.ts';
import { setColorLut } from './post-chain.ts';
import type { QualityKnobs } from './quality.ts';
import type { RenderViews } from './views-webgpu.ts';
import {
  allocateJoints, createRenderScene, createRenderer, finishFrameStats, releaseRenderScene, releaseRenderer, renderFrame,
  type RenderScene, type Renderer, type RendererOptions,
} from './renderer.ts';

export interface WebGpuBackend extends RenderBackend<RenderScene, WebGpuPreparedEdit> {
  readonly backend: 'webgpu';
  readonly gpu: Gpu;
  /** The renderer itself, for what only WebGPU has (particles, ARCHITECTURE §18). */
  readonly renderer: Renderer;
}

/** The WebGPU renderer on `gpu`. A failure leaves the device to the caller. */
export async function createWebGpuBackend(gpu: Gpu, knobs: QualityKnobs, opts: RendererOptions = {}): Promise<WebGpuBackend> {
  const r = await createRenderer(gpu, knobs, opts);
  // Scene edits' applier (edit-webgpu.ts): loaded by the first editable scene, before its build, so a scene that edits
  // nothing never loads it (tools/check-architecture.ts LAZY) and no edit waits for it.
  let edits: typeof import('./edit-webgpu.ts') | null = null;
  return {
    backend: 'webgpu', gpu, renderer: r, stats: r.stats, mem: r.mem, caps: { ...gpu.caps, viewTargetMaxSize: gpu.device.limits.maxTextureDimension2D }, post: r.post.settings,
    defaultEnvironment: r.environments.studio,
    createEnvironment: (source, options) => r.environments.create(source, options),
    holdEnvironment: (environment) => {
      const binding = r.environments.acquire(environment);
      let held = true;
      return () => { if (held) { held = false; binding.users--; } };
    },
    setColorLut: (lut) => setColorLut(r.device, r.mem, r.post, lut),
    createScene: async (content, options, decoder) => {
      if (options?.editable === true) edits ??= await import('./edit-webgpu.ts');
      return createRenderScene(r, content, options, decoder, options?.editable === true ? edits!.initSceneEdits : undefined);
    },
    allocateJoints: (scene, count) => allocateJoints(r, scene, count),
    createLines: (scene, desc, options) => scene.lines!.ops.createLineSet(scene.lines!, desc, options),
    renderFrame: (scene, camera, t, output) => renderFrame(r, scene, camera, t, output),
    // Camera views (views-webgpu.ts): loaded by the first view list a scene prepares (backend.ts lazyViews).
    views: lazyViews(() => import('./views-webgpu.ts'), (m) => ({
      prepare: (scene, specs) => m.prepareRenderViews(r, scene, specs),
      render: (list, t) => m.renderViews(r, list as RenderViews, t),
      release: (list) => m.releaseRenderViews(list as RenderViews),
    })),
    finishFrameStats: (clock) => finishFrameStats(r, clock),
    cut: () => { r.post.cuts++; r.post.taa?.cut(); },
    // Scene edits (RFC 22): what edit-webgpu.ts applies; it refuses the rest of a plan by name. Only an editable scene
    // is edited, and its createScene loaded the applier.
    prepareEdit: (scene, plan) => edits!.prepareSceneEdit(r, scene, plan),
    publishEdit: (scene, prepared, plan) => edits!.publishSceneEdit(r, scene, prepared, plan),
    discardEdit: (prepared) => edits!.discardSceneEdit(prepared),
    textureSize: (scene, index) => {
      const t = scene.textures[index];
      return t === undefined ? null : [t.width, t.height];
    },
    releaseScene: (scene) => releaseRenderScene(r, scene),
    release: () => {
      releaseRenderer(r);
      destroyGpu(gpu);
    },
  };
}
