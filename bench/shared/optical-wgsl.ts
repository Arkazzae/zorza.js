// WebGPU source for the S6 reference operator. Color input and output are linear HDR.
import { OPTICAL_APERTURE, OPTICAL_BLOOM_DOWNSAMPLE, referenceBloomWeights } from './optical-reference.ts';
import { POST_BLOOM, POST_BLOOM_SCENE_WEIGHT, POST_FOCUS, POST_MAX_BLUR, postBlurPixels } from './post-scene.ts';

const f32 = (n: number): string => n.toFixed(9);

export function referenceBloomWgsl(height: number, flipY = false): string {
  const weights = referenceBloomWeights(height);
  const block = OPTICAL_BLOOM_DOWNSAMPLE;
  return `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var result: texture_storage_2d<rgba16float, write>;

const gaussian = array<f32, ${weights.length}>(${weights.map(f32).join(', ')});
const radius = ${(weights.length - 1) / 2};

@compute @workgroup_size(8, 8)
fn downsample(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(result))) { return; }
  let base = id.xy * ${block}u;
  let end = min(base + vec2u(${block}u), textureDimensions(source));
  var sum = vec3f(0.0);
  for (var y = base.y; y < end.y; y++) {
    for (var x = base.x; x < end.x; x++) {
      sum += textureLoad(source, vec2i(i32(x), i32(${flipY ? 'textureDimensions(source).y - 1u - y' : 'y'})), 0).rgb;
    }
  }
  textureStore(result, id.xy, vec4f(sum / f32((end.x - base.x) * (end.y - base.y)), 1.0));
}

fn blur(p: vec2u, axis: vec2i) {
  if (any(p >= textureDimensions(result))) { return; }
  let maxCoord = vec2i(textureDimensions(source)) - 1;
  var sum = vec3f(0.0);
  for (var tap = -radius; tap <= radius; tap++) {
    let coord = clamp(vec2i(p) + axis * tap, vec2i(0), maxCoord);
    sum += gaussian[tap + radius] * textureLoad(source, coord, 0).rgb;
  }
  textureStore(result, p, vec4f(sum, 1.0));
}

@compute @workgroup_size(8, 8)
fn horizontal(@builtin(global_invocation_id) id: vec3u) { blur(id.xy, vec2i(1, 0)); }

@compute @workgroup_size(8, 8)
fn vertical(@builtin(global_invocation_id) id: vec3u) { blur(id.xy, vec2i(0, 1)); }
`;
}

/** Clip conversion describes the input texture. Focus and blur are always in metres and pixels. */
export type OpticalDepthMode = 'forward-z' | 'reverse-z' | 'infinite-reverse-z' | 'linear-normalized' | 'linear-metres';

export type OpticalDepthInput = {
  mode: OpticalDepthMode;
  near: number;
  far: number;
};

export function referenceComposeWgsl(height: number, bloom: boolean, depth?: OpticalDepthInput, flipY = false): string {
  const points = OPTICAL_APERTURE.map(([x, y]) => `vec2f(${f32(x)}, ${f32(y)})`).join(', ');
  const near = f32(depth?.near ?? 0), far = f32(depth?.far ?? 0);
  const perspective = depth?.mode === 'forward-z' || depth?.mode === 'reverse-z' || depth?.mode === 'infinite-reverse-z';
  const readDepth: Record<OpticalDepthMode, string> = {
    'forward-z': 'return near * far / max(0.000001, far - z * (far - near));',
    'reverse-z': 'return near * far / max(0.000001, near + z * (far - near));',
    'infinite-reverse-z': 'return near / max(0.000001, z);',
    'linear-normalized': 'return near + z * (far - near);',
    'linear-metres': 'return z;',
  };
  return `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var result: texture_storage_2d<rgba16float, write>;
${bloom ? '@group(0) @binding(2) var halo: texture_2d<f32>;' : ''}
${depth ? `@group(0) @binding(3) var depthTex: ${perspective ? 'texture_depth_2d' : 'texture_2d<f32>'};` : ''}

fn sourceCoord(p: vec2f) -> vec2f {
  return ${flipY ? 'vec2f(p.x, f32(textureDimensions(source).y - 1u) - p.y)' : 'p'};
}

fn bilinear(tex: texture_2d<f32>, coord: vec2f) -> vec3f {
  let hi = vec2i(textureDimensions(tex)) - 1;
  let p = clamp(coord, vec2f(0.0), vec2f(hi));
  let lo = vec2i(p);
  let next = min(lo + 1, hi);
  let w = fract(p);
  let a = mix(textureLoad(tex, lo, 0).rgb, textureLoad(tex, vec2i(next.x, lo.y), 0).rgb, w.x);
  let b = mix(textureLoad(tex, vec2i(lo.x, next.y), 0).rgb, textureLoad(tex, next, 0).rgb, w.x);
  return mix(a, b, w.y);
}

${depth ? `
const aperture = array<vec2f, ${OPTICAL_APERTURE.length}>(${points});
const near = ${near};
const far = ${far};

fn eyeDepth(p: vec2i) -> f32 {
  let z = textureLoad(depthTex, vec2i(sourceCoord(vec2f(p))), 0)${perspective ? '' : '.r'};
  ${readDepth[depth.mode]}
}

fn defocus(p: vec2i, centre: vec3f) -> vec3f {
  let d = eyeDepth(p);
  let radius = min(${f32(POST_MAX_BLUR * height)}, abs(${f32(postBlurPixels(height))} * (1.0 - ${f32(POST_FOCUS)} / max(0.001, d))));
  if (radius < 0.5) { return centre; }
  let hi = vec2i(textureDimensions(source)) - 1;
  var sum = centre;
  var count = 1.0;
  for (var tap = 0u; tap < ${OPTICAL_APERTURE.length}u; tap++) {
    let q = vec2f(p) + aperture[tap] * radius;
    let nearest = clamp(vec2i(floor(q + 0.5)), vec2i(0), hi);
    if (eyeDepth(nearest) >= d * 0.95) {
      sum += bilinear(source, sourceCoord(q));
      count += 1.0;
    }
  }
  return sum / count;
}
` : ''}

@compute @workgroup_size(8, 8)
fn compose(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(result))) { return; }
  let pixel = vec2i(id.xy);
  let scene = textureLoad(source, vec2i(sourceCoord(vec2f(pixel))), 0);
  var color = ${depth ? 'defocus(pixel, scene.rgb)' : 'scene.rgb'};
  ${bloom ? `let haloCoord = (vec2f(pixel) + 0.5) / ${f32(OPTICAL_BLOOM_DOWNSAMPLE)} - 0.5;
  color = color * ${f32(POST_BLOOM_SCENE_WEIGHT)} + bilinear(halo, haloCoord) * ${f32(POST_BLOOM)};` : ''}
  textureStore(result, pixel, vec4f(color, scene.a));
}
`;
}
