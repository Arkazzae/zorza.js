// The passes of the screen-space effects that read the forward pass's extra outputs (render/screen-inputs.ts).
//
// Ambient occlusion is ground-truth ambient occlusion: J. Jimenez, X.-C. Wu, A. Pesce and A. Jarabo, "Practical
// Realtime Strategies for Accurate Indirect Occlusion" (2016). For each of a few slices through the view vector it finds
// the two horizons by marching the depth, and integrates the cosine-weighted visibility between them in closed form
// (their equation 7); the slice directions and the step offsets take their 4 × 4 spatial pattern. The paper's
// attenuation of far samples towards the tangent plane bounds the effect to a radius in world units.
//
// The reflection ray is marched in screen space, one step a pixel at most, after M. McGuire and M. Mara, "Efficient GPU
// Screen-Space Ray Tracing" (2014): a perspective depth is linear across the screen, so the march interpolates it
// directly. A hit is refined by halving. Where nothing is hit the pixel keeps its environment reflection.
//
// Written from those descriptions; screen-effects/occlusion-math.ts holds the CPU twin of the integral.

import { FRAME_WGSL } from '../src/render/material-layout.ts';
import fullscreen from './fullscreen.wgsl.ts';
import { VIEW_WGSL } from './view.wgsl.ts';

export interface PassTexts {
  readonly multisampled: boolean;
  /** 1, or 2: the occlusion is computed at half the rendered size and each full pixel takes it by depth. */
  readonly occlusionScale: number;
  readonly traceScale: number;
  readonly slices: number;
  readonly steps: number;
  readonly traceSteps: number;
}

/** The frame block, the positions and the surface read back, which every pass here shares. */
function common(o: PassTexts): string {
  const ms = o.multisampled;
  return `${FRAME_WGSL}
${fullscreen}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var sceneDepth: ${ms ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};
@group(0) @binding(2) var surfaceTex: ${ms ? 'texture_multisampled_2d<u32>' : 'texture_2d<u32>'};
// x radius (m), y intensity, z thickness (m), w the longest ray (m); then x the roughness reflections end at.
@group(0) @binding(3) var<uniform> effect: array<vec4f, 2>;
${VIEW_WGSL}
const PI: f32 = 3.14159265;

fn renderSize() -> vec2i { return vec2i(frame.viewport.xy); }

// Depth and surface of sample 0, the pixel's own.
fn depthAt(p: vec2i) -> f32 { return textureLoad(sceneDepth, clamp(p, vec2i(0), renderSize() - 1), 0); }
fn surfaceAt(p: vec2i) -> vec4u { return textureLoad(surfaceTex, p, 0); }

fn normalOf(code: vec2u) -> vec3f {
  let e = (vec2f(code) - 32768.0) / 32767.0;
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) { n = vec3f((1.0 - abs(n.yx)) * select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0)), n.z); }
  return normalize(n);
}

// The view depth of a reverse-Z depth at a position in raster pixels. In a clipped view (CameraView.clip) the depth
// alone does not give it: 1 / w of the point does.
fn distanceAt(pixel: vec2f, depth: f32) -> f32 {
  if (!(frame.proj[2][2] < 0.0)) { return eyeDepth(depth); }
  let ndc = vec2f(pixel.x * frame.viewport.z * 2.0 - 1.0, 1.0 - pixel.y * frame.viewport.w * 2.0);
  return 1.0 / (frame.invViewProj * vec4f(ndc, depth, 1.0)).w;
}

${o.multisampled ? `// Where in its pixel depthAt's depth was taken: sample 0 of WebGPU's pattern of 4.
fn depthPlace() -> vec2f { return vec2f(0.375, 0.125); }` : `// Where in its pixel depthAt's depth was taken. With several samples it is sample 0 of WebGPU's pattern of 4: only a
// clipped view is asked, where a depth belongs to one place, and every other view keeps the pixel's centre.
fn depthPlace() -> vec2f { return vec2f(0.5); }`}

// The view ray through a position in raster pixels, as long as one metre of view depth reaches (orthographic: the place at
// that depth, seen from the camera). Under perspective any depth gives the same one: the places two pixels have at one
// depth are no measure of a pixel in a clipped view, where equal depths lie on a tilted plane.
fn pixelRay(pixel: vec2f, depth: f32) -> vec3f {
  let ndc = vec2f(pixel.x * frame.viewport.z * 2.0 - 1.0, 1.0 - pixel.y * frame.viewport.w * 2.0);
  let h = frame.invViewProj * vec4f(ndc, depth, 1.0);
  return h.xyz - frame.camera.xyz * h.w;
}

// The world point at a position in raster pixels and a reverse-Z depth.
fn worldAt(pixel: vec2f, depth: f32) -> vec3f {
  let ndc = vec2f(pixel.x * frame.viewport.z * 2.0 - 1.0, 1.0 - pixel.y * frame.viewport.w * 2.0);
  let h = frame.invViewProj * vec4f(ndc, depth, 1.0);
  return h.xyz / h.w;
}
`;
}

