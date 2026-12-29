// The waters of a scene (zorzajs/water; src/render/water.ts has the data, water-webgpu.ts draws them). Each water is a
// flat polygon drawn after the opaque surfaces, depth tested against them, which reads the opaque picture and depth:
// refraction into the bed, absorption, foam, and a reflection from a ray marched on the screen, then from the mirror
// view, then from the environment. A view that starts under a water takes its absorption in two blended draws.
// foggedWaterWgsl is the text for a scene with linear fog.
// Work in world units until the march, which works on the ray's projection: top-left UV and reverse Z, both affine
// along a projected segment. shaders/gl/water.glsl.ts is the same text for WebGL 2.

import { FrameFogStruct, FrameStruct, FRAME_WGSL } from '../src/render/material-layout.ts';
import { editText } from './edit-text.ts';
import { FOG_WGSL } from './fog.wgsl.ts';
import fullscreen from './fullscreen.wgsl.ts';
import { VIEW_WGSL } from './view.wgsl.ts';

const water: string = `
${FRAME_WGSL}
${fullscreen}
struct Water {
  bounds: vec4f,
  plane: vec4f,       // height, reach, refraction, reflectance
  extinction: vec4f,  // absorption, foam
  sky: vec4f,         // rgb, waves
  scatter: vec4f,     // rgb, depth
  count: vec4f,       // outline points, rings, flags
  ringLook: vec4f,    // speed, wave number, wavelength, life
  mirror: mat4x4f,
  points: array<vec4f, 16>,
  rings: array<vec4f, 32>,  // x, z, start, strength
}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var opaqueColor: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var opaqueDepth: texture_depth_2d;
@group(0) @binding(4) var envCube: texture_cube<f32>;
@group(0) @binding(5) var<uniform> water: Water;
@group(0) @binding(6) var mirrorColor: texture_2d<f32>;

fn sceneColorAt(uv: vec2f) -> vec3f {
  let size = vec2f(textureDimensions(opaqueColor));
  return textureSampleLevel(opaqueColor, linearSampler, min(uv * frame.viewport.xy, frame.viewport.xy - 0.5) / size, 0.0).rgb;
}
fn sceneDepthAt(uv: vec2f) -> f32 {
  let pixel = clamp(vec2i(uv * frame.viewport.xy), vec2i(0), vec2i(frame.viewport.xy) - vec2i(1));
  return textureLoad(opaqueDepth, pixel, 0);
}
fn sceneWorldAt(uv: vec2f, depth: f32) -> vec3f {
  let p = frame.invViewProj * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), depth, 1.0);
  return p.xyz / max(p.w, 1e-8);
}
fn sceneProject(world: vec3f) -> vec4f {
  let p = frame.viewProj * vec4f(world, 1.0);
  return vec4f(p.xy * vec2f(0.5, -0.5) + vec2f(0.5 * p.w), p.zw);
}

// What a reflected ray sees where nothing nearer was found: the water's own sky colour, else the scene's specular
// environment. Reflection probes belong here.
fn waterSurround(ray: vec3f) -> vec3f {
  if ((u32(water.count.z) & 2u) != 0u) { return water.sky.xyz; }
  let up = vec3f(ray.x, max(ray.y, 0.0), ray.z);
  return textureSampleLevel(envCube, linearSampler, up, 0.0).rgb * frame.exposure.y;
}

// The mirror view's picture where its camera sees a point on the reflected ray. Behind that camera, or off its
// picture, the surroundings stand; the two blend at the picture's edge.
fn waterMirrored(start: vec3f, ray: vec3f) -> vec3f {
  let around = waterSurround(ray);
  if ((u32(water.count.z) & 1u) == 0u) { return around; }
  let clip = water.mirror * vec4f(start + 2.0 * ray, 1.0);
  if (clip.w <= 0.0) { return around; }
  let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
  let weight = smoothstep(0.0, 0.02, waterEdge(uv));
  return mix(around, textureSampleLevel(mirrorColor, linearSampler, uv, 0.0).rgb, weight);
}

fn waterPoint(i: u32) -> vec2f {
  let pair = water.points[i >> 1u];
  return select(pair.xy, pair.zw, (i & 1u) == 1u);
}

// Whether p (x, z) is inside the outline (even-odd), and how far along direction d the ray from it leaves it.
fn waterInside(p: vec2f) -> bool {
  let n = u32(water.count.x);
  var inside = false;
  var a = waterPoint(n - 1u);
  for (var i = 0u; i < n; i = i + 1u) {
    let b = waterPoint(i);
    if ((a.y > p.y) != (b.y > p.y)) {
      if (p.x < a.x + (p.y - a.y) / (b.y - a.y) * (b.x - a.x)) { inside = !inside; }
    }
    a = b;
  }
  return inside;
}

fn waterExit(p: vec2f, d: vec2f, limit: f32) -> f32 {
  let n = u32(water.count.x);
  var nearest = limit;
  var a = waterPoint(n - 1u);
  for (var i = 0u; i < n; i = i + 1u) {
    let b = waterPoint(i);
    let e = b - a;
    let denominator = d.x * e.y - d.y * e.x;
    if (abs(denominator) > 1e-9) {
      let to = a - p;
      let t = (to.x * e.y - to.y * e.x) / denominator;
      let s = (to.x * d.y - to.y * d.x) / denominator;
      if (t > 0.0 && s >= 0.0 && s <= 1.0) { nearest = min(nearest, t); }
    }
    a = b;
  }
  return nearest;
}

// The tilt the rings give the normal at p (water-shape.ts ringSlope is its twin).
fn waterRings(p: vec2f) -> vec2f {
  var tilt = vec2f(0.0);
  let n = u32(water.count.y);
  let length0 = water.ringLook.z;
  for (var i = 0u; i < n; i = i + 1u) {
    let ring = water.rings[i];
    let age = frame.time.x - ring.z;
    if (age < 0.0 || age >= water.ringLook.w) { continue; }
    let offset = p - ring.xy;
    let distance = length(offset);
    let x = distance - water.ringLook.x * age;
    if (abs(x) >= 2.0 * length0 || distance <= 0.0001) { continue; }
    let fade = 1.0 - age / water.ringLook.w;
    let q = x / length0;
    let slope = 0.35 * ring.w * fade * fade / sqrt(1.0 + distance / length0) * exp(-q * q) * cos(water.ringLook.y * x);
    tilt = tilt + offset * (slope / distance);
  }
  return tilt;
}

fn waterEdge(uv: vec2f) -> f32 {
  let border = min(uv, vec2f(1.0) - uv);
  return min(border.x, border.y);
}

// The largest t up to limit for which value + t * rate stays at or above zero (value is that at t = 0).
fn waterBound(limit: f32, value: f32, rate: f32) -> f32 {
  if (rate < 0.0) { return min(limit, value / -rate); }
  return limit;
}

// The radiance reflected along ray from start, at most reach world units away; texel is the size of a depth texel in
// uv. The ray is cut to its part in front of the near plane and inside the view, and marched along that part's
// projection, where each step is one interpolation, one depth load and one comparison.
fn waterReflection(start: vec3f, ray: vec3f, reach: f32, sky: vec3f, texel: vec2f) -> vec3f {
  if (ray.y <= 0.001) { return sky; }
  let origin = sceneProject(start);
  let delta = sceneProject(start + ray) - origin;
  if (origin.w <= 0.0) { return sky; }
  var limit = waterBound(reach, origin.w - origin.z, delta.w - delta.z);
  limit = waterBound(limit, origin.z, delta.z);
  limit = waterBound(limit, origin.x, delta.x);
  limit = waterBound(limit, origin.w - origin.x, delta.w - delta.x);
  limit = waterBound(limit, origin.y, delta.y);
  limit = waterBound(limit, origin.w - origin.y, delta.w - delta.y);
  if (limit <= 0.0) { return sky; }
  let first = origin.xyz / origin.w;
  let last = origin + limit * delta;
  let span = last.xyz / last.w - first;
  let pixels = length(span.xy / texel);
  if (pixels < 0.5) { return sky; }
  // Step k ends at (k / 24)^2 of the view's diagonal from the start: the smallest steps at the point of contact, the
  // same places whatever the reach, and 24 steps for a ray across the whole view.
  let rate = length(vec2f(1.0) / texel) / (576.0 * pixels);
  // The ray's change of depth over one pixel.
  let slack = abs(span.z) / pixels;
  var lead = 0.0;
  var leadDepth = first.z;
  var leadSurface = 0.0;
  var prior = 0.0;
  var priorSurface = 0.0;
  var open = true;
  for (var k = 1; k <= 24; k = k + 1) {
    let s = min(f32(k * k) * rate, 1.0);
    let p = first + s * span;
    let depth = sceneDepthAt(p.xy);
    // A crossing to refine, from a point where the ray is in front to one where it is behind.
    var ahead = lead;
    var behind = -1.0;
    if (depth >= p.z) {
      if (open) {
        behind = s;
      } else {
        // Behind a nearer surface since the last sample: where it leaves that surface's outline straight behind
        // another, with no sample in front between, the sample is the hit if the ray is behind it by no more than the
        // depth this step crossed.
        let thickness = abs(p.z - leadDepth) + slack + 0.0000001;
        let gap = depth - p.z;
        if (gap <= thickness) {
          let weight = smoothstep(0.002, 0.045, waterEdge(p.xy)) * (1.0 - smoothstep(0.5, 1.0, gap / thickness));
          return mix(sky, sceneColorAt(p.xy), weight);
        }
      }
    } else if (open && k > 2) {
      // In front again, yet behind the surface the last two samples saw, carried on along the ray (a plane's depth
      // changes linearly along it): the ray went through that surface's depth within the step, which skips a crossing
      // close to its outline, such as the top of a thin panel. Look half a pixel past where the two meet, and once
      // more from there if that point is still in front.
      var slope = (leadSurface - priorSurface) / (lead - prior);
      var known = leadSurface;
      for (var j = 0; j < 2; j = j + 1) {
        if (p.z >= known + (s - ahead) * slope) { break; }
        let meet = clamp((known - ahead * slope - first.z) / (span.z - slope) + 0.5 / pixels, ahead, s);
        let q = first + meet * span;
        let seen = sceneDepthAt(q.xy);
        if (seen >= q.z) { behind = meet; break; }
        slope = (seen - known) / (meet - ahead);
        known = seen;
        ahead = meet;
      }
    }
    if (behind >= 0.0) {
      // Bisect the crossing to a quarter of a pixel, or six halvings. The surface there is the hit if the ray is behind
      // it by no more than twice the depth that the ray and the surface change over the last interval (one pixel at
      // least), which bounds a crossing between two texels of one surface. The edge of a nearer surface, a post or
      // trunk between the camera and the bank, stands farther in front: it only hides the ray, and the march carries
      // on past it.
      for (var j = 0; j < 6; j = j + 1) {
        if ((behind - ahead) * pixels <= 0.25) { break; }
        let mid = 0.5 * (ahead + behind);
        let q = first + mid * span;
        if (sceneDepthAt(q.xy) >= q.z) { behind = mid; } else { ahead = mid; }
      }
      let h = first + behind * span;
      let surface = sceneDepthAt(h.xy);
      let interval = max((behind - ahead) * pixels, 1.0);
      let gap = surface - h.z;
      // Within the ray's own change the hit is certain and the surface's slope cannot change its weight.
      var tolerance = slack * interval + 0.0000001;
      if (gap > tolerance) {
        // The surface's change of depth over one texel along each axis, on the side that stays on it: at its outline
        // the other side lands on whatever lies behind.
        let dx = vec2f(texel.x, 0.0);
        let dy = vec2f(0.0, texel.y);
        let acrossX = min(abs(sceneDepthAt(h.xy + dx) - surface), abs(sceneDepthAt(h.xy - dx) - surface));
        let acrossY = min(abs(sceneDepthAt(h.xy + dy) - surface), abs(sceneDepthAt(h.xy - dy) - surface));
        tolerance = tolerance + (acrossX + acrossY) * interval;
      }
      if (gap <= 2.0 * tolerance) {
        let weight = smoothstep(0.002, 0.045, waterEdge(h.xy)) * (1.0 - smoothstep(1.0, 2.0, gap / tolerance));
        return mix(sky, sceneColorAt(h.xy), weight);
      }
    }
    open = depth < p.z;
    if (s >= 1.0) { break; }
    prior = lead;
    priorSurface = leadSurface;
    lead = s;
    leadDepth = p.z;
    leadSurface = depth;
  }
  return sky;
}

fn waterBedAt(uv: vec2f, limit: f32) -> bool {
  if (waterEdge(uv) <= 0.002) { return false; }
  let depth = sceneDepthAt(uv);
  return depth > 0.0 && sceneWorldAt(uv, depth).y < limit;
}

// A displacement computed for the bed can copy a floating object's submerged
// silhouette into the water behind it. Search along the offset and up to twice
// as far so the bend eases out as the sample approaches a foreground edge.
fn waterOffset(uv: vec2f, delta: vec2f, texel: vec2f, limit: f32) -> vec2f {
  let pixels = length(delta / texel);
  if (pixels < 0.5) { return delta; }
  var clear = 0.0;
  for (var i = 1; i <= 6; i = i + 1) {
    var end = f32(i) / 3.0;
    if (!waterBedAt(uv + end * delta, limit)) {
      // Only refine the interval that crosses the edge.
      for (var j = 0; j < 6; j = j + 1) {
        if ((end - clear) * pixels < 0.5) { break; }
        let mid = 0.5 * (clear + end);
        if (waterBedAt(uv + mid * delta, limit)) { clear = mid; } else { end = mid; }
      }
      return delta * smoothstep(0.0, 2.0, clear - 1.0 / max(pixels, 1.0));
    }
    clear = end;
  }
  return delta;
}

// Bilinear colour and resolved MSAA can include a foreground pixel even
// when the centre depth is clear. Reverse Z makes the largest depth nearest.
fn waterNearest(uv: vec2f, texel: vec2f, centre: f32) -> f32 {
  let diagonal = vec2f(texel.x, -texel.y);
  let a = max(sceneDepthAt(uv - texel), sceneDepthAt(uv + texel));
  let b = max(sceneDepthAt(uv - diagonal), sceneDepthAt(uv + diagonal));
  return max(centre, max(a, b));
}


// The view ray of a pixel: its point on the near plane and its direction. The direction comes from two points far
// apart, the near plane and depth 1e-6 (near / 1e-6 out under a perspective camera, the far plane under an orthographic
// one): unprojected points round in proportion to their distance from the origin, which over this length turns the
// direction by about 1e-7 at the origin and at 10 km alike. A direction of zero means no ray.
// In a clipped view (CameraView.clip, which alone makes proj[2][2] negative) infinity lies at a depth above 0, so depth
// 1e-6 is behind the eye: the direction runs from the eye to the near point, which is on the clip plane.
struct WaterRay { start: vec3f, direction: vec3f }
fn waterViewRay(uv: vec2f) -> WaterRay {
  let start = sceneWorldAt(uv, 1.0);
  var span = start - frame.camera.xyz;
  if (!(frame.proj[2][2] < 0.0)) { span = sceneWorldAt(uv, 0.000001) - start; }
  let squared = dot(span, span);
  if (!(squared > 1e-12 && squared < 1e30)) { return WaterRay(start, vec3f(0.0)); }
  return WaterRay(start, span * inverseSqrt(squared));
}

// What a pixel shows behind the surface, at the pixel's depth: far along the ray where nothing was drawn.
fn waterSceneAt(view: WaterRay, uv: vec2f, depth: f32) -> vec3f {
  if (depth <= 0.0 && frame.proj[2][2] < 0.0) { return view.start + view.direction * 1000000.0; }
  return sceneWorldAt(uv, max(depth, 0.000001));
}

struct WaterIn { @builtin(position) position: vec4f }

@vertex
fn vs_water(@location(0) corner: vec2f) -> WaterIn {
  return WaterIn(frame.viewProj * vec4f(corner.x, water.plane.x, corner.y, 1.0));
}

@fragment
fn fs_water(in: WaterIn) -> @location(0) vec4f {
  let uv = in.position.xy * frame.viewport.zw;
  let texel = frame.viewport.zw;
  let height = water.plane.x;
  let view = waterViewRay(uv);
  let viewRay = view.direction;
  // Seen from above only: from below the surface is what the two underwater draws make of it.
  if (!(viewRay.y < -0.0001) || view.start.y < height) { discard; }
  let surface = view.start + viewRay * ((height - view.start.y) / viewRay.y);
  let waterClip = sceneProject(surface);
  let depth = sceneDepthAt(uv);
  let floorPoint = waterSceneAt(view, uv, depth);
  // The pixel's one depth may be of something nearer than the water, at an edge that covers part of the pixel: the
  // samples left to the water take what is behind it as it is, with no foam.
  let nearer = waterClip.z <= depth * waterClip.w;

  let waves = water.sky.w;
  let time = frame.time.x;
  let ripple = vec2f(
    sin(dot(surface.xz, vec2f(2.4, 1.35)) + time * 1.7) + 0.4 * cos(5.3 * surface.z - time),
    cos(dot(surface.xz, vec2f(-1.6, 3.2)) - time * 1.3) + 0.35 * sin(7.5 * surface.x + time * 2.2)
  ) * waves + waterRings(surface.xz);
  let normal = normalize(vec3f(ripple.x, 1.0, ripple.y));
  let contact = max(0.0, height - floorPoint.y);
  // Through this much water the least absorbed channel keeps under 1/1024 of the bed's light (ln 1024 = 6.93), so a
  // longer path changes nothing visible. It bounds the optical thickness and the refracted tap where the bed is far
  // or missing; without absorption, at 69 km. A water told its depth is cut there as well.
  let absorption = water.extinction.xyz;
  let opaque = 6.93 / max(min(absorption.x, min(absorption.y, absorption.z)), 0.0001);
  // Refract towards the normal. A tap across the shoreline or on a foreground object is invalid.
  let bent = refract(viewRay, normal, 0.75019);
  let told = water.scatter.w / max(-bent.y, 0.05);
  let deepest = min(opaque, told);
  let path = min(deepest, length(floorPoint - surface));
  let bedMissing = depth <= 0.0 && water.scatter.w < 1e29;
  var bottom = sceneColorAt(uv);
  if (bedMissing) { bottom = vec3f(0.0); }
  var thickness = path;
  if (nearer) { thickness = 0.0; }
  let bedClip = sceneProject(surface + bent * path);
  if (!nearer && !bedMissing && water.plane.z > 0.0 && bedClip.w > 0.0) {
    // Treat a sample less than half as deep as foreground. Test the
    // final tap too, since a narrow object may fall between the search steps.
    let limit = height - 0.5 * contact;
    let delta = (bedClip.xy / bedClip.w - uv) * water.plane.z;
    let tap = uv + waterOffset(uv, delta, texel, limit);
    let sampleDepth = sceneDepthAt(tap);
    let bed = sceneWorldAt(tap, sampleDepth);
    if (waterEdge(tap) > 0.002 && sampleDepth > 0.0 && sceneWorldAt(tap, waterNearest(tap, texel, sampleDepth)).y < limit) {
      bottom = sceneColorAt(tap);
      thickness = min(deepest, length(bed - surface));
    }
  }
  let transmittance = exp(-absorption * thickness);
  let body = bottom * transmittance + water.scatter.xyz * (vec3f(1.0) - transmittance);
  let incidence = clamp(dot(-viewRay, normal), 0.0, 1.0);
  let f0 = water.plane.w;
  let fresnel = f0 + (1.0 - f0) * pow(1.0 - incidence, 5.0);
  let foamWidth = water.extinction.w;
  var foam = 0.0;
  if (foamWidth > 0.0 && depth > 0.0 && !nearer) {
    foam = 1.0 - smoothstep(0.0, foamWidth * (1.0 + 0.2 * sin(surface.x * 17.0 + time)), contact);
  }
  // The reflection's share of the pixel. Under 1/32, as looking steeply down at plain water, the surroundings stand in
  // for the march; up to 1/16 the march fades in. No edge marks the switch.
  let share = fresnel * (1.0 - foam);
  let ray = reflect(viewRay, normal);
  var reflected = waterMirrored(surface, ray);
  if (share > 0.03125 && water.plane.y > 0.0) {
    let marched = waterReflection(surface, ray, water.plane.y, reflected, texel);
    reflected = mix(reflected, marched, smoothstep(0.03125, 0.0625, share));
  }
  return vec4f(mix(mix(body, reflected, fresnel), vec3f(0.87, 0.94, 0.96), foam), 1.0);
}

// Without MSAA the colour pass reads the depth it tests against, so the surface writes its depth here afterwards, for
// what is drawn under it or behind it later. A pixel the surface draw discarded writes none.
@fragment
fn fs_water_depth(in: WaterIn) {
  let view = waterViewRay(in.position.xy * frame.viewport.zw);
  if (!(view.direction.y < -0.0001) || view.start.y < water.plane.x) { discard; }
}

// What a pixel that starts under the water keeps of the scene behind it: the water between the near plane and the
// first of the surface, a side or the bed.
fn waterBehind(uv: vec2f) -> vec3f {
  let view = waterViewRay(uv);
  let start = view.start;
  let viewRay = view.direction;
  let height = water.plane.x;
  if (!(start.y < height) || !(dot(viewRay, viewRay) > 0.0) || !waterInside(start.xz)) { return vec3f(1.0); }
  let hit = waterSceneAt(view, uv, sceneDepthAt(uv));
  var submerged = waterBound(length(hit - start), height - start.y, -viewRay.y);
  submerged = waterExit(start.xz, viewRay.xz, submerged);
  return exp(-water.extinction.xyz * submerged);
}

// Blended as scene × transmittance.
@fragment
fn fs_under_absorb(v: FullscreenOut) -> @location(0) vec4f {
  return vec4f(waterBehind(v.uv), 1.0);
}
// Added to it.
@fragment
fn fs_under_haze(v: FullscreenOut) -> @location(0) vec4f {
  return vec4f(water.scatter.xyz * (vec3f(1.0) - waterBehind(v.uv)), 0.0);
}
`;
export default water;

