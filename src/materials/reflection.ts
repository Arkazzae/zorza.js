import type { HookDesc } from '../render/hook-core.ts';

/** Camera fields needed for reflection. Both cameras keep their own projection and temporal history. */
export interface ReflectionPose {
  readonly position: Float32Array;
  readonly target: Float32Array;
  readonly up: Float32Array;
}

/** Mirror a camera through n·x + d = 0. Use a separate visibility mask to exclude the mirror and objects behind it. */
export function reflectCamera(source: ReflectionPose, mirror: ReflectionPose, plane: ArrayLike<number>): void {
  const x = plane[0], y = plane[1], z = plane[2], d = plane[3], n = x * x + y * y + z * z;
  if (source === mirror || plane.length !== 4 || !(n > 0 && Number.isFinite(n)) || !Number.isFinite(d)) {
    throw new RangeError('Reflection needs a second camera and a finite plane with a nonzero normal');
  }
  for (let i = 0; i < 3; i++) {
    const from = i === 0 ? source.position : i === 1 ? source.target : source.up;
    const to = i === 0 ? mirror.position : i === 1 ? mirror.target : mirror.up;
    const twice = 2 * (x * from[0] + y * from[1] + z * from[2] + (i === 2 ? 0 : d)) / n;
    to[0] = from[0] - x * twice;
    to[1] = from[1] - y * twice;
    to[2] = from[2] - z * twice;
  }
}

/** Copy the reflected camera's view-projection after updateCamera into a mirror material's params. */
export function reflectionProjection(params: Record<string, number | readonly number[]>, m: ArrayLike<number>): void {
  if (m.length !== 16) throw new RangeError('Reflection requires a view-projection matrix');
  params.mirrorX = [m[0], m[4], m[8], m[12]];
  params.mirrorY = [m[1], m[5], m[9], m[13]];
  params.mirrorW = [m[3], m[7], m[11], m[15]];
}

/** Project a separate camera target onto a world-space mirror. Assign the target as an unlit colorTexture. */
export function planarReflection(name = 'planarReflection'): HookDesc {
  return {
    name, surfaceFrame: true, castShadows: false,
    params: { mirrorX: 'vec4f', mirrorY: 'vec4f', mirrorW: 'vec4f' },
    wgsl: `fn adjustUv(u: UvHookIn) -> vec2f {
  let worldPoint = vec4f(u.world, 1.0);
  let clip = vec2f(dot(u.params.mirrorX, worldPoint), dot(u.params.mirrorY, worldPoint));
  let w = max(0.000001, dot(u.params.mirrorW, worldPoint));
  return clamp(vec2f(0.5) + vec2f(0.5, -0.5) * clip / w, vec2f(0.0), vec2f(1.0));
}`,
  };
}

/** Box-projected local equirectangular radiance. Supply a linear mipmapped texture as localRadiance.
 * params are boxMin.xyz and intensity, boxMax.xyz and highest mip, and capture.xyz and edge fade in world units. */
export function localReflection(name = 'localReflection'): HookDesc {
  return {
    name, surfaceFrame: true, castShadows: true, receiveIrradianceGrid: true, textures: ['localRadiance'],
    params: { boxMin: 'vec4f', boxMax: 'vec4f', capture: 'vec4f' },
    wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  let lo = s.params.boxMin.xyz;
  let hi = s.params.boxMax.xyz;
  let inside = min(s.world - lo, hi - s.world);
  let distanceToEdge = min(inside.x, min(inside.y, inside.z));
  let weight = clamp(distanceToEdge / max(0.00001, s.params.capture.w), 0.0, 1.0);
  let ray = reflect(-s.view, s.normal);
  let corner = mix(lo, hi, step(vec3f(0.0), ray));
  let reach = abs(corner - s.world) / max(abs(ray), vec3f(0.000001));
  let farPoint = s.world + ray * min(reach.x, min(reach.y, reach.z));
  let delta = farPoint - s.params.capture.xyz;
  let direction = delta / max(0.000001, length(delta));
  let phi = atan2(direction.z, direction.x + 0.0000001);
  let theta = acos(clamp(direction.y, -1.0, 1.0));
  let uv = vec2f(0.5 + phi * 0.159154943, theta * 0.318309886);
  let radiance = textureSampleLevel(localRadiance, hookSampler, uv, s.roughness * s.params.boxMax.w).rgb;
  let f0 = mix(vec3f(0.04), s.base, s.metallic);
  let f = f0 + (vec3f(1.0) - f0) * pow(1.0 - clamp(dot(s.view, s.normal), 0.0, 1.0), 5.0);
  var o = s;
  o.emissive = s.emissive + radiance * f * weight * s.params.boxMin.w * s.occlusion;
  return o;
}`,
  };
}