/** Visibility of the hemisphere (1: open), from depth and the surface normal. */
export function occlusionWgsl(o: PassTexts): string {
  const scale = o.occlusionScale;
  return `${common(o)}
fn sliceArc(h: f32, gamma: f32) -> f32 {
  return 0.25 * (cos(gamma) + 2.0 * h * sin(gamma) - cos(2.0 * h - gamma));
}

@fragment
fn fs_main(v: FullscreenOut) -> @location(0) vec4f {
  let low = vec2i(v.position.xy);
  let p = low * ${scale};
  let d = depthAt(p);
  let code = surfaceAt(p);
  if (d <= 0.0 || code.x == 0u) { return vec4f(1.0); }
  let centre = vec2f(p) + depthPlace();
  let origin = worldAt(centre, d);
  let n = normalOf(code.xy);
  let view = viewDirection(origin);
  let radius = effect[0].x;
  // Pixels the radius covers at this depth; below one there is nothing to march.
  let along = pixelRay(centre, d);
  let metres = select(distanceAt(centre, d), 1.0, frame.proj[3][3] != 0.0);
  let metresPerPixel = max(distance(pixelRay(centre + vec2f(1.0, 0.0), d), along) * metres, 1e-9);
  let reach = min(radius / metresPerPixel, 256.0);
  if (reach < 1.0) { return vec4f(1.0); }
  let turn = f32((((low.x + low.y) & 3) << 2) + (low.x & 3)) / 16.0;
  let offset = f32((low.y - low.x) & 3) / 4.0;
  var visibility = 0.0;
  for (var slice = 0; slice < ${o.slices}; slice++) {
    let phi = (f32(slice) + turn) * PI / ${o.slices}.0;
    let dir = vec2f(cos(phi), sin(phi));
    var across = pixelRay(centre + dir, d) - along;
    across = normalize(across - view * dot(across, view));
    let axis = cross(across, view);
    let inSlice = n - axis * dot(n, axis);
    let length_ = length(inSlice);
    if (length_ < 1e-4) { continue; }
    let gamma = sign(dot(inSlice, across)) * acos(clamp(dot(inSlice, view) / length_, -1.0, 1.0));
    var horizons = vec2f(0.0);
    for (var side = 0; side < 2; side++) {
      let way = select(-1.0, 1.0, side == 1);
      // The tangent plane, which is what an open side sees.
      let low_ = cos(gamma + way * PI / 2.0);
      var best = low_;
      for (var step_ = 0; step_ < ${o.steps}; step_++) {
        let t = (f32(step_) + offset) / ${o.steps}.0;
        let at = centre + dir * way * max(t * t * reach, f32(step_) + 1.0);
        if (at.x < 0.0 || at.y < 0.0 || at.x >= frame.viewport.x || at.y >= frame.viewport.y) { continue; }
        let q = vec2i(at);
        let depth = depthAt(q);
        if (depth <= 0.0) { continue; }
        let to = worldAt(vec2f(q) + depthPlace(), depth) - origin;
        let far = length(to);
        if (far < 1e-6) { continue; }
        // Full strength to 0.4 of the radius, gone at the radius.
        // And none for what barely rises over the surface's own plane: a sample is read at its pixel's centre, which
        // is not on the slice, so a flat surface would otherwise raise its own horizon.
        let rise = clamp(dot(to, n) / far * 25.0 - 0.5, 0.0, 1.0);
        let keep = clamp((radius - far) / (0.6 * radius), 0.0, 1.0) * rise;
        best = max(best, mix(low_, dot(to, view) / far, keep));
      }
      horizons[side] = gamma + clamp(way * acos(clamp(best, -1.0, 1.0)) - gamma, -PI / 2.0, PI / 2.0);
    }
    visibility += length_ * (sliceArc(horizons.x, gamma) + sliceArc(horizons.y, gamma));
  }
  return vec4f(clamp(visibility / ${o.slices}.0, 0.0, 1.0));
}
`;
}