// Fog (shaders/fog.wgsl.ts) on what the water itself adds, at the surface's own view depth: the scattered light, the foam,
// the surroundings and a bed where nothing was drawn. The opaque picture and the mirror carry their surfaces' own.
const HAZE: string = /* wgsl */ `${VIEW_WGSL}${FOG_WGSL}
var<private> waterFog: f32;
fn waterHazed(light: vec3f) -> vec3f { return mix(light, frame.fog.rgb, waterFog); }
fn waterSurround(`;

/** The text of the waters in a scene with linear fog. */
export const foggedWaterWgsl = (): string => editText(water, [
  [FrameStruct.wgsl, FrameFogStruct.wgsl, 1],
  ['fn waterSurround(', HAZE, 1],
  ['return water.sky.xyz; }', 'return waterHazed(water.sky.xyz); }', 1],
  ['return textureSampleLevel(envCube, linearSampler, up, 0.0).rgb * frame.exposure.y;',
    'return waterHazed(textureSampleLevel(envCube, linearSampler, up, 0.0).rgb * frame.exposure.y);', 1],
  ['let waterClip = ', 'waterFog = fogFactor(in.position);\n  let waterClip = ', 1],
  ['if (bedMissing) { bottom = vec3f(0.0); }', 'if (bedMissing) { bottom = vec3f(0.0); }\n  if (depth <= 0.0) { bottom = waterHazed(bottom); }', 1],
  ['bottom * transmittance + water.scatter.xyz *', 'bottom * transmittance + waterHazed(water.scatter.xyz) *', 1],
  ['vec3f(0.87, 0.94, 0.96), foam)', 'waterHazed(vec3f(0.87, 0.94, 0.96)), foam)', 1],
], 'water fog');
