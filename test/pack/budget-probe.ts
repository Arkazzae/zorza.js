// Packs one generated file in a process of its own for test/pack/budget.test.ts and prints one JSON line: the outcome
// (packed, or the error's class and message), the time buildPack took, and how far the process's resident memory rose
// above where it stood before, sampled every 2 ms from a worker thread while buildPack holds the main one.
//
//   node test/pack/budget-probe.ts <file kind> <n> [<budget bytes> <budget steps>]
//
// The files are the hostile-input reviewer's (sparse accessors, instance counts and shared meshes without bytes behind
// them) and legitimate ones that need much for their size.
import { Worker } from 'node:worker_threads';
import { buildPack } from '../../src/pack/build.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';
import { writeGlb } from './meshopt-encode.ts';

/** POSITION: `n` vertices over implicit zeros, one sparse element; no NORMAL. 516 bytes whatever `n`. */
export function sparseNoView(n: number): Uint8Array {
  const g = new GltfBuilder();
  const idx = g.bufferView(new Uint8Array([0, 0, 0, 0]));
  const val = g.bufferView(new Uint8Array(new Float32Array([1, 2, 3]).buffer));
  g.json.accessors = [{ componentType: 5126, type: 'VEC3', count: n, sparse: { count: 1, indices: { bufferView: idx, componentType: 5125 }, values: { bufferView: val } } }];
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: 0 } }] });
  g.scene([g.node({ mesh })]);
  return g.glb();
}

/** One triangle, EXT_mesh_gpu_instancing whose only attribute is a custom one of `n` elements with no bytes behind it. */
export function instancesByCustom(n: number): Uint8Array {
  const g = new GltfBuilder();
  const pos = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3');
  const nor = g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3');
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: pos, NORMAL: nor } }] });
  g.json.accessors.push({ componentType: 5126, type: 'SCALAR', count: n });
  g.scene([g.node({ mesh, extensions: { EXT_mesh_gpu_instancing: { attributes: { _ID: g.json.accessors.length - 1 } } } })]);
  g.json.extensionsUsed = ['EXT_mesh_gpu_instancing'];
  return g.glb();
}

/** A fan of `verts` vertices with normals, placed by `n` plain nodes. */
export function nodeFanout(n: number, verts = 1000): Uint8Array {
  const g = new GltfBuilder();
  const p: number[] = [], nn: number[] = [], idx: number[] = [];
  for (let i = 0; i < verts; i++) { p.push(Math.cos(i), Math.sin(i), i * 0.001); nn.push(0, 0, 1); }
  for (let i = 1; i + 1 < verts; i++) idx.push(0, i, i + 1);
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(p, 'VEC3'), NORMAL: g.accessor(nn, 'VEC3') }, indices: g.accessor(idx, 'SCALAR', { componentType: 5125 }) }] });
  const roots: number[] = [];
  for (let k = 0; k < n; k++) roots.push(g.node({ mesh, translation: [k, 0, 0] }));
  g.scene(roots);
  return g.glb();
}

/** A quad textured with an `n` × `n` PNG of one flat colour (a small file that decodes to n² × 4 bytes). */
export function flatTexture(n: number): Uint8Array {
  const png = new Uint8Array(encodePng({ width: n, height: n, rgba: new Uint8Array(n * n * 4).fill(200) }, 'none', 9));
  const g = new GltfBuilder();
  const prim: any = { attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3'), TEXCOORD_0: g.accessor([0, 0, 1, 0, 0, 1], 'VEC2') } };
  prim.material = g.material({ pbrMetallicRoughness: { baseColorTexture: { index: g.texture(g.image(png, 'image/png')) } } });
  g.scene([g.node({ mesh: g.mesh({ primitives: [prim] }) })]);
  return g.glb();
}

/** `views` buffer views that share one KHR_meshopt_compression v1 stream of 2^20 4-byte elements (4 MiB each, from 4 KB). */
export function meshoptFile(views: number): Uint8Array {
  const n = 2 ** 20, blocks = n / 256, stream = new Uint8Array(1 + blocks + 24);
  stream[0] = 0xa1; stream.fill(0xaa, 1, 1 + blocks);
  const json: any = { asset: { version: '2.0' }, extensionsUsed: ['KHR_meshopt_compression'], extensionsRequired: ['KHR_meshopt_compression'],
    buffers: [{ byteLength: stream.length }, { byteLength: n * 4 }], bufferViews: [], accessors: [], meshes: [], nodes: [] };
  for (let v = 0; v < views; v++) {
    json.bufferViews.push({ buffer: 1, byteLength: n * 4, extensions: { KHR_meshopt_compression: { buffer: 0, byteLength: stream.length, byteStride: 4, count: n, mode: 'ATTRIBUTES' } } });
    json.accessors.push({ bufferView: v, componentType: 5126, type: 'VEC3', count: 3 });
    json.meshes.push({ primitives: [{ attributes: { POSITION: v } }] });
    json.nodes.push({ mesh: v });
  }
  json.scenes = [{ nodes: json.nodes.map((_: unknown, i: number) => i) }];
  return writeGlb(json, stream);
}
const FILES: Record<string, (n: number) => Uint8Array> = { sparseNoView, instancesByCustom, nodeFanout, flatTexture };

if (import.meta.main) {
  const [kind, nArg, bytesArg, stepsArg] = process.argv.slice(2);
  const make = FILES[kind];
  if (!make) throw new Error(`budget-probe: no file kind ${kind}`);
  const bytes = make(Number(nArg));
  const budget = bytesArg === undefined ? undefined : { bytes: Number(bytesArg), steps: Number(stepsArg) };
  const peak = new Float64Array(new SharedArrayBuffer(8));
  const sampler = new Worker(`const { workerData } = require('node:worker_threads'); const a = new Float64Array(workerData);
    const tick = () => { const r = process.memoryUsage.rss(); if (r > a[0]) a[0] = r; }; tick(); setInterval(tick, 2);`, { eval: true, workerData: peak.buffer });
  sampler.unref();
  await new Promise((r) => setTimeout(r, 50));
  const before = process.memoryUsage.rss();
  const options = { codecs: nodeCodecs, ...(kind === 'flatTexture' ? { compress: ['bc' as const] } : {}), ...(budget ? { budget } : {}) };
  const t0 = performance.now();
  let outcome: { result: string; name?: string; message?: string };
  try {
    const r = buildPack([{ file: 'x.glb', bytes }], options);
    outcome = { result: 'packed', message: `${r.bytes.length} bytes` };
  } catch (e) {
    outcome = { result: 'refused', name: (e as Error).name, message: (e as Error).message };
  }
  const ms = performance.now() - t0;
  await new Promise((r) => setTimeout(r, 20));
  console.log(JSON.stringify({ ...outcome, input: bytes.length, ms: Math.round(ms), growthMB: Math.round((peak[0] - before) / 2 ** 20) }));
  process.exit(0);
}
