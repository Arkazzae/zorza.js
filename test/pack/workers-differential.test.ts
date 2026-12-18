// The pool against buildPack (real servePack behind same-thread links) for odd inputs and options: the same pack, or
// the same error class and message, on one and two ports, copying and moving the inputs. The test lists every
// difference before it fails.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPack, type PackInput, type PackResult } from '../../src/pack/build.ts';
import { createPackWorkers, type PackWorkersBuildOptions } from '../../src/pack/workers.ts';
import { packCheckFiles } from '../../bench/gen/pack-in-browser-check.ts';
import { textureGlb } from './texture-glb.ts';
import { drain, links } from './same-thread-links.ts';

const GLB = textureGlb();
const door = packCheckFiles().glbs['door.glb'];

type Outcome = string;
function show(v: PackResult | unknown): Outcome {
  if (v instanceof Error) return `${v.constructor.name}: ${v.message}`;
  if (typeof v !== 'object' || v === null) return `thrown ${String(v)}`;
  const r = v as PackResult;
  return `bytes ${Buffer.from(r.bytes).toString('base64').length}:${hash(r.bytes)} warnings ${JSON.stringify(r.warnings)}`;
}
function hash(b: Uint8Array): number { let h = 2166136261; for (const x of b) h = Math.imul(h ^ x, 16777619) >>> 0; return h; }

async function viaPool(n: number, inputs: () => unknown, options: () => unknown): Promise<Outcome> {
  const all = links(n);
  const packer = createPackWorkers(all.map((l) => l.port), { onWorkerError: () => {} });
  let out: Outcome = 'pending';
  try {
    const p = packer.build(inputs() as PackInput[], options() as PackWorkersBuildOptions);
    p.then((v) => { out = show(v); }, (e) => { out = show(e); });
    await drain(all);
    await new Promise((resolve) => setImmediate(resolve));
  } catch (e) {
    out = `threw synchronously ${show(e)}`;
  }
  packer.dispose();
  return out;
}
function viaBuildPack(inputs: () => unknown, options: () => unknown): Outcome {
  try { return show(buildPack(inputs() as PackInput[], options() as PackWorkersBuildOptions)); } catch (e) { return show(e); }
}

const boom = (): never => { throw new RangeError('the getter broke'); };
const getter = (base: Record<string, unknown>, key: string, get: () => unknown): Record<string, unknown> =>
  Object.defineProperty({ ...base }, key, { get, enumerable: true });
const G = (): Uint8Array => GLB.slice(), D = (): Uint8Array => door.slice();

const CASES: [string, () => unknown, () => unknown][] = [
  ['plain', () => [{ file: 'm.glb', bytes: G() }], () => ({ compress: ['bc'] })],
  ['budget inherited, too small', () => [{ file: 'm.glb', bytes: G() }], () => ({ compress: ['bc'], budget: Object.create({ bytes: 1000 }) })],
  ['budget as a class getter, too small', () => [{ file: 'm.glb', bytes: G() }], () => ({ compress: ['bc'], budget: new (class { get bytes() { return 1000; } })() })],
  ['budget own, too small', () => [{ file: 'm.glb', bytes: G() }], () => ({ compress: ['bc'], budget: { bytes: 1000 } })],
  ['compress a Proxy', () => [{ file: 'm.glb', bytes: G() }], () => ({ compress: new Proxy(['bc'], {}) })],
  ['astcBlock a Proxy', () => [{ file: 'm.glb', bytes: G() }], () => ({ compress: ['astc'], astcBlock: new Proxy([6, 6], {}) })],
  ['getter on file throws', () => [getter({ bytes: G() }, 'file', boom)], () => ({})],
  ['getter on nodes throws', () => [getter({ file: 'door.glb', bytes: D() }, 'nodes', boom)], () => ({})],
  ['getter on impostor throws', () => [getter({ file: 'm.glb', bytes: G() }, 'impostor', boom)], () => ({})],
  ['getter on attributes throws', () => [getter({ file: 'm.glb', bytes: G() }, 'attributes', boom)], () => ({})],
  ['input 0 bad bytes, input 1 getter on file throws', () => [{ file: 'a.glb', bytes: 7 }, getter({ bytes: G() }, 'file', boom)], () => ({})],
  ['nodes sparse', () => [{ file: 'door.glb', bytes: D(), nodes: [, 'DoorHinge'] }], () => ({})], // eslint-disable-line no-sparse-arrays
  ['nodes with a symbol', () => [{ file: 'door.glb', bytes: D(), nodes: [Symbol('x')] }], () => ({})],
  ['file a symbol', () => [{ file: Symbol('m'), bytes: G() }], () => ({})],
  ['impostor null', () => [{ file: 'm.glb', bytes: G(), impostor: null }], () => ({})],
  ['input a Proxy', () => [new Proxy({ file: 'm.glb', bytes: G() }, {})], () => ({ compress: ['bc'] })],
  ['inputs a Proxy array', () => new Proxy([{ file: 'm.glb', bytes: G() }], {}), () => ({ compress: ['bc'] })],
  ['bytes a view with an offset into a shared buffer', () => {
    const buf = new Uint8Array(GLB.length * 2 + 16);
    buf.set(GLB, 8);
    buf.set(GLB, 8 + GLB.length);
    return [{ file: 'a.glb', bytes: buf.subarray(8, 8 + GLB.length) }, { file: 'b.glb', bytes: buf.subarray(8 + GLB.length, 8 + 2 * GLB.length) }];
  }, () => ({ compress: ['bc'] })],
  ['bytes on a SharedArrayBuffer', () => { const s = new Uint8Array(new SharedArrayBuffer(GLB.length)); s.set(GLB); return [{ file: 'm.glb', bytes: s }]; }, () => ({ compress: ['bc'] })],
  ['bytes on a resizable buffer, length-tracking', () => { const r = new Uint8Array(new (ArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => ArrayBuffer)(GLB.length, { maxByteLength: GLB.length * 2 })); r.set(GLB); return [{ file: 'm.glb', bytes: r }]; }, () => ({ compress: ['bc'] })],
  ['bytes detached', () => { const d = GLB.slice(); structuredClone(undefined, { transfer: [d.buffer] }); return [{ file: 'm.glb', bytes: d }]; }, () => ({})],
  ['zero-length bytes', () => [{ file: 'm.glb', bytes: new Uint8Array(0) }], () => ({})],
  ['getter on a node name throws', () => [{ file: 'door.glb', bytes: D(), nodes: Object.defineProperty(['DoorHinge'], 0, { get: boom }) }], () => ({})],
  ['getter on nodes length throws', () => [{ file: 'door.glb', bytes: D(), nodes: new Proxy(['DoorHinge'], { get: (t, k) => (k === 'length' ? boom() : Reflect.get(t, k)) }) }], () => ({})],
  ['getter on impostor grid throws', () => [{ file: 'm.glb', bytes: G(), impostor: getter({ tile: 32 }, 'grid', boom) }], () => ({})],
  ['getter on file throws after a malformed input', () => [{ file: 'a.glb', bytes: new Uint8Array(12) }, getter({ bytes: G() }, 'file', boom)], () => ({})],
  ['a string thrown by a getter', () => [getter({ file: 'm.glb', bytes: G() }, 'attributes', () => { throw 'no attributes'; })], () => ({})],
  ['budget steps inherited', () => [{ file: 'm.glb', bytes: G() }], () => ({ compress: ['bc'], budget: Object.create({ steps: 10 }) })],
  ['options inherited', () => [{ file: 'm.glb', bytes: G() }], () => Object.create({ compress: ['etc2'] })],
  ['options getter throws', () => [{ file: 'm.glb', bytes: G() }], () => getter({}, 'order', boom)],
];

