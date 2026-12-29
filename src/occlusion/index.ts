// Package entry of `zorzajs/occlusion`: GPU culling of the static instances that are hidden behind others. Nothing of it
// is part of `zorzajs`: a game that does not import it downloads none of it.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { SceneCore } from '../render/backend.ts';
import { createOcclusionStats, type HiddenStatic, type OcclusionOptions, type OcclusionStats } from '../render/occlusion-stats.ts';
import type { Occlusion } from '../render/occlusion.ts';
import type { WebGpuBackend } from '../render/webgpu-backend.ts';

export type { HiddenStatic, OcclusionOptions, OcclusionStats } from '../render/occlusion-stats.ts';

/** One scene's occlusion culling, from createOcclusionCulling. */
export interface OcclusionCulling {
  /** What the culling does and, with `counters`, what it counted. One object for its life. */
  readonly stats: OcclusionStats;
  /**
   * The static instances found hidden in the view drawn last, for diagnostics (freezeCulling of zorzajs/devtools takes
   * them). It copies and waits for the GPU: not something to call every frame. Empty on WebGL 2 and after remove().
   */
  readHidden(): Promise<HiddenStatic[]>;
  /** Draws the scene as without the culling from the next frame on and frees its memory. Destroying the scene does too. */
  remove(): void;
}

/**
 * Makes the scene test its static instances against the depth of the frame it is drawing, and leave out the hidden ones.
 * The picture stays the same, except which of two surfaces at exactly equal depth wins. A load step: await it before
 * the first frame that should use it. WebGPU only; on WebGL 2 the scene draws as before and `stats.reason` is 'webgl2'.
 * A camera view into a texture is drawn whole. In an editable scene, the statics an edit adds or records again are drawn
 * from the commit's first frame, without a test until the culling has taken them in, at about 1 ms a frame.
 */
export async function createOcclusionCulling(scene: Scene, options: OcclusionOptions = {}): Promise<OcclusionCulling> {
  if (typeof scene !== 'object' || scene === null) fail('createOcclusionCulling: expected a scene from engine.createScene');
  if (scene.destroyed) fail('createOcclusionCulling: the scene was destroyed');
  if (typeof options !== 'object' || options === null || Object.keys(options).some(k => k !== 'counters')) {
    fail('createOcclusionCulling: options is { counters?: boolean }');
  }
  const internal = scene.internal;
  const host = (internal as unknown as SceneCore).host;
  if (host === undefined) fail('createOcclusionCulling: expected a scene from engine.createScene');
  const [backend] = host;
  if (backend.backend !== 'webgpu') return { stats: createOcclusionStats('webgl2'), readHidden: async () => [], remove() {} };
  // Screen-space effects draw the main pass themselves (scene.occlusion stays theirs); the culling draws into it.
  const effects = internal.chain?.plan.inputs;
  if ((effects === undefined ? internal.occlusion !== undefined : effects.culling !== null) || making.has(internal)) fail('createOcclusionCulling: the scene already has occlusion culling');
  making.add(internal);
  let culling: Occlusion;
  try {
    const { Occlusion } = await import('../render/occlusion.ts');
    culling = await Occlusion.create((backend as WebGpuBackend).renderer, internal, options);
  } finally {
    making.delete(internal);
  }
  if (effects === undefined) internal.occlusion = culling.execute;
  else effects.culling = culling;
  return new Culling(culling, () => {
    if (effects === undefined) internal.occlusion = undefined;
    else effects.culling = null;
  });
}

const making = new WeakSet<object>();

class Culling implements OcclusionCulling {
  readonly stats: OcclusionStats;
  /** The implementation, for the engine's own tests (fault injection). */
  readonly culling: Occlusion;
  private detach: (() => void) | null;

  constructor(culling: Occlusion, detach: () => void) {
    this.culling = culling;
    this.stats = culling.stats;
    this.detach = detach;
  }

  readHidden(): Promise<HiddenStatic[]> {
    return this.culling.readHidden();
  }

  readonly remove = (): void => {
    if (this.detach === null) return;
    this.detach();
    this.detach = null;
    this.culling.release();
  };
}
