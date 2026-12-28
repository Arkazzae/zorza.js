// The progressive camera image: one kernel adds paths to per-pixel sums, one finds what each pixel centre sees, for the
// denoiser. The denoiser is an edge-avoiding à-trous wavelet (Dammertz et al. 2010) over the light divided by the
// albedo, with a luminance weight from the sample variance (as SVGF, Schied et al. 2017, without its history).

import { pathTransportWgsl } from './path-transport.wgsl.ts';
import tonemap from './post-tonemap.wgsl.ts';
import { PathCameraStruct, PathFilterStruct, PathPresentStruct, PATH_WORKGROUP } from '../src/gi/path/camera-records.ts';

/**
 * The invocation's number. A dispatch of more than 65,535 workgroups (the limit of one dimension) takes them in rows,
 * so the number runs along a row and then down the rows.
 */
const INDEX_OF = /* wgsl */ `
fn indexOf(id: vec3u, groups: vec3u) -> u32 {
  return id.x + id.y * groups.x * ${PATH_WORKGROUP}u;
}
`;

const cameraCommon = INDEX_OF + /* wgsl */ `
${PathCameraStruct.wgsl}
@group(2) @binding(0) var<uniform> pathCamera: PathCamera;

fn cameraDirection(pixel: u32, offset: vec2f) -> vec3f {
  let size = vec2f(f32(pathCamera.width), f32(pathCamera.height));
  let p = (vec2f(f32(pixel % pathCamera.width), f32(pixel / pathCamera.width)) + offset) / size;
  return normalize(pathCamera.forward + pathCamera.right * (2.0 * p.x - 1.0) + pathCamera.up * (1.0 - 2.0 * p.y));
}
`;

/** Per pixel: (radiance sum, samples) and (sum of squared luminance, samples that escaped, 0, 0). */
export const pathCameraWgsl = (): string => pathTransportWgsl() + cameraCommon + /* wgsl */ `
@group(2) @binding(1) var<storage, read_write> pathSums: array<vec4f>;

@compute @workgroup_size(${PATH_WORKGROUP})
fn samplePaths(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let index = indexOf(id, groups);
  if (index >= pathCamera.count) { return; }
  let pixel = (pathCamera.first + index) % (pathCamera.width * pathCamera.height);
  var sum = pathSums[pixel * 2u];
  var more = pathSums[pixel * 2u + 1u];
  for (var s = 0u; s < pathCamera.samples; s += 1u) {
    pathSeed(pixel, u32(sum.w), pathCamera.seed);
    let jitter = vec2f(pathRandom(), pathRandom());
    let path = pathTrace(pathCamera.eye, cameraDirection(pixel, jitter), true, pathCamera.lit);
    let y = dot(path.radiance, vec3f(0.2126, 0.7152, 0.0722));
    sum += vec4f(path.radiance, 1.0);
    more.x += y * y;
    more.y += select(0.0, 1.0, path.escaped);
  }
  pathSums[pixel * 2u] = sum;
  pathSums[pixel * 2u + 1u] = more;
}
`;

/** Per pixel: (normal, filtered flag), (position, distance), (albedo, 0), (emission, 0). */
export const pathGuideWgsl = (): string => pathTransportWgsl() + cameraCommon + /* wgsl */ `
@group(2) @binding(1) var<storage, read_write> pathGuides: array<vec4f>;

@compute @workgroup_size(${PATH_WORKGROUP})
fn guides(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let index = indexOf(id, groups);
  if (index >= pathCamera.width * pathCamera.height) { return; }
  let direction = cameraDirection(index, vec2f(0.5));
  let hit = rayClosest(Ray(pathCamera.eye, 0.0, direction, PATH_FAR), true);
  var guide = array<vec4f, 4>();
  if (hit.instance >= 0) {
    let surface = pathSurface(pathCamera.eye, direction, hit);
    let material = pathMaterials[surface.mesh];
    let filtered = surface.lit && any(material.albedo > vec3f(0.001));
    guide = array<vec4f, 4>(vec4f(surface.normal, select(0.0, 1.0, filtered)), vec4f(surface.position, hit.distance),
      vec4f(material.albedo, 0.0), vec4f(select(vec3f(0.0), material.emission, surface.lit), 0.0));
  }
  for (var k = 0u; k < 4u; k += 1u) { pathGuides[index * 4u + k] = guide[k]; }
}
`;

/**
 * prepare: the mean light over the albedo and the variance of its luminance. filter: one à-trous pass at
 * pathFilter.step. resolve: the filtered light times the albedo, plus emission, as (radiance, 1).
 */
