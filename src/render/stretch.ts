// Keep the scale planner out of the ordinary uniform-scale startup on both backends.
import type { ResolvedContent } from './content-defaults.ts';
import type { SceneOptions } from './renderer.ts';

export type StretchOptions = Pick<SceneOptions, 'stretch' | 'editable' | 'mergeStatics'>;
export interface StretchPlan {
  listed: Uint8Array;
  twins: Uint8Array;
  stretchMaterials?: Uint8Array;
  /** WebGPU: SceneOptions.stretch's list, which `listed` is again once the scene's statics spawned (renderer.ts). */
  own?: Uint8Array;
}

/** All exceptional values, including invalid input, reach the full scale validator before upload. */
export async function planStretch(
  content: ResolvedContent, opts: StretchOptions, readsTargets: ((material: number) => boolean) | null,
): Promise<StretchPlan> {
  if (opts.stretch || content.meshes.some(m => m.stretch === true) || content.statics.some(s => typeof s.scale !== 'number' || !(s.scale > 0 && s.scale < Infinity))) {
    return (await import('./stretch-plan.ts')).buildStretchPlan(content, opts, readsTargets);
  }
  const n = content.meshes.length;
  return { listed: new Uint8Array(n), twins: new Uint8Array(n) };
}
