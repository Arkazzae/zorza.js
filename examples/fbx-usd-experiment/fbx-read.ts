// The FBX node tree, binary or ASCII. The binary layout follows the public description "FBX binary file format
// specification" (Blender developers, 2013), with the 64-bit record header of versions 7500 and later: a 27-byte
// header, then records of end offset, property count, property list length, name, properties and nested records.
// ASCII files hold the same tree as `Name: values { ... }`.

import { fail } from '../../src/core/assert.ts';
import type { Limits } from '../../src/exchange/common.ts';

export type FbxValue = number | string | boolean | Uint8Array | ArrayLike<number>;

export interface FbxNode {
  readonly name: string;
  readonly props: FbxValue[];
  readonly children: FbxNode[];
}

export interface FbxFile {
  readonly version: number;
  readonly ascii: boolean;
  readonly root: FbxNode;
}

const MAGIC = 'Kaydara FBX Binary  \0\x1a';
const MAX_DEPTH = 64;
const MAX_NODES = 1_000_000;

const bad = (what: string): never => fail(`importFbx: ${what}`);

function checkVersion(version: number): void {
  if (!(version >= 7400 && version <= 7700)) bad(`version ${version} is not supported; 7400 to 7700 are`);
}

export async function readFbx(input: Uint8Array, limits: Limits): Promise<FbxFile> {
  const binary = input.length >= 27 && String.fromCharCode(...input.subarray(0, MAGIC.length)) === MAGIC;
  return binary ? readBinary(input, limits) : readAscii(new TextDecoder().decode(input), limits);
}

/** A zlib stream of exactly `length` bytes; stops as soon as it gives more. */
async function inflate(stored: Uint8Array, length: number): Promise<Uint8Array> {
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  // Errors surface on the reading side.
  writer.write(stored as Uint8Array<ArrayBuffer>).then(() => writer.close()).catch(() => {});
  const out = new Uint8Array(length);
  const reader = stream.readable.getReader();
  let at = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > length) {
        await reader.cancel();
        bad(`a compressed array holds more than its ${length} bytes`);
      }
      out.set(value, at);
      at += value.length;
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('importFbx')) throw error;
    bad('a compressed array is corrupt');
  }
  if (at !== length) bad(`a compressed array holds ${at} bytes, not ${length}`);
  return out;
}

async function readBinary(input: Uint8Array, limits: Limits): Promise<FbxFile> {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  if (input[22] !== 0) bad('big-endian binary files are not supported');
  const version = view.getUint32(23, true);
  checkVersion(version);
  const wide = version >= 7500;
  const header = wide ? 25 : 13;
  let at = 27, nodes = 0, budget = limits.bytes;
  const need = (n: number, end: number): void => {
    if (at + n > end) bad(`the file is truncated at byte ${at}`);
  };
  const size = (): number => {
    const v = wide ? Number(view.getBigUint64(at, true)) : view.getUint32(at, true);
    at += wide ? 8 : 4;
    return v;
  };
  const text = new TextDecoder();

  const property = async (end: number): Promise<FbxValue> => {
    need(1, end);
    const type = String.fromCharCode(input[at++]);
    const fixed = { Y: 2, C: 1, I: 4, F: 4, D: 8, L: 8 }[type];
    if (fixed !== undefined) {
      need(fixed, end);
      const o = at;
      at += fixed;
      if (type === 'Y') return view.getInt16(o, true);
      if (type === 'C') return (input[o] & 1) === 1;
      if (type === 'I') return view.getInt32(o, true);
      if (type === 'F') return view.getFloat32(o, true);
      if (type === 'D') return view.getFloat64(o, true);
      const v = view.getBigInt64(o, true);
      // Object ids may pass 2^53; they are only compared, so text keeps them.
      return v <= Number.MAX_SAFE_INTEGER && v >= Number.MIN_SAFE_INTEGER ? Number(v) : String(v);
    }
    if (type === 'S' || type === 'R') {
      need(4, end);
      const length = view.getUint32(at, true);
      at += 4;
      need(length, end);
      const bytes = input.subarray(at, at + length);
      at += length;
      return type === 'S' ? text.decode(bytes) : bytes;
    }
    const element = { f: 4, d: 8, l: 8, i: 4, b: 1 }[type];
    if (element === undefined) return bad(`unknown property type ${type.charCodeAt(0)} at byte ${at - 1}`);
    need(12, end);
    const count = view.getUint32(at, true), encoding = view.getUint32(at + 4, true), stored = view.getUint32(at + 8, true);
    at += 12;
    need(stored, end);
    const length = count * element;
    budget -= length;
    if (budget < 0) bad(`the arrays are more than limits.bytes (${limits.bytes})`);
    const raw = input.subarray(at, at + stored);
    at += stored;
    if (encoding > 1) bad(`unknown array encoding ${encoding}`);
    if (encoding === 0 && stored !== length) bad(`an array of ${count} elements has ${stored} bytes`);
    // A copy, so that the typed array starts on its own alignment.
    const data = encoding === 1 ? await inflate(raw, length) : raw.slice();
    if (type === 'f') return new Float32Array(data.buffer, 0, count);
    if (type === 'd') return new Float64Array(data.buffer, 0, count);
    if (type === 'i') return new Int32Array(data.buffer, 0, count);
    if (type === 'b') return data;
    return Array.from(new BigInt64Array(data.buffer, 0, count), Number);
  };

  /** The record at `at`, or null for the all-zero record that ends a list. */
  const record = async (limit: number, depth: number): Promise<FbxNode | null> => {
    if (depth > MAX_DEPTH) bad(`records nest deeper than ${MAX_DEPTH}`);
    need(header, limit);
    const end = size(), count = size(), listLength = size();
    const nameLength = input[at++];
    if (end === 0) return null;
    if (++nodes > MAX_NODES) bad(`more than ${MAX_NODES} records`);
    if (!(end >= at + nameLength + listLength && end <= limit)) bad(`a record at byte ${at - header} ends at ${end}, outside its parent`);
    const name = text.decode(input.subarray(at, at + nameLength));
    at += nameLength;
    const listEnd = at + listLength;
    if (count > listLength) bad(`record ${name} claims ${count} properties in ${listLength} bytes`);
    const props: FbxValue[] = [];
    for (let i = 0; i < count; i++) props.push(await property(listEnd));
    if (at !== listEnd) bad(`the properties of record ${name} do not fill their length`);
    const children: FbxNode[] = [];
    while (at < end) {
      const child = await record(end, depth + 1);
      if (!child) break;
      children.push(child);
    }
    if (at !== end) bad(`record ${name} does not end at its offset`);
    return { name, props, children };
  };

  const children: FbxNode[] = [];
  for (;;) {
    const node = await record(input.length, 0);
    // The footer after the last record is not needed.
    if (!node) break;
    children.push(node);
  }
  return { version, ascii: false, root: { name: '', props: [], children } };
}