export const PATH_DENOISE_WGSL: string = INDEX_OF + /* wgsl */ `
${PathFilterStruct.wgsl}
@group(0) @binding(0) var<uniform> pathFilter: PathFilter;
@group(0) @binding(1) var<storage, read> pathGuides: array<vec4f>;
@group(0) @binding(2) var<storage, read> source: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> target_: array<vec4f>;

const LUMA = vec3f(0.2126, 0.7152, 0.0722);

fn divisor(pixel: u32) -> vec3f {
  return max(pathGuides[pixel * 4u + 2u].rgb, vec3f(0.001));
}

@compute @workgroup_size(${PATH_WORKGROUP})
fn prepare(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let index = indexOf(id, groups);
  if (index >= pathFilter.width * pathFilter.height) { return; }
  let sum = source[index * 2u];
  let n = max(sum.w, 1.0);
  let mean = sum.rgb / n;
  if (pathGuides[index * 4u].w == 0.0) {
    target_[index] = vec4f(mean, 0.0);
    return;
  }
  let light = max(mean - pathGuides[index * 4u + 3u].rgb, vec3f(0.0)) / divisor(index);
  let y = dot(mean, LUMA);
  var variance = 1e4;
  if (sum.w > 1.0) {
    let scale = dot(divisor(index), LUMA);
    variance = max(source[index * 2u + 1u].x / n - y * y, 0.0) / (n - 1.0) / (scale * scale);
  }
  target_[index] = vec4f(light, variance);
}

@compute @workgroup_size(${PATH_WORKGROUP})
fn filterStep(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let index = indexOf(id, groups);
  let width = i32(pathFilter.width);
  let height = i32(pathFilter.height);
  let i = i32(index);
  if (i >= width * height) { return; }
  let centre = source[i];
  let normal = pathGuides[i * 4];
  if (normal.w == 0.0) {
    target_[i] = centre;
    return;
  }
  let position = pathGuides[i * 4 + 1];
  let luma = dot(centre.rgb, LUMA);
  // The variance of the 3 × 3 around the pixel: a pixel whose few samples all missed the light has none of its own.
  var near = 0.0;
  var nearWeight = 0.0;
  for (var dy = -1; dy <= 1; dy += 1) {
    for (var dx = -1; dx <= 1; dx += 1) {
      let x = i % width + dx;
      let y = i / width + dy;
      if (x < 0 || y < 0 || x >= width || y >= height || pathGuides[(y * width + x) * 4].w == 0.0) { continue; }
      let weight = f32((2 - abs(dx)) * (2 - abs(dy)));
      near += source[y * width + x].w * weight;
      nearWeight += weight;
    }
  }
  let spread = 4.0 * sqrt(near / nearWeight) + 1e-4;
  // B3 spline weights by distance from the centre.
  let spline = array<f32, 3>(0.375, 0.25, 0.0625);
  var sum = vec3f(0.0);
  var variance = 0.0;
  var total = 0.0;
  for (var dy = -2; dy <= 2; dy += 1) {
    for (var dx = -2; dx <= 2; dx += 1) {
      let x = i % width + dx * i32(pathFilter.step);
      let y = i / width + dy * i32(pathFilter.step);
      if (x < 0 || y < 0 || x >= width || y >= height) { continue; }
      let j = y * width + x;
      let other = pathGuides[j * 4];
      if (other.w == 0.0) { continue; }
      let value = source[j];
      var weight = spline[abs(dx)] * spline[abs(dy)];
      if (j != i) {
        let plane = abs(dot(normal.xyz, pathGuides[j * 4 + 1].xyz - position.xyz));
        weight *= pow(max(dot(normal.xyz, other.xyz), 0.0), 128.0) * exp(-plane / (0.005 * position.w + 1e-4))
          * exp(-abs(dot(value.rgb, LUMA) - luma) / spread);
      }
      sum += value.rgb * weight;
      variance += value.w * weight * weight;
      total += weight;
    }
  }
  target_[i] = vec4f(sum / total, variance / (total * total));
}

@compute @workgroup_size(${PATH_WORKGROUP})
fn resolve(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let index = indexOf(id, groups);
  if (index >= pathFilter.width * pathFilter.height) { return; }
  var colour = source[index].rgb;
  if (pathGuides[index * 4u].w != 0.0) {
    colour = colour * divisor(index) + pathGuides[index * 4u + 3u].rgb;
  }
  target_[index] = vec4f(colour, 1.0);
}
`;

/** The image buffer on a canvas: its mean radiance, exposed, tone mapped and encoded as the engine's output pass does. */
export const PATH_PRESENT_WGSL: string = tonemap + /* wgsl */ `
${PathPresentStruct.wgsl}
@group(0) @binding(0) var<uniform> pathPresent: PathPresent;
@group(0) @binding(1) var<storage, read> image: array<vec4f>;

@vertex
fn fullscreen(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn show(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let p = vec2u(position.xy);
  if (p.x >= pathPresent.width || (p.y * pathPresent.width + p.x) * pathPresent.stride >= arrayLength(&image)) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let value = image[(p.y * pathPresent.width + p.x) * pathPresent.stride];
  return vec4f(sceneToDisplay(value.rgb / max(value.w, 1.0), pathPresent.exposure, pathPresent.mode), 1.0);
}
`;
