// One definition of a GPU-shared struct produces both the byte offsets used by
// TypeScript writers and the WGSL struct text, so the two can never drift.
// Offsets follow the WGSL host-shareable layout rules (uniform and storage).
// The WebGL 2 renderer's GLSL is generated from the same definition
// (glslStruct, glslBlock, glslTableReader): a uniform block in std140, which
// places vec4, uvec4, mat4 and arrays of them exactly where WGSL does (glslBlock
// rejects a struct with another field type), and records read from a table
// texture (src/render/gl/tables.ts) one vec4 texel at a time.

export type FieldType =
  | 'f32' | 'u32' | 'i32'
  | 'vec2f' | 'vec3f' | 'vec4f'
  | 'vec4u' | 'vec4i'
  | 'mat4x4f';

/** [name, type] or [name, type, arrayLength]. */
export type FieldDef = readonly [string, FieldType] | readonly [string, FieldType, number];

export interface StructLayout {
  readonly name: string;
  /** Byte size, already rounded up to the struct alignment (= array stride). */
  readonly size: number;
  readonly align: number;
  /** Byte offset of each field. */
  readonly offset: Readonly<Record<string, number>>;
  /** WGSL `struct Name { … }` text. */
  readonly wgsl: string;
  /** The definition, for the GLSL forms. */
  readonly fields: readonly FieldDef[];
}

const TYPE_INFO: Record<FieldType, { align: number; size: number }> = {
  f32: { align: 4, size: 4 },
  u32: { align: 4, size: 4 },
  i32: { align: 4, size: 4 },
  vec2f: { align: 8, size: 8 },
  vec3f: { align: 16, size: 12 },
  vec4f: { align: 16, size: 16 },
  vec4u: { align: 16, size: 16 },
  vec4i: { align: 16, size: 16 },
  mat4x4f: { align: 16, size: 64 },
};

const roundUp = (align: number, n: number): number => Math.ceil(n / align) * align;

// WGSL keywords and reserved words (WGSL spec §15.1–15.2): a struct field
// named like one fails shader compilation, so reject it at definition time.
export const WGSL_RESERVED = new Set((
  'alias break case const const_assert continue continuing default diagnostic discard else enable false fn for if let loop '
  + 'override requires return struct switch true var while '
  + 'NULL Self abstract active alignas alignof as asm asm_fragment async attribute auto await become binding_array cast catch '
  + 'class co_await co_return co_yield coherent column_major common compile compile_fragment concept const_cast consteval '
  + 'constexpr constinit crate debugger decltype delete demote demote_to_helper do dynamic_cast enum explicit export extends '
  + 'extern external fallthrough filter final finally friend from fxgroup get goto groupshared highp impl implements import '
  + 'inline instanceof interface layout lowp macro macro_rules match mediump meta mod module move mut mutable namespace new '
  + 'nil noexcept noinline nointerpolation non_coherent noncoherent noperspective null nullptr of operator package packoffset '
  + 'partition pass patch pixelfragment precise precision premerge priv protected pub public readonly ref regardless register '
  + 'reinterpret_cast require resource restrict self set shared sizeof smooth snorm static static_assert static_cast std '
  + 'subroutine super target template this thread_local throw trait try type typedef typeid typename typeof union unless '
  + 'unorm unsafe unsized use using varying virtual volatile wgsl where with writeonly yield'
).split(' '));

export function defineStruct(name: string, fields: readonly FieldDef[]): StructLayout {
  let offset = 0;
  let align = 4;
  const offsets: Record<string, number> = {};
  const lines: string[] = [];
  for (const field of fields) {
    const [fieldName, type] = field;
    const count = field.length === 3 ? field[2] : 0;
    const info = TYPE_INFO[type];
    // Arrays of these element types have stride = roundUp(align, size).
    const size = count > 0 ? roundUp(info.align, info.size) * count : info.size;
    offset = roundUp(info.align, offset);
    if (fieldName in offsets) throw new Error(`struct ${name}: duplicate field ${fieldName}`);
    if (WGSL_RESERVED.has(fieldName)) throw new Error(`struct ${name}: field name ${fieldName} is reserved in WGSL`);
    offsets[fieldName] = offset;
    offset += size;
    align = Math.max(align, info.align);
    lines.push(`  ${fieldName}: ${count > 0 ? `array<${type}, ${count}>` : type},`);
  }
  const size = roundUp(align, offset);
  return {
    name,
    size,
    align,
    offset: offsets,
    wgsl: `struct ${name} {\n${lines.join('\n')}\n}\n`,
    fields,
  };
}

const GLSL_TYPES: Record<FieldType, string> = {
  f32: 'float', u32: 'uint', i32: 'int', vec2f: 'vec2', vec3f: 'vec3', vec4f: 'vec4', vec4u: 'uvec4', vec4i: 'ivec4', mat4x4f: 'mat4',
};

// GLSL ES 3.00 keywords and reserved words (§3.7) a WGSL field name may be: such a field is written with a
// trailing underscore in GLSL (glslName), the one place the two texts differ.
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
    if (TYPE_INFO[type].size % 16 !== 0) throw new Error(`struct ${layout.name}: field ${name} (${type}) has no common std140 and WGSL placement`);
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
  if (layout.size % 16 !== 0) throw new Error(`struct ${layout.name}: ${layout.size} bytes is not a whole number of texels`);
  const texels = layout.size / 16;
  const reads: string[] = [];
  for (let t = 0; t < texels; t++) reads.push(`  ${texel} t${t} = texelFetch(${sampler}, tableCoord(base + ${t}u), 0);`);
  const sets: string[] = [];
  for (const [name, type, count] of layout.fields) {
    if (count) throw new Error(`struct ${layout.name}: array field ${name} in a table record`);
    const o = layout.offset[name], t = o >> 4, c = 'xyzw'[(o >> 2) & 3];
    const n = glslName(name);
    if (type === 'vec4f') sets.push(`  r.${n} = ${f4(`t${t}`)};`);
    else if (type === 'vec4u') sets.push(`  r.${n} = ${u4(`t${t}`)};`);
    else if (type === 'u32') sets.push(`  r.${n} = ${u4(`t${t}.${c}`)};`);
    else throw new Error(`struct ${layout.name}: field ${name} (${type}) in a table record`);
  }
  return `${layout.name} ${fn}(uint index) {\n  uint base = index * ${texels}u;\n${reads.join('\n')}\n  ${layout.name} r;\n${sets.join('\n')}\n  return r;\n}\n`;
}

/** Float32 index of a field (offset / 4). Throws on unknown names at load time. */
export function f32Index(layout: StructLayout, field: string): number {
  const o = layout.offset[field];
  if (o === undefined) throw new Error(`struct ${layout.name} has no field ${field}`);
  return o >> 2;
}
