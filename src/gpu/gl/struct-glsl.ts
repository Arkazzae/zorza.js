// The GLSL forms of a struct-layout.ts definition, for the WebGL 2 renderer: a uniform block in std140, which places
// vec4, uvec4, mat4 and arrays of them exactly where WGSL does (glslBlock rejects a struct with another field type),
// and records read from a table texture (render/gl/tables.ts) one vec4 texel at a time. Loads with the WebGL 2 hook code.
import { EngineError } from '../../core/assert.ts';
import { TYPE_INFO, type FieldType, type StructLayout } from '../struct-layout.ts';

const GLSL_TYPES: Record<FieldType, string> = {
  f32: 'float', u32: 'uint', i32: 'int', vec2f: 'vec2', vec3f: 'vec3', vec4f: 'vec4', vec4u: 'uvec4', vec4i: 'ivec4', mat4x4f: 'mat4',
};

// GLSL ES 3.00 keywords and reserved words (§3.7) a WGSL field name may be: such a field is written with a
// trailing underscore in GLSL (glslName), the one place the two texts differ. Fewer words than glsl-reserved.ts's list,
// which also holds GLSL's types and built-in functions: a field named like one (min, max, length) keeps its name, as
// GLSL allows a member to be.
const GLSL_RESERVED = new Set((
  'attribute const uniform varying layout centroid flat smooth break continue do for while switch case default if else in out '
  + 'inout float int void bool true false invariant discard return mat2 mat3 mat4 lowp mediump highp precision struct uint '
  + 'common partition active asm class union enum typedef template this goto inline noinline volatile public static extern '
  + 'external interface long short double half fixed unsigned superp input output filter sizeof cast namespace using sample '
  + 'resource atomic_uint coherent restrict readonly writeonly noperspective patch subroutine'
).split(' '));

/** The GLSL name of a field: the WGSL name, with a trailing underscore when GLSL reserves it. */
export function glslName(field: string): string {
  return GLSL_RESERVED.has(field) ? `${field}_` : field;
}

function glslFields(layout: StructLayout): string {
  return layout.fields.map(([name, type, count]) => `  ${GLSL_TYPES[type]} ${glslName(name)}${count ? `[${count}]` : ''};`).join('\n');
}

/** GLSL `struct Name { … };` with the same fields (for records read with glslTableReader). */
export function glslStruct(layout: StructLayout): string {
  return `struct ${layout.name} {\n${glslFields(layout)}\n};\n`;
}

/**
 * GLSL `layout(std140) uniform Name { … } instance;`: the uniform block form of a struct of 16-byte fields (vec4,
 * uvec4, ivec4, mat4 and arrays of them), whose std140 offsets are the WGSL ones. Throws for any other field type.
 */
export function glslBlock(layout: StructLayout, instance: string): string {
  for (const [name, type] of layout.fields) {
    if (TYPE_INFO[type].size % 16 !== 0) throw new EngineError(`struct ${layout.name}: field ${name} (${type}) has no common std140 and WGSL placement`);
  }
  return `layout(std140) uniform ${layout.name} {\n${glslFields(layout)}\n} ${instance};\n`;
}

/**
 * A GLSL function `Name fn(uint index)` reading record `index` of a struct array kept in a table `sampler` (one
 * record = size / 16 consecutive texels; src/render/gl/tables.ts). In an RGBA32UI table ('uint', usampler2D), vec4f
 * fields go through uintBitsToFloat and u32 fields are words of their texel; in an RGBA32F one ('float',
 * sampler2D), the other way round. Needs tableCoord (shaders/gl/common.glsl.ts). The struct must hold vec4f, vec4u
 * and u32 fields only.
 */
export function glslTableReader(layout: StructLayout, fn: string, sampler: string, kind: 'uint' | 'float' = 'uint'): string {
  const texel = kind === 'uint' ? 'uvec4' : 'vec4';
  const f4 = (t: string): string => (kind === 'uint' ? `uintBitsToFloat(${t})` : t);
  const u4 = (t: string): string => (kind === 'uint' ? t : `floatBitsToUint(${t})`);
  if (layout.size % 16 !== 0) throw new EngineError(`struct ${layout.name}: ${layout.size} bytes is not a whole number of texels`);
  const texels = layout.size / 16;
  const reads: string[] = [];
  for (let t = 0; t < texels; t++) reads.push(`  ${texel} t${t} = texelFetch(${sampler}, tableCoord(base + ${t}u), 0);`);
  const sets: string[] = [];
  for (const [name, type, count] of layout.fields) {
    if (count) throw new EngineError(`struct ${layout.name}: array field ${name} in a table record`);
    const o = layout.offset[name], t = o >> 4, c = 'xyzw'[(o >> 2) & 3];
    const n = glslName(name);
    if (type === 'vec4f') sets.push(`  r.${n} = ${f4(`t${t}`)};`);
    else if (type === 'vec4u') sets.push(`  r.${n} = ${u4(`t${t}`)};`);
    else if (type === 'u32') sets.push(`  r.${n} = ${u4(`t${t}.${c}`)};`);
    else throw new EngineError(`struct ${layout.name}: field ${name} (${type}) in a table record`);
  }
  return `${layout.name} ${fn}(uint index) {\n  uint base = index * ${texels}u;\n${reads.join('\n')}\n  ${layout.name} r;\n${sets.join('\n')}\n  return r;\n}\n`;
}
