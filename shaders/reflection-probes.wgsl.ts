// Reflection probes on WebGPU (src/reflection-probes/): the edit that makes a composed forward module take its specular
// ambient light from the probes around a point, and the pass that fills a probe from an environment's prefiltered cube.
//
// A probe is one layer of an array texture: its light in the box's own axes, folded onto a square by the octahedral map
// (Meyer et al. 2010, "On floating-point normal vectors"), one mip level a roughness. Each level keeps a border of one
// texel around the square, filled across the fold, so bilinear filtering never meets another direction's texel.
// A lookup corrects the direction to the box (Lagarde and Zanuttini 2012, box-projected cube maps).

import { editText } from './edit-text.ts';
import { probeCellWalkWgsl } from './probe-cells.wgsl.ts';

export const ROOM_DATA_BINDING = 14;
export const ROOM_PROBES_BINDING = 15;

const BODY = `    let ray = vec3f(dot(rowX.xyz, d), dot(rowY.xyz, d), dot(rowZ.xyz, d));
    let safe = select(ray, vec3f(1e-6), abs(ray) < vec3f(1e-6));
    let t3 = (extent.xyz * sign(safe) - local) / safe;
    // From the point to the face the ray leaves by, then from where the probe was seen.
    let hit = local + safe * min(t3.x, min(t3.y, t3.z)) - roomData[u32(roomData[0].w) + payload].xyz;
    sum += share * roomSample(payload, hit, level);
`;

const FUNCTIONS = /* wgsl */ `
@group(0) @binding(${ROOM_DATA_BINDING}) var<storage, read> roomData: array<vec4f>;
@group(0) @binding(${ROOM_PROBES_BINDING}) var roomProbes: texture_2d_array<f32>;
var<private> roomPoint: vec3f;

fn roomTexels(layer: u32, uv: vec2f, level: f32) -> vec3f {
  // The square's inside at this level: the border is one texel of it, so the coordinates depend on the level.
  let side = f32(textureDimensions(roomProbes).x >> u32(level));
  return textureSampleLevel(roomProbes, envSampler, (uv * (side - 2.0) + 1.0) / side, layer, level).rgb;
}

fn roomSample(layer: u32, direction: vec3f, level: f32) -> vec3f {
  let n = direction / (abs(direction.x) + abs(direction.y) + abs(direction.z));
  let fold = (1.0 - abs(n.zx)) * select(vec2f(-1.0), vec2f(1.0), n.xz >= vec2f(0.0));
  let uv = select(n.xz, fold, n.y < 0.0) * 0.5 + 0.5;
  let below = floor(level);
  let a = roomTexels(layer, uv, below);
  if (level == below) { return a; }
  return mix(a, roomTexels(layer, uv, below + 1.0), level - below);
}

// The specular ambient light at the world point p along d at perceptual roughness rough, where env is the
// environment's: the probes of the boxes around the point, and the environment for the share no box takes.
fn roomRadiance(p: vec3f, env: vec3f, d: vec3f, rough: f32) -> vec3f {
  let level = clamp(roomData[0].z + log2(max(rough, 1e-4)), 0.0, roomData[0].z);
  var sum = vec3f(0.0);
${probeCellWalkWgsl(i => `roomData[${i}]`, BODY)}  return sum * (scale * roomData[0].y) + env * (1.0 - min(1.0, covered));
}
`;

const SAMPLE = /textureSampleLevel\(envCube, envSampler, (\w+), ([^;]*?)\)\.rgb( \* frame\.exposure\.y)?/g;

/**
 * `code`, a composed forward module, with its environment's specular samples (the material's, the clear coat's and a
 * hook's `o.reflection` choice around them) read through the probes. Any other module is returned as it is.
 */
