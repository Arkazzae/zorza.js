// `lit` particles under lamps (ARCHITECTURE §18): the particle module (particles.wgsl.ts) with the scene's point and
// spot lights, their shadows and the irradiance grid added. It loads with the first scene that has a lit kind.
//
// Lamps and grid are read once a particle, in the vertex stage (all four corners compute the same), at one point: the
// particle's centre, moved into the frustum when it lies outside, so that the light clusters hold every lamp that
// reaches it. A lamp wraps softly round the ball of the particle: (1 + n·L) / 2π of its radiance. That is linear in
// the normal, so any number of lamps adds up into four colours (a constant and one per axis), which the fragment
// stage evaluates exactly with its own normal.

import particlesWgsl from './particles.wgsl.ts';
import { editText } from './edit-text.ts';
import { FRAME_GROUP, bindingsWgsl, type BindingDef } from '../src/render/bindings.ts';

// GPUShaderStage values (literals so this module loads in Node).
const VERTEX = 1;
const FRAGMENT = 2;

/** What the lamps read of group 0 beyond the particle module's own bindings: the atlas, its sampler, grid and clusters. */
const LAMP_BINDINGS = FRAME_GROUP.filter(b => b.binding === 2 || b.binding === 3 || (b.binding >= 7 && b.binding <= 9));

/** Group 0 of lit pipelines: the frame block, lights, samplers and ambient cube, and what the lamps read. */
export const PARTICLE_LIT_FRAME_GROUP: readonly BindingDef[] = [
  { ...FRAME_GROUP[0], visibility: VERTEX | FRAGMENT },
  { ...FRAME_GROUP[1], visibility: VERTEX | FRAGMENT },
  ...LAMP_BINDINGS.map(b => ({ ...b, visibility: VERTEX })),
  FRAME_GROUP[5], FRAME_GROUP[10],
];

/** Group 1, binding 6, of lit kinds: each emitter's light mask. */
export const PARTICLE_MASK_BINDING: BindingDef = {
  binding: 6, wgsl: 'var<storage, read> emitterMasks: array<u32>', visibility: VERTEX, entry: { buffer: { type: 'read-only-storage' } },
};

/** (1 + n·L) / 2π is half of this along the constant and along L. */
const WRAP = 0.5 / Math.PI;

/** The share of a lamp that reaches a point: the inverse square, its range window and its spot cone (forward.wgsl.ts). */
export const PARTICLE_FALLOFF_WGSL: string = /* wgsl */ `
fn lampFalloff(d2: f32, range: f32, cone: f32, scale: f32, offset: f32) -> f32 {
  let x = d2 / (range * range);
  if (x >= 1.0) { return 0.0; }
  let window = clamp(1.0 - x * x, 0.0, 1.0);
  let spot = clamp(cone * scale + offset, 0.0, 1.0);
  return window * window * spot * spot / d2;
}
`;

