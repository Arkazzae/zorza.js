// The part of a material's texture placement that cannot wait for load: a transform that rotates,
// a mirror on a normal-mapped material, or a material that samples TEXCOORD_1 is written into the
// uv0 of the parts drawn with it, before tangents are generated and the UVs are quantised
// (ARCHITECTURE.md §8, src/asset/texture-transform.ts).

import type { UvBake } from '../../src/asset/texture-transform.ts';
import type { VertexStreams } from '../../src/asset/vertex-streams.ts';

/**
 * Replaces uv0 by matrix · TEXCOORD_<texCoord>. Returns false, leaving the part without uv0, when
 * it has no such TEXCOORD set. Tangents the packer generates later come from the written UVs, so
 * they follow the normal map as it is placed. The file's own tangents are left as they are: three.js
 * and Babylon.js light a normal map with the TANGENT attribute as given, whatever its texture
 * transform (measured on TextureTransformMultiTest), and so does the Khronos sample renderer's shader.
 */
export function bakeUv(s: VertexStreams, bake: UvBake): boolean {
  const src = bake.texCoord === 1 ? s.uv1 : s.uv0;
  if (!src) {
    s.uv0 = null;
    return false;
  }
  const [a, b, c, d] = bake.matrix;
  // A new array: uv1 stays the lightmap set whatever uv0 becomes.
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 2) {
    const u = src[i], v = src[i + 1];
    out[i] = a * u + b * v;
    out[i + 1] = c * u + d * v;
  }
  s.uv0 = out;
  return true;
}
