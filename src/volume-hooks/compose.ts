// A volume hook's WGSL and how it joins the march shaders of shaders/volume.wgsl.ts and shaders/gl/volume.glsl.ts: the
// march keeps its ray, depth, shadows, lamps, fog and composite, and reads the medium at each step from the hook
// instead of from the box's constant medium. Every edit must find its line, so a change to the march cannot drop one.

import { editText, type ShaderEdit } from '../../shaders/edit-text.ts';
import { hookGlslNames } from '../gpu/hooks/wgsl-glsl.ts';
import type { HookModule } from '../gpu/hooks/wgsl-subset.ts';
import type { HookParam } from '../render/hook-core.ts';
import { glslIdentifiers } from '../render/gl/identifiers.ts';
import type { TexelDimension } from '../scene-contract/content-types.ts';

/** vec4f that a hook's parameters take at most. */
export const PARAM_VECTORS = 4;
/** Floats of the box's block: time, stepLength and maxSteps; the box's ambient light; the parameters. */
export const BLOCK_FLOATS = 8 + PARAM_VECTORS * 4;

export interface MediumTexture {
  readonly name: string;
  readonly dimension: '2d' | TexelDimension;
}

/**
 * The names the march shaders declare, and the ones composing adds, which a hook may not take on either backend. The
 * test holds the list to what the WGSL declares.
 */
export const MARCH_NAMES: ReadonlySet<string> = new Set([
  'Cluster', 'CompositeStruct', 'Frame', 'LIGHT_LAYERS', 'LIGHT_POINT', 'LIGHT_SPOT', 'Light', 'Result', 'Volume',
  'ambientCube', 'cascadeShadow', 'LIGHT_DIRECTIONAL', 'localShadow', 'offsetLookup', 'shadowPair', 'shadowPcf', 'TONEMAP_NONE',
  'TONEMAP_PBR_NEUTRAL', 'clusterGrid', 'clusterLights', 'cubeFaceOf', 'density', 'detailDensity',
  'detailSampler', 'fragment', 'frame', 'interval', 'linearClamp', 'localLightRadius', 'localLightRecords',
  'localRange', 'march', 'mediumAt', 'mediumFrame', 'MediumFrame', 'opaqueDepth', 'originDepth', 'sampleDensity', 'sceneDepth',
  'shadowAtlas', 'shadowSampler', 'shadowTap', 'sunTransmission', 'unproject', 'vertex', 'viewRayDirection', 'volume',
  'volumeLocalLights', 'volumeLocalShadow',
]);

const SHAPES = { '2d': 'texture_2d<f32>', '3d': 'texture_3d<f32>', '2d-array': 'texture_2d_array<f32>' } as const;
const GLSL_SHAPES = { '2d': 'sampler2D', '3d': 'sampler3D', '2d-array': 'sampler2DArray' } as const;

function structs(params: readonly HookParam[]): string {
  const p = params.length > 0;
  return `${p ? `struct MediumParams { ${params.map((q) => `${q.name}: ${q.type}`).join(', ')} }\n` : ''}`
    + `struct MediumIn { uvw: vec3f, world: vec3f, time: f32, density: f32${p ? ', params: MediumParams' : ''} }\n`
    + 'struct Medium { extinction: f32, scattering: vec3f, emission: vec3f }\n';
}

/** The structs, textures and samplers a hook's WGSL is checked and compiled with. */
export function mediumEnvironment(params: readonly HookParam[], textures: readonly MediumTexture[]): string {
  return structs(params) + textures.map((t, k) =>
    `@group(1) @binding(${1 + 2 * k}) var ${t.name}: ${SHAPES[t.dimension]};\n@group(1) @binding(${2 + 2 * k}) var ${t.name}Sampler: sampler;\n`).join('');
}

/** The parameters read out of the block, for the constructor call of MediumParams. */
function fields(params: readonly HookParam[], array: string): string {
  return params.map((q) => `${array}[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`).join(', ');
}

/** The march module with the hook composed in. */
export function mediumWgsl(march: string, wgsl: string, params: readonly HookParam[], textures: readonly MediumTexture[]): string {
  const text = `// ---- volume hook
${mediumEnvironment(params, textures)}
struct MediumFrame { info: vec4f, ambient: vec4f, values: array<vec4f, ${PARAM_VECTORS}> }
@group(1) @binding(0) var<uniform> mediumFrame: MediumFrame;

${wgsl}

fn mediumAt(p: vec3f, world: vec3f) -> Medium {
  var m = medium(MediumIn(p * 0.5 + 0.5, world, mediumFrame.info.x, sampleDensity(p, world)${params.length > 0 ? `, MediumParams(${fields(params, 'mediumFrame.values')})` : ''}));
  // A medium that is not finite, by the bits, is none at this step: it would reach the temporal history.
  if (any((bitcast<vec4u>(vec4f(m.extinction, m.scattering)) & vec4u(0x7f800000u)) == vec4u(0x7f800000u))
    || any((bitcast<vec3u>(m.emission) & vec3u(0x7f800000u)) == vec3u(0x7f800000u))) { m = Medium(0.0, vec3f(0.0), vec3f(0.0)); }
  m.extinction = max(m.extinction, 0.0);
  m.scattering = clamp(m.scattering, vec3f(0.0), vec3f(1.0));
  m.emission = max(m.emission, vec3f(0.0));
  return m;
}

`;
  return editText(march, [
    ['fn sunTransmission(', `${text}fn sunTransmission(`, 1],
    ['sum += sampleDensity(p + direction * t, world + volume.sunDirection.xyz * t);', 'sum += mediumAt(p + direction * t, world + volume.sunDirection.xyz * t).extinction;', 1],
    ['return exp(-sum * ds * volume.scattering.w);', 'return exp(-sum * ds);', 1],
    ['  let ds = (exit - entry) / f32(count);\n', `  if (mediumFrame.info.y > 0.0) {
    count = u32(clamp(ceil((hit.y - entry) / mediumFrame.info.y), 1.0, mediumFrame.info.z));
  }
  let ds = (exit - entry) / f32(count);\n`, 1],
    // The closed form of a constant medium does not hold for a function.
    ['if (all(volume.scattering.xyz == vec3f(0.0))', 'if (false && all(volume.scattering.xyz == vec3f(0.0))', 1],
    ['var illumination = ambient', 'var illumination = ambient + mediumFrame.ambient.xyz', 1],
    ['let densitySample = sampleDensity(boxPoint, worldPoint)', 'let here = mediumAt(boxPoint, worldPoint);\n      let densitySample = 1.0', 1],
    ['if (densitySample <= 0.0) { continue; }', 'if (densitySample <= 0.0 || (here.extinction <= 0.0 && all(here.emission == vec3f(0.0)))) { continue; }', 1],
    ['let sigma = densitySample * volume.scattering.w;', 'let sigma = densitySample * here.extinction;', 1],
    // A medium that only glows has no light of its own to shadow: the march towards the sun calls the hook again.
    ['if (volume.sunDirection.w > 0.0) {', 'if (volume.sunDirection.w > 0.0 && any(here.scattering > vec3f(0.0))) {', 1],
    ['let source = volume.scattering.xyz * illumination * sigma + volume.emission.xyz * densitySample;', 'let source = here.scattering * illumination * sigma + here.emission * densitySample;', 1],
  ] satisfies ShaderEdit[], 'volume hook');
}

