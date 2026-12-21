// The lightmap kernel: paths from texel positions over the shared transport, in the two layers of bakeLightmaps
// (src/gi/lightmaps.ts): layer 0 is the sky a texel sees directly, layer 1 everything else, both as irradiance over π.
// The first directions are the CPU bake's cosine-weighted golden-angle spiral.

import { pathTransportWgsl } from './path-transport.wgsl.ts';
import { PathBakeStruct, PATH_WORKGROUP } from '../src/gi/path/bake-records.ts';

/** Per texel: (layer 0 sum, sum of squared luminance) and (layer 1 sum, paths that started inside a solid). */
export const pathBakeWgsl = (): string => pathTransportWgsl() + /* wgsl */ `
${PathBakeStruct.wgsl}
@group(2) @binding(0) var<uniform> pathBake: PathBake;
// Two vec4 per texel: position and the bits of its atlas index, then the unit normal.
@group(2) @binding(1) var<storage, read> pathTexels: array<vec4f>;
@group(2) @binding(2) var<storage, read_write> pathSums: array<vec4f>;

@compute @workgroup_size(${PATH_WORKGROUP})
fn bake(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= pathBake.texels) { return; }
  let place = pathTexels[id.x * 2u];
  let normal = pathTexels[id.x * 2u + 1u].xyz;
  let texel = bitcast<u32>(place.w);
  pathSeed(texel, 0xffffffffu, pathBake.seed);
  let turn = pathRandom() * 2.0 * PATH_PI;
  let origin = place.xyz + normal * pathEpsilon(place.xyz, 0.0);
  var open = pathSums[id.x * 2u];
  var other = pathSums[id.x * 2u + 1u];
  for (var s = pathBake.first; s < pathBake.first + pathBake.count; s += 1u) {
    pathSeed(texel, s, pathBake.seed);
    // The golden angle times s, reduced before f32 loses it.
    let angle = turn + fract(f32(s % 1048576u) * 0.3819660113) * 2.0 * PATH_PI;
    let direction = pathDirection(normal, (f32(s) + 0.5) / f32(pathBake.total), angle);
    let path = pathTrace(origin, direction, false, pathBake.bounces);
    let y = dot(path.radiance, vec3f(0.2126, 0.7152, 0.0722));
    if (path.escaped) {
      open = vec4f(open.rgb + path.radiance, open.w + y * y);
    } else {
      other = vec4f(other.rgb + path.radiance, other.w + select(0.0, 1.0, path.inside));
      open.w += y * y;
    }
  }
  pathSums[id.x * 2u] = open;
  pathSums[id.x * 2u + 1u] = other;
}
`;
