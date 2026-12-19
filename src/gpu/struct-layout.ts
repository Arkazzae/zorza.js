// One definition of a GPU-shared struct produces both the byte offsets used by
// TypeScript writers and the WGSL struct text, so the two can never drift.
// Offsets follow the WGSL host-shareable layout rules (uniform and storage).
// The WebGL 2 renderer's GLSL is generated from the same definition by
// gl/struct-glsl.ts, which loads with the WebGL 2 hook code.
// Field names are the engine's own constants, never a game's: a test
// (test/render/struct-names.test.ts) holds every struct the engine defines
// to names WGSL does not reserve, so no start carries its word list. A name
// GLSL reserves gets an underscore in the GLSL forms (gl/struct-glsl.ts glslName).
import { EngineError } from '../core/assert.ts';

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

/** Alignment and size in bytes of each field type. */
export const TYPE_INFO: Readonly<Record<FieldType, { align: number; size: number }>> = {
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
    if (fieldName in offsets) throw new EngineError(`struct ${name}: duplicate field ${fieldName}`);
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

/** Float32 index of a field (offset / 4). Throws on unknown names at load time. */
export function f32Index(layout: StructLayout, field: string): number {
  const o = layout.offset[field];
  if (o === undefined) throw new EngineError(`struct ${layout.name} has no field ${field}`);
  return o >> 2;
}