const LAMPS = /* wgsl */ `
${PARTICLE_FALLOFF_WGSL}
// Where a particle reads the light: its centre, moved to the near plane and into the sides of the frustum.
fn lampPoint(p: vec3f) -> vec3f {
  let back = vec3f(frame.view[0][2], frame.view[1][2], frame.view[2][2]);
  var q = p - back * max(frame.camera.w + dot(p - frame.camera.xyz, back), 0.0);
  let clip = frame.viewProj * vec4f(q, 1.0);
  let right = vec3f(frame.view[0][0], frame.view[1][0], frame.view[2][0]);
  let up = vec3f(frame.view[0][1], frame.view[1][1], frame.view[2][1]);
  q += right * ((clamp(clip.x, -clip.w, clip.w) - clip.x) / frame.proj[0][0]);
  q += up * ((clamp(clip.y, -clip.w, clip.w) - clip.y) / frame.proj[1][1]);
  return q;
}

// The forward pass's lightRange for a point in the frustum instead of a fragment.
fn lampRange(q: vec3f) -> vec2u {
  if (frame.clusterDims.w == 0u) { return vec2u(0u, frame.counts.x); }
  let dims = frame.clusterDims.xyz;
  let clip = frame.viewProj * vec4f(q, 1.0);
  let uv = clamp(vec2f(clip.x, -clip.y) / clip.w * 0.5 + 0.5, vec2f(0.0), vec2f(1.0));
  let tile = min(vec2u(uv * vec2f(dims.xy)), dims.xy - 1u);
  // Not from clip.z, which gives no depth where CameraView.clip tilts the near plane.
  let depth = max(-(frame.view * vec4f(q, 1.0)).z, 1e-6);
  let slice = u32(clamp(floor(log2(depth) * frame.clusterDepth.y + frame.clusterDepth.z), 0.0, f32(dims.z - 1u)));
  return clusterGrid[(slice * dims.y + tile.y) * dims.x + tile.x];
}

// One comparison sample of a lamp's shadow map, with the forward pass's offsets for a surface facing the lamp.
fn lampShadow(info: vec4u, q: vec3f, L: vec3f, toLight: vec3f, dist: f32) -> f32 {
  var view = (info.z & 63u) - 1u;
  if (info.x == LIGHT_POINT) {
    let a = abs(toLight);
    if (a.x >= a.y && a.x >= a.z) { view += select(1u, 0u, toLight.x <= 0.0); }
    else if (a.y >= a.z) { view += select(3u, 2u, toLight.y <= 0.0); }
    else { view += select(5u, 4u, toLight.z <= 0.0); }
  }
  let par = frame.shadowParams[view];
  let clip = frame.shadowMatrices[view] * vec4f(q + L * ((par.z + par.w) * par.y * dist), 1.0);
  let coord = clip.xyz / clip.w;
  let rect = frame.shadowRects[view];
  let lit = textureSampleCompareLevel(shadowAtlas, shadowSampler, clamp(coord.xy, rect.xy, rect.zw), i32(par.x), coord.z);
  return mix(lit, 1.0, f32(info.z >> 8u) / 255.0);
}

// E(n) / π of every lamp that reaches q: fill + x n.x + y n.y + z n.z.
struct Lamps {
  fill: vec3f,
  x: vec3f,
  y: vec3f,
  z: vec3f,
}

fn particleLamps(q: vec3f, mask: u32) -> Lamps {
  var sum: Lamps;
  let range = lampRange(q);
  for (var k = 0u; k < range.y; k++) {
    var li = range.x + k;
    if (frame.clusterDims.w != 0u) { li = clusterLights[li]; }
    let posRange = lights[li].posRange;
    let toLight = posRange.xyz - q;
    let d2 = max(dot(toLight, toLight), 1e-4);
    if (d2 >= posRange.w * posRange.w) { continue; }
    let light = lights[li];
    if ((light.info.w & mask) == 0u) { continue; }
    let L = toLight * inverseSqrt(d2);
    let falloff = lampFalloff(d2, posRange.w, dot(-L, light.dir.xyz), light.dir.w, light.color.w);
    if (falloff <= 0.0) { continue; }
    var r = light.color.rgb * (falloff * layerScale(light.info.y) * ${WRAP});
    if (light.info.z != 0u) { r *= lampShadow(light.info, q, L, toLight, sqrt(d2)); }
    sum.fill += r;
    sum.x += r * L.x;
    sum.y += r * L.y;
    sum.z += r * L.z;
  }
  return sum;
}
`;

