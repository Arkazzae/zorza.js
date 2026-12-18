import type { HookDesc, ScreenHookDesc } from '../render/hook-core.ts';

/** Tile bevels and wet stone. tile = repetitions.xy, bevel in UV cells, slope.
 * water = level, damp rise, wetness, caustic gain. All distances use world units. */
export function wetSurface(name = 'wetSurface'): HookDesc {
  return {
    name, surfaceFrame: true, castShadows: true, receiveIrradianceGrid: true,
    params: { tile: 'vec4f', water: 'vec4f' },
    wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  let tile = s.params.tile;
  let water = s.params.water;
  let grid = s.uv * tile.xy;
  let cell = fract(grid) - vec2f(0.5);
  let edge = vec2f(0.5) - abs(cell);
  let footprint = max(fwidth(grid), vec2f(0.0001));
  let bevel = max(footprint, vec2f(tile.z));
  let groove = (vec2f(1.0) - smoothstep(vec2f(0.0), bevel, edge)) *
      clamp(vec2f(tile.z) / footprint, vec2f(0.0), vec2f(1.0));
  let mortar = max(groove.x, groove.y);
  let tangent = s.tangent.xyz;
  let bitangent = cross(s.geometricNormal, tangent) * s.tangent.w;
  let slope = groove * cell * (2.0 * tile.w);
  let layer = water.x - s.world.y;
  let damp = clamp(water.z, 0.0, 1.0) * (1.0 - smoothstep(0.0, max(water.y, 0.0001), -layer));
  let wear = sin(dot(grid, vec2f(2.6, 8.1))) * cos(dot(grid, vec2f(7.5, -2.3)));
  let grain = wear * clamp(1.0 - 4.0 * max(footprint.x, footprint.y), 0.0, 1.0);
  var o = s;
  o.normal = normalize(s.normal + tangent * slope.x + bitangent * slope.y);
  o.base = s.base * (1.0 - 0.35 * damp) * (1.0 - 0.3 * mortar);
  let dry = clamp(s.roughness + grain * tile.w * 0.2 + 0.1 * mortar, 0.04, 1.0);
  o.roughness = mix(dry, min(dry, 0.09 + 0.23 * mortar), damp);
  // Approximate concentration by the inverse area of two crossing, refracted wave families.
  let p = s.world.xz + s.world.y * vec2f(0.11, 0.27);
  let wave = vec2f(sin(dot(p, vec2f(9.0, 4.0)) + 1.4 * s.time), cos(dot(p, vec2f(-3.0, 8.0)) - s.time));
  let magnification = vec2f(1.0) - min(0.92, max(0.0, layer) * 1.8) * wave;
  let flux = max(0.0, 1.0 / max(0.14, magnification.x * magnification.y) - 1.0);
  let filterWeight = clamp(1.0 - 6.0 * length(fwidth(p)), 0.0, 1.0);
  let gain = max(water.w, 0.0) * exp(-max(0.0, layer) * 0.8) * filterWeight;
  o.emissive = s.emissive + o.base * vec3f(0.65, 0.94, 1.0) * flux * gain * s.occlusion;
  return o;
}`,
  };
}

/** Short-range contact darkening and colour bleeding. contact = radius in pixels, maximum world distance,
 * obscurance and bounce gain. Samples the unresolved scene exactly once, before tone mapping. */
export function contactLighting(name = 'contactLighting'): ScreenHookDesc {
  return {
    name, depth: true, params: { contact: 'vec4f' },
    wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
  let cfg = c.params.contact;
  let pixel = abs(vec2f(dpdx(c.uv.x), dpdy(c.uv.y)));
  let d = sceneDepthAt(c.uv);
  let origin = sceneWorldAt(c.uv, max(d, 0.000001));
  let face = cross(dpdx(origin), dpdy(origin));
  let towardsEye = sceneWorldAt(c.uv, 1.0) - origin;
  let normal = face * sign(dot(face, towardsEye)) * inverseSqrt(max(1e-24, dot(face, face)));
  if (d <= 0.0 || cfg.x <= 0.0 || cfg.y <= 0.0) { return hdr; }
  var axis = vec2f(1.0, 0.0);
  var blocked = 0.0;
  var bounce = vec3f(0.0);
  for (var k = 0; k < 8; k++) {
    let uv = c.uv + axis * pixel * cfg.x;
    axis = vec2f(axis.x - axis.y, axis.x + axis.y) * 0.70710678;
    if (uv.x <= 0.0 || uv.y <= 0.0 || uv.x >= 1.0 || uv.y >= 1.0) { continue; }
    let depth = sceneDepthAt(uv);
    if (depth <= 0.0) { continue; }
    let delta = sceneWorldAt(uv, depth) - origin;
    let dist = max(0.00001, length(delta));
    let cosine = max(0.0, dot(normal, delta) / dist - 0.04);
    let weight = 0.125 * cosine * max(0.0, 1.0 - dist / cfg.y);
    blocked += weight;
    bounce += min(sceneColorAt(uv), vec3f(16.0)) * weight;
  }
  return hdr * (1.0 - clamp(blocked * cfg.z, 0.0, 1.0)) + bounce * max(0.0, cfg.w);
}`,
  };
}
