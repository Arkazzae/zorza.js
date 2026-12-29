// Package entry of `zorzajs/decals`: bullet marks, soot, stains and footprints on whatever is hit, placed while the game
// runs. A decal is a box; every opaque and masked surface inside it takes the decal's colour, normal, roughness,
// metallic and emission before it is lit, so the mark is lit and shadowed as the surface is. Nothing of it is part of
// `zorzajs`: a game that does not import it downloads none of it.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { SceneCore } from '../render/backend.ts';
import type { DecalMaterialDesc } from './images.ts';
import type { Decal, DecalDesc } from './pool.ts';

export type { DecalImage, DecalMaterialDesc, DecalPixels } from './images.ts';
export type { Decal, DecalChange, DecalDesc } from './pool.ts';

/** What createDecals makes the pool for. */
export interface DecalPoolOptions {
  /** The marks the decals of this scene can be, 1 to 64. Their pictures go to the GPU once, here. */
  readonly materials: readonly DecalMaterialDesc[];
  /** Decals alive at once, 1 to 1024; adding one more removes the oldest. @default 256 */
  readonly max?: number;
  /** The side of every picture in texels, a power of two from 4 to 1024. @default 256 */
  readonly textureSize?: number;
}

/** One scene's decals, from createDecals. */
export interface Decals {
  /** Places a decal, over those added before it. Cheap enough to call for every bullet. */
  add(desc: DecalDesc): Decal;
  /** Removes every decal. */
  clear(): void;
  /** Decals alive now. */
  readonly count: number;
  readonly max: number;
  /**
   * Decal and cluster pairs the last frame dropped because too many boxes cover too much of the view: above 0, some of
   * the newest decals are missing from parts of the picture.
   */
  readonly overflow: number;
}

const loading = new WeakSet<SceneCore>();

/**
 * Gives `scene` decals. A load step: await it before the first frame that should show one; it compiles the scene's
 * materials once more with the decals in. The decals and their memory go with the scene.
 *
 * @example
 * const decals = await createDecals(scene, { materials: [{ name: 'hole', map: holePixels, roughness: 0.9 }] });
 * const mark = decals.add({ material: 'hole', position: hit.point, normal: hit.normal, size: [0.1, 0.1, 0.1] });
 * mark.fadeOut(10);
 */
export async function createDecals(scene: Scene, options: DecalPoolOptions): Promise<Decals> {
  if (typeof scene !== 'object' || scene === null) fail('createDecals: expected a scene from engine.createScene');
  if (scene.destroyed) fail('createDecals: the scene was destroyed');
  const core = (scene as unknown as { readonly internal?: SceneCore }).internal;
  if (core?.host === undefined) fail('createDecals: expected a scene from engine.createScene');
  if (typeof options !== 'object' || options === null) fail('createDecals: give { materials }');
  for (const key of Object.keys(options)) {
    if (key !== 'materials' && key !== 'max' && key !== 'textureSize') fail(`createDecals: unknown option "${key}"`);
  }
  if ((core as { decals?: unknown }).decals !== undefined || loading.has(core)) fail('createDecals: the scene already has decals');
  loading.add(core);
  try {
    const { createSceneDecals } = await import('./create.ts');
    return await createSceneDecals(scene, core, options);
  } finally {
    loading.delete(core);
  }
}
