// The WebGPU renderer (renderer.ts) behind the engine's RenderBackend interface (backend.ts): pass-throughs, made
// once at engine creation, so a frame allocates nothing here. src/engine.ts loads this module only when WebGPU
// started.

import { EngineError } from '../core/assert.ts';
import { destroyGpu, type Gpu } from '../gpu/gpu.ts';
import type { RenderBackend } from './backend.ts';
import { createLineSet } from './line-pass.ts';
import { setColorLut } from './post-chain.ts';
import type { QualityKnobs } from './quality.ts';
import {
  allocateJoints, createRenderScene, createRenderer, finishFrameStats, releaseRenderScene, releaseRenderer, renderFrame,
  type RenderScene, type Renderer, type RendererOptions,
} from './renderer.ts';

export interface WebGpuBackend extends RenderBackend<RenderScene> {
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
    finishFrameStats: (clock) => finishFrameStats(r, clock),
    // Scene edits (RFC 22): not applied on WebGPU yet, so no edit is ever prepared or published.
    prepareEdit: () => Promise.reject(new EngineError('scene edits are not applied on WebGPU yet')),
    publishEdit: () => {},
    discardEdit: () => {},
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