/** The 4 × 4 average over the noise pattern, keeping to the pixel's own plane. */
export function blurWgsl(o: PassTexts): string {
  const scale = o.occlusionScale;
  return `${common(o)}
@group(0) @binding(4) var occlusion: texture_2d<f32>;

@fragment
fn fs_main(v: FullscreenOut) -> @location(0) vec4f {
  let low = vec2i(v.position.xy);
  let p = low * ${scale};
  let d = depthAt(p);
  let code = surfaceAt(p);
  if (d <= 0.0 || code.x == 0u) { return vec4f(1.0); }
  let origin = worldAt(vec2f(p) + depthPlace(), d);
  let n = normalOf(code.xy);
  let thickness = max(0.02 * distanceAt(vec2f(p) + depthPlace(), d), 1e-4);
  let size = (renderSize() + ${scale - 1}) / ${scale};
  var sum = 0.0;
  var total = 0.0;
  for (var y = -2; y < 2; y++) {
    for (var x = -2; x < 2; x++) {
      let at = clamp(low + vec2i(x, y), vec2i(0), size - 1);
      let q = at * ${scale};
      let depth = depthAt(q);
      if (depth <= 0.0) { continue; }
      let off = abs(dot(worldAt(vec2f(q) + depthPlace(), depth) - origin, n));
      let w = max(0.0, 1.0 - off / thickness);
      sum += textureLoad(occlusion, at, 0).r * w;
      total += w;
    }
  }
  return vec4f(select(1.0, sum / total, total > 0.0));
}
`;
}

/** The reflection a ray finds, in colour × confidence, with the confidence in alpha. */
export function traceWgsl(o: PassTexts): string {
  const scale = o.traceScale;
  return `${common(o)}
@group(0) @binding(4) var picture: texture_2d<f32>;

@fragment
fn fs_main(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy) * ${scale};
  let d = depthAt(p);
  let code = surfaceAt(p);
  let rough = f32(code.z & 255u) / 255.0;
  let limit = effect[1].x;
  // No reflectance, as SurfaceHookIn.screenReflection = 0 leaves it: nothing a hit could add, so no march.
  if (d <= 0.0 || code.x == 0u || rough >= limit || (code.z >> 8u) + code.w == 0u) { return vec4f(0.0); }
  let centre = vec2f(p) + depthPlace();
  let origin = worldAt(centre, d);
  let n = normalOf(code.xy);
  let view = viewDirection(origin);
  let ray = reflect(-view, n);
  let depth_ = distanceAt(centre, d);
  let start = origin + n * (0.001 * depth_ + 0.001);
  var reach = effect[0].w;
  // Keep the end in front of the near plane, which is where reverse-Z clip depth reaches w: under both projections,
  // while w itself is the view depth only under perspective.
  let startClip = frame.viewProj * vec4f(start, 1.0);
  let endClipFull = frame.viewProj * vec4f(start + ray * reach, 1.0);
  let room0 = startClip.w - startClip.z;
  let room1 = endClipFull.w - endClipFull.z;
  if (room1 < 0.0) { reach *= max(room0, 0.0) / max(room0 - room1, 1e-6) * 0.99; }
  // A clipped view's near plane is the clip plane, which a ray may pass on neither side of the eye.
  let ahead = startClip.w - frame.camera.w;
  let behind = endClipFull.w - frame.camera.w;
  if (frame.proj[2][2] < 0.0 && behind < 0.0) { reach = min(reach, effect[0].w * max(ahead, 0.0) / max(ahead - behind, 1e-6) * 0.99); }
  if (reach <= 0.0) { return vec4f(0.0); }
  let endClip = frame.viewProj * vec4f(start + ray * reach, 1.0);
  let toPixel = frame.viewport.xy * vec2f(0.5, -0.5);
  let half_ = frame.viewport.xy * 0.5;
  let s0 = vec3f(startClip.xy / startClip.w * toPixel + half_, startClip.z / startClip.w);
  let s1 = vec3f(endClip.xy / endClip.w * toPixel + half_, endClip.z / endClip.w);
  let span = max(abs(s1.x - s0.x), abs(s1.y - s0.y));
  let count = i32(clamp(ceil(span), 1.0, ${o.traceSteps}.0));
  let jitter = fract(52.9829189 * fract(dot(vec2f(p), vec2f(0.06711056, 0.00583715))));
  let thickness = effect[0].z;
  var before = 0.0;
  var behindBefore = distanceAt(s0.xy, s0.z);
  for (var i = 0; i < count; i++) {
    let t = (f32(i) + 0.5 + jitter * 0.5) / f32(count);
    let s = mix(s0, s1, t);
    if (s.x < 0.0 || s.y < 0.0 || s.x >= frame.viewport.x || s.y >= frame.viewport.y) { break; }
    let q = vec2i(s.xy);
    let rayZ = distanceAt(s.xy, s.z);
    let near_ = min(behindBefore, rayZ);
    behindBefore = rayZ;
    // The pixel the ray leaves would be found again.
    if (all(abs(s.xy - centre) < vec2f(1.5))) { before = t; continue; }
    let found = depthAt(q);
    if (found > 0.0) {
      // A depth read back is the pixel centre's, and in a clipped view depth gives a distance only at its own place.
      let surfaceZ = distanceAt(vec2f(q) + depthPlace(), found);
      // Behind the surface, and no further behind it than a thing is thick (the step's own depth counts).
      if (rayZ > surfaceZ && near_ < surfaceZ + thickness) {
        var lo = before;
        var hi = t;
        for (var r = 0; r < 5; r++) {
          let mid = (lo + hi) * 0.5;
          let m = mix(s0, s1, mid);
          let md = depthAt(vec2i(m.xy));
          if (md > 0.0 && distanceAt(m.xy, m.z) > distanceAt(floor(m.xy) + depthPlace(), md)) { hi = mid; } else { lo = mid; }
        }
        let hit = mix(s0, s1, hi);
        let h = vec2i(hit.xy);
        let hitCode = surfaceAt(h);
        // A surface seen from behind is not what the ray reaches.
        if (hitCode.x != 0u && dot(normalOf(hitCode.xy), ray) > 0.0) { return vec4f(0.0); }
        let edge = min(hit.xy, frame.viewport.xy - hit.xy) / (0.1 * frame.viewport.xy);
        let confidence = (1.0 - smoothstep(0.5 * limit, limit, rough))
          * clamp(min(edge.x, edge.y), 0.0, 1.0)
          * (1.0 - smoothstep(0.8, 1.0, hi))
          * (1.0 - smoothstep(0.25, 0.75, dot(ray, view)));
        return vec4f(textureLoad(picture, h, 0).rgb * confidence, confidence);
      }
    }
    before = t;
  }
  return vec4f(0.0);
}
`;
}

