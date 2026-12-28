// The WebGL 2 half of the material states (../material-states.ts): gives a material's occlusion map its texture, with
// its own sampler, at the hook textures' units past the lobes' six. A material with a separate occlusion map has no hook.
import type { GlTexture } from '../../gpu/resources.ts';
import type { MaterialDesc } from '../../scene-contract/content-types.ts';
import { AO_UNIT, occlusionOf, occlusionSampler } from '../material-states.ts';
import type { GlSceneHost, samplerFor } from './scene.ts';

/** The textures a material's states add to the hook textures' units, null where it has none. */
export function glStateMaps(
  m: MaterialDesc, pick: (index: number | undefined, usage: string, want: string) => GlTexture | null, host: GlSceneHost, sampler: typeof samplerFor,
): ((GlTexture & { readonly sampler?: WebGLSampler }) | null)[] | null {
  const ao = occlusionOf(m);
  if (ao === null) return null;
  const maps: ((GlTexture & { readonly sampler?: WebGLSampler }) | null)[] = new Array(AO_UNIT).fill(null);
  const texture = pick(ao.texture, 'orm', 'rgba8unorm')!;
  maps.push({ ...texture, sampler: sampler(host, occlusionSampler(m)) });
  return maps;
}