// The sun's cascades, for a scene whose sun casts: forward.wgsl.ts cascadeShadow with one comparison sample a
// cascade in place of its filter. A particle has no surface normal, so the point moves towards the sun by both biases
// of the cascade, as for a lamp.
const SUN = /* wgsl */ `
fn sunTap(view: u32, q: vec3f, L: vec3f) -> f32 {
  let par = frame.shadowParams[view];
  let clip = frame.shadowMatrices[view] * vec4f(q + L * ((par.z + par.w) * par.y), 1.0);
  let coord = clip.xyz / clip.w;
  let rect = frame.shadowRects[view];
  return textureSampleCompareLevel(shadowAtlas, shadowSampler, clamp(coord.xy, rect.xy, rect.zw), i32(par.x), coord.z);
}

// The cascade by view depth, faded into the next over its last part, the last one out to lit; past it, lit.
fn sunShadow(first: u32, q: vec3f, L: vec3f) -> f32 {
  let depth = -(frame.view * vec4f(q, 1.0)).z;
  let count = u32(frame.cascadeInfo.x);
  var i = 0u;
  loop {
    if (i >= count) { return 1.0; }
    if (depth < frame.cascadeSplits[i]) { break; }
    i++;
  }
  var s = sunTap(first + i, q, L);
  var start = frame.cascadeInfo.z;
  if (i > 0u) { start = frame.cascadeSplits[i - 1u]; }
  let end = frame.cascadeSplits[i];
  let band = max((end - start) * frame.cascadeInfo.y, 1e-4);
  let w = (depth - (end - band)) / band;
  if (w > 0.0) {
    var next = 1.0;
    if (i + 1u < count) { next = sunTap(first + i + 1u, q, L); }
    s = mix(s, next, w);
  }
  return s;
}
`;

/**
 * The lit module: with `grid` (irradiance-grid.wgsl.ts functions, or '') the scene's irradiance grid too, and with
 * `sun` the shadow of a casting sun, read at each corner.
 */
export function particlesLitWgsl(grid = '', sun = false): string {
  const declarations = bindingsWgsl(0, LAMP_BINDINGS) + bindingsWgsl(1, [PARTICLE_MASK_BINDING]);
  return editText(particlesWgsl, [
    ['  @location(3) normal: vec3f,\n}', `  @location(3) normal: vec3f,
  @location(4) fill: vec3f,
  @location(5) lampX: vec3f,
  @location(6) lampY: vec3f,
  @location(7) lampZ: vec3f,
  // The irradiance grid: E/π and the share of the ambient cube it replaces.
  @location(8) grid: vec4f,
  @location(9) @interpolate(flat) mask: u32,${sun ? `
  // How much of the sun reaches this corner.
  @location(10) sunLit: f32,` : ''}
}`, 1],
    ['@vertex\n', `${declarations}${LAMPS}${sun ? SUN : ''}${grid}\n@vertex\n`, 1],
    ['    out.normal = normalize(v + select(vec3f(0.0), d / dl, dl > 1e-9));\n', `    out.normal = normalize(v + select(vec3f(0.0), d / dl, dl > 1e-9));
    out.mask = emitterMasks[slot];
    let q = lampPoint(m.pos);
    let lamps = particleLamps(q, out.mask);
    out.fill = lamps.fill;
    out.lampX = lamps.x;
    out.lampY = lamps.y;
    out.lampZ = lamps.z;${grid === '' ? '' : '\n    out.grid = gridDiffuse(q, v, vec3f(0.0));'}${sun ? `
    out.sunLit = 1.0;
    if (frame.directional.x > 0u) {
      let caster = lights[frame.directional.y];
      if (caster.info.z != 0u && (caster.info.w & out.mask) != 0u) {
        out.sunLit = sunShadow(caster.info.z - 1u, world, -caster.dir.xyz);
      }
    }` : ''}
`, 1],
    ['      light += textureSampleLevel(ambientCube, envSampler, n, 0.0).rgb;\n    }\n', `      light += textureSampleLevel(ambientCube, envSampler, n, 0.0).rgb * (1.0 - in.grid.a);
    }
    light += in.grid.rgb + max(in.fill + in.lampX * n.x + in.lampY * n.y + in.lampZ * n.z, vec3f(0.0));
`, 1],
    ['      let sun = lights[frame.directional.y];\n', `      var sun = lights[frame.directional.y];
      if ((sun.info.w & in.mask) == 0u) { sun.color = vec4f(0.0); }${sun ? '\n      sun.color = vec4f(sun.color.rgb * in.sunLit, sun.color.w);' : ''}
`, 1],
  ], 'lit particles');
}
