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

import { packNamedFloats, writeFieldValue } from './named-floats.ts';
import { fail } from '../core/assert.ts';
import { INSTANCE_FIELD_FLOATS, type HookParam, type HookParamType } from './hook-core.ts';
import { RESERVED_WORDS } from '../gpu/hooks/glsl-reserved.ts';
import type { DynamicFields, DynamicSet } from './dynamic-draws.ts';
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
  /** Slot operations travel with the layout so scenes without fields skip their code too. */
  readonly create: typeof createDynamicFields;
  readonly grow: typeof growFields;
  readonly init: typeof initFieldBlock;
  readonly prepare: typeof prepareFields;
  readonly update: typeof updateField;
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
  return {
    fields, vec4s, floats: vec4s * 4, tag: 0, defaults, write: writeGivenFields,
    create: createDynamicFields, grow: growFields, init: initFieldBlock, prepare: prepareFields, update: updateField,
  };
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

/** The field state of a set of `n` slots whose transforms are the first n × 32 B of `buffer`, every block at the defaults. */
function createDynamicFields(this: InstanceFieldLayout, transforms: Float32Array, n: number): DynamicFields {
  const layout = this;
  const values = layout.both ? new Float32Array(n * layout.floats) : new Float32Array(transforms.buffer, transforms.byteLength, n * layout.floats);
  for (let h = 0; h < n; h++) values.set(layout.defaults, h * layout.floats);
  return { values, layout, incoming: new Float32Array(layout.floats), dirty: new Uint8Array(n), dirtyList: new Int32Array(n), dirtyCount: 0, rangeFirst: 0, rangeEnd: 0 };
}

/** Reallocates the transforms and field blocks of a set with fields as one ArrayBuffer of the new capacity. */
function growFields(set: DynamicSet, fl: DynamicFields, old: number, capacity: number, transformFloats: number): void {
  const floats = fl.layout.floats;
  const all = new Float32Array(capacity * (transformFloats + floats));
  const transforms = all.subarray(0, capacity * transformFloats);
  transforms.set(set.transforms);
  set.transforms = transforms;
  const values = all.subarray(transforms.length);
  values.set(fl.values);
  for (let h = old; h < capacity; h++) values.set(fl.layout.defaults, h * floats);
  fl.values = values;
  // Growth uploads the entire region. The old queue has no outstanding writes to carry over.
  fl.dirty = new Uint8Array(capacity);
  fl.dirtyList = new Int32Array(capacity);
  fl.dirtyCount = 0; fl.rangeFirst = 0; fl.rangeEnd = 0;
}

/** Queues slot h's field block for upload (allocation-free). */
function markFieldsDirty(fl: DynamicFields, h: number): void {
  if (fl.dirty[h] !== 0) return;
  fl.dirty[h] = 1;
  fl.dirtyList[fl.dirtyCount++] = h;
}

/** Write one field from the scene's reusable four-number input. */
function updateField(fl: DynamicFields, h: number, name: string, a: Float64Array): void {
  const fields = fl.layout.fields;
  let f = -1;
  for (let k = 0; k < fields.length; k++) if (fields[k].name === name) { f = k; break; }
  if (f < 0) fail(`setField: '${String(name)}' is not one of the scene's instance fields`);
  const field = fields[f], width = field.width;
  for (let k = 0; k < width; k++) if (!Number.isFinite(a[k])) fail(`setField: ${name} is a ${field.type}: ${width} finite numbers`);
  const values = fl.values, at = h * fl.layout.floats + field.offset;
  let changed = false;
  for (let k = 0; k < width; k++) {
    const v = Math.fround(a[k]);
    if (values[at + k] !== v) { values[at + k] = v; changed = true; }
  }
  if (changed) markFieldsDirty(fl, h);
}

/** Validate the supplied values before a spawn changes any state. */
function prepareFields(fl: DynamicFields, given: unknown): Float32Array {
  fl.incoming.set(fl.layout.defaults);
  fl.layout.write(fl.incoming, 0, given, 'spawn');
  return fl.incoming;
}

/** A reused slot takes a fresh block, including defaults for every omitted field. */
function initFieldBlock(fl: DynamicFields, slot: number, given: unknown, packed?: Float32Array): void {
  const at = slot * fl.layout.floats;
  fl.values.set(packed ?? fl.layout.defaults, at);
  if (!packed) fl.layout.write(fl.values, at, given, 'spawn');
  markFieldsDirty(fl, slot);
}