const TOKEN = /[ \t\r\n]+|;[^\n]*|"([^"]*)"|([{},:])|\*(\d+)|([^ \t\r\n;"{},:*]+)/y;
const ENTITIES: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', cr: '\r', lf: '\n' };

function readAscii(text: string, limits: Limits): FbxFile {
  if (!/^\uFEFF?;\s*FBX \d/.test(text)) bad('this is not an FBX file: no binary magic and no `; FBX` first line');
  TOKEN.lastIndex = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let kind = '', value = '';
  const next = (): void => {
    for (;;) {
      const from = TOKEN.lastIndex;
      if (from >= text.length) { kind = 'end'; return; }
      const m = TOKEN.exec(text) ?? bad(`unreadable text at character ${from}`);
      if (m[1] !== undefined) { kind = 'string'; value = m[1]; } else if (m[2] !== undefined) { kind = m[2]; value = m[2]; } else if (m[3] !== undefined) { kind = 'count'; value = m[3]; } else if (m[4] !== undefined) { kind = 'word'; value = m[4]; } else continue;
      return;
    }
  };
  let nodes = 0, values = 0;
  /** Parsed values take many times their text, so their number is capped too. */
  const most = Math.floor(limits.bytes / 8);
  const scalar = (): FbxValue => {
    if (kind === 'string') return value.replace(/&(\w+);/g, (all, name: string) => ENTITIES[name] ?? all);
    const n = Number(value);
    // Letters are flags (T, Y, W); integers past 2^53 are ids and stay text.
    return Number.isNaN(n) || (Number.isInteger(n) && !Number.isSafeInteger(n) && /^-?\d+$/.test(value)) ? value : n;
  };

  /** The records up to the closing brace, or to the end at depth 0. */
  const list = (depth: number): FbxNode[] => {
    if (depth > MAX_DEPTH) bad(`records nest deeper than ${MAX_DEPTH}`);
    const out: FbxNode[] = [];
    for (;;) {
      if (kind === 'end') {
        if (depth > 0) bad('the file is truncated inside a record');
        return out;
      }
      if (kind === '}') {
        if (depth === 0) bad('a closing brace without a record');
        next();
        return out;
      }
      if (kind !== 'word') bad(`expected a record name, found '${value.slice(0, 40)}'`);
      const name = value;
      next();
      if (kind as string !== ':') bad(`expected ':' after ${name.slice(0, 40)}`);
      next();
      if (++nodes > MAX_NODES) bad(`more than ${MAX_NODES} records`);
      const props: FbxValue[] = [];
      let count = -1;
      while (kind as string === 'string' || kind as string === 'count' || kind as string === 'word' || kind as string === ',') {
        if (kind as string === 'count') count = Number(value);
        else if (kind as string !== ',') {
          // A word followed by ':' is the next record's name, not a value of this one.
          if (kind as string === 'word' && text[TOKEN.lastIndex] === ':') break;
          if (++values > most) bad(`more than ${most} values (limits.bytes / 8)`);
          props.push(scalar());
        }
        next();
      }
      let children: FbxNode[] = [];
      if (kind as string === '{') {
        next();
        children = list(depth + 1);
      }
      if (count >= 0) {
        // `*count { a: values }` is one array property.
        const values = children.find((c) => c.name === 'a')?.props ?? [];
        if (values.length !== count) bad(`array ${name} says ${count} values and has ${values.length}`);
        if (count * 8 > limits.bytes) bad(`array ${name} is more than limits.bytes (${limits.bytes})`);
        out.push({ name, props: [values as number[]], children: [] });
      } else {
        out.push({ name, props, children });
      }
    }
  };
  next();
  const root: FbxNode = { name: '', props: [], children: list(0) };
  const header = root.children.find((c) => c.name === 'FBXHeaderExtension');
  const version = Number(header?.children.find((c) => c.name === 'FBXVersion')?.props[0] ?? NaN);
  checkVersion(version);
  return { version, ascii: true, root };
}
