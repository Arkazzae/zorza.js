// The world's shadow at one place, for a first-person layer with shadows of its own (render/first-person-shadows.ts):
// for every light that has a world map, the mean of the map at seven points round the place, multiplied into the colour
// of the layer's own copy of that light's record. So a weapon goes dark as its owner steps into a shadow, as a whole.

import { FrameStruct } from '../src/render/material-layout.ts';
import { LIGHTS_WGSL } from '../src/render/lights.ts';
import shadowSample from './shadow-sample.wgsl.ts';

/** How far the six outer points lie from the place, in metres: what ramps a hard shadow edge as the player walks. */
export const SPREAD = 0.15;

export const firstPersonShadowWgsl: string = /* wgsl */ `
${FrameStruct.wgsl}
${LIGHTS_WGSL}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> lights: array<Light>;
@group(0) @binding(2) var shadowAtlas: texture_depth_2d_array;
@group(0) @binding(3) var shadowSampler: sampler_comparison;
@group(0) @binding(4) var<storage, read_write> records: array<Light>;
// xyz the place, w the number of lights.
@group(0) @binding(5) var<uniform> place: vec4f;
${shadowSample}
fn worldShadow(light: Light, P: vec3f) -> f32 {
  if (light.info.x % 256u == LIGHT_DIRECTIONAL) {
    let L = -light.dir.xyz;
    return cascadeShadow((light.info.z & 63u) - 1u, P, L, L, (frame.viewProj * vec4f(P, 1.0)).w);
  }
  let toLight = light.posRange.xyz - P;
  let dist = length(toLight);
  if (dist >= light.posRange.w || dist < 1e-4) { return 1.0; }
  let L = toLight / dist;
  // The kind alone: a lamp of another decay has its header's place above it.
  return localShadow(vec4u(light.info.x & 255u, light.info.yzw), P, L, L, toLight, dist);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= u32(place.w)) { return; }
  let light = lights[i];
  if (light.info.z == 0u) { return; }
  var sum = worldShadow(light, place.xyz);
  for (var k = 0u; k < 6u; k++) {
    var point = place.xyz;
    point[k / 2u] += select(-${SPREAD}, ${SPREAD}, k % 2u == 0u);
    sum += worldShadow(light, point);
  }
  records[i].color = vec4f(light.color.rgb * (sum / 7.0), light.color.w);
}
`;