/** As mediumWgsl, for the WebGL 2 march: the hook translated, its textures declared by name. */
export function mediumGlsl(march: string, module: HookModule, params: readonly HookParam[], textures: readonly MediumTexture[]): string {
  const p = params.length > 0;
  const declared = `// ---- volume hook
${p ? `struct MediumParams { ${params.map((q) => `${q.type === 'f32' ? 'float' : q.type.slice(0, 4)} ${q.name};`).join(' ')} };\n` : ''}struct MediumIn { vec3 uvw; vec3 world; float time; float density;${p ? ' MediumParams params;' : ''} };
struct Medium { float extinction; vec3 scattering; vec3 emission; };
layout(std140) uniform MediumBlock { vec4 info; vec4 ambient; vec4 values[${PARAM_VECTORS}]; } mediumFrame;
${textures.map((t) => `uniform highp ${GLSL_SHAPES[t.dimension]} ${t.name};\n`).join('')}`;
  const hook = hookGlslNames(module, { entryPoints: ['medium'], reserved: glslIdentifiers(march + declared) });
  const text = `${declared}${hook.text}
Medium mediumAt(vec3 p, vec3 world) {
  Medium m = ${hook.name('medium')}(MediumIn(p * 0.5 + 0.5, world, mediumFrame.info.x, sampleDensity(p, world)${p ? `, MediumParams(${fields(params, 'mediumFrame.values')})` : ''}));
  // As the WGSL: a medium that is not finite, by the bits, is none at this step.
  if (any(equal(floatBitsToUint(vec4(m.extinction, m.scattering)) & 0x7f800000u, uvec4(0x7f800000u)))
    || any(equal(floatBitsToUint(m.emission) & 0x7f800000u, uvec3(0x7f800000u)))) m = Medium(0.0, vec3(0.0), vec3(0.0));
  m.extinction = max(m.extinction, 0.0);
  m.scattering = clamp(m.scattering, vec3(0.0), vec3(1.0));
  m.emission = max(m.emission, vec3(0.0));
  return m;
}
`;
  return editText(march, [
    ['float sunTransmission(', `${text}float sunTransmission(`, 1],
    ['sum += sampleDensity(p + direction * t, world + volume.sunDirection.xyz * t);', 'sum += mediumAt(p + direction * t, world + volume.sunDirection.xyz * t).extinction;', 1],
    ['return exp(-sum * ds * volume.scattering.w);', 'return exp(-sum * ds);', 1],
    ['  float ds = (exit - entry) / float(count);\n', `  if (mediumFrame.info.y > 0.0) count = int(clamp(ceil((hit.y - entry) / mediumFrame.info.y), 1.0, mediumFrame.info.z));
  float ds = (exit - entry) / float(count);\n`, 1],
    ['if (all(equal(volume.scattering.xyz, vec3(0.0)))', 'if (false && all(equal(volume.scattering.xyz, vec3(0.0)))', 1],
    ['vec3 illumination = ambientLight', 'vec3 illumination = ambientLight + mediumFrame.ambient.xyz', 1],
    ['float densitySample = sampleDensity(boxPoint, worldPoint)', 'Medium here = mediumAt(boxPoint, worldPoint);\n      float densitySample = 1.0', 1],
    ['if (densitySample <= 0.0) continue;', 'if (densitySample <= 0.0 || (here.extinction <= 0.0 && all(equal(here.emission, vec3(0.0))))) continue;', 1],
    ['float sigma = densitySample * volume.scattering.w;', 'float sigma = densitySample * here.extinction;', 1],
    ['if (volume.sunDirection.w > 0.0) illumination', 'if (volume.sunDirection.w > 0.0 && any(greaterThan(here.scattering, vec3(0.0)))) illumination', 1],
    ['vec3 source = volume.scattering.xyz * illumination * sigma + volume.emission.xyz * densitySample;', 'vec3 source = here.scattering * illumination * sigma + here.emission * densitySample;', 1],
  ] satisfies ShaderEdit[], 'volume hook');
}
