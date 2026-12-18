import { fail } from '../core/assert.ts';
import type { HookParam } from '../render/hook-core.ts';

/** A number for an f32, a fresh array on each vector read. */
export type Params = Record<string, number | readonly number[]>;

export interface ParamsStore<O> {
  input: Float64Array;
  base(owner: O): number;
  values(owner: O): Float32Array;
  write(owner: O, param: HookParam): void;
  where(owner: O): string;
}

const LIMIT = 2 ** 128 - 2 ** 103;
const owner = Symbol('owner');

/** Share accessors across owners with one layout. Only unknown names reach the proxy. */
export function makeParamsClass<O>(params: readonly HookParam[], store: ParamsStore<O>): new (o: O) => Params {
  class P {
    readonly [owner]: O;
    constructor(o: O) { this[owner] = o; Object.freeze(this); }
  }
  for (const p of params) {
    const { name, width, offset } = p;
    function invalid(o: O): never {
      fail(`${store.where(o)}.params.${name} expects ${p.type} (${width} finite float32 values)`);
    }
    Object.defineProperty(P.prototype, name, {
      enumerable: true,
      get(this: P) {
        const o = this[owner], at = store.base(o) + offset, data = store.values(o);
        return width === 1 ? data[at] : Array.from(data.subarray(at, at + width));
      },
      set(this: P, v: number | readonly number[]) {
        const o = this[owner], n = store.input;
        if (width === 1) {
          if (typeof v !== 'number' || !(v > -LIMIT && v < LIMIT)) invalid(o);
          n[0] = v;
        } else {
          if (!Array.isArray(v) || v.length !== width) invalid(o);
          for (let k = 0; k < width; k++) {
            const x = v[k];
            if (typeof x !== 'number' || !(x > -LIMIT && x < LIMIT)) invalid(o);
            n[k] = x;
          }
        }
        for (let k = width; k < 4; k++) n[k] = Number.NaN;
        store.write(o, p);
      },
    });
  }
  function unknown(key: string | symbol): never {
    throw new TypeError(`Unknown parameter ${String(key)}. Declared parameters: ${params.map(p => p.name).join(', ') || 'none'}`);
  }
  Object.setPrototypeOf(P.prototype, new Proxy({}, {
    get(target, key, receiver) {
      if (typeof key === 'symbol' || key in target) return Reflect.get(target, key, receiver);
      return unknown(key);
    },
    set(_target, key) { return unknown(key); },
  }));
  return P as unknown as new (o: O) => Params;
}