/**
 * The reflection of one sample from the rays around it, which are traced once for a block of pixels and for sample 0
 * alone: only those that started on the sample's own surface count (by distance from its plane and by normal), so an
 * edge takes nothing from what lies behind it. Bilinear between their starting points, and nothing where none matches.
 */
function reflectionGather(o: PassTexts): string {
  const ms = o.multisampled, scale = o.traceScale;
  // WebGPU's standard sample pattern of 4; a single sample is the pixel's centre.
  const sampleAt = ms ? 'array(vec2f(0.375, 0.125), vec2f(0.875, 0.375), vec2f(0.125, 0.625), vec2f(0.625, 0.875))[i]' : 'vec2f(0.5)';
  return `
fn sampleAt(i: i32) -> vec2f { return ${sampleAt}; }

// Whether a surface's rays are traced at all, as fs_main of the trace decides.
fn reflects(s: vec4u) -> bool {
  return s.x != 0u && f32(s.z & 255u) / 255.0 < effect[1].x && (s.z >> 8u) + s.w != 0u;
}

fn reflectionAt(p: vec2i, index: ${ms ? 'u32' : 'i32'}, surface: vec4u) -> vec4f {
  if (!reflects(surface)) { return vec4f(0.0); }
  let here = vec2f(p) + sampleAt(i32(index));
  // A ray starts at depthPlace() of pixel texel × ${scale}.
  let at = (here - depthPlace()) / ${scale}.0;
  let base = vec2i(floor(at));
  let f = at - floor(at);
  let last = (renderSize() + ${scale - 1}) / ${scale} - 1;
  var found: array<vec4f, 4>;
  var any_ = 0.0;
  for (var i = 0; i < 4; i++) {
    found[i] = textureLoad(traced, clamp(base + vec2i(i & 1, i >> 1), vec2i(0), last), 0);
    any_ += found[i].a;
  }
  if (any_ <= 0.0) { return vec4f(0.0); }
  let depth = textureLoad(sceneDepth, p, ${ms ? 'index' : '0'});
  let n = normalOf(surface.xy);
  let origin = worldAt(here, depth);
  let tolerance = max(0.02 * distanceAt(here, depth), 1e-4);
  var sum = vec4f(0.0);
  var total = 0.0;
  for (var i = 0; i < 4; i++) {
    let q = clamp(base + vec2i(i & 1, i >> 1), vec2i(0), last) * ${scale};
    let other = surfaceAt(q);
    let d = depthAt(q);
    if (d <= 0.0 || !reflects(other)) { continue; }
    let off = abs(dot(worldAt(vec2f(q) + sampleAt(0), d) - origin, n));
    let part = select(1.0 - f.x, f.x, (i & 1) == 1) * select(1.0 - f.y, f.y, i > 1);
    let w = (part + 0.001) * max(0.0, 1.0 - off / tolerance) * pow(max(dot(normalOf(other.xy), n), 0.0), 8.0);
    sum += found[i] * w;
    total += w;
  }
  if (total <= 1e-6) { return vec4f(0.0); }
  return sum / total;
}
`;
}

