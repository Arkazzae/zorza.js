// One definition of a GPU-shared struct produces both the byte offsets used by
// TypeScript writers and the WGSL struct text, so the two can never drift.
// Offsets follow the WGSL host-shareable layout rules (uniform and storage).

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
  };
}

/** Float32 index of a field (offset / 4). Throws on unknown names at load time. */
export function f32Index(layout: StructLayout, field: string): number {
  const o = layout.offset[field];
  if (o === undefined) throw new Error(`struct ${layout.name} has no field ${field}`);
  return o >> 2;
}
