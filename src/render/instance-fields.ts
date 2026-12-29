// Instance fields (plan 0.6.0, custom per-instance data; RFC 20 rung 1): named floats a scene gives every instance
// beyond the three `user` values, declared at createScene (SceneOptions.instanceFields), set at spawn
// (SpawnOptions.fields, StaticInstanceDesc.fields) and live (Scene.setField, the bulk Scene.fields view), and read by
// portable hooks (HookDesc.instance).
//
// Layout. The fields pack in declaration order as hook parameters do (each within one vec4f, 16 floats at most), into
// a block of V vec4f a slot. The blocks sit in a region behind the transform slots of the buffer the slots live in,
// the dynamic set's and the static world's alike: 2·N vec4f of slots, then N blocks, so a shader finds slot h's block
// at arrayLength(&transforms) / (2 + V) · 2 + h · V whatever N a buffer has grown to, and V comes from the frame
// uniform (shadowAtlas.z, which no other text reads) or, in the depth pass, the shadow view's (hook.z). A scene
// without fields has no region and writes neither word.
//
// With per-axis instance scale (SceneOptions.stretch) as well, the two share the region: instance-fields-stretched.ts.
//
// Hooks. A hook's pipelines live for the engine's life, so where a field is must be the hook's to say: a hook's
// `instance` declaration is the first fields of every scene's layout that registers it (refused otherwise, naming
// the hook), and both pack alike, so the offsets agree.

import { packNamedFloats } from './named-floats.ts';
import { fail } from '../core/assert.ts';
import { INSTANCE_FIELD_FLOATS, type HookParam, type HookParamType } from './hook-core.ts';
import { RESERVED_WORDS } from '../gpu/hooks/glsl-reserved.ts';
import type { BothFlows } from './instance-fields-stretched.ts';

/** One field of SceneOptions.instanceFields: its type, and its value for an instance that is given none (default 0). */
export interface InstanceFieldDesc {
  readonly type: HookParamType;
  readonly default?: number | readonly number[];
}

/** SceneOptions.instanceFields: the fields in order, each a type or a type with a default. */
export type InstanceFieldsDesc = Readonly<Record<string, HookParamType | InstanceFieldDesc>>;

/** A scene's packed fields. */
export interface InstanceFieldLayout {
  readonly fields: readonly HookParam[];
  /** vec4f a slot takes behind the transform slots (V): the fields' block, and with per-axis scale its ratios. */
  readonly vec4s: number;
  /** Floats of a slot's fields: the stride of the bulk view. */
  readonly floats: number;
  /** posOffset.w of every instance record: 0, or V in a scene with per-axis scale too. */
  readonly tag: number;
  /** Set in a scene with per-axis instance scale too. */
  readonly both?: BothFlows;
  /** A block holding every field's default. */
  readonly defaults: Float32Array;
  /** Shared writer loaded with the layout. No fields means no writer in the download. */
  write(out: Float32Array, block: number, given: unknown, where: string): void;
}

/** Both backends load the packer and the reserved words together when a scene declares fields. */
export function packInstanceFields(desc: unknown): InstanceFieldLayout | null {
  if (desc === undefined) return null;
  if (desc === null || typeof desc !== 'object' || Array.isArray(desc)) {
    fail("instanceFields: expected an object of field name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f' or { type, default? }");
  }
  const types: Record<string, unknown> = {}, given = new Map<string, unknown>();
  for (const [name, d] of Object.entries(desc)) {
    if (d !== null && typeof d === 'object' && !Array.isArray(d)) {
      types[name] = (d as InstanceFieldDesc).type;
      if ((d as InstanceFieldDesc).default !== undefined) given.set(name, (d as InstanceFieldDesc).default);
    } else types[name] = d;
  }
  const fields = packNamedFloats('instanceFields', 'field', types, INSTANCE_FIELD_FLOATS, RESERVED_WORDS);
  if (fields.length === 0) return null;
  const last = fields[fields.length - 1], vec4s = (last.offset + last.width + 3) >> 2;
  const defaults = new Float32Array(vec4s * 4);
  for (const f of fields) {
    const v = given.get(f.name);
    if (v !== undefined) writeFieldValue(defaults, 0, f, v, `instanceFields: ${f.name}'s default`);
  }
  return { fields, vec4s, floats: vec4s * 4, tag: 0, defaults, write: writeGivenFields };
}

/**
 * Writes `value` (a number for an f32, `width` numbers otherwise) into the block at `block`; refuses a misfit.
 * Allocation-free (a spawn that gives fields calls it).
 */
export function writeFieldValue(out: Float32Array, block: number, f: HookParam, value: unknown, where: string): void {
  if (typeof value === 'number' && f.width === 1) {
    if (!Number.isFinite(value)) fail(`${where}: ${f.name} has ${String(value)}, not a finite number`);
    out[block + f.offset] = value;
    return;
  }
  if (value === null || typeof value !== 'object' || (value as ArrayLike<number>).length !== f.width) {
    fail(`${where}: ${f.name} is a ${f.type}, which takes ${f.width === 1 ? 'a number' : `${f.width} numbers`}`);
  }
  for (let k = 0; k < f.width; k++) {
    const x = (value as ArrayLike<number>)[k];
    if (typeof x !== 'number' || !Number.isFinite(x)) fail(`${where}: ${f.name} has ${String(x)}, not a finite number`);
    out[block + f.offset + k] = x;
  }
}

/**
 * Writes an instance's given fields (SpawnOptions.fields, StaticInstanceDesc.fields) over its block; refuses an unknown
 * name. Allocation-free for valid fields: the names are walked in place, not copied into an array.
 */
function writeGivenFields(this: InstanceFieldLayout, out: Float32Array, block: number, given: unknown, where: string): void {
  if (given === undefined) return;
  if (given === null || typeof given !== 'object' || Array.isArray(given)) fail(`${where}: fields must be an object of values by field name`);
  const fields = this.fields, values = given as Readonly<Record<string, unknown>>;
  for (const name in values) {
    if (!Object.hasOwn(values, name)) continue;
    let f: HookParam | undefined;
    for (let k = 0; k < fields.length; k++) if (fields[k].name === name) { f = fields[k]; break; }
    if (f === undefined) fail(`${where}: '${name}' is not one of the scene's instance fields (${fields.map((x) => x.name).join(', ')})`);
    writeFieldValue(out, block, f, values[name], where);
  }
}
