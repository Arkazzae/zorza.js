// Package entry `zorzajs/water`: flat waters in a scene. createWaters loads the started renderer's half
// (render/water-webgpu.ts, render/gl/water.ts), so a game that imports nothing from here fetches none of it.

import { fail } from '../core/assert.ts';
import { beginLoad, endLoad } from '../gpu/pipeline-cache.ts';
import { COUNT_NONE, createMemory, record, release, releaseScope, type OwnedGpuObject } from '../gpu/resources.ts';
import type { SceneCore } from '../render/backend.ts';
import type { GlBackend } from '../render/gl/renderer.ts';
import type { RenderScene } from '../render/renderer.ts';
import type { HeldTextures } from '../render/texture-holders.ts';
import { WaterSet, type Water, type WaterDesc } from '../render/water.ts';
import type { WebGpuBackend } from '../render/webgpu-backend.ts';

export type { Water, WaterColor, WaterDesc, WaterMirror, WaterRingLook } from '../render/water.ts';

/** What createWaters takes: the scene createScene returned. */
export interface WaterScene {
  readonly destroyed: boolean;
}

/**
 * @experimental The waters of one scene. What may change in a minor release: the options, their defaults and the
 * picture.
 */
export interface Waters {
  /** The waters, in the order they were given. */
  readonly list: readonly Water[];
  /** Takes the waters out of the scene and frees their memory. Destroying the scene does too. */
  remove(): void;
}

/**
 * @experimental Puts flat waters into a scene: rectangles or polygons, each at its height with its own look, drawn
 * after the opaque surfaces and before volumes, glass and blended surfaces. A load step: it compiles here, so await it
 * before the first frame that should show them. One call a scene; up to 16 waters.
 *
 * Supply the bed, the banks and obstacles as opaque geometry and leave the surface open. It needs scene-linear colour
 * (no fog in `'srgb'` space) and the tier's knobs.opaqueColor `'exact'`.
 *
 * @throws An EngineError naming the water and the field on a value out of its range.
 * @example
 * const waters = await createWaters(scene, [{ bounds: [-20, -20, 20, 20], waves: 0.07 }]);
 * waters.list[0].ripple(2, 3);
 */
export async function createWaters(scene: WaterScene, waters: readonly WaterDesc[]): Promise<Waters> {
  if (scene === null || typeof scene !== 'object') fail('createWaters: give the scene createScene returned');
  if (scene.destroyed) fail('createWaters: the scene was destroyed');
  const core = (scene as unknown as { readonly internal?: SceneCore }).internal;
  if (core?.host === undefined) fail('createWaters: give the scene createScene returned');
  const backend = core.host[0] as WebGpuBackend | GlBackend;
  if (core.fog?.space === 'srgb') fail('createWaters: water needs scene-linear colour, which a scene with display-space fog does not keep');
  if (core.water !== undefined) fail('createWaters: the scene has waters; remove() them first');
  const set = new WaterSet(waters, core.split);
  for (let i = 0; i < set.list.length; i++) {
    const mirror = set.list[i].mirror;
    if (mirror !== null && !core.viewTargets.some((v) => v.index === mirror.texture)) {
      fail(`createWaters: waters[${i}].mirror.texture ${mirror.texture} is not a view target of the scene (TextureDesc.target)`);
    }
  }
  // Claimed before anything awaits, so a second call is refused.
  core.water = null;
  const mem = createMemory(core.mem);
  try {
    let half: NonNullable<SceneCore['water']>;
    if (backend.backend === 'webgpu') {
      const renderer = (backend as WebGpuBackend).renderer;
      if (renderer.knobs.opaqueColor !== 'exact') fail('createWaters: water needs knobs.opaqueColor \'exact\'');
      const { webgpuWater } = await import('../render/water-webgpu.ts');
      const { initDepthResolve } = await import('../render/post-depth-pass.ts');
      beginLoad(renderer.cache);
      try {
        if (renderer.forward.sampleCount > 1) renderer.post.depth ??= await initDepthResolve(renderer.cache);
        half = await webgpuWater(renderer, core as unknown as RenderScene, set, mem);
      } finally {
        endLoad(renderer.cache);
      }
    } else {
      const { glWater } = await import('../render/gl/water.ts');
      half = await glWater(backend as GlBackend, core, set, mem);
    }
    if (scene.destroyed) fail('createWaters: the scene was destroyed');
    core.water = half;
  } catch (error) {
    delete core.water;
    releaseScope(mem);
    throw error;
  }
  // A mirror is bound as it is: an edit may neither release nor replace its texture until remove().
  const held = (core.textures as HeldTextures).holders ??= [];
  const holders = set.list.flatMap(({ mirror }) => mirror === null ? [] : [{ texture: mirror.texture, what: 'the mirror of a water (createWaters)', follows: false }]);
  held.push(...holders);
  // Runs once: by remove(), or as the scene is destroyed.
  let live = true;
  const owned = {
    label: 'waters',
    destroy() {
      if (!live) return;
      live = false;
      set.drop();
      for (const holder of holders) held.splice(held.indexOf(holder), 1);
      delete core.water;
      releaseScope(mem);
    },
  } as unknown as OwnedGpuObject;
  record(core.mem, owned, COUNT_NONE, 0);
  return Object.freeze({
    list: Object.freeze(set.list.slice()),
    remove() { if (live) release(core.mem, owned); },
  });
}
