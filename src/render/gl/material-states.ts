// The WebGL 2 half of the material states (../material-states.ts): gives a material's occlusion and height maps their
// textures, each with its own sampler, at the hook textures' units past the lobes' six. Such a material has no hook.
import type { GlTexture } from '../../gpu/resources.ts';
import type { MaterialDesc } from '../../scene-contract/content-types.ts';
import { MAPS, mapOf, mapSampler } from '../material-states.ts';
import type { GlSceneHost, samplerFor } from './scene.ts';

/** The textures a material's states add to the hook textures' units, null where it has none. */
export function glStateMaps(
  m: MaterialDesc, pick: (index: number | undefined, usage: string, want: string) => GlTexture | null, host: GlSceneHost, sampler: typeof samplerFor,
): ((GlTexture & { readonly sampler?: WebGLSampler }) | null)[] | null {
  let maps: ((GlTexture & { readonly sampler?: WebGLSampler }) | null)[] | null = null;
  for (const { slot, unit } of MAPS) {
    const map = mapOf(m, slot);
    if (map === null) continue;
    maps ??= [];
    while (maps.length < unit) maps.push(null);
    maps.push({ ...pick(map.texture, 'orm', 'rgba8unorm')!, sampler: sampler(host, mapSampler(m, slot)) });
  }
  return maps;
}