/**
 * What goes into the scene colour, sample by sample: with \`ambient\` the light the occlusion takes away (subtracted),
 * with reflections the specular light they replace (subtracted) or the reflection found (added).
 */
export function compositeWgsl(o: PassTexts, mode: 'occlusion' | 'take' | 'give', reflections: boolean, occluded: boolean): string {
  const ms = o.multisampled, scale = o.occlusionScale;
  const sample = ms ? '@builtin(sample_index) sampleIndex: u32' : '';
  const index = ms ? 'sampleIndex' : '0';
  const colour = ms ? 'texture_multisampled_2d<f32>' : 'texture_2d<f32>';
  const visibility = occluded ? `
// The occlusion of a full pixel from the low ones around it, weighted by how close their depth is to its own.
fn visibilityAt(p: vec2i) -> f32 {
  if (${scale} == 1) { return pow(textureLoad(occlusion, p, 0).r, effect[0].y); }
  let d = depthAt(p);
  if (d <= 0.0) { return 1.0; }
  let z = distanceAt(vec2f(p) + depthPlace(), d);
  let size = (renderSize() + ${scale - 1}) / ${scale};
  let base = p / ${scale};
  var sum = 0.0;
  var total = 0.0;
  for (var i = 0; i < 4; i++) {
    let at = min(base + vec2i(i & 1, i >> 1), size - 1);
    let q = at * ${scale};
    let depth = depthAt(q);
    if (depth <= 0.0) { continue; }
    let w = 1.0 / (1e-3 + abs(distanceAt(vec2f(q) + depthPlace(), depth) - z) / z);
    sum += textureLoad(occlusion, at, 0).r * w;
    total += w;
  }
  return pow(select(1.0, sum / total, total > 0.0), effect[0].y);
}` : 'fn visibilityAt(p: vec2i) -> f32 { return 1.0; }';
  const traced = mode !== 'occlusion' && reflections;
  // A full pixel with one sample, traced at its own size, is the pixel its ray started on.
  const shared = traced && (ms || o.traceScale > 1);
  const source = mode === 'occlusion' ? `
  let light = textureLoad(ambientTex, p, ${index});
  return vec4f(light.rgb * (1.0 - visibilityAt(p)), 0.0);`
    : `
  let surface = textureLoad(surfaceTex, p, ${index});
  let found = ${shared ? `reflectionAt(p, ${index}, surface)` : 'textureLoad(traced, p, 0)'};
  let visible = visibilityAt(p);
  ${mode === 'take' ? 'return vec4f(textureLoad(specularTex, p, ' + index + ').rgb * (visible * found.a), 0.0);'
    : `let factor = vec3f(f32(surface.z >> 8u), f32(surface.w & 255u), f32(surface.w >> 8u)) / 255.0;
  return vec4f(found.rgb * factor * visible, 0.0);`}`;
  return `${common(o)}
${occluded ? '@group(0) @binding(4) var occlusion: texture_2d<f32>;' : ''}
${mode === 'occlusion' ? `@group(0) @binding(5) var ambientTex: ${colour};` : ''}
${mode !== 'occlusion' && reflections ? `@group(0) @binding(6) var specularTex: ${colour};
@group(0) @binding(7) var traced: texture_2d<f32>;` : ''}
${visibility}
${shared ? reflectionGather(o) : ''}
@fragment
fn fs_main(v: FullscreenOut${sample ? `, ${sample}` : ''}) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);${source}
}
`;
}
