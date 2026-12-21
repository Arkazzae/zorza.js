// Diffuse light transport on the ray queries, shared by the camera path tracer, the lightmap baker and the GPU probes.
// A kernel includes pathTransportWgsl(), which holds the ray queries (group 0) and the lights, materials and sky
// (group 1), and adds its own bindings from group 2.
//
// The lobe is the engine's dielectric diffuse term (brdfTerms in pbr.wgsl.ts, glTF 2.0 appendix B):
// (1 − F0)(1 − (1 − V·H)⁵) albedo / π. With pathScene.lambert set, the (1 − V·H)⁵ factor is left out, which is the
// model of the CPU lightmap bake (src/gi/lightmaps.ts). Lights follow the CPU producer (src/gi/producer.ts).

import { rayQueryWgsl } from './ray-query.wgsl.ts';
import { MAX_LIGHTS, MAX_MESHES, PathLightStruct, PathMaterialStruct, PathSceneStruct } from '../src/gi/path/records.ts';
import { DIELECTRIC_F0 } from '../src/core/shading-constants.ts';

/**
 * A hit point is off its triangle by the f32 rounding of its coordinates, so a ray that leaves it starts at least this
 * far off, relative to the largest coordinate plus the distance travelled: 2^-19, 32 units in the last place.
 */
export const PATH_ORIGIN_EPSILON = 2 ** -19;
/** Russian roulette starts after this many lit surfaces. */
export const PATH_ROULETTE_AFTER = 3;

