// The WebGPU renderer (renderer.ts) behind the engine's RenderBackend interface (backend.ts): pass-throughs, made
// once at engine creation, so a frame allocates nothing here. src/engine.ts loads this module only when WebGPU
// started.

import { destroyGpu, type Gpu } from '../gpu/gpu.ts';
import type { RenderBackend } from './backend.ts';
import { discardSceneEdit, prepareSceneEdit, publishSceneEdit, type WebGpuPreparedEdit } from './edit-webgpu.ts';
import { createLineSet } from './line-pass.ts';
import { setColorLut } from './post-chain.ts';
import type { QualityKnobs } from './quality.ts';
import { prepareRenderViews, releaseRenderViews, renderViews, type RenderViews } from './views-webgpu.ts';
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
  return {
    backend: 'webgpu', gpu, renderer: r, stats: r.stats, mem: r.mem, caps: gpu.caps, post: r.post.settings,
    defaultEnvironment: r.environments.studio,
    createEnvironment: (source, options) => r.environments.create(source, options),
    setColorLut: (lut) => setColorLut(r.device, r.mem, r.post, lut),
    createScene: (content, options) => createRenderScene(r, content, options),
    allocateJoints: (scene, count) => allocateJoints(r, scene, count),
    createLines: (scene, desc, options) => createLineSet(scene.lines!, desc, options),
    renderFrame: (scene, camera, t, output) => renderFrame(r, scene, camera, t, output),
    views: {
      prepare: (scene, views) => prepareRenderViews(r, scene, views),
      render: (list, t) => renderViews(r, list as RenderViews, t),
      release: (list) => releaseRenderViews(list as RenderViews),
    },
    finishFrameStats: (clock) => finishFrameStats(r, clock),
    // Scene edits (RFC 22): what edit-webgpu.ts applies; it refuses the rest of a plan by name.
    prepareEdit: (scene, plan) => prepareSceneEdit(r, scene, plan),
    publishEdit: (scene, prepared, plan) => publishSceneEdit(r, scene, prepared, plan),
    discardEdit: (prepared) => discardSceneEdit(prepared),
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
