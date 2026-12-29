// Package entry of `zorzajs/compute`: compute passes over declared buffers and 3D storage textures. Nothing of it is part of `zorzajs`: a scene
// holds one field its renderer calls before the frame draws, which createCompute sets.

import type { Scene } from '../engine.ts';
import { fail } from '../core/assert.ts';
import { beginLoad, endLoad } from '../gpu/pipeline-cache.ts';
import type { Compute, ComputeDesc } from '../render/compute-types.ts';
import type { RenderScene } from '../render/renderer.ts';
import type { WebGpuBackend } from '../render/webgpu-backend.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import { manyHosts } from '../scene/instance-transform.ts';

export type * from '../render/compute-types.ts';
export { storageTexture, type StorageTextureDesc } from '../render/storage-texture.ts';

/** The scenes that have compute passes, or are getting them. */
const taken = new WeakSet<object>();

/**
 * Adds compute passes over declared buffers to `scene`: checks the description against the device's limits, compiles
 * every pass and makes the buffers. Textures (storageTexture) are the scene's and outlive remove(). From then on each
 * frame runs the frame passes before it draws. A load step, like prepareViews: call it while the game loads. A scene
 * takes one set of passes at a time; `remove()` frees it.
 */
export async function createCompute(scene: Scene, desc: ComputeDesc): Promise<Compute> {
  const host = manyHosts.get(scene) ?? fail('createCompute: expected a scene of createScene');
  if (scene.destroyed) fail('createCompute: the scene was destroyed');
  const internal = scene.internal, backend = host.parts()[5]!;
  if (taken.has(internal)) fail('createCompute: the scene already has compute passes; remove() them first');
  taken.add(internal);
  let removed = false;
  const alive = (what: string): void => {
    if (scene.destroyed || internal.mem.released) {
      fail(what === 'createCompute'
        ? 'createCompute: the engine or the scene was destroyed while the compute passes were prepared'
        : `${what}: the scene was destroyed`);
    }
    if (removed) fail(`${what}: the compute passes were removed`);
  };
  try {
    if (backend.backend === 'webgpu') {
      const rs = internal as RenderScene, r = (backend as WebGpuBackend).renderer;
      const { createGpuCompute } = await import('../render/compute-webgpu.ts');
      alive('createCompute');
      beginLoad(r.cache);
      try {
        const made = await createGpuCompute(
          { device: r.device, cache: r.cache, mem: rs.mem, lines: rs.lines, timestamps: r.timer.enabled }, desc, alive,
        );
        rs.compute = made.frame;
        return handle(made, () => { rs.compute = null; });
      } finally {
        endLoad(r.cache);
      }
    }
    const rs = internal as unknown as GlRenderScene;
    const { createCpuCompute } = await import('../render/gl/compute.ts');
    alive('createCompute');
    const made = createCpuCompute(desc, rs.lines, alive);
    rs.compute = made.frame;
    return handle(made, () => { rs.compute = null; });
  } catch (error) {
    taken.delete(internal);
    // A destroyed device fails the compilation in its own words; say what happened instead.
    alive('createCompute');
    throw error;
  }

  function handle(made: Omit<Compute, 'remove'> & { free(): void }, unset: () => void): Compute {
    const { pass, run, write, read, layout, lines, gpu } = made;
    return {
      pass, run, write, read, layout, lines, gpu,
      remove() {
        if (removed || scene.destroyed) return;
        removed = true;
        unset();
        made.free();
        taken.delete(internal);
      },
    };
  }
}
