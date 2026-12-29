// What createDecals (index.ts) loads once there is a scene to give decals to: the materials' pictures, the pool and the
// running backend's half. The entry itself holds only its checks, so importing zorzajs/decals splits no file of a
// game's start.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { SceneCore } from '../render/backend.ts';
import type { GlBackend } from '../render/gl/renderer.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import type { RenderScene } from '../render/renderer.ts';
import type { WebGpuBackend } from '../render/webgpu-backend.ts';
import { readWorldPose, type Instance } from '../scene/instance.ts';
import { buildDecalMaterials } from './images.ts';
import type { DecalPoolOptions, Decals } from './index.ts';
import { DecalPool } from './pool.ts';

export async function createSceneDecals(scene: Scene, core: SceneCore, options: DecalPoolOptions): Promise<Decals> {
  const textureSize = options.textureSize ?? 256;
  const { looks, names, textures } = buildDecalMaterials(options.materials, textureSize);
  const pool = new DecalPool(options.max ?? 256, looks, names, textureSize, (parent: Instance, out: Float64Array): number => {
    if (!parent.alive) return -1;
    // Alive in another scene: its slot and root are that scene's.
    if (parent._root.dyn !== core.dynamic) fail('decal: parent must be an instance of this scene');
    readWorldPose(parent, out);
    return parent._root.dyn.visible[parent._slot()] !== 0 ? 1 : 0;
  });
  const [backend, time] = core.host!;
  if (backend.backend === 'webgpu') {
    const { attachWebGpuDecals } = await import('./webgpu.ts');
    await attachWebGpuDecals((backend as WebGpuBackend).renderer, core as unknown as RenderScene, time, pool, textures);
  } else {
    const { attachGlDecals } = await import('./gl.ts');
    await attachGlDecals((backend as GlBackend).particleHost, core as unknown as GlRenderScene, time, pool, textures);
  }
  // For saveScene, which tells what it leaves out.
  (core as { decalPool?: DecalPool }).decalPool = pool;
  const open = (): void => {
    if (scene.destroyed) fail('decals: the scene was destroyed');
  };
  return {
    add(desc) {
      open();
      return pool.add(desc);
    },
    clear() {
      open();
      pool.clear();
    },
    get count() { return pool.count; },
    get max() { return pool.max; },
    get overflow() { return pool.overflow; },
  };
}
