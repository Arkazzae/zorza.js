// The checks buildPack (build.ts preparePack) and PackWorkers.build (workers.ts) make of a build's arguments before they
// read anything else, so the two refuse the same arguments with the same PackError where a property read would throw a
// TypeError: inputs that are no array of PackInput, a hole in one of its arrays (a missing entry, as null is), bytes
// that are no Uint8Array. A module of its own and light: the pack workers' client imports it.

import { PackError } from '../asset/pack-format.ts';

/** Whether `value` is an object a field may be read from. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Refuses inputs that are not an array of PackInput: each entry an object (a hole counts as missing) whose `bytes` is a
 * Uint8Array, whose `textureVariants` and `volumes`, when given, are arrays of objects whose `bytes` are Uint8Arrays.
 * What the entries say beyond that, the build reads and refuses as it goes.
 */
export function checkInputs(inputs: unknown): void {
  if (!Array.isArray(inputs)) throw new PackError('a build takes an array of PackInput');
  for (let i = 0; i < inputs.length; i++) {
    const input: unknown = inputs[i];
    if (!isObject(input)) throw new PackError(`input ${i} is not a PackInput`);
    if (!(input.bytes instanceof Uint8Array)) throw new PackError(`input ${i} has bytes that are not a Uint8Array`);
    for (const key of ['textureVariants', 'volumes'] as const) {
      const list: unknown = input[key];
      if (list === undefined) continue;
      if (!Array.isArray(list)) throw new PackError(`input ${i} has ${key} that are not an array`);
      for (let j = 0; j < list.length; j++) {
        const entry: unknown = list[j], object = isObject(entry);
        if (object && entry.bytes instanceof Uint8Array) continue;
        // Each message whole, as the production build codes it (tools/error-codes.ts).
        if (key === 'textureVariants') {
          if (!object) throw new PackError(`input ${i} has a texture variant ${j} that is not an object`);
          throw new PackError(`input ${i} has a texture variant ${j} whose bytes are not a Uint8Array`);
        }
        if (!object) throw new PackError(`input ${i} has a volume ${j} that is not an object`);
        throw new PackError(`input ${i} has a volume ${j} whose bytes are not a Uint8Array`);
      }
    }
  }
}
