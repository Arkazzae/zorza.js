// Decals in the forward fragment shader (src/decals/webgpu.ts): an edit of a composed forward module, which changes
// the surface sampleSurface returned before shadeSurface lights it, so a mark is lit, shadowed, reflected and fogged
// exactly as the surface under it. Only a scene with decals compiles it.
//
// The edit hangs on shadeSurface's signature alone, whatever else was composed into the module: the parameter gets
// another name and the body starts with the decalled copy. The entry points' own `s` stays the bare surface.
//
// No derivatives: a box may end inside a 2 × 2 quad, where neighbours' coordinates mean nothing, and the loop over a
// cluster's decals is not uniform control flow. The mip level comes from the pixel's size in world units at the
// fragment's depth and the angle of view.

import { editText } from './edit-text.ts';
import { MIN_ROUGHNESS } from '../src/render/material-layout.ts';
import { CLUSTER_X, CLUSTER_Y, CLUSTER_Z, DECAL_GRID_AT, DECAL_LIST_AT, DECAL_VEC4 } from '../src/render/decal-layout.ts';

/** The group-0 bindings the edit adds, after the forward frame group's. */
export const DECAL_DATA_BINDING = 12;
export const DECAL_MAPS_BINDING = 13;

const SIGNATURE = 'fn shadeSurface(in: VsOut, s: Surface) -> vec3f {';

/** The bindings and functions; the records' place comes in the buffer's header (pool.ts). */
export function decalFunctionsWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(${DECAL_DATA_BINDING}) var<storage, read> decalData: array<vec4f>;
@group(0) @binding(${DECAL_MAPS_BINDING}) var decalMaps: texture_2d_array<f32>;
// Off for blended surfaces (their pipelines): a mark on glass or smoke would paint what lies behind.
override DECALS: bool = true;

// A surface layer's bytes back from what the sRGB sampler decoded.
fn decalBytes(c: vec3f) -> vec3f {
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));
}

fn decalApply(in: VsOut, s: ptr<function, Surface>) {
  let header = decalData[0];
  if (header.z == 0.0) { return; }
  let P = in.world;
  let depth = -(frame.view * vec4f(P, 1.0)).z;
  let slice = u32(clamp(floor(log2(max(depth, 1e-6)) * header.x + header.y), 0.0, ${CLUSTER_Z - 1}.0));
  let clip = frame.viewProj * vec4f(P, 1.0);
  let ndc = clip.xy / clip.w;
  let tx = u32(clamp((ndc.x * 0.5 + 0.5) * ${CLUSTER_X}.0, 0.0, ${CLUSTER_X - 1}.0));
  let ty = u32(clamp((0.5 - ndc.y * 0.5) * ${CLUSTER_Y}.0, 0.0, ${CLUSTER_Y - 1}.0));
  let cell = (slice * ${CLUSTER_Y}u + ty) * ${CLUSTER_X}u + tx;
  let pair = decalData[${DECAL_GRID_AT}u + cell / 2u];
  let at = select(pair.xy, pair.zw, (cell & 1u) == 1u);
  let first = u32(at.x);
  let count = u32(at.y);
  if (count == 0u) { return; }
  let pixel = select(depth, 1.0, frame.proj[3][3] != 0.0) * 2.0 / (frame.proj[1][1] * frame.viewport.y);
  let V = viewDirection(P);
  let ng = (*s).ng;
  let footprint = pixel / sqrt(max(dot(ng, V), 0.05));
  let mapSize = f32(textureDimensions(decalMaps).x);
  let lastLevel = log2(mapSize);
  for (var i = 0u; i < count; i++) {
    let k = first + i;
    let index = u32(decalData[${DECAL_LIST_AT}u + k / 4u][k % 4u]);
    let o = u32(header.w) + index * ${DECAL_VEC4}u;
    let ids = decalData[o + 7u];
    if (((u32(ids.z) | (u32(ids.w) << 16u)) & in.ids.z) == 0u) { continue; }
    let r0 = decalData[o];
    let r1 = decalData[o + 1u];
    let r2 = decalData[o + 2u];
    let q = vec3f(dot(r0.xyz, P) + r0.w, dot(r1.xyz, P) + r1.w, dot(r2.xyz, P) + r2.w);
    if (any(abs(q) > vec3f(1.0))) { continue; }
    let axis = decalData[o + 3u];
    let limits = decalData[o + 8u];
    // Faded by the angle between the surface and the box's axis, and towards the box's two faces along it.
    let facing = clamp((dot(ng, axis.xyz) - limits.y) / max(limits.x - limits.y, 1e-4), 0.0, 1.0);
    let fade = facing * facing * (3.0 - 2.0 * facing) * clamp((1.0 - abs(q.z)) * 4.0, 0.0, 1.0);
    if (fade <= 0.0) { continue; }
    let uv = vec2f(q.x * 0.5 + 0.5, 0.5 - q.y * 0.5);
    let lod = clamp(log2(max(footprint * limits.z, 1.0)), 0.0, lastLevel);
    var texel = vec4f(1.0);
    if (ids.x >= 0.0) { texel = textureSampleLevel(decalMaps, envSampler, uv, i32(ids.x), lod); }
    let color = decalData[o + 4u];
    let emissive = decalData[o + 5u];
    let factors = decalData[o + 6u];
    // The record's alpha and the fades; the picture's coverage is in texel.a, and its colour is premultiplied by it.
    let strength = color.a * fade;
    let coverage = texel.a * strength;
    (*s).base = (*s).base * (1.0 - coverage * emissive.w) + texel.rgb * color.rgb * (strength * emissive.w);
    (*s).emissive = (*s).emissive * (1.0 - coverage * emissive.w) + emissive.rgb * coverage;
    var bytes = vec4f(128.0 / 255.0, 128.0 / 255.0, 1.0, 1.0);
    if (ids.y >= 0.0) {
      let t = textureSampleLevel(decalMaps, envSampler, uv, i32(ids.y), lod);
      bytes = vec4f(decalBytes(t.rgb), t.a);
    }
    (*s).roughness = mix((*s).roughness, clamp(factors.x * bytes.z, ${MIN_ROUGHNESS}, 1.0), coverage * factors.z);
    (*s).metallic = mix((*s).metallic, factors.y * bytes.w, coverage * factors.w);
    if (axis.w > 0.0) {
      // The box's right and up, laid into the surface.
      let n = (*s).n;
      let right = r0.xyz - n * dot(n, r0.xyz);
      let T = right * inverseSqrt(max(dot(right, right), 1e-8));
      let B = cross(n, T);
      let xy = (bytes.xy - vec2f(128.0 / 255.0)) * 2.0;
      let z = sqrt(max(1.0 - dot(xy, xy), 0.0));
      let mapped = normalize(T * (xy.x * axis.w) + B * (xy.y * axis.w) + n * z);
      (*s).n = normalize(mix(n, mapped, coverage));
    }
  }
}
`;
}

/** `text` (a composed forward module) with the decals before its lighting. */
export function decalsWgsl(text: string): string {
  return editText(text, [[
    SIGNATURE,
    `${decalFunctionsWgsl()}
fn shadeSurface(in: VsOut, bare: Surface) -> vec3f {
  var s = bare;
  if (DECALS) { decalApply(in, &s); }`,
    1,
  ]], 'decals');
}