export function pathTransportWgsl(): string {
  return rayQueryWgsl(0) + /* wgsl */ `
${PathLightStruct.wgsl}
${PathMaterialStruct.wgsl}
${PathSceneStruct.wgsl}
@group(1) @binding(0) var<uniform> pathScene: PathScene;
@group(1) @binding(1) var<uniform> pathLights: array<PathLight, ${MAX_LIGHTS}>;
@group(1) @binding(2) var<uniform> pathMaterials: array<PathMaterial, ${MAX_MESHES}>;

const PATH_PI: f32 = 3.14159265358979;
const PATH_F0: f32 = ${DIELECTRIC_F0};
const PATH_FAR: f32 = 3.4e38;

var<private> pathRandomState: u32;

// PCG-RXS-M-XS (O'Neill 2014).
fn pathHash(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

// A stream that depends only on what is being sampled, so a reset repeats it and tiles do not change it.
fn pathSeed(element: u32, sample: u32, seed: u32) {
  pathRandomState = pathHash(element ^ pathHash(sample ^ pathHash(seed)));
}

// [0, 1).
fn pathRandom() -> f32 {
  pathRandomState = pathHash(pathRandomState);
  return f32(pathRandomState >> 8u) * ${2 ** -24};
}

fn pathSky(d: vec3f) -> vec3f {
  let w = d * d;
  return w.x * pathScene.sky[select(0, 1, d.x < 0.0)].rgb
    + w.y * pathScene.sky[select(2, 3, d.y < 0.0)].rgb
    + w.z * pathScene.sky[select(4, 5, d.z < 0.0)].rgb;
}

// The cosine-weighted direction about the unit normal n for u (the squared sine) and the turn angle.
fn pathDirection(n: vec3f, u: f32, angle: f32) -> vec3f {
  let radius = sqrt(u);
  let a = radius * cos(angle);
  let b = radius * sin(angle);
  let up = abs(n.y) < 0.99;
  let t = normalize(select(vec3f(0.0, -n.z, n.y), vec3f(n.z, 0.0, -n.x), up));
  return n * sqrt(1.0 - u) + t * a + cross(n, t) * b;
}

// The diffuse lobe without the albedo and the division by π, for the view direction v and the light direction l.
fn pathLobe(v: vec3f, l: vec3f) -> f32 {
  if (pathScene.lambert != 0u) { return 1.0 - PATH_F0; }
  let voh = sqrt(clamp(0.5 + 0.5 * dot(v, l), 0.0, 1.0));
  let m = 1.0 - voh;
  let m2 = m * m;
  return (1.0 - PATH_F0) * (1.0 - m2 * m2 * m);
}

fn pathEpsilon(x: vec3f, travelled: f32) -> f32 {
  return max(pathScene.bias, ${PATH_ORIGIN_EPSILON} * (max(max(abs(x.x), abs(x.y)), abs(x.z)) + travelled));
}

// The start of a ray that leaves the surface at x, hit along d after \`travelled\`: off the face along its normal, and
// back along the ray it came by, whose path to x crosses no face.
fn pathLift(x: vec3f, n: vec3f, d: vec3f, travelled: f32) -> vec3f {
  let e = pathEpsilon(x, travelled);
  return x - d * min(e, 0.5 * travelled) + n * e;
}

// Outgoing radiance per unit albedo that the lights put on a surface at origin (already lifted) with normal n, seen
// from the direction v. Every light traces one shadow ray.
fn pathDirect(origin: vec3f, n: vec3f, v: vec3f) -> vec3f {
  var sum = vec3f(0.0);
  for (var i = 0u; i < pathScene.lightCount; i += 1u) {
    let light = pathLights[i];
    if (light.intensity == 0.0) { continue; }
    var l = light.vector;
    var reach = PATH_FAR;
    var intensity = light.intensity;
    if (light.point != 0u) {
      l -= origin;
      let d = length(l);
      if (d <= pathScene.bias) { continue; }
      l /= d;
      reach = d - pathScene.bias;
      let d2 = max(1e-4, d * d);
      let r = d2 * light.invRange2;
      let cutoff = max(0.0, 1.0 - r * r);
      intensity *= cutoff * cutoff / d2;
      // The squared cosine ramp of a spot light; outer is below 1 only for spots.
      if (light.outer < 1.0) {
        let t = clamp((dot(-l, light.axis) - light.outer) / max(1e-4, light.inner - light.outer), 0.0, 1.0);
        intensity *= t * t;
      }
    }
    let cosine = dot(n, l);
    if (cosine <= 0.0 || intensity == 0.0) { continue; }
    if (rayAny(Ray(origin, 0.0, l, reach))) { continue; }
    sum += light.color * (intensity * cosine * pathLobe(v, l) / PATH_PI);
  }
  return sum;
}

struct PathSurface {
  position: vec3f,
  // Unit geometric normal on the side the ray arrived from.
  normal: vec3f,
  mesh: u32,
  // Whether the side shades: the front, or either side of a double-sided mesh.
  lit: bool,
}

fn pathSurface(origin: vec3f, direction: vec3f, hit: RayHit) -> PathSurface {
  let record = i32(hit.record) * 3;
  let n = cross(bitcast<vec3f>(rayTriangles[record + 1].xyz), bitcast<vec3f>(rayTriangles[record + 2].xyz));
  // Normals map by the transpose of the world-to-object map.
  let instance = rayInstances[hit.instance];
  let world = normalize(instance.row0.xyz * n.x + instance.row1.xyz * n.y + instance.row2.xyz * n.z);
  var surface: PathSurface;
  surface.position = origin + direction * hit.distance;
  surface.normal = select(-world, world, hit.front != 0u);
  surface.mesh = u32(hit.instance);
  surface.lit = hit.front != 0u || pathMaterials[surface.mesh].doubleSided != 0u;
  return surface;
}

struct PathSample {
  radiance: vec3f,
  // The first ray left the scene: its radiance is the sky's.
  escaped: bool,
  // The first ray met the back of a single-sided mesh.
  inside: bool,
}

// The radiance along a ray. Its first \`lit\` surfaces emit, reflect the lights and scatter the ray on; the one after
// them only emits. A ray that leaves the scene takes the sky.
fn pathTrace(start: vec3f, towards: vec3f, originFront: bool, lit: u32) -> PathSample {
  var result = PathSample(vec3f(0.0), false, false);
  var throughput = vec3f(1.0);
  var origin = start;
  var direction = towards;
  for (var vertex = 0u; vertex <= lit; vertex += 1u) {
    let hit = rayClosest(Ray(origin, 0.0, direction, PATH_FAR), originFront && vertex == 0u);
    if (hit.instance < 0) {
      result.radiance += throughput * pathSky(direction);
      result.escaped = vertex == 0u;
      break;
    }
    let surface = pathSurface(origin, direction, hit);
    if (!surface.lit) {
      result.inside = vertex == 0u;
      break;
    }
    let material = pathMaterials[surface.mesh];
    result.radiance += throughput * material.emission;
    if (vertex == lit || all(material.albedo == vec3f(0.0))) { break; }
    let view = -direction;
    let lifted = pathLift(surface.position, surface.normal, direction, hit.distance);
    result.radiance += throughput * material.albedo * pathDirect(lifted, surface.normal, view);
    // A cosine-weighted sample of a lobe f cos / π leaves albedo times the lobe's factor.
    let u = pathRandom();
    let next = pathDirection(surface.normal, u, pathRandom() * 2.0 * PATH_PI);
    throughput *= material.albedo * pathLobe(view, next);
    if (vertex >= ${PATH_ROULETTE_AFTER}u) {
      let survive = clamp(max(max(throughput.x, throughput.y), throughput.z), 0.05, 1.0);
      if (pathRandom() >= survive) { break; }
      throughput /= survive;
    }
    origin = lifted;
    direction = next;
  }
  return result;
}
`;
}
