// What both backends' compute runtimes share: the pass handles with their live parameters, the elements a write
// replaces, and the check of a buffer drawn as a line set.

import { fail } from '../core/assert.ts';
import { checkDispatch, encodeElements, type ComputePlan, type PlannedBuffer, type PlannedPass } from './compute-plan.ts';
import type { ComputeLayout, ComputeLinesOptions, ComputePass, Compute } from './compute-types.ts';
import type { LinesDesc } from './lines.ts';
import type { LineSetOptions } from './line-pass.ts';
import { writeFieldValue } from './instance-fields.ts';

/** A pass's values as the runtime uploads them. */
export interface PassState {
  readonly pass: PlannedPass;
  /** blocks × 4 floats, at least 4. */
  readonly values: Float32Array;
  dispatch: number;
  /** The values or the dispatch changed since the last upload. */
  dirty: boolean;
}

export interface PassHandle extends PassState { readonly handle: ComputePass }

export function passStates(plan: ComputePlan, alive: (what: string) => void): Map<string, PassHandle> {
  return new Map([...plan.passes.values()].map((pass): [string, PassHandle] => {
    const values = pass.values.slice(), where = `compute pass ${pass.name}`, scratch = new Float32Array(4);
    const params = {} as Record<string, number | readonly number[]>;
    const state: PassHandle = {
      pass, values, dispatch: pass.dispatch, dirty: true,
      handle: {
        name: pass.name, params,
        get dispatch() { return state.dispatch; },
        set dispatch(n) {
          alive(where);
          checkDispatch(where, n, pass.maxDispatch);
          state.dispatch = n;
          state.dirty = true;
        },
      },
    };
    for (const p of pass.params) {
      Object.defineProperty(params, p.name, {
        enumerable: true,
        get: () => p.width === 1 ? values[p.offset] : Array.from(values.subarray(p.offset, p.offset + p.width)),
        set: (value: number | readonly number[]) => {
          alive(where);
          writeFieldValue(scratch, 0, { ...p, offset: 0 }, value, where);
          values.set(scratch.subarray(0, p.width), p.offset);
          state.dirty = true;
        },
      });
    }
    // An unknown name then throws on write instead of going nowhere.
    Object.preventExtensions(params);
    return [pass.name, state];
  }));
}

export function lookup<T>(map: ReadonlyMap<string, T>, name: string, what: string): T {
  return map.get(name) ?? fail(`compute: no ${what} is called '${name}' (${[...map.keys()].join(', ')})`);
}

/** Byte offsets the line records hold their vec4s at, and the record's size (lines.ts POINT_FLOATS, SEGMENT_FLOATS). */
const RECORDS = { points: { stride: 32, positions: [0], colors: [16] }, segments: { stride: 64, positions: [0, 16], colors: [32, 48] } };

export interface BufferLines {
  readonly kind: 'points' | 'segments';
  readonly count: number;
  readonly blend: boolean;
  readonly desc: LinesDesc;
  readonly options: LineSetOptions;
}

/** Checks a buffer drawn as a line set: its element is the line record. */
export function bufferLines(buffer: PlannedBuffer, options: ComputeLinesOptions = {}): BufferLines {
  const { kind = 'points', size, round, blend = false, count = buffer.layout.count, ...rest } = options;
  const where = `compute.lines(${buffer.name})`;
  if (kind !== 'points' && kind !== 'segments') fail(`${where}: kind must be 'points' or 'segments'`);
  if ((rest as LineSetOptions).pickable === true) fail(`${where}: the set is not pickable: picking reads positions on the CPU`);
  if (!Number.isInteger(count) || count < 0 || count > buffer.layout.count) fail(`${where}: count must be from 0 to ${buffer.layout.count}`);
  const record = RECORDS[kind], layout: ComputeLayout = buffer.layout;
  const at = (offset: number, types: readonly string[]): boolean => Object.values(layout.fields).some((f) => f.offset === offset && f.arrays.length === 0 && types.includes(f.type));
  if (layout.stride !== record.stride || !record.positions.every((o) => at(o, ['vec3f', 'vec4f'])) || !record.colors.every((o) => at(o, ['vec4f']))) {
    fail(`${where}: ${kind} are ${record.stride}-byte elements with a position (vec3f or vec4f) at ${record.positions.join(' and ')} and a vec4f colour at ${record.colors.join(' and ')}; this buffer's elements take ${layout.stride} bytes: ${Object.entries(layout.fields).map(([n, f]) => `${n}: ${f.type} at ${f.offset}`).join(', ')}`);
  }
  return {
    kind, count, blend,
    desc: { kind, positions: [], ...(size === undefined ? {} : { size }), ...(round === undefined ? {} : { round }) },
    options: { label: `compute ${buffer.name}`, ...rest },
  };
}

/** The bytes a write puts at `offset` of the buffer, checked. */
export function writtenElements(
  buffer: PlannedBuffer, data: Parameters<Compute['write']>[1], first: number,
): { readonly bytes: Uint8Array; readonly offset: number } {
  const where = `compute.write(${buffer.name})`, { stride, count } = buffer.layout;
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(encodeElements(where, buffer.layout, data));
  if (bytes.length % stride !== 0) fail(`${where}: ${bytes.length} bytes are not whole elements of ${stride}`);
  if (!Number.isInteger(first) || first < 0 || first + bytes.length / stride > count) {
    fail(`${where}: ${bytes.length / stride} elements from ${String(first)} do not fit the buffer's ${count}`);
  }
  return { bytes, offset: first * stride };
}

/** The parts of the handle that need no backend. */
export function computeFront(plan: ComputePlan, states: ReadonlyMap<string, PassHandle>): Pick<Compute, 'pass' | 'layout'> {
  return {
    pass: (name) => lookup(states, name, 'pass').handle,
    layout: (name) => lookup(plan.buffers, name, 'buffer').layout,
  };
}
