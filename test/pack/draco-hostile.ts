// node test/pack/draco-hostile.ts <case> <size> [<bytes budget> | control] [<steps budget>]: builds one hostile Draco stream
// (draco-streams.ts) in a process of its own, decodes it, or packs it in a GLB, and prints, as JSON, how it ended,
// the processor time that took and the process's peak resident memory, for the tests (draco.test.ts) that hold the
// decoder below a ceiling of both. `control` builds the same input and skips the decode: the memory the decode adds
// is the difference between the two.
import { buildPack } from '../../src/pack/build.ts';
import { decodeDraco } from '../../src/pack/draco.ts';
import type { DracoLimits } from '../../src/pack/draco.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';
import { constantSymbols, i32, manyTables, separateTriangles } from './draco-streams.ts';
import { leb128 } from './draco-encode.ts';

const [name, sizeArg, budgetArg, stepsArg] = process.argv.slice(2);
const size = Number(sizeArg);
const control = budgetArg === 'control';
const limit = budgetArg === undefined || control ? Infinity : Number(budgetArg);
const stepLimit = stepsArg === undefined ? Infinity : Number(stepsArg);

/** A one-component uint8 generic attribute with id `id`, every value 0: its header, encoder and values. */
const header = (id: number): number[] => [4, 2, 1, 0, ...leb128(id)];
const values = (): number[] => [0, 1, 1, ...constantSymbols(0), ...i32(0), ...i32(0)];
/** 255 attribute decoders, decoder i per corner on seam buffer i, each with `attributes` (0 or 1) attributes. */
function decoders(attributes: number): number[] {
  const out = [255];
  for (let i = 0; i < 255; i++) out.push(i, 1, 0);
  for (let i = 0; i < 255; i++) out.push(attributes, ...(attributes ? [...header(i), 1] : []));
  for (let i = 0; i < 255 * attributes; i++) out.push(...values());
  return out;
}
const triangles = (attributes: number[], seams = 0) => ({ data: separateTriangles(size, seams, attributes), limits: { faces: size, points: 3 * size } });
const STREAMS: Record<string, () => { data: Uint8Array; limits: DracoLimits }> = {
  // One-symbol tables of precision 2^20, 8 bytes of input each.
  tables: () => ({ data: manyTables(size, 14), limits: { faces: 1, points: 3 } }),
  // `size` separate triangles in a valence stream of a few kilobytes (a one-symbol table codes any count of
  // symbols at no cost) with one real attribute on the positions' connectivity.
  faces: () => triangles([1, 255, 0, 0, 1, ...header(0), 1, ...values()]),
  // The same triangles with one attribute decoder that has no attributes.
  'empty decoder': () => triangles([1, 255, 0, 0, 0]),
  // 255 attribute decoders without attributes, each on a seam buffer of its own.
  'empty decoders': () => triangles(decoders(0), 255),
  // 255 attribute decoders with one attribute each, each on a seam buffer of its own.
  decoders: () => triangles(decoders(1), 255),
};

/** The empty decoders' stream in a GLB primitive whose accessors claim its counts, packed with the default budget. */
function emptyDecodersGlb(): Uint8Array {
  const g = new GltfBuilder();
  g.json.accessors = [
    { componentType: 5126, count: 3 * size, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 1] },
    { componentType: 5125, count: 3 * size, type: 'SCALAR' },
  ];
  const view = g.bufferView(separateTriangles(size, 255, decoders(0)));
  const prim = { attributes: { POSITION: 0 }, indices: 1, extensions: { KHR_draco_mesh_compression: { bufferView: view, attributes: { POSITION: 0 } } } };
  g.json.extensionsUsed = ['KHR_draco_mesh_compression'];
  g.json.extensionsRequired = ['KHR_draco_mesh_compression'];
  g.scene([g.node({ mesh: g.mesh({ name: 'm', primitives: [prim] }), name: 'm' })]);
  return g.glb();
}

let run: () => void;
let inputBytes: number;
let charged = 0, stepped = 0;
if (name === 'empty decoders glb') {
  const glb = emptyDecodersGlb();
  inputBytes = glb.length;
  run = () => {
    buildPack([{ file: 'd.glb', bytes: glb }], { codecs: nodeCodecs, ...(limit < Infinity ? { budget: { bytes: limit } } : {}) });
  };
} else {
  const { data, limits } = STREAMS[name]();
  inputBytes = data.length;
  run = () => {
    decodeDraco(data, limits, (m) => {
      throw new GlbError(m);
    }, {
      bytes(n, what) {
        charged += n;
        if (charged > limit) throw new GlbError(`over budget: ${what} (${n}), ${charged} in all`);
      },
      steps(n, what) {
        stepped += n;
        if (stepped > stepLimit) throw new GlbError(`over steps: ${what} (${n}), ${stepped} in all`);
      },
    });
  };
}
let outcome = 'skipped';
const cpu0 = process.cpuUsage();
if (!control) {
  try {
    run();
    outcome = 'decoded';
  } catch (e) {
    outcome = e instanceof GlbError ? e.message : `${(e as Error).name}: ${(e as Error).message}`;
  }
}
const cpu = process.cpuUsage(cpu0);
console.log(JSON.stringify({ outcome, ms: (cpu.user + cpu.system) / 1000, rss: process.resourceUsage().maxRSS * 1024, inputBytes, charged }));