/**
 * Where the pool cannot do as buildPack does, and what it does instead: each field is read once while build() is
 * called, so a getter that throws rejects build() with what it threw, where buildPack meets it only as it builds that
 * input (and wraps it as a malformed glTF); a value a message cannot carry (a symbol) is refused before any worker sees
 * it; and bytes on a SharedArrayBuffer cannot be moved. A getter that answers differently each time it is read is read
 * once by the pool, and as often as buildPack reads it by buildPack: not compared.
 */
const THROWN = /^RangeError: the getter broke$/;
const KNOWN: Record<string, RegExp> = {
  'getter on nodes throws': THROWN,
  'getter on impostor throws': THROWN,
  'getter on attributes throws': THROWN,
  'input 0 bad bytes, input 1 getter on file throws': THROWN,
  'getter on a node name throws': THROWN,
  'getter on nodes length throws': THROWN,
  'getter on impostor grid throws': THROWN,
  'getter on file throws after a malformed input': THROWN,
  'a string thrown by a getter': /^thrown no attributes$/,
  'nodes with a symbol': /^PackError: PackWorkers\.build: its inputs or options cannot be sent to a worker: /,
  'file a symbol': /^PackError: PackWorkers\.build: its inputs or options cannot be sent to a worker: /,
  'bytes on a SharedArrayBuffer [transferInputs]': /^PackError: PackWorkers\.build: input 0 has bytes that cannot be moved$/,
};

test('the pool and buildPack agree on odd inputs and options, copying and moving the inputs, on 1 and 2 ports', async (t) => {
  const differ: string[] = [];
  for (const [name, inputs, options] of CASES) {
    const reference = viaBuildPack(inputs, options);
    for (const n of [1, 2]) {
      for (const transferInputs of [false, true]) {
        // Every case makes fresh bytes, so that transferInputs does not detach the next case's.
        // The options with transferInputs added, their own fields and those they inherit kept as they are.
        const got = await viaPool(n, inputs, () => Object.defineProperty(Object.create(options() as object), 'transferInputs', { value: transferInputs, enumerable: true }));
        const known = KNOWN[name] ?? KNOWN[`${name} [transferInputs]`];
        if (known !== undefined && (KNOWN[name] !== undefined || transferInputs)) {
          if (!known.test(got)) differ.push(`${name} [${n} port(s), transferInputs ${transferInputs}]: not the known difference: ${got}`);
          continue;
        }
        if (got !== reference) differ.push(`${name} [${n} port(s), transferInputs ${transferInputs}]\n    buildPack: ${reference}\n    pool:      ${got}`);
      }
    }
  }
  t.diagnostic(`${differ.length} differences`);
  for (const d of differ) t.diagnostic(d);
  assert.deepEqual(differ, []);
});