export function reflectionProbesWgsl(code: string): string {
  if (!code.includes('fn shadeSurface(') || !code.includes('textureSampleLevel(envCube')) return code;
  return editText(code, [
    ['fn shadeSurface(', `${FUNCTIONS}\nfn shadeSurface(`, 1],
    ['  let P = in.world;\n', '  let P = in.world;\n  roomPoint = P;\n', 1],
    // Each sample comes out with the environment's intensity on it, so a probe's light does not take it.
    [SAMPLE, (_: string, direction: string, lod: string) => {
      const rough = lod === 'lod' ? 'roughness' : lod === 'maxMip' ? '1.0' : lod.split(' * maxMip')[0];
      return `roomRadiance(roomPoint, textureSampleLevel(envCube, envSampler, ${direction}, ${lod}).rgb * frame.exposure.y, ${direction}, ${rough})`;
    }, [1, 4]],
    [/\(single \+ multiple\) \* frame\.exposure\.y/g, 'single + multiple', [0, 2]],
    // A scene with no environment light still has its probes.
    ['  if (envOn) {\n    let R', '  {\n    let R', 1],
    [/if \(frame\.exposure\.y > 0\.0[^)]*\) \{\n    let metal/g, 'if (true) {\n    let metal', [0, 1]],
    [/if \(frame\.exposure\.y <= 0\.0[^)]*\) \{ return vec3f\(0\.0\); \}/g, '', [0, 1]],
    ['!lightmapped && frame.time.w == 0.0', 'false && !lightmapped && frame.time.w == 0.0', 1],
    // The ambient cube is not made while the scene has no ambient light, so it must not be read then.
    [/textureSampleLevel\(ambientCube, envSampler, [^;]*?\)\.rgb/g, (sample: string) => `select(vec3f(0.0), ${sample}, frame.time.w != 0.0)`, [0, 2]],
  ], 'reflection probes');
}

/** The probe's texels of one level: its box's axes in world space, the level's size and the cube's level to read. */
export const REFLECTION_FILL_WGSL: string = /* wgsl */ `
struct Fill { x: vec4f, y: vec4f, z: vec4f, level: vec4f }
@group(0) @binding(0) var sourceSampler: sampler;
@group(0) @binding(1) var sourceCube: texture_cube<f32>;
@group(0) @binding(2) var<uniform> fill: Fill;

@vertex
fn vs_fill(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}

// The world direction of a place on the octahedral square.
fn fillDirection(place: vec2f) -> vec3f {
  var uv = place;
  // A border texel holds what lies across the fold of the octahedral square.
  if (uv.x < 0.0 || uv.x > 1.0) { uv = vec2f(select(2.0 - uv.x, -uv.x, uv.x < 0.0), 1.0 - uv.y); }
  if (uv.y < 0.0 || uv.y > 1.0) { uv = vec2f(1.0 - uv.x, select(2.0 - uv.y, -uv.y, uv.y < 0.0)); }
  let f = uv * 2.0 - 1.0;
  var d = vec3f(f.x, 1.0 - abs(f.x) - abs(f.y), f.y);
  if (d.y < 0.0) {
    let folded = (1.0 - abs(d.zx)) * select(vec2f(-1.0), vec2f(1.0), d.xz >= vec2f(0.0));
    d.x = folded.x;
    d.z = folded.y;
  }
  let world = normalize(fill.x.xyz * d.x + fill.y.xyz * d.y + fill.z.xyz * d.z);
  return world;
}

@fragment
fn fs_fill(@builtin(position) at: vec4f) -> @location(0) vec4f {
  // Where the texel is coarser than the cube's, it averages fill.level.z x fill.level.z places inside itself.
  let taps = i32(fill.level.z);
  var sum = vec3f(0.0);
  for (var j = 0; j < taps; j++) {
    for (var i = 0; i < taps; i++) {
      let place = at.xy + (vec2f(f32(i), f32(j)) + 0.5) / f32(taps) - 0.5;
      sum += textureSampleLevel(sourceCube, sourceSampler, fillDirection((place - 1.0) / (fill.level.x - 2.0)), fill.level.y).rgb;
    }
  }
  return vec4f(sum / f32(taps * taps), 1.0);
}
`;
