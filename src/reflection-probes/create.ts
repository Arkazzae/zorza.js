// What createReflectionProbes (index.ts) loads once there is a scene: the CPU set and the running backend's half. The
// entry itself holds only its checks, so importing zorzajs/reflection-probes splits no file of a game's start.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { SceneCore } from '../render/backend.ts';
import type { GlBackend } from '../render/gl/renderer.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import type { RenderScene } from '../render/renderer.ts';
import type { WebGpuBackend } from '../render/webgpu-backend.ts';
import type { ReflectionProbes } from './index.ts';
import { createReflectionSet, reflectionFloats, type ReflectionBackend, type ReflectionSet } from './set.ts';

/** What a backend's half is given: the scene's size of set, and the CPU buffer once there is one. */
export interface ReflectionAttach {
  readonly max: number;
  readonly size: number;
  readonly floats: number;
}

export async function createSceneProbes(scene: Scene, core: SceneCore, max: number, size: number, cellSize: number): Promise<ReflectionProbes> {
  const attach: ReflectionAttach = { max, size, floats: reflectionFloats(max) };
  const [backend] = core.host!;
  const half = backend.backend === 'webgpu'
    ? await (await import('./webgpu.ts')).attachWebGpuProbes((backend as WebGpuBackend).renderer, core as unknown as RenderScene, attach)
    : await (await import('./gl.ts')).attachGlProbes(backend as GlBackend, core as unknown as GlRenderScene, attach);
  const open = (): void => {
    if (scene.destroyed) fail('reflection probes: the scene was destroyed');
  };
  // `set` is read by the half's upload, which runs only for the set below.
  let set: ReflectionSet;
  const probes: ReflectionBackend = { fill: half.fill, upload: (first, end) => half.upload(set.data, first, end) };
  set = createReflectionSet(max, size, cellSize, open, probes);
  half.upload(set.data, 0, set.data.length);
  // For saveScene, which tells what it leaves out.
  (core as { probeSet?: ReflectionSet }).probeSet = set;
  return {
    add: (desc) => set.add(desc),
    get intensity() { return set.intensity; },
    set intensity(value) { set.intensity = value; },
    get count() { return set.count; },
    max,
  };
}

/** A backend's half, as its attach returns it. */
export interface ReflectionHalf {
  readonly fill: ReflectionBackend['fill'];
  upload(data: Float32Array, first: number, end: number): void;
}
