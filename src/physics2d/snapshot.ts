import { fail } from '../core/assert.ts';

const MAGIC = 0x5032445a; // ZD2P
const VERSION = 1;
const HEADER_BYTES = 16;
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
type StateArray = Float64Array | Uint32Array;

function hashBytes(bytes: Uint8Array, from: number, to: number, seed: number): number {
  let hash = seed;
  for (let i = from; i < to; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193);
  return hash >>> 0;
}

export class State2D {
  readonly byteLength: number;
  readonly #bytes: Uint8Array[];
  readonly #words: number[];
  readonly #offsets: number[];
  readonly #signature: number;

  constructor(config: Float64Array, arrays: readonly StateArray[]) {
    this.#bytes = arrays.map(a => new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
    this.#words = arrays.map(a => a.BYTES_PER_ELEMENT);
    let offset = HEADER_BYTES;
    this.#offsets = this.#bytes.map(a => {
      const start = offset;
      offset += a.byteLength;
      return start;
    });
    this.byteLength = offset;
    const configBytes = new Uint8Array(config.length * 8), view = new DataView(configBytes.buffer);
    for (let i = 0; i < config.length; i++) view.setFloat64(i * 8, config[i], true);
    this.#signature = hashBytes(configBytes, 0, configBytes.length, 0x811c9dc5);
  }

  hash(): number {
    let hash = this.#signature;
    for (let i = 0; i < this.#bytes.length; i++) {
      const source = this.#bytes[i], size = this.#words[i];
      if (LITTLE_ENDIAN) hash = hashBytes(source, 0, source.length, hash);
      else {
        for (let offset = 0; offset < source.length; offset += size) {
          for (let byte = size - 1; byte >= 0; byte--) hash = Math.imul(hash ^ source[offset + byte], 0x01000193);
        }
      }
    }
    return hash >>> 0;
  }

  snapshot(out: Uint8Array): Uint8Array {
    if (out.byteLength !== this.byteLength) fail('2D snapshot: incorrect destination size');
    let offset = HEADER_BYTES;
    for (let i = 0; i < this.#bytes.length; i++) {
      const source = this.#bytes[i], size = this.#words[i];
      if (LITTLE_ENDIAN) out.set(source, offset);
      else {
        for (let word = 0; word < source.length; word += size) {
          for (let byte = 0; byte < size; byte++) out[offset + word + byte] = source[word + size - 1 - byte];
        }
      }
      offset += source.length;
    }
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, VERSION, true);
    view.setUint32(8, this.#signature, true);
    view.setUint32(12, hashBytes(out, HEADER_BYTES, out.length, this.#signature), true);
    return out;
  }

  restore(source: Uint8Array, validate: (read: (block: number, index: number) => number) => boolean): void {
    if (source.byteLength !== this.byteLength) fail('2D snapshot: incompatible size');
    const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
    if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== VERSION || view.getUint32(8, true) !== this.#signature) {
      fail('2D snapshot: incompatible version or world settings');
    }
    if (hashBytes(source, HEADER_BYTES, source.length, this.#signature) !== view.getUint32(12, true)) {
      fail('2D snapshot: invalid payload');
    }
    for (let block = 0; block < this.#bytes.length; block++) {
      if (this.#words[block] !== 8) continue;
      const start = this.#offsets[block], end = start + this.#bytes[block].length;
      for (let offset = start; offset < end; offset += 8) {
        if (!Number.isFinite(view.getFloat64(offset, true))) fail('2D snapshot: non-finite state');
      }
    }
    if (!validate((block, index) => {
      const size = this.#words[block], offset = this.#offsets[block] + index * size;
      return size === 8 ? view.getFloat64(offset, true) : view.getUint32(offset, true);
    })) fail('2D snapshot: invalid state layout');
    let offset = HEADER_BYTES;
    for (let i = 0; i < this.#bytes.length; i++) {
      const target = this.#bytes[i], size = this.#words[i];
      if (LITTLE_ENDIAN) target.set(source.subarray(offset, offset + target.length));
      else {
        for (let word = 0; word < target.length; word += size) {
          for (let byte = 0; byte < size; byte++) target[word + size - 1 - byte] = source[offset + word + byte];
        }
      }
      offset += target.length;
    }
  }
}
