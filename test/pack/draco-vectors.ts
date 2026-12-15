// Reference streams for src/pack/draco.ts, made once as a black box. The public
// draco3d package from npm, version 1.5.9 (bitstream 2.2), was installed outside
// this repository and only its exported API, as its published type declarations
// (@types/draco3d 1.4.10) describe it, was called: MeshBuilder and
// MetadataBuilder to build the mesh, ExpertEncoder (SetSpeedOptions,
// SetEncodingMethod, SetAttributeQuantization, EncodeToDracoBuffer) to encode
// it, and Decoder (DecodeBufferToMesh, GetTrianglesUInt32Array,
// GetAttributeByUniqueId, GetAttributeDataArrayForAllPoints) to decode it; none
// of its files was opened. The input is our own geometry (draco-meshes.ts:
// meshes of src/asset/primitives.ts and irregular ones). `reference` is the
// SHA-256 of what the package's decoder returned for the stream; the vectors of
// at most 64 points and 200 attribute values also carry that output in full. `features` lists what each
// stream uses, as our decoder reads it from the header fields; the census over
// these 38 streams reaches every feature the decoder implements except the ones
// draco.ts lists as read from the specification only.
//
// Two vectors were changed by hand after encoding (handbuilt.ts, named in each
// vector's `handmade`): for details no encoder setting writes, the reference
// decoder's output for the changed stream is the reference.
//
// The scripts, run with Node 26 as
// `node make-vectors.ts <repository> <directory with draco3d installed> <out.ts>`:
//
// encode-lib.ts:
//   // Shared helpers for the black-box Draco scripts: build a mesh, encode it with the
//   // npm package's exported encoder, decode it with its exported decoder. Only the API
//   // declared in @types/draco3d is used.
//   import { createRequire } from 'node:module';
//
//   export interface AttrSpec {
//     name: string;
//     kind: 'POSITION' | 'NORMAL' | 'TEX_COORD' | 'COLOR' | 'GENERIC';
//     type: 'f32' | 'u8' | 'u16' | 'i16' | 'u32' | 'i8' | 'i32';
//     components: number;
//     values: ArrayLike<number>;
//     normalized?: boolean;
//     /** Quantization bits for this attribute (ExpertEncoder); 0 or absent: none. */
//     bits?: number;
//   }
//
//   export interface MeshSpec {
//     name: string;
//     indices: ArrayLike<number>;
//     attributes: AttrSpec[];
//     metadata?: boolean;
//   }
//
//   export interface Settings {
//     speed: number;
//     method: 'sequential' | 'edgebreaker' | 'default';
//     /** Decoding speed when it differs from the encoding speed. */
//     decodeSpeed?: number;
//     /** EncodeToDracoBuffer's deduplicateValues (default true). */
//     dedup?: boolean;
//   }
//
//   export interface RefDecoded {
//     faces: number[];
//     points: number;
//     attributes: { name: string; id: number; components: number; type: string; values: number[] }[];
//   }
//
//   export async function load(vendor: string): Promise<{ E: any; D: any }> {
//     const require = createRequire(`${vendor}/package.json`);
//     const draco3d = require('draco3d');
//     const E = await draco3d.createEncoderModule({});
//     const D = await draco3d.createDecoderModule({});
//     return { E, D };
//   }
//
//   const ADD: Record<string, string> = { f32: 'AddFloatAttribute', u8: 'AddUInt8Attribute', u16: 'AddUInt16Attribute', i16: 'AddInt16Attribute', u32: 'AddUInt32Attribute', i8: 'AddInt8Attribute', i32: 'AddInt32Attribute' };
//   const ARR: Record<string, any> = { f32: Float32Array, u8: Uint8Array, u16: Uint16Array, i16: Int16Array, u32: Uint32Array, i8: Int8Array, i32: Int32Array };
//
//   export function encode(E: any, spec: MeshSpec, s: Settings): { bytes: Uint8Array; ids: number[] } {
//     const mesh = new E.Mesh();
//     const mb = new E.MeshBuilder();
//     const nf = spec.indices.length / 3;
//     mb.AddFacesToMesh(mesh, nf, Uint32Array.from(spec.indices));
//     const ids: number[] = [];
//     for (const a of spec.attributes) {
//       const n = a.values.length / a.components;
//       const id = mb[ADD[a.type]](mesh, E[a.kind], n, a.components, ARR[a.type].from(a.values));
//       if (a.normalized) mb.SetNormalizedFlagForAttribute(mesh, id, true);
//       ids.push(id);
//     }
//     if (spec.metadata) {
//       const MB = new E.MetadataBuilder();
//       const file = new E.Metadata();
//       MB.AddStringEntry(file, 'generator', 'zorza draco vectors');
//       MB.AddIntEntry(file, 'version', 7);
//       MB.AddDoubleEntry(file, 'scale', 0.25);
//       mb.AddMetadata(mesh, file);
//       const am = new E.Metadata();
//       MB.AddStringEntry(am, 'name', spec.attributes[0].name);
//       mb.SetMetadataForAttribute(mesh, ids[0], am);
//     }
//     const enc = new E.ExpertEncoder(mesh);
//     enc.SetSpeedOptions(s.speed, s.decodeSpeed ?? s.speed);
//     if (s.method === 'sequential') enc.SetEncodingMethod(E.MESH_SEQUENTIAL_ENCODING);
//     if (s.method === 'edgebreaker') enc.SetEncodingMethod(E.MESH_EDGEBREAKER_ENCODING);
//     spec.attributes.forEach((a, i) => { if (a.bits) enc.SetAttributeQuantization(ids[i], a.bits); });
//     const arr = new E.DracoInt8Array();
//     const len = enc.EncodeToDracoBuffer(s.dedup ?? true, arr);
//     if (!(len > 0)) throw new Error(`${spec.name}: encoding failed`);
//     const bytes = new Uint8Array(len);
//     for (let i = 0; i < len; i++) bytes[i] = arr.GetValue(i) & 255;
//     E.destroy(arr); E.destroy(enc); E.destroy(mb); E.destroy(mesh);
//     return { bytes, ids };
//   }
//
//   const DT: Record<string, string> = { f32: 'DT_FLOAT32', u8: 'DT_UINT8', u16: 'DT_UINT16', i16: 'DT_INT16', u32: 'DT_UINT32', i8: 'DT_INT8', i32: 'DT_INT32' };
//   const HEAP: Record<string, string> = { f32: 'HEAPF32', u8: 'HEAPU8', u16: 'HEAPU16', i16: 'HEAP16', u32: 'HEAPU32', i8: 'HEAP8', i32: 'HEAP32' };
//   const SIZE: Record<string, number> = { f32: 4, u8: 1, u16: 2, i16: 2, u32: 4, i8: 1, i32: 4 };
//
//   export function decodeRef(D: any, bytes: Uint8Array, spec: MeshSpec, ids: number[]): RefDecoded {
//     const decoder = new D.Decoder();
//     const buffer = new D.DecoderBuffer();
//     buffer.Init(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), bytes.length);
//     const mesh = new D.Mesh();
//     const status = decoder.DecodeBufferToMesh(buffer, mesh);
//     if (!status.ok()) throw new Error(`${spec.name}: reference decode failed: ${status.error_msg()}`);
//     const nf = mesh.num_faces(), np = mesh.num_points();
//     let ptr = D._malloc(nf * 12);
//     decoder.GetTrianglesUInt32Array(mesh, nf * 12, ptr);
//     const faces = Array.from(new Uint32Array(D.HEAPU32.buffer, ptr, nf * 3));
//     D._free(ptr);
//     const attributes = spec.attributes.map((a, i) => {
//       const attr = decoder.GetAttributeByUniqueId(mesh, ids[i]);
//       const comps = attr.num_components();
//       const size = np * comps * SIZE[a.type];
//       ptr = D._malloc(size);
//       decoder.GetAttributeDataArrayForAllPoints(mesh, attr, D[DT[a.type]], size, ptr);
//       const heap = D[HEAP[a.type]];
//       const values = Array.from(new (heap.constructor)(heap.buffer, ptr, np * comps) as ArrayLike<number>);
//       D._free(ptr);
//       return { name: a.name, id: ids[i], components: comps, type: a.type, values };
//     });
//     D.destroy(mesh); D.destroy(buffer); D.destroy(decoder);
//     return { faces, points: np, attributes };
//   }
//
// make-vectors.ts:
//   // node make-vectors.ts <repo> <vendor> <out.ts>: the Draco reference vectors.
//   import { createHash } from 'node:crypto';
//   import { writeFileSync, readFileSync } from 'node:fs';
//   import { load, encode, decodeRef } from './encode-lib.ts';
//   import { patchNormalBits, splitDecoders } from './handbuilt.ts';
//
//   const [repo, vendor, outPath] = process.argv.slice(2);
//   const { E, D } = await load(vendor);
//   const { dracoMeshes, withBits } = await import(`${repo}/test/pack/draco-meshes.ts`);
//   const { decodeDraco } = await import(`${repo}/src/pack/draco.ts`);
//   const meshes = dracoMeshes();
//
//   interface Plan {
//     name: string; mesh: string; speed: number; method?: 'default' | 'sequential'; bits?: Record<string, number>; metadata?: boolean;
//     /** A hand-made change to the encoded stream (handbuilt.ts), described in the vector; the reference decodes the result. */
//     handmade?: { what: string; make: (bytes: Uint8Array) => Promise<Uint8Array>; altersOutput?: boolean };
//   }
//   const plans: Plan[] = [
//     // Sequential connectivity: 8- and 16-bit uncompressed indices, integer, normalized and unquantized attributes.
//     { name: 'box sequential', mesh: 'box', speed: 10 },
//     { name: 'scatter sequential', mesh: 'scatter', speed: 10 },
//     { name: 'skinned sequential', mesh: 'skinned', speed: 10 },
//     { name: 'holed unquantized sequential', mesh: 'holed', speed: 10, bits: { TEXCOORD_0: 0 } },
//     { name: 'noise sequential', mesh: 'noise', speed: 10 },
//     // EdgeBreaker, standard traversal, difference prediction only.
//     { name: 'holed speed 8', mesh: 'holed', speed: 8 },
//     { name: 'icosa speed 8', mesh: 'icosa', speed: 8 },
//     { name: 'degenerate speed 8', mesh: 'degenerate', speed: 8 },
//     { name: 'nonmanifold speed 8', mesh: 'nonmanifold', speed: 8 },
//     { name: 'scatter speed 8', mesh: 'scatter', speed: 8 },
//     // Parallelogram; attribute seams; topology splits; metadata; unquantized and integer attributes per corner.
//     { name: 'cylinder speed 5', mesh: 'cylinder', speed: 5 },
//     { name: 'icosa speed 6', mesh: 'icosa', speed: 6 },
//     { name: 'box speed 5', mesh: 'box', speed: 5 },
//     { name: 'holed metadata speed 5', mesh: 'holed', speed: 5, metadata: true },
//     { name: 'holed unquantized speed 5', mesh: 'holed', speed: 5, bits: { TEXCOORD_0: 0 } },
//     { name: 'noise speed 5', mesh: 'noise', speed: 5 },
//     // Decoders in the order the attributes were added: the first follows seams, positions come last.
//     { name: 'reordered speed 5', mesh: 'reordered', speed: 5 },
//     // Valence traversal.
//     { name: 'knot speed 4', mesh: 'knot', speed: 4 },
//     { name: 'ring speed 4', mesh: 'ring', speed: 4 },
//     // Constrained multi-parallelogram.
//     { name: 'degenerate speed 1', mesh: 'degenerate', speed: 1 },
//     { name: 'cylinder speed 1', mesh: 'cylinder', speed: 1 },
//     // Texture coordinates; geometric normals.
//     { name: 'holed speed 2', mesh: 'holed', speed: 2 },
//     { name: 'sphere speed 2', mesh: 'sphere', speed: 2 },
//     { name: 'box speed 2', mesh: 'box', speed: 2 },
//     // Both predictions from integer (int16) positions.
//     { name: 'integer speed 2', mesh: 'integer', speed: 2 },
//     // Three per-corner attributes whose seams run along different edges; the normals follow seam set 1 and are predicted
//     // across it. Then the same with POSITION added last: a decoder with seams before the positions at speed 2, and every
//     // decoder in the order the attributes were added at speed 5.
//     { name: 'creased speed 2', mesh: 'creased', speed: 2 },
//     { name: 'creased positions last speed 2', mesh: 'creasedLast', speed: 2 },
//     { name: 'creased positions last speed 5', mesh: 'creasedLast', speed: 5 },
//     // Texture coordinates predicted from int16 positions with cx_norm2 · pn_norm2 past 2^64 while every value is
//     // under 2^15: the reference roots the product wrapped to 64 bits.
//     { name: 'giant speed 2', mesh: 'giant', speed: 2 },
//     // The int8 and uint32 data types.
//     { name: 'typed speed 5', mesh: 'typed', speed: 5 },
//     // Hand-made from box sequential: two attribute decoders of different sizes (2 and 1), which no encoder setting gives;
//     // and the normals' quantization bits set to 8 under a transform made for 10, which the reference follows.
//     { name: 'box sequential, two decoders', mesh: 'box', speed: 10,
//       handmade: { what: 'the one attribute decoder split into two, of 2 and 1 attributes', make: (b) => splitDecoders(repo, b, 2) } },
//     { name: 'box sequential, normal bits 8', mesh: 'box', speed: 10,
//       handmade: { what: 'the quantization bits of the normals changed from 10 to 8', make: (b) => patchNormalBits(repo, b, 8), altersOutput: true } },
//     // Prediction-degree traversal (speed 0), with every scheme above.
//     { name: 'knot speed 0', mesh: 'knot', speed: 0 },
//     { name: 'holed speed 0', mesh: 'holed', speed: 0 },
//     { name: 'skinned speed 0', mesh: 'skinned', speed: 0 },
//     { name: 'capsule speed 0', mesh: 'capsule', speed: 0 },
//     { name: 'sphere 20-bit speed 0', mesh: 'sphere', speed: 0, bits: { POSITION: 20, NORMAL: 16, TEXCOORD_0: 16 } },
//     { name: 'strip speed 0', mesh: 'strip', speed: 0 },
//   ];
//
//   const TYPED: Record<string, any> = { f32: Float32Array, u8: Uint8Array, u16: Uint16Array, i16: Int16Array, u32: Uint32Array, i8: Int8Array, i32: Int32Array };
//   const out: object[] = [];
//   let total = 0;
//   for (const p of plans) {
//     let spec = meshes[p.mesh];
//     if (p.bits) spec = withBits(spec, p.bits, spec.name);
//     if (p.metadata) spec = { ...spec, metadata: true };
//     const encoded = encode(E, spec, { speed: p.speed, method: p.method ?? 'default' });
//     const ids = encoded.ids;
//     const bytes = p.handmade ? await p.handmade.make(encoded.bytes) : encoded.bytes;
//     const ref = decodeRef(D, bytes, spec, ids);
//     const h = createHash('sha256');
//     h.update(new Uint8Array(Uint32Array.from(ref.faces).buffer));
//     for (const a of ref.attributes) h.update(new Uint8Array(TYPED[a.type].from(a.values).buffer));
//     const ours = decodeDraco(bytes, { faces: ref.faces.length / 3, points: ref.points }, (m: string) => { throw new Error(`${p.name}: ${m}`); }, { bytes() {}, steps() {} });
//     const h2 = createHash('sha256');
//     h2.update(new Uint8Array(ours.indices.buffer));
//     spec.attributes.forEach((a: any, k: number) => {
//       const at = ours.attributes.find((x: any) => x.uniqueId === ids[k]);
//       h2.update(new Uint8Array(TYPED[a.type].from(at.values).buffer));
//     });
//     const reference = h.digest('hex');
//     if (h2.digest('hex') !== reference) throw new Error(`${p.name}: our decoder differs from the reference`);
//     total += bytes.length;
//     const v: any = {
//       name: p.name, mesh: p.mesh, speed: p.speed, ...(p.bits ? { bits: p.bits } : {}), ...(p.metadata ? { metadata: true } : {}),
//       ...(p.handmade ? { handmade: p.handmade.what, ...(p.handmade.altersOutput ? { altersOutput: true } : {}) } : {}),
//       features: [...ours.features].sort(), faces: ref.faces.length / 3, points: ref.points, ids, reference, data: Buffer.from(bytes).toString('hex'),
//     };
//     if (ref.points <= 64 && ref.attributes.reduce((n, a) => n + a.values.length, 0) <= 200) {
//       v.indices = ref.faces;
//       v.values = ref.attributes.map((a) => a.values);
//     }
//     out.push(v);
//     console.error(`${p.name}: ${bytes.length} bytes, ${ref.faces.length / 3} faces, ${ref.points} points, ${[...ours.features].sort().join(', ')}`);
//   }
//   console.error(`total ${total} bytes`);
//
//   // The TypeScript file: hex wrapped at 120 characters.
//   const lines: string[] = [];
//   const script = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8').trimEnd().split('\n').map((l) => `//   ${l}`.trimEnd()).join('\n');
//   const header = readFileSync(new URL('./vectors-header.txt', import.meta.url), 'utf8')
//     .replace('@HANDBUILT@', () => script('./handbuilt.ts')).replace('@LAYOUT@', () => script('./layout.ts'))
//     .replace('@ENCODE_LIB@', () => script('./encode-lib.ts')).replace('@MAKE_VECTORS@', () => script('./make-vectors.ts'));
//   lines.push(header.trimEnd(), '');
//   lines.push(`export interface DracoVector {
//     name: string;
//     /** The input: a key of dracoMeshes() (draco-meshes.ts), with these quantization bits changed and metadata added. */
//     mesh: string;
//     bits?: Record<string, number>;
//     metadata?: boolean;
//     /** The encoder's speed (encoding and decoding speed alike); 10 chose sequential connectivity. */
//     speed: number;
//     /** A change made by hand to the encoded stream (handbuilt.ts); the reference decoder's output is still the reference. */
//     handmade?: string;
//     /** The change alters what the stream decodes to, so it is not compared with the encoder's input. */
//     altersOutput?: boolean;
//     /** The bitstream features the stream uses, as src/pack/draco.ts reads them from its header fields. */
//     features: string[];
//     faces: number;
//     points: number;
//     /** The unique id the encoder gave each attribute of the mesh, in the mesh's order. */
//     ids: number[];
//     /**
//      * SHA-256 of what the reference decoder returned: the indices as 32-bit little-endian integers, then each attribute's
//      * values per point in the attribute's type, in the mesh's order.
//      */
//     reference: string;
//     /** The same output in full, for the vectors of at most 64 points. */
//     indices?: number[];
//     values?: number[][];
//     /** The encoded stream. */
//     data: string;
//   }
//   `);
//   const wrap = (hex: string): string => {
//     const parts: string[] = [];
//     for (let i = 0; i < hex.length; i += 112) parts.push(`'${hex.slice(i, i + 112)}'`);
//     return parts.join(' +\n      ');
//   };
//   const nums = (a: number[], indent = '      '): string => {
//     const rows: string[] = [];
//     let row = '';
//     for (const x of a.map(String)) {
//       if (row.length + x.length + 2 > 112) { rows.push(row); row = ''; }
//       row += (row ? ', ' : '') + x;
//     }
//     if (row) rows.push(row);
//     return rows.length <= 1 ? `[${rows[0] ?? ''}]` : `[\n${rows.map((r) => indent + r).join(',\n')},\n${indent.slice(2)}]`;
//   };
//   lines.push('export const VECTORS: DracoVector[] = [');
//   for (const v of out as any[]) {
//     lines.push('  {');
//     lines.push(`    name: '${v.name}', mesh: '${v.mesh}', speed: ${v.speed},${v.bits ? ` bits: ${JSON.stringify(v.bits).replace(/"/g, '').replace(/:/g, ': ').replace(/,/g, ', ')},` : ''}${v.metadata ? ' metadata: true,' : ''}`);
//     if (v.handmade) lines.push(`    handmade: '${v.handmade}',${v.altersOutput ? ' altersOutput: true,' : ''}`);
//     lines.push(`    features: [${v.features.map((f: string) => `'${f}'`).join(', ')}],`);
//     lines.push(`    faces: ${v.faces}, points: ${v.points}, ids: ${nums(v.ids)},`);
//     lines.push(`    reference: '${v.reference}',`);
//     if (v.indices) {
//       lines.push(`    indices: ${nums(v.indices)},`);
//       lines.push(`    values: [${v.values.map((x: number[]) => nums(x, '        ')).join(', ')}],`);
//     }
//     lines.push(`    data: ${wrap(v.data)},`);
//     lines.push('  },');
//   }
//   lines.push('];', '');
//   writeFileSync(outPath, lines.join('\n'));
//
// handbuilt.ts and layout.ts:
//   // Hand-made streams from encoded ones, for details the encoder never writes.
//   import { sequentialLayout } from './layout.ts';
//
//   /** The normals' quantization bits (DecodeDataNeededByPortableTransforms) set to `bits`, leaving the transform's max_q_val. */
//   export async function patchNormalBits(repo: string, bytes: Uint8Array, bits: number): Promise<Uint8Array> {
//     const L = await sequentialLayout(repo, bytes);
//     const k = L.headers.findIndex((h) => h.seq === 3);
//     const out = bytes.slice();
//     out[L.tdata[k][0]] = bits;
//     return out;
//   }
//
//   /** The one attribute decoder split in two: the first `first` attributes, then the rest, each with its own values and data. */
//   export async function splitDecoders(repo: string, bytes: Uint8Array, first: number): Promise<Uint8Array> {
//     const L = await sequentialLayout(repo, bytes);
//     const n = L.headers.length;
//     const part = (a: number, b: number) => Array.from(bytes.subarray(a, b));
//     const group = (lo: number, hi: number) => [
//       hi - lo,
//       ...L.headers.slice(lo, hi).flatMap((h) => part(h.at, h.end)),
//       ...L.headers.slice(lo, hi).map((h) => h.seq),
//     ];
//     const values = (lo: number, hi: number) => [
//       ...L.values.slice(lo, hi).flatMap(([a, b]) => part(a, b)),
//       ...L.tdata.slice(lo, hi).flatMap(([a, b]) => part(a, b)),
//     ];
//     return Uint8Array.from([
//       ...part(0, L.decodersAt), 2, ...group(0, first), ...group(first, n),
//       ...values(0, first), ...values(first, n), ...part(L.end, bytes.length),
//     ]);
//   }
//   // Section offsets of a sequential stream with one attribute decoder (8-bit indices, one-byte unique ids).
//   export async function sequentialLayout(repo: string, bytes: Uint8Array) {
//     const { DracoReader, decodeSymbols } = await import(`${repo}/src/pack/draco-entropy.ts`);
//     const { readPredictionData } = await import(`${repo}/src/pack/draco-prediction.ts`);
//     const r = new DracoReader(bytes, (m: string) => { throw new Error(m); }, 11);
//     const faces = r.varU32(''), points = r.varU32(''); r.u8('');
//     if (points >= 256) throw new Error('layout expects 8-bit indices');
//     r.pos += faces * 3;
//     const decodersAt = r.pos;
//     const nd = r.u8(''); if (nd !== 1) throw new Error('one decoder expected');
//     const n = r.varU32('');
//     const headers: { at: number; end: number; comps: number; seq: number }[] = [];
//     for (let j = 0; j < n; j++) { const at = r.pos; r.u8(''); r.u8(''); const comps = r.u8(''); r.u8(''); r.varU32(''); headers.push({ at, end: r.pos, comps, seq: 0 }); }
//     const seqAt = r.pos;
//     for (const h of headers) h.seq = r.u8('');
//     const values: [number, number][] = [];
//     for (const h of headers) {
//       const at = r.pos;
//       if (h.seq === 0) { r.pos += points * h.comps * 4; values.push([at, r.pos]); continue; }
//       const scheme = r.i8(''), transform = r.i8(''); r.u8('');
//       const comps = h.seq === 3 ? 2 : h.comps;
//       decodeSymbols(r, points * comps, comps, 'v');
//       readPredictionData(r, scheme, transform, points, 'v');
//       values.push([at, r.pos]);
//     }
//     const tdata: [number, number][] = [];
//     for (const h of headers) {
//       const at = r.pos;
//       if (h.seq === 3) r.u8('');
//       else if (h.seq === 2) { r.pos += h.comps * 4 + 4; r.u8(''); }
//       tdata.push([at, r.pos]);
//     }
//     return { decodersAt, headers, seqAt, values, tdata, end: r.pos, points, faces };
//   }

export interface DracoVector {
  name: string;
  /** The input: a key of dracoMeshes() (draco-meshes.ts), with these quantization bits changed and metadata added. */
  mesh: string;
  bits?: Record<string, number>;
  metadata?: boolean;
  /** The encoder's speed (encoding and decoding speed alike); 10 chose sequential connectivity. */
  speed: number;
  /** A change made by hand to the encoded stream (handbuilt.ts); the reference decoder's output is still the reference. */
  handmade?: string;
  /** The change alters what the stream decodes to, so it is not compared with the encoder's input. */
  altersOutput?: boolean;
  /** The bitstream features the stream uses, as src/pack/draco.ts reads them from its header fields. */
  features: string[];
  faces: number;
  points: number;
  /** The unique id the encoder gave each attribute of the mesh, in the mesh's order. */
  ids: number[];
  /**
   * SHA-256 of what the reference decoder returned: the indices as 32-bit little-endian integers, then each attribute's
   * values per point in the attribute's type, in the mesh's order.
   */
  reference: string;
  /** The same output in full, for the vectors of at most 64 points. */
  indices?: number[];
  values?: number[][];
  /** The encoded stream. */
  data: string;
}

export const VECTORS: DracoVector[] = [
  {
    name: 'box sequential', mesh: 'box', speed: 10,
    features: ['difference prediction', 'normal encoder', 'octahedron transform', 'quantized encoder', 'raw symbols', 'sequential uncompressed indices', 'tagged symbols', 'wrap transform'],
    faces: 48, points: 54, ids: [0, 1, 2],
    reference: '9c47c7ab5d26f4cb0dfdceccd3ea569cdc3f18f4529bc82a8582693d008d0b89',
    data: '445241434f020201000000303601000301030401010402040502030604060704040705070805090c0a0c0d0a0a0d0b0d0e0b0c0f0d0f100d' +
      '0d100e10110e121513151613131614161714151816181916161917191a171b1e1c1e1f1c1c1f1d1f201d1e211f21221f1f22202223202427' +
      '25272825252826282926272a282a2b28282b292b2c292d302e30312e2e312f31322f30333133343131343234353201030009030000010903' +
      '00010309020002020302000101000f033101ed052be53806c8fd6f4570a407000080fe1f000000fe7f00a0ff0f00000000a0ff07000080ff' +
      '1f00f8ff0300000000e8ff010000e0ff37000000e0ff07000000ff1f00e8ff0500000000f8ff010000c0ff0700fe7f0100000000fe7f0000' +
      '00f0ffc9ff1f000000fc7f00000010000080ffffff07000000ff1f000000040000c0ffffff010000c0ff07000000e5ff07000000ff1f0000' +
      '00040000a0ffffff010000c0ff07000000010000f8ffff7f000000f0ff010000c0faff010000c0ff0700000001a0ff0700fe7f000000f0ff' +
      '0100004000f8ff0180ff1f000000fc7f00000020fb7f000000f8ff0100002000e8ff0180fe1f000000fe7f0000000800fe7f00a0ff070000' +
      '80ff1f0000000000000000ff3f00000003010101ff07ad3afffffffffffffff72504fffffffffffffff731010962a736310c0cafff81ff03' +
      '0000ff01000000010101018020891603090dffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' +
      'ffffffffffffffffffffffffffffffffffffffffffffffffffeb390e390e1dee7cc74264f4e10622118d3e1a77020d80045066241ea3ced6' +
      'f43aa48300000000ff0f0000000000bf000000bf000000bf0000803f0e0a00000000000000000000803f0c',
  },
  {
    name: 'scatter sequential', mesh: 'scatter', speed: 10,
    features: ['difference prediction', 'quantized encoder', 'raw symbols', 'sequential uncompressed indices', 'wrap transform'],
    faces: 90, points: 270, ids: [0],
    reference: '4cbb6c55c377ced413872fa27a27d9743ed2232f924ebc3edcad6d684fdda51e',
    data: '445241434f0202010000005a8e020100000100020003000400050006000700080009000a000b000c000d000e000f00100011001200130014' +
      '00150016001700180019001a001b001c001d001e001f0020002100220023002400250026002700280029002a002b002c002d002e002f0030' +
      '003100320033003400350036003700380039003a003b003c003d003e003f0040004100420043004400450046004700480049004a004b004c' +
      '004d004e004f0050005100520053005400550056005700580059005a005b005c005d005e005f006000610062006300640065006600670068' +
      '0069006a006b006c006d006e006f0070007100720073007400750076007700780079007a007b007c007d007e007f00800081008200830084' +
      '00850086008700880089008a008b008c008d008e008f0090009100920093009400950096009700980099009a009b009c009d009e009f00a0' +
      '00a100a200a300a400a500a600a700a800a900aa00ab00ac00ad00ae00af00b000b100b200b300b400b500b600b700b800b900ba00bb00bc' +
      '00bd00be00bf00c000c100c200c300c400c500c600c700c800c900ca00cb00cc00cd00ce00cf00d000d100d200d300d400d500d600d700d8' +
      '00d900da00db00dc00dd00de00df00e000e100e200e300e400e500e600e700e800e900ea00eb00ec00ed00ee00ef00f000f100f200f300f4' +
      '00f500f600f700f800f900fa00fb00fc00fd00fe00ff0000010101020103010401050106010701080109010a010b010c010d010101000903' +
      '0000020001010104b3015907280364033c03280328033c0b3c03140b140328031403140328031407290314f5032803140b14031403281314' +
      '03280314132803140314078905144d02072803140b140b2803140b1403280314132803140331071d0703a03c0314133c0314031403280314' +
      '0b3c03140350033c036403d902d9029103450483fd04036d01b60380301a0b329466664bf5fcbc33156e2c645edb7bd79e7ecc3e85186999' +
      '8c4b3527523ced9427f79323266f44d2b529e784191a27696961dfe54c8a1e555d3dd4b4e073e2b9efd076f4ca1ac53cd43ceb090bc5ddcb' +
      'c932aa20ec690d6a61a20995566c0f7bfa99d65ddaacdb570c45b50471a6f7c446eefbf98676d3053f9e9d40eac6aa3b6c1d59b6a4a7238e' +
      'b641df4fe207beb6d2ae46bc14b9620b3a3579dad9ee7afa28e5017a8cb20dd2fcfe6abcaea69625b82091c7fd0f51e9bab14fd942739d17' +
      '3d2db0833240ce23106c00a9341e632680ff7df1026652183d13100ff73e73bceee0c4acfffde0c494f217de8e6ffae31a6d2723a58aec4a' +
      '3a35794b0eed60d3f7b2e5aff9b0dfb47dbbfec5ad0e7da3a7ca50c5deeffac4c801d4aba1776b7d9de5f26ea06f993f4e8a48608edb3327' +
      '1188bf8ba8ab66919e7e2a32c1581afd2fac5bbaa6fa05347bb266c72b3a5b2cc88ebaf3e9c6b4608efd1dc818d52fac29ddec09c746f720' +
      'e25e869b1b645ee8d726c6a53ab414bc6ab23a31958fec2051c6d264a2d41a1dbbe89050e96701d41a6d27c860ed90688d3977456ddd04e3' +
      '565e7150e9754f0e37e9781c12b88df18c00000000ff0300000000000049ccccbd000000009a9939400a',
  },
  {
    name: 'skinned sequential', mesh: 'skinned', speed: 10,
    features: ['difference prediction', 'integer encoder', 'normal encoder', 'octahedron transform', 'quantized encoder', 'raw symbols', 'sequential uncompressed indices', 'wrap transform'],
    faces: 112, points: 83, ids: [0, 1, 2, 3, 4, 5],
    reference: '034aca8883fe1322c04390505562e9c2d0fe2d123d87c8953faf50e835012f5c',
    data: '445241434f020201000000705301000901090a0109120a12130a121b131b1c131b241c24251c242d252d2e252d362e36372e010a020a0b02' +
      '0a130b13140b131c141c1d141c251d25261d252e262e2f262e372f37382f020b030b0c030b140c14150c141d151d1e151d261e26271e262f' +
      '272f30272f3830383930030c040c0d040c150d15160d151e161e1f161e271f27281f273028303128303931393a31040d050d0e050d160e16' +
      '170e161f171f20171f2820282920283129313229313a323a3b32050e060e0f060e170f17180f172018202118202921292a2129322a32332a' +
      '323b333b3c33060f070f10070f1810181910182119212219212a222a2b222a332b33342b333c343c3d34071008101108101911191a111922' +
      '1a22231a222b232b2c232b342c34352c343d353d3e3540413f41423f42433f43443f44453f45463f46473f47483f4b4a494c4b494d4c494e' +
      '4d494f4e49504f49515049525149010600090300000109030001040204000204090400030404040004020204010502030102010100010101' +
      '02e74c2d178440ffffffffffffffffffffffffffffffffffffffffffff6f41094109ffffffffffffffffffffffffffffffffffffffffffff' +
      'ffffffffffffffffffbfa104a104a104a104ffffffffffffffffffffffffffffffffffffffffffff73408484ffffffffffffffff77c403c4' +
      'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' +
      'ffffffffffffffffffffffff3f405b987f0a80d58513ae7aa664f83cf21daeb8464e9e5f69d411a9665a170df71224e8bbca710e2d8da3cd' +
      '021529afd425d780cd263f314f0b97aa4cb6c14fc6b180b8464e9836ba88265b170df71224e8bbca710e2d8d95fed6410f8700000000ff3f' +
      '00000003010101ff07e128fffffff765051908fffffff72901fffffffbb5026505fffffff3642688c4de17cc134d8acee78bf0a3e50e9369' +
      'e68543e2cfd1e90381a34ac9ba842c0e01cdbca8b4ff030000ff010000000101010104113ef803f80cd243d9b79da1a64786d35f81000000' +
      '000300000000010101018002b93c9464ffffffe79494290113f06b3250ed75c3f207d2bfdbda4f70362bed9100000000ff00000000010101' +
      '01a306e53d30ffffffffffffffffff53c4ffffeb303394640e05f0c9d0d7b0a4b02d82bfcd0f8700000000e803000000010101028002e532' +
      '30036430ff0fb502b5021fc403646330ff0bb502b502ff2730382fecfaf8417fa2b0240fbe3bb1aa0bc33ed9f69737f7b30dc64c85c33a14' +
      '4f4a7b37f7b30d8ae9c22a6a4a09e2573e10938cbc8edbf82fab00000000ff0000009a9999be000080bf9a9999be000000400e0a00000000' +
      '0000000000000000000000000000803f08',
  },
  {
    name: 'holed unquantized sequential', mesh: 'holed', speed: 10, bits: {TEXCOORD_0: 0},
    features: ['difference prediction', 'generic encoder', 'quantized encoder', 'raw symbols', 'sequential uncompressed indices', 'wrap transform'],
    faces: 192, points: 131, ids: [0, 1],
    reference: 'c4982ffa662f6ea4ca16239034f2df45be53eb8bc3dc91e0b8f7be57f674b955',
    data: '445241434f020201000000c00183010100010200020303020403040505040605060707060807080909080a090a0b0b0a0c0b0c0d0d0c0e0d' +
      '0e0f0f0e100f101111101211121313121413141501161701170202171802180404181904190606191a061a08081a1b081b0a0a1b1c0a1c0c' +
      '0c1c1d0c1d0e0e1d1e0e1e10101e1f101f12121f2012201416212216221717222317231818232418241919242519251a1a25261a261b1b26' +
      '271b271c1c27281c281d1d28291d291e1e292a1e2a1f1f2a2b1f2b20212c2d212d22222d2e222e23232e2f232f24242f3024302525303125' +
      '312626313226322727323327332828333428342929343529352a2a35362a362b2c37382c382d2d38392d392e2e393a2e3a2f2f3a3b2f3b30' +
      '323c3d323d33333d3e333e34343e3f343f35353f4035403637414237423838424338433939434439443a3a44453a453b3c46473c473d3d47' +
      '483d483e3e48493e493f3f494a3f4a404d4b4c4d4c4e4e4c4f4e4f50504f5150515252515352535454535554555757555857585959585a59' +
      '5a5b5b5a5c5b5c5d5d5c5e5d5e5f5f5e605f60614b62634b634c4c63644c644f4f64654f6551516566516653536667536755556768556858' +
      '58686958695a5a696a5a6a5c5c6a6b5c6b5e5e6b6c5e6c60626d6e626e63636e6f636f64646f706470656570716571666671726672676772' +
      '7367736868737468746969747569756a6a75766a766b6b76776b776c6d78796d796e6e797a6e7a6f6f7a7b6f7b70707b7c707c71717c7d71' +
      '7d72727d7e727e73737e7f737f74747f8074807575808175817676818276827701020009030000030902000102000001010105e70ced1128' +
      'a1017c28287c5417282803281f28282807280728077c540b280b280328281b280f282803281728280f280728032803280754280b280f7c28' +
      '03280b280b282823280f28032813542803280b2828032803280b282828281b281328232807282f2813280328280b282b28281b282807281f' +
      '28540328232828032813280f280f5433282827282b280b2828283728280f281754280b540328072807281728332803281728172817282328' +
      '2728289f28372837282867282813281328ff07287b28ffffa7280b281fcd01190aa101f109ffffffffffffffffffffffffc3a8e30156f51b' +
      '0c0cd27db61b861a1f3c6bc105a6867bb52bc6c1e9d35b0794791a67e64cb2e4e547aa46acf051c7e4a94bb3dfbdaaa072d89bb277eb22cc' +
      '41df5804ac0b2258aaeb0a82f6be123bce08564ab36734c1ba9bf399d1cb900315a487d1cda095093b846ce88a31efd24e146ad7e171f7b3' +
      '94460907feed80711acd06a2ab2b8105c7dd6b69417f53c495c44d77deb438e94aa9f9aadc3ac483715c834e12b608dcd59eaf752e263e21' +
      '1c71616a4d5c7c20a1a6b291f3e04fb36b20d86bcfc8ec7374a5de2d66b79baf2b7a8454f011480db61bea682ab43385b71c8c21747ba381' +
      '00000000ff0f00000000000000000000cdcccc3d00000000cdcccc3dcdcccc3d00000000cdcccc3dcdcccc3dcdcc4c3e00000000cdcc4c3e' +
      'cdcccc3d9a99993e000000009a99993ecdcccc3dcdcccc3e00000000cdcccc3ecdcccc3d0000003f000000000000003fcdcccc3d9a99193f' +
      '000000009a99193fcdcccc3d3333333f000000003333333fcdcccc3dcdcc4c3f00000000cdcc4c3fcdcccc3d6666663f000000006666663f' +
      'cdcccc3d0000803f000000000000803fcdcc4c3e00000000cdcc4c3ecdcccc3dcdcc4c3ecdcc4c3ecdcc4c3e9a99993ecdcc4c3ecdcccc3e' +
      'cdcc4c3e0000003fcdcc4c3e9a99193fcdcc4c3e3333333fcdcc4c3ecdcc4c3fcdcc4c3e6666663fcdcc4c3e0000803f9a99993e00000000' +
      '9a99993ecdcccc3d9a99993ecdcc4c3e9a99993e9a99993e9a99993ecdcccc3e9a99993e0000003f9a99993e9a99193f9a99993e3333333f' +
      '9a99993ecdcc4c3f9a99993e6666663f9a99993e0000803fcdcccc3e00000000cdcccc3ecdcccc3dcdcccc3ecdcc4c3ecdcccc3e9a99993e' +
      'cdcccc3ecdcccc3ecdcccc3e0000003fcdcccc3e9a99193fcdcccc3e3333333fcdcccc3ecdcc4c3fcdcccc3e6666663fcdcccc3e0000803f' +
      '0000003f000000000000003fcdcccc3d0000003fcdcc4c3e0000003f9a99993e0000003fcdcccc3e0000003f9a99193f0000003f3333333f' +
      '0000003fcdcc4c3f0000003f6666663f0000003f0000803f9a99193f000000009a99193fcdcccc3d9a99193fcdcc4c3e9a99193f9a99993e' +
      '9a99193fcdcccc3e9a99193f9a99193f9a99193f3333333f9a99193fcdcc4c3f9a99193f6666663f9a99193f0000803f3333333f00000000' +
      '3333333fcdcccc3d0000803f000000000000803fcdcccc3d3333333fcdcc4c3e0000803fcdcc4c3e3333333f9a99993e0000803f9a99993e' +
      '3333333fcdcccc3e0000803fcdcccc3e3333333f0000003f9a99193f0000003f0000803f0000003f3333333f9a99193f0000803f9a99193f' +
      '3333333f3333333f0000803f3333333f3333333fcdcc4c3f0000803fcdcc4c3f3333333f6666663f0000803f6666663f3333333f0000803f' +
      '0000803f0000803fcdcc4c3f00000000cdcc4c3fcdcccc3dcdcc4c3fcdcc4c3ecdcc4c3f9a99993ecdcc4c3fcdcccc3ecdcc4c3f0000003f' +
      'cdcc4c3f9a99193fcdcc4c3f3333333fcdcc4c3fcdcc4c3fcdcc4c3f6666663fcdcc4c3f0000803f6666663f000000006666663fcdcccc3d' +
      '6666663fcdcc4c3e6666663f9a99993e6666663fcdcccc3e6666663f0000003f6666663f9a99193f6666663f3333333f6666663fcdcc4c3f' +
      '6666663f6666663f6666663f0000803f0000803f000000000000803fcdcccc3d0000803fcdcc4c3e0000803f9a99993e0000803fcdcccc3e' +
      '0000803f0000003f0000803f9a99193f0000803f3333333f0000803fcdcc4c3f0000803f6666663f0000803f0000803f000000bfd034c9bd' +
      '000000bf0000803f0c',
  },
  {
    name: 'noise sequential', mesh: 'noise', speed: 10,
    features: ['difference prediction', 'integer encoder', 'quantized encoder', 'sequential uncompressed indices', 'tagged symbols', 'wrap transform'],
    faces: 80, points: 63, ids: [0, 1],
    reference: '6f1cd7a82c69f54aaa17f43a1df74b111f4169380b929266ecf03b4f70cc45b0',
    data: '445241434f020201000000503f0100090a010a0b020b0c030c0d040d0e050e0f060f100710110a09130912130b0a140a13140c0b150b1415' +
      '0d0c160c15160e0d170d16170f0e180e1718100f190f181911101a10191a13121c121b1c14131d131c1d15141e141d1e16151f151e1f1716' +
      '20161f201817211720211918221821221a19231922231c1b251b24251d1c261c25261e1d271d26271f1e281e2728201f291f282921202a20' +
      '292a22212b212a2b23222c222b2c25242e242d2e26252f252e2f272630262f302827312730312928322831322a29332932332b2a342a3334' +
      '2c2b352b34352e2d372f2e38302f3931303a32313b33323c34333d35343e0102000903000004050200010201000101000f0341102b55156d' +
      '1a0f8053fdf3f2fd245a5d57151055fe80ff7f00f0ff030000fcff480400bc120000b5a216007825500b00ba925702009fb62b018050fb69' +
      '0140570ab500c02b752500206adb6edb05003c10000073ca9c00000f047302003b100f0400bc9c3b10001073be9c00c00e147302003cd00e' +
      '0400c89c91a8ff03005f0900006a855a00c057026a01805ec95702007eda5e0900086a7f5a00a0570a6a01005fa9570200845a49f4ff0100' +
      '0f0400c09c322700c003c19c00c00ec40301002fe70e0400c49c2f2700b003c59c00000fb403010032a7db6dbb00c02b0100502b6a018057' +
      '02b500a02b792500f069bb120008b59f160074a5500b00bc52570200a216008c44000000000000000000ff3f00000001010019470902030d' +
      '0305012d0b350d892111dbfdbcea42c5adb2142b02869d5865a388958e346801204ad6584000c0ada55f06b1dae20e0280fd7671a40200e7' +
      '09fc8c01c06f429a0200a803ebc20e00e127b2310e003f99bf640100ad31db5700004c38ab2000968429800063a29d8507008a3a5365709e' +
      'f8c64a000c48e33c0b00d805c4400600f87d7e9803401df33f1300f412e4630900ca81a5f00f0025309e2e0700b95ff0930000d3d8bd0a00' +
      '898076040040755c736500a0b1410d340048dce9724b00d482b94f38002070df081300a6249d171000ed4ca7c50360f4802c3800408528da' +
      '45005cd458764000e81ec8d702800cc92cb40280ed4fa21c0080e3e957b900f0622aafcd00786635320000f8d3effa49005c0cd60402c077' +
      '2cbfb5003c5b74a70f00b705923d02003232e88a0e008a4780c40400b267d1810340b281ab6601c0f130e1ea02007c81aecb01408475b403' +
      '0380a57dd62f8074f3e0c303c0297eb57204409dd5948801b0f96ad9cb01f0b71b6cbf019082a7bb05002177fd2c07404a12e97101003d00' +
      '0000d8cced00000080bf000080bf000080bf000000400e',
  },
  {
    name: 'holed speed 8', mesh: 'holed', speed: 8,
    features: ['depth-first traversal', 'difference prediction', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'wrap transform'],
    faces: 192, points: 130, ids: [0, 1],
    reference: '8b0a85712f19fb51d9b0826f83a1828e31b9162962c6a84487255d263287f898',
    data: '445241434f020201010000008201c00100c0010e0038efbaaeebfab4aaaaaa4f3d555555d5a7aa555555557daafce9bbae6baa4f55fb2855' +
      'b5ae7daaeaa9aaaaaa3e5555adea5354a956f5a9aa02ff012201ff000002000903000003090200010202000101000d27153bf502f9010a6c' +
      '562b8cc58369ad0f856706309a19736333cbcc090031af36f3cc500000003c34d3ac14cd32432433cddd00000002310360c0cc33373773cc' +
      '5dc53cb3160098d91800a0194299011020669995931900216206403dcc0c403f34035090cc00344373cca40120738232c76c200032a74773' +
      'ccec0120f35432c78c1500329f4173cc6e0020332732c75c090033ab113300ffc81c334f3103d098cc33f315330061c90c004f9599661d00' +
      '9819929869a60280995b9899662d0098399c986956028099b79a996613009839b098cd0c1d33032086cc006c40330091c8eccc451433349b' +
      '24f3cc3f0040b35e34cbac050000dc3173cce3c53cf32133cf4c1100007040330096c84cb32b34d34c97cc32ef0100cd9d000080233103e0' +
      'c7cc33ef1673ccbbcd3cb30d31cf0c0e00319b06000000c80c000034030080cc32b74133cd54c93cf31300c45c49cc0000203300008033cb' +
      '9c0d00316b13b3cc260010730933cbec1100317734b3ccd00110f37331cb0c210034d322330064c44c732e32036045cc324727330020c44c' +
      '738332031042cc324f25330057c40c00a4983966740090190d9a63f60000997d9239e6580098798c98012844e69849891980ab649659099a' +
      '63ce0a0099519299660e690600829965068c66004c981900ef3033003bd10c4058322f73213833008ac50c805e33d35c030032a703000000' +
      '0000ff0f00000001010102b706b112ffffff27050f7d103503f103ffffff2340bcbc40ffffff237d013902ffffff27400780034057ddd6e1' +
      'cfd15851c7f8da5cd6d236e3704e35b75f2adba16de3d9ea4dfd5242ac1e1311ce659f92863fad21e3e7b27ea311f23c93f61a141d91e148' +
      'cdc024e036cf16a9861fb1145de47a0becb911cb916fd99fb2d29e8100000000ff030000000000bfd034c9bd000000bf0000803f0c000000' +
      '00000000000000803f0a',
  },
  {
    name: 'icosa speed 8', mesh: 'icosa', speed: 8,
    features: ['depth-first traversal', 'difference prediction', 'normal encoder', 'octahedron transform', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'topology splits', 'wrap transform'],
    faces: 180, points: 101, ids: [0, 1, 2],
    reference: 'a29fc29e6866766a08cc41514cb9d115d2f8a504ddd73c141b561f4330fc6269',
    data: '445241434f0202010100000065b40100b3010801100e01307fd3b74ff579b4aad6755daaa5ada7aaaaaaaaaa2d2dad2a55aaa5d5d2962a55' +
      'aad4532d2dad2a544b4b4baba594a20101011001ff000003000903000001090300010309020002020302000101000f2f11050939e9010aaa' +
      '39d4f7634421a14f82aa2a686982505598568200404a55435655ff0c01fee0a55f4ad48569f5e2e9be347b71355b9a55832789583f29e2fc' +
      'f44ebc340000008a583fc11378a288f31300f0d20060aac2b4125455f50f1198aaf967084cd5976682d6f9a5b57a084c55fd6382a62a4ca3' +
      'aa2fad0479e997b21fc0344ce10f5415a699201344555fda10a0aaf987085855fdf321c960d64ac4fae99d746900000012717e82271f720c' +
      '6aad125455619abd78ba2ecdaa5d4d98a6d5ebfcd22a350d01002f0d0000804a554300e0961f02ac2a2ffd52f8034cab175117a69920abaa' +
      '7f884055d56a768669000000bab455c39a2eeda5f007306d82a8ea4b030000a04bd70ba9ebd25eca7e00d32588aabe34000000ba7456b3b3' +
      '4be71f2260555f9a09aaaa2fad5e48dd96662fa2ee4b2b415635ff0c81aaaa7f88c054f5d230653fc0347b0175615a099aaafa67085055ad' +
      '5ee796b66a57d3a5d98ba8dbd2eac5d37569445381dfd254b5abe9d2ea45d485692668aac234103906b59622ce4ff0c44b030000a088f5d3' +
      '3b81278a583fb1b34b67f53ac3b456bf13459c9f12b17e82275d1a000080449c9fde497e822789b8044d55984604aaaafe61e796d66aaafa' +
      'd24c1055cd3f43c0aaea1f22c01fbc344cd90f60faa55455fd3304a66afe210253f5a59520acf9d2ac1ad46d69f602007869000000000000' +
      'ff3f00000003010104dc0739028bf40b7d03f403f427a423a48d080ff43f450117a4271105f403a45339020f5013e90117f463a4d3501750' +
      'ffffffffff7b50ffff1b505b50fffba417f413500fa453a403a489022795010b5007e9013f500f8908a42345012750039501c1040bf4786c' +
      '020748b37b9456784008b604eaa9ab67f66e5c0e077e7ea58a6cfd27eea8cbb4dcfbd0c65d8b29d183e563404f33393d66006c2b32c66815' +
      '1d7a10007eb27c414950dac6f99fe4dd587d95347af5b505a35c13461e89c2d2b131ce7dd00b3fbc3cd985724780b9f255728b1d5390e9ec' +
      '9bfe04ce69d980ff030000ff010000000101000d23c50a352981098902145258b8c110a05c6f1cf389af698969d1603f8a5f7479e9c74508' +
      '00dbc7b302a081c8f723e78f9c3f1110d8a57eed02d0657e46382000f7231721f2acc8b52227a159fe8e006d0ded013a7c45e364b138ff35' +
      '6ccdec8cfcbc48cfae0debe57eee02e0257fb0118b92cffe402e15d951f10b00db550f0000ac7dd512a045e3a89e3251672d75044fed2b2a' +
      '00518d5de2132afdac1f403f8f97288535b38b0a4054fb463d81d457a79e32ab9f8cd458474d41d4135c7138ab9f8cd458474d8154fc4625' +
      'b63f90f703b981072a5462fb03b94a40bb462c98fab10b0098f915e18068f79fdd6f84027eb9dfba007cc9dfa0ef58433b233ea3e58f9c84' +
      'c8b522cf0a800602a081c7b31ed77a9c84c8f923e70fc0fd00000000ff0f000010bc7abf10bc7abf10bc7abf10bcfa3f0e0a000000001072' +
      '843d557e853f0c',
  },
  {
    name: 'degenerate speed 8', mesh: 'degenerate', speed: 8,
    features: ['depth-first traversal', 'difference prediction', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'topology splits', 'wrap transform'],
    faces: 61, points: 58, ids: [0],
    reference: '79b3ec6606e2289e22f91809f9f4a14b2a6de13d2f204b4dda0c44d81cdf0e64',
    indices: [
      0, 1, 2, 3, 4, 5, 6, 16, 8, 9, 10, 11, 12, 11, 14, 11, 10, 14, 14, 10, 15, 16, 15, 18, 18, 15, 19, 19, 15, 20,
      15, 10, 20, 10, 21, 20, 20, 21, 22, 21, 23, 22, 24, 22, 26, 22, 23, 26, 26, 23, 27, 28, 29, 30, 31, 30, 33, 34,
      33, 36, 33, 30, 36, 36, 30, 37, 30, 29, 37, 29, 27, 37, 27, 23, 37, 37, 23, 39, 23, 21, 39, 21, 40, 39, 41, 39,
      43, 39, 40, 43, 40, 44, 43, 45, 43, 47, 43, 44, 47, 47, 44, 48, 49, 48, 51, 48, 44, 51, 44, 11, 51, 11, 12, 51,
      51, 12, 53, 53, 12, 54, 12, 8, 54, 54, 8, 56, 56, 8, 57, 8, 16, 57, 57, 16, 7, 16, 18, 7, 55, 52, 50, 50, 52, 46,
      46, 52, 42, 42, 52, 38, 52, 7, 38, 38, 7, 32, 7, 18, 32, 32, 18, 35, 18, 19, 35, 35, 19, 25, 25, 19, 17, 19, 20,
      17, 20, 22, 17, 22, 24, 17, 24, 13, 17,
    ],
    values: [[
        10.023530006408691, 0, 0, 11.011764526367188, 0, 0, 12, 0, 0, 0, 0, 4.9882354736328125, 0.9882352948188782, 0,
        6.023529529571533, 0, 0, 6.023529529571533, 4, 0, 3.0117647647857666, 4, 0.9882352948188782, 0.9882352948188782,
        4.9882354736328125, 0, 3.0117647647857666, 3.0117647647857666, 0, 4, 3.0117647647857666, 0, 3.0117647647857666,
        4, 0.9882352948188782, 4, 4.9882354736328125, 2.023529529571533, 4, 0, 0, 0, 4, 0, 3.0117647647857666,
        3.0117647647857666, 0, 2.023529529571533, 4, 2.023529529571533, 2.023529529571533, 0.9882352948188782,
        0.9882352948188782, 0.9882352948188782, 3.0117647647857666, 0, 0.9882352948188782, 2.023529529571533,
        2.023529529571533, 0.9882352948188782, 2.023529529571533, 0.9882352948188782, 2.023529529571533,
        2.023529529571533, 0, 3.0117647647857666, 0.9882352948188782, 2.023529529571533, 2.023529529571533,
        0.9882352948188782, 0, 3.0117647647857666, 0, 0, 0.9882352948188782, 0.9882352948188782, 0, 0, 0, 0,
        2.023529529571533, 0, 0, 3.0117647647857666, 0, 0, 4.9882354736328125, 0, 0, 4, 0.9882352948188782,
        2.023529529571533, 4.9882354736328125, 0.9882352948188782, 0, 6.023529529571533, 3.0117647647857666, 0, 0,
        2.023529529571533, 0, 6.023529529571533, 3.0117647647857666, 0, 6.023529529571533, 2.023529529571533, 0, 0,
        2.023529529571533, 0.9882352948188782, 4.9882354736328125, 0.9882352948188782, 0.9882352948188782, 4, 4, 0, 0,
        2.023529529571533, 2.023529529571533, 4, 3.0117647647857666, 0, 4, 2.023529529571533, 0.9882352948188782,
        4.9882354736328125, 4.9882354736328125, 0, 0, 3.0117647647857666, 0, 4.9882354736328125, 4, 2.023529529571533,
        4.9882354736328125, 3.0117647647857666, 0, 6.023529529571533, 6.023529529571533, 0, 0.9882352948188782, 4, 0,
        6.023529529571533, 4.9882354736328125, 0, 6.023529529571533, 6.023529529571533, 0, 6.023529529571533,
        6.023529529571533, 0, 2.023529529571533, 4.9882354736328125, 0.9882352948188782, 4.9882354736328125,
        4.9882354736328125, 2.023529529571533, 0.9882352948188782, 6.023529529571533, 0, 4.9882354736328125,
        6.023529529571533, 0, 4, 4.9882354736328125, 0.9882352948188782, 2.023529529571533, 6.023529529571533, 0,
        3.0117647647857666, 4.9882354736328125, 0.9882352948188782, 2.023529529571533,
      ]],
    data: '445241434f020201010000003a3d003d0d02352603210116fffff46dd63dfd9f66a93d7bfa2cedda346fbba65a0cff013301ff0000010009' +
      '03000002000101010280025d199ff109c10b29050d049760033502f10297bc036060a360ff4f603b944065882b78f39f786700d773c17197' +
      '8e199dc88682547292017f5ebff0da2837e993688a7c85014e0731efa7fad1999d50ac6915bb91fc395c8500000000ff0000000000000000' +
      '000000000000000000404108',
  },
  {
    name: 'nonmanifold speed 8', mesh: 'nonmanifold', speed: 8,
    features: ['depth-first traversal', 'difference prediction', 'per-vertex attributes', 'quantized encoder', 'standard edgebreaker', 'tagged symbols', 'wrap transform'],
    faces: 7, points: 15, ids: [0],
    reference: 'b487c6728b73a885aaad14da73979dc84a1c7c084914641d31c6516720ffcee0',
    indices: [0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6, 8, 9, 10, 11, 12, 13, 13, 12, 14],
    values: [[
        4, 1.0009770393371582, 0.6995603442192078, 4, 0.0004885196685791016, 0.19931606948375702, 2.999511480331421,
        1.0009770393371582, 0.5002442598342896, 2.999511480331421, 0.0004885196685791016, 0, 2.999511480331421,
        0.0004885196685791016, 0, 2.000977039337158, -1, 0, 2.000977039337158, 1.0009770393371582, 0, 1.000488519668579,
        0.0004885196685791016, 0, 0, 0.0004885196685791016, 0, 1.000488519668579, 0.0004885196685791016, 0,
        0.5002442598342896, 0.0004885196685791016, 1.000488519668579, 0.5002442598342896, -1, 0, 1.000488519668579,
        0.0004885196685791016, 0, 0, 0.0004885196685791016, 0, 0.5002442598342896, 1.0009770393371582, 0,
      ]],
    data: '445241434f020201010000000f070007000003dff717ff02444001ff000001000903000002000101000c0345041f991925220509798bf781' +
      '01002033fe07409a001000ccf8ffff65fbff1f0000fc1f00feff0f40ff010000fc070000fc0f80ff01080000fc0f000000fe0f0000fe0f00' +
      '00000000ff07000000000000000080bf00000000000080400b',
  },
  {
    name: 'scatter speed 8', mesh: 'scatter', speed: 8,
    features: ['depth-first traversal', 'difference prediction', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'standard edgebreaker', 'wrap transform'],
    faces: 90, points: 270, ids: [0],
    reference: '0013546974c724b29afe408adedd44b4828171580ac0575249cdc65e4abb9f6e',
    data: '445241434f020201010000008e025a005a000022ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff3fff02' +
      'f74601ff0000010009030000020001010104c00203b8142828280714071414141428280b141403143c28133c28ed02ed024504a503140314' +
      '3c2814072803283c03141414283c14032814283c28143c3c64783c28050afd04910325027f1d071d07631417290303f50383780328ffff33' +
      '14b00396f92b86c852ae334e166994e3cb3da046df43b57acacb5d88e7e2ce9e93b7ab65d1bb60d4d34ca4cdaf40a03482d3452df5d81ebd' +
      '0db16121a6e5ee031aa76e34d5c1b92cd91e9a60a56babcc794f09eb644a1abb7110fb96e9cd92cee1f180c453542212a677be09c754fb96' +
      'e9afe0a7ab90717a570bd821b39ec6d23a1a009864b84b73ba5a328aa3217c29a4eb971a7017dbedf057be20417468a30f008c81e54e9a81' +
      'e547459465c3a69a07dbede93f2960ffa2d65bae3e8617dbe6669d9a366c6cdeb585dd12dc33854a17d5131d7c1f4903a78559218238a4c5' +
      '3d635edce887ee15adbb94ff8634efe86228f5b20f1144248586bdfce8875305592182e22d75e2b316fb86e597db8662c811b279c36fbe42' +
      '0be1e8da3fef18179c0af373a2abc17f7349126784be7acacbf1eec3b34dccbef7d25d7ffb23f3b5e21bb2632e5223e94bcfa017ebe6ea88' +
      '390119584fdb96e97eb60943829057882b997f2884acab2dac33acfd54f00b115fb76ebb9519c72fa08b9df43cf13a005fe796a1a6af6782' +
      '1537b02b3202c6e7da0487949afaf7d2c2c414c7253507e4e12672cb1e29b7f523af6338a6fafc0a02608000000000ff0300000000000049' +
      'ccccbd000000009a9939400a',
  },
  {
    name: 'cylinder speed 5', mesh: 'cylinder', speed: 5,
    features: ['depth-first traversal', 'difference prediction', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'wrap transform'],
    faces: 120, points: 93, ids: [0, 1, 2],
    reference: '88342c747437f1ae57a1cf742f75253b883ea366e0cc01a245626dc0de4d3196',
    data: '445241434f02020101000000437802780400205fd7755dd73e555555ad3e555555d5aa3e55555555adaa3e00aaaa5a00aaaa00ff0111dd0f' +
      'a6de56588ea4e6466dc05356958881dd0fa6de56588ea4e6466dc0535695888103ff00000001000101000100090300000201010903000103' +
      '01030902000202010101000f03091599081f810ae9011114e90115b05c7a3f10cfff65d0bcdda80810ddec90378d6f80ffffff0f002611ff' +
      'ffff9408000080c8da01a044209a4400000000a9dd000000da2e009044810893080000b07600241100a2440180edb25d004089febfff5fbb' +
      '1101000080ffcf7601000050a200a076d92e00904401000058bbb50b0024d1240a006ad7da05000020890200db55bb008012058000c0da0d' +
      '8080a0760100259a440180ed5abb00000024510050bb8028890000000000a044250280ed0000801295080000000000401295080000204a04' +
      '00db010000250200000000ff3f0000000000bf000080bf000000bf000000400e0003010102ff07812fffff1fb901c33907ffffffffff0b09' +
      '01ffffffffff0f7904c3b901ffff1b582240a597e47ed2cc25d227d5f84588210ed3ba7665b2df71e6f8846c7091df23320e87ff030000ff' +
      '0100000a010101000d03dd25d1041bb01102951214eec21a9ce34478dd37679dc942b4db6b14c46c8000f8ffaafa7faa0000084000080200' +
      '4200080188008400800402b3ff673700fa3f0088e87671d78806c0ed6ed7888ee876dd6e008c28776d97880680ed7297888a28778de8ffd9' +
      '0d80fe0f0022ba5ddc35a20170bbdb35a223ba5db71b0023ca5ddb25a20160bbdc25a222ca5d00000000ff0f000000000000000000000000' +
      '803f0c',
  },
  {
    name: 'icosa speed 6', mesh: 'icosa', speed: 6,
    features: ['depth-first traversal', 'difference prediction', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'topology splits', 'wrap transform'],
    faces: 180, points: 101, ids: [0, 1, 2],
    reference: 'a29fc29e6866766a08cc41514cb9d115d2f8a504ddd73c141b561f4330fc6269',
    data: '445241434f0202010100000065b40100b3010801100e01307fd3b74ff579b4aad6755daaa5ada7aaaaaaaaaa2d2dad2a55aaa5d5d2962a55' +
      'aad4532d2dad2a544b4b4baba594a20101011001ff000003000903000001090300010309020002020302010101000f23f906510d61257104' +
      '4501a418206f4a97415d794dc009b76029dd5931b27ed17ecdf55f88aa2a686982505598568200404a554302a8a9f8f943537bed07004080' +
      '00ece58f00604a2fea28d3669b6d56a8fe87403300d1b4669b6dde0f0060ba1f01c0943f35d599006c2a7efe0000a66c0e000186a050fddb' +
      '6cb3cd34d34c3375f6d22b0098f2a7669b6d9e99669a675a330011e1a0fa9f29cd005473cd361f34ff43a8d97f684af3cc34034009a680bd' +
      'f6435398f20700046073005200004c100000fe35d5d97e6a2a7e01d0d45efc010060bf0060ba9f9aea8c3f2a604c2598ff211c74006c0ec0' +
      '4bf9230000fc0100e02fa05e010278e97e04f0d2fe00e0a5fb11c000d61c80fc13e1a02a00002558d37af1470080fd0078e97e689a33fed4' +
      '34fc02a069bdf60300007f01bc943f35cdd97e54a0984cb0de79a903d05f40bdf643539b6bb6d9de79a903b01f004cf9230065d2ab3a36db' +
      '5c330060ba9fea28735e35db5cf34c6bf69f622a41159829cdfe5373cd350be0a5fba14e32e76573cd35c3743f02d0197f6a6a4c26a80234' +
      'd33c73cd0034d383ea9f08f35257ef7e04f0529afd67a60acd3f116caeb96636076000fc0500d80f000000000000ff3f00000003010105dc' +
      '0739028bf40b7d03f403f427a423a48d080ff43f450117a4271105f403a45339020f5013e90117f463a4d3501750ffffffffff7b50ffff1b' +
      '505b50fffba417f413500fa453a403a489022795010b5007e9013f500f8908a42345012750039501c1040bf4786c020748b37b9456784008' +
      'b604eaa9ab67f66e5c0e077e7ea58a6cfd27eea8cbb4dcfbd0c65d8b29d183e563404f33393d66006c2b32c668151d7a10007eb27c414950' +
      'dac6f99fe4dd587d95347af5b505a35c13461e89c2d2b131ce7dd00b3fbc3cd985724780b9f255728b1d5390e9ec9bfe04ce69d980ff0300' +
      '00ff010000010101000d0345010bb505e901ad0c7d10f10d11052d03cd032590c10705f03b4d85cea9157872c590505ea3bbc15998328171' +
      '4ab56ab8cc09587fbc7f3f9f7479e9c7450800db00b800a1c0022ab1507951326be5a7e505b0a0028802dc021b0638de4a4e4595f967ac2d' +
      'ee65a2546984bca86b746c696152aba5e8856c0fa17028ff19380be845bf160780d2001cadc5d2f06b718cb238514b0be805908133ff5992' +
      'ab672b6939f2a501f3eb84805b5c9132fd0a00fc4a1c5a440d00445f9132fd0a0052130700f5ff2d009ee818876ea1f8e59992b29e5c9f60' +
      '26b62d7e7f06e45411720fa145c75d28b225ae1f07188a79693cea63a846ece5e7c8acc602a898a224b5625a8001a0020b00000000ff0f00' +
      '0010bc7abf10bc7abf10bc7abf10bcfa3f0e0a000000001072843d557e853f0c',
  },
  {
    name: 'box speed 5', mesh: 'box', speed: 5,
    features: ['depth-first traversal', 'difference prediction', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'topology splits', 'wrap transform'],
    faces: 48, points: 54, ids: [0, 1, 2],
    reference: '917b1beb0377646290705de9c2ddf82ab6f32ef0c30c07378a170986066275da',
    data: '445241434f020201010000002030023004012710010eefd3ea9f3555d575a996aaaa522dff0111c009c0afe6b4a3e1c6de80c009c0afe6b4' +
      'a3e1c6de8003ff0000000100010100010009030000020101090300010301030902000202010101000f03012c2f01140600f010cd1f86ff3f' +
      '00f0fffbff0080ffdfff0300000000f0ff0300000000d0ff83010080ff1f0000000000f4ff04fa7f0000004000000000ff3f00000000e8ff' +
      '41040000000000ff3f0000000000bf000000bf000000bf0000803f0e0003010102ff07413bfffffffffffffff76102c901ffffffffffffff' +
      'f398096e3704941f39773f84ff030000ff0100000a010101000d03692f27991008b4e3e7baedf83e86fffffffefffffd0f0001d0ff000000' +
      'fdfffffe8f00fe7fffff3f000880ffdfffff0f0002e0fff7ffff038000f8fffdffff00200000000000ff0f00000000000000000000000080' +
      '3f0c',
  },
  {
    name: 'holed metadata speed 5', mesh: 'holed', speed: 5, metadata: true,
    features: ['depth-first traversal', 'metadata', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'topology splits', 'wrap transform'],
    faces: 192, points: 130, ids: [0, 1],
    reference: '1feb816316d99f88bb6af244887586067238492fe4df293eb8e4ff800ae70314',
    data: '445241434f020201010080010001046e616d6508504f534954494f4e00030967656e657261746f72137a6f727a6120647261636f20766563' +
      '746f7273057363616c6508000000000000d03f0776657273696f6e0407000000000078c00101c0010a01bf01170136effa745dbbae4fd735' +
      'adaa3e5555adaaea535555adaaaa3e555555adaaaaea535555554f555555f5a9aaaaaa6a555555559faaaaaa2aff0111f80988b45fa23855' +
      '69c88002ff00000001000100090300000201030902000102010101000d0b1101990135031109250a251a350b11010388264d9585c36431c2' +
      '0921495c8c47cd7989e36e1efa52295206c3e57a8fce05e01b6806a1f93fa5cc8c24ff1f731233cb4c0b0000ee0201bc00400c00f40200ef' +
      '00c0140040292000038007019b00c002015101c00098158007403e008c00500a022200e01920401b00c038206000d00900200800a00800d4' +
      '028800c051004003e10402ea0104540510e021004014000f800d00e000806001000f04c40102400400800302260100a40400202700005900' +
      '007c00000001002c0b003400c002806700e02910180508301180808200027580800900480700a804001d00cc00006500807f01403f00a008' +
      '20c02880000601e00870110080b600006c0400d4002008006a402006404200ab000012109005000001802200000400c40a00c00200e40300' +
      'e00300fc0700140b00c2010014002c0300d80500100400602000000501003402002c00400d00c02200817b00006b80804800400600100058' +
      '0400f0050030100000820100d20100d405002a01002c03001700ca0100f90100000000ff0f0000000000bfd034c9bd000000bf0000803f0c' +
      '01010101038008253431047104ffffff1f408040ffffffffffff5b4040ffffff2b3d0140ffffff2b4027a2725381d6c0141e67ad5ceb8150' +
      'c944f1c70c19c383577fa7eecac4b9eb66d64a7040ffcc8f8000000000ff03000000000000000000000000803f0a',
  },
  {
    name: 'holed unquantized speed 5', mesh: 'holed', speed: 5, bits: {TEXCOORD_0: 0},
    features: ['depth-first traversal', 'generic encoder', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'topology splits', 'wrap transform'],
    faces: 192, points: 130, ids: [0, 1],
    reference: '5888c440a099388b6b73f39205f1acd99bf7efc4b3dd67566f77872df8f8635f',
    data: '445241434f0202010100000078c00101c0010a01bf01170136effa745dbbae4fd735adaa3e5555adaaea535555adaaaa3e555555adaaaaea' +
      '535555554f555555f5a9aaaaaa6a555555559faaaaaa2aff0111f80988b45fa2385569c88002ff0000000100010009030000020103090200' +
      '0100010101000d0b1101990135031109250a251a350b11010388264d9585c36431c20921495c8c47cd7989e36e1efa52295206c3e57a8fce' +
      '05e01b6806a1f93fa5cc8c24ff1f731233cb4c0b0000ee0201bc00400c00f40200ef00c0140040292000038007019b00c002015101c00098' +
      '158007403e008c00500a022200e01920401b00c038206000d00900200800a00800d4028800c051004003e10402ea0104540510e021004014' +
      '000f800d00e000806001000f04c40102400400800302260100a40400202700005900007c00000001002c0b003400c002806700e029101805' +
      '08301180808200027580800900480700a804001d00cc00006500807f01403f00a00820c02880000601e00870110080b600006c0400d40020' +
      '08006a402006404200ab000012109005000001802200000400c40a00c00200e40300e00300fc0700140b00c2010014002c0300d805001004' +
      '00602000000501003402002c00400d00c02200817b00006b808048004006001000580400f0050030100000820100d20100d405002a01002c' +
      '03001700ca0100f90100000000ff0f0000000000bfd034c9bd000000bf0000803f0ccdcccc3e0000003f9a99993ecdcccc3ecdcccc3ecdcc' +
      'cc3e9a99993e9a99993ecdcc4c3e9a99993ecdcc4c3ecdcccc3e9a99993e0000003fcdcccc3e9a99193f9a99993e9a99193fcdcccc3e3333' +
      '333f0000003f3333333f0000003f9a99193f9a99193f3333333f9a99193f9a99193f9a99193fcdcc4c3f0000003fcdcc4c3f9a99193f6666' +
      '663f0000003f6666663f9a99193f0000803f0000003f0000803fcdcccc3e6666663fcdcccc3e0000803f9a99993e6666663f9a99993e0000' +
      '803fcdcc4c3e6666663fcdcc4c3e0000803fcdcccc3d6666663fcdcccc3d0000803f000000006666663f000000000000803f00000000cdcc' +
      '4c3fcdcccc3dcdcc4c3f000000003333333fcdcccc3d3333333f000000009a99193fcdcccc3d9a99193f000000000000003fcdcccc3d0000' +
      '003f00000000cdcccc3ecdcccc3dcdcccc3e000000009a99993ecdcccc3d9a99993e00000000cdcc4c3ecdcccc3dcdcc4c3e00000000cdcc' +
      'cc3dcdcccc3dcdcccc3d0000000000000000cdcccc3d00000000cdcc4c3ecdcccc3dcdcc4c3e000000009a99993ecdcccc3d9a99993e0000' +
      '0000cdcccc3ecdcccc3dcdcccc3e000000000000003fcdcccc3d0000003f000000009a99193fcdcccc3d9a99193f000000009a99193fcdcc' +
      '4c3e0000003fcdcc4c3e9a99193f9a99993e0000003f9a99993e9a99193fcdcccc3e0000003fcdcccc3ecdcccc3e9a99993e9a99993ecdcc' +
      '4c3ecdcc4c3ecdcc4c3ecdcc4c3e0000003fcdcc4c3e9a99193f9a99993e3333333fcdcccc3ecdcc4c3f9a99993ecdcc4c3fcdcc4c3ecdcc' +
      '4c3fcdcc4c3e3333333fcdcccc3ecdcc4c3e0000803f9a99193f3333333f3333333f0000803f3333333f3333333fcdcc4c3fcdcc4c3fcdcc' +
      '4c3fcdcc4c3f3333333f3333333f9a99193f0000803f0000003f3333333f0000003f0000803fcdcccc3e3333333fcdcccc3e0000803f9a99' +
      '993e3333333f9a99993e0000803fcdcc4c3e3333333fcdcc4c3e0000803fcdcccc3d3333333fcdcccc3d0000803f000000003333333f0000' +
      '0000cdcc4c3fcdcccc3dcdcc4c3f000000006666663fcdcccc3d6666663f000000000000803fcdcccc3d0000803f000000000000803fcdcc' +
      '4c3e6666663fcdcc4c3e0000803f9a99993e6666663f9a99993e0000803fcdcccc3e6666663fcdcccc3e0000803f0000003f6666663f0000' +
      '003f0000803f9a99193f6666663f9a99193f0000803f3333333f6666663f3333333f0000803fcdcc4c3f6666663fcdcc4c3f0000803f6666' +
      '663f6666663f6666663f0000803f0000803f6666663f0000803fcdcc4c3f6666663fcdcc4c3f0000803f3333333f6666663f3333333f0000' +
      '803f0000803f6666663f0000803f0000803f0000803fcdcc4c3fcdcc4c3f9a99193fcdcc4c3f0000003fcdcc4c3fcdcccc3ecdcc4c3f9a99' +
      '993ecdcc4c3fcdcc4c3e',
  },
  {
    name: 'noise speed 5', mesh: 'noise', speed: 5,
    features: ['depth-first traversal', 'integer encoder', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'wrap transform'],
    faces: 80, points: 61, ids: [0, 1],
    reference: '096a9ea3676b53642fd4ffb2820b2511aac865a067a39a6845ca53f786ebdf51',
    data: '445241434f02020101000000355001500800177fd63deb9b3eea51cf53d5a245eb4d55b568d1b2b6aa0aff0111ed0768ddbb0b38f95202ff' +
      '00000001000100090300000201040502000101010101000f2b09067508192f6d020a604554f341d3b2a6c84fbfd2ffff2bfdb4fe1f8b0200' +
      'fabf24723000a01943c247d47f1e2100e8368e10003463000000067a2406c083090a000f8630000215610040af944400208e7ac5470461e0' +
      '1e008084011089423d66004074ef950020c2847a004058ff914490b0db008047e86d00c023848400a0db444200d08c01000018e882020084' +
      'fd8f247a84de060040c26500003eeda70500cec019000051eb9592d8958f1000741b47080034b3a80500cba02b25b12be11eb77b84dd0600' +
      '4042af28891e4ca0000061510f00081314001eec7f1e1124f43600e0112e0300206acd0c00a0ee8f1000c0bd0088c4a1feb4db6e19404200' +
      'e06da23b0030336d0f003cc2810e00000000000000ff3f0000000080bf000080bf000080bf000000400e0101010019430d01033504350419' +
      '024d06e512451b1395bdd0389ba1469d391dfe5392dbb1d448df8194d8d20415006b04ea590ac0ec5a9d3500302d4ada048cb97d71019c6a' +
      '63331100f825699a37008c74e101082401c0dd064098f3b2670240c006b14f03001182338907c0279ceed50500d3f0b2a60000bcdd1bb400' +
      'd053b45fbd008c35d59b0400b8d41910c05fa7365200cf165d1802c03d97291800c095ba7507d0a080ac220140d395972200ac54d9e11e00' +
      'db3fdecc001689e950019009b65b4f00693298990100cf38a08d0500d27bc9b70b0093aad2f20500f83472ae0a40c3fba70553e7873a0000' +
      'deb17c4a01902fc5a9a000505a47410c800c4965da054000509fce02b0d66e0d2600ac5c7d971700ffc8acf20c0088d7d3c50100a0aae26c' +
      '090034ebe12c0980d5b7ea9903c01c46e21c030058caa559005b1995ba12006d3fad97140033edc6ac08c0f814e6aa060012f3d7000091e6' +
      'dced02e0e7542f03345f80eb5b000cabcc7d350038e376f403c06df97c3003e0608d1d2500003d000000d8cced00',
  },
  {
    name: 'reordered speed 5', mesh: 'reordered', speed: 5,
    features: ['depth-first traversal', 'difference prediction', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'wrap transform'],
    faces: 120, points: 93, ids: [0, 1, 2],
    reference: 'd3ae5ef57a17acf9386a388c1cbbf67f54419cddcd87f4763e640aa6cd59823b',
    data: '445241434f02020101000000437802780400205fd7755dd73e555555ad3e555555d5aa3e55555555adaa3e00aaaa5a00aaaa00ff0111dd0f' +
      'a6de56588ea4e6466dc05356958881dd0fa6de56588ea4e6466dc0535695888103000100010100ff00000101090300000301030902000102' +
      '010009030002020003010102ff07812fffff1fb901c33907ffffffffff0b0901ffffffffff0f7904c3b901ffff1b582240a597e47ed2cc25' +
      'd227d5f84588210ed3ba7665b2df71e6f8846c7091df23320e87ff030000ff0100000a010101000d03dd25d1041bb01102951214eec21a9c' +
      'e34478dd37679dc942b4db6b14c46c8000f8ffaafa7faa00000840000802004200080188008400800402b3ff673700fa3f0088e87671d788' +
      '06c0ed6ed7888ee876dd6e008c28776d97880680ed7297888a28778de8ffd90d80fe0f0022ba5ddc35a20170bbdb35a223ba5db71b0023ca' +
      '5ddb25a20160bbdc25a222ca5d00000000ff0f000000000000000000000000803f0c010101000f03091599081f810ae9011114e90115b05c' +
      '7a3f10cfff65d0bcdda80810ddec90378d6f80ffffff0f002611ffffff9408000080c8da01a044209a4400000000a9dd000000da2e009044' +
      '810893080000b07600241100a2440180edb25d004089febfff5fbb1101000080ffcf7601000050a200a076d92e00904401000058bbb50b00' +
      '24d1240a006ad7da05000020890200db55bb008012058000c0da0d8080a0760100259a440180ed5abb00000024510050bb80288900000000' +
      '00a044250280ed0000801295080000000000401295080000204a0400db010000250200000000ff3f0000000000bf000080bf000000bf0000' +
      '00400e',
  },
  {
    name: 'knot speed 4', mesh: 'knot', speed: 4,
    features: ['depth-first traversal', 'difference prediction', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'tagged symbols', 'topology splits', 'valence edgebreaker', 'wrap transform'],
    faces: 1024, points: 585, ids: [0, 1, 2],
    reference: '556fa67a5ba81779539c2cacdd252f46f373ff1280e8c864ebb94a45b279201a',
    data: '445241434f020201010000028004800802ff070902f5071105a40703010110ff03d49e4af4376cab5a3fac890e643d86a54d2422c6d44fab' +
      'd74fabd74fabd74fabd74fabd74fabd74fabd74fabd74fabd74fabd74fabd74fab5bb562800d010205037922039d18ed040412d4cb730c00' +
      '0303ad0a553503ede1baffea3e3a010205071d016139850506b01658917fb2ae030102050bd93f28040a62d980fd03010101014001000003' +
      'ff0000000000010100010009030000020101090300010301030902000202010101000f1f60e101610a4125010e032067b0318d6f8a3d69ca' +
      'a8b7e69a65bd602c25b4be808090bd4ed56db3c9f1592fbb5e0b2b9f26a22666b515d2b4a6066566eeba5b180f288a852cd5f81d70cfa50c' +
      '4c529cb64f40b3ce5e07244029e20b61925ad9ea07427858e271611700988210c079f278fe3f846f1a84292406b77f540f7e4de40d804584' +
      '2ea2681fa61d76562143a0b52b0d2e34905998fce0aac23caac2e83ea2842ba1e4b0d90cb2ee3087b74cb533281201097724a1bb7e29ed42' +
      'ab53f7716e1b1df0dce0a522b57d2d1e26eaab8edb7dcc1a8b0991c3280f8a898b32f20b658c480d8665de5b1c5cec2184731929588c841f' +
      'b06a04cedaf44090a13c4e24e7a03d173baa541fecdce00c23af951fb8118f3083a122193031919229caa142505d536b0e193868222ecacb' +
      '45ea540812f62247523195a59ede46570eb448fb56dbc569aaa2b88e19700683911a0a0606b52fd0459e085c9026448aa46e943471517283' +
      '83aca3b696fd639bb9e1a94df6959646ede1aa5674004bd6e7474d33664387f4598005c123e04595d87be1f3fa22c5ffdd66a62ed5793e61' +
      '69bd1a2ed23f9ede0214abe1129ce7c3789aa87b9f073aa6d51e1fb411ddde5f89efd60921681f20dbaa8f0dea087097854568efdf490f9f' +
      '36c7e74079e9ca45e6f171c9f60719a3038103749fc4b4e5242379b968db83d5be174ee5c4d7f4b738911e544cbcb308bad45b8872e383ba' +
      '5ca0880f2e46de5a7cf8b9cdf2846ffad0356a6415a9f9e9e1a9f4e456c393be01c4d5c01155aca6a88d77f4444bab81f01ca671bb537fdf' +
      '9f39372c7db961d7207810b3b8e0b1ffeed1ac9b838060a24e444353088da5b15128b86816a1abcca3ba896a880a9b113538ea0419ad228c' +
      '042862228330a9c6781d7962e25c1ba702ad07e8903f88d462c40e3d2931af87e3a05eb6585a7baf037e94d2c4c58e1b2132c377d6a5b327' +
      'bbdf4b494d5b047911ac31d0575c3b2e93f46eda13396606f7a251a2504672dd384dc6db694edc181a040c60543551c752ea3b6ed7ba66ee' +
      'b8cfcaa8985964a11c3f09f0b7652b9bbb033f2d8391bf8128d4098189bfdd5fd82e9a941cd2b36d469e10280866fe748fe1b970d27278e8' +
      'd60235646bc2516e66707c8c250859028fbaddbc10aef1c6b8a141f3291620ec9add34b209866966e6d958f529f132b20030b210e60ae34c' +
      'ccafd1ea56ea256497988c73b2443f65fd35ddc25b1c2aa78b21141327687ec8eaebee82d7385356d70eb59149f60020ae5196c304b763f3' +
      '29b84e639e8364b4e00ae58b5bd03b35a742ebe05c5d45af7c34c4d07dd824d441c42d467994cbb50329889bef212845bd43dbc2bc480d09' +
      '39c908cbfe05f1a23513c9c3182393b690948470fb6540af592fb13c161c857560fabd07239e31abc3ab84b92103859bb3a5e263f0e11be3' +
      'babb4e781bf0c3e3966d2bd66057f3668dc2935d4358b44ec2d95accc1affe971b7ff7741a006d233f14ae5183050b8097e2063e74622a37' +
      'db8465e4e0c026d0a5b7693f5184749810240fa5c21a44587af340c82215d3cdb03a32502c9cc151aa570fd537124d705340e424b4d851be' +
      '0cf5a8f01db3259b94434146828b1f954b509b6adf349342f029f88b8938d3c38655df2458dbf777b11127bf9790733d6a88754f86157e31' +
      'b8bd0b5a4112f04fb097024cb2c3ae78845a411e67fd88c141615e0c50c90db3e20b7e274549d4d08033020b97587b135cf015efc05926e9' +
      '191c904662c1126d7f020cd261f9a580331251993ec5928609792c97928d25214c7f431250a93ec4c28608892c98820d02f5124076e92107' +
      '3be31e3f67020141160202a605882e49246165cc63e854a01f98406a66488b9917f9c0f5de584e860a78049c67c48d85cc8d8c607b6b4c27' +
      '49a53b1e48b60d137c3e7ee16d6f8ade7017c821c2de845b08444f3fefb2574572e80be5e0cf78509620f403ccf033175787d6b00fe1d5af' +
      '8950207a0362d89988c3c368e007efaeb3b517236f73c533f6dda1f495ed48b0be79e60b92bbd9e21cf32e51ee8a77384d6de14216e924cf' +
      '300b16ad39152803ea2a61da628823a1241a6a81a339670269c047349df838fd3094dbe812a3748fa62222d1532a2fe4f8835172634b9012' +
      '3e964aad048b793ca1f446ff57d10c7265f44f00c187d57027ca6ff89f15cb4057482f851076eeb7316ff548be7fb02ebae3c62fd343220b' +
      '7b08d78ee81b08f1c23b702cb3290ed144bef9af23da1cf7bc1da7907985164386a83b002fc2cd72e71b720889d7f2e5d10a202a7215567c' +
      'e37a8528510b4799a9766969225bc1c538c6a98814a5f09325302e282a72532efc4a00dcaa0b55e6910b43095e233bc5c2b0d433aebc80fd' +
      '1c25dcad7b0ffed183f76d2e6de9a4df26940da048212c2408f3cbe56c8b8efa6b525aee96b5f6630f5ecad55788bda29bc0d7eb12a36b41' +
      '0661a6609d85d9237a095ab85fa493aeefc146f8f73a191be07440be2ea233a9fa205c0481b373b100560749abb392c74d461833395ead54' +
      '62381ff833415d7cd4a48433a363d6fe9a86f421b1601c5637d211db61a16316e0bf73b58e2324b1cea422ae9443cd3c7500a1cbd7206728' +
      'd65ba7ecb1c365dc573a6e57b80bb5632cba52b96386e378cbeb603b844babe43d612db6c34ed37c22332c88ccb5af72e42356633fcc34ce' +
      '0ff2c280e871600f152698a7b71155784352caf6885a34bb9908234cd2cf482ac86128636b4484ef3b70457ae61db9007442d155c4f068d8' +
      '86070588457c061eb3e07348b155c6906820d4a20726d11ce4e580009e73b8f0d25d50a0e95dcc4474a097040a38cedf624b79e111026867' +
      '92d954f58bb1c501620ff3340de72255cb4a5e13d631e61609683dc6f33496142db75b4bae8f83a2842be23222a816fec6990c711d393f0a' +
      'ca11b248cb84e05acce8086897e65eed0603fc71c1d1e25f503e92bc64e9ecd98e30bf27571b2fee85281b3137c7226c2b0260df5120dbfa' +
      '39d4481d8ea2e310baf500aff7e88f6f0d9d4b17c1298464680ecd85f955db20a2e5032fa2865289d00bd1e1b82ecfea1b3c347d808123fa' +
      '0ef04e60f254e5698514bf59438eb23c6820777c0000000000ff3f0000b41bc7bf84afe6bf73c763bff7b366400e000301000b0b2007a0a0' +
      'c10d6101812f4680831ae6ed52655a77a54ad2d9acb56519d73f8dc70019d2a8fa1c11e6c3f3ebbbe87672d67721ca36cadbfb82cf3bf66b' +
      '55fbcb36d2686d10488a7bfa6d10e7bd95709c576d4e2f85318e8efcec0fa4742faeb80cd4b53c4f5bc181f115048ff210a75f44b23296bf' +
      '44fbfcf22331bc06cdd89b0b1ea9344c869e01cfbdf3e0f75d0dc784e8cd54d3cdb88e8fc8951cf807303f0111e45ccb76ccdb6edbfe25f8' +
      '1bc9bc34dadf00bd0dcddb60fdfb2f7702f640295fd3f66258ef323c39225381b0be3ef0d92f0fe5fe08e243edb999b6274e978fd25b7633' +
      'd25f23f307f717d0bf0002f43f3bdc8fc793db7233050cea5dfb42fc38234bc1a08e46f6eb094df930271be13d4249f7927a3e1b3fe23d42' +
      '49f7e28a7b5fc331229d6714f232ab83f432359d6714f232ab8384f2348047e5f432afdf3372248047e5f432afdf93f0200aea59eb42fc38' +
      '2343a1a09eb52ec48f3330092dcc4ccb42fe32324fd0c2ccb42ce42fe331f740cf46af3275f7410700f46cf42a53770f34f737df3a3fe234' +
      'f2f0ef72f3adf3234e235fbf2e22e626e7417c33d71323626e721ec437737b362ae52903c2fd3bbe23a3529e3220dcbf83b74173d832cbc2' +
      'f00fb23733872db32c0cff8079494fcfe2fa37213311ff394fcfe2fa372133416022dec50c8c73fc45f366e15dccc038c75f64df96eac994' +
      '946b2c06fa22a99e4c49b9c662940f12f9bed4e4b70c86cad993ef4b4d7ecb60c81cbd092a1486c58f0d37e426a85018163f76de88c741e2' +
      '437afb59bfde751c243ea4b79ff5ed589b2e6eb378034bafcfb3e9e2368b37b0b4fb3a2fef0da3750b319f90f2f2de305ab710f309298f7b' +
      'b55273ff8a36998f7bb55273ff4a369ec7d36062315213c8b41d4f8389c5484d2443773cfa87e171bb8f2b50c7a37f181eb7fbc4623538af' +
      '7fd3bab843233b83f3fa37ad8b3b44f2b3336c7393bb39f28721b3336c7393bb39f28311f32b1eb393bb3edc9f50f32b1eb393bb3edc5740' +
      '33e56aef742e79e83dd594abbdd3b9e4e1ea5bc31d7a8e65217be988c31d7a8e65217bd59fcf0d3b97a8d7b918defadcb073897a9dcbd0cf' +
      '3b8e39a6a5e4bbdc7dbbe398635a4abe8bd8c60756cddaddd1f4dfa9abeef7acdd1d4d471ef96112efdb256a6fcef86112efdb256aef8e34' +
      '5e8a5b2a8ae9b0cb8d97e2968a623af22263f581efc6a71d3adc587de0bbf169970eb4072b9288c3875d36e61eac48220e1f36d987579f8c' +
      '483ec54568ff4ef5c988e4535c84f6ef70ce0c8339c946e8de13e7cc3098936c44ef39c12dccfbe37c3c45ec77c12dccfbe37c3c05ed713d' +
      'ed8aefed744cc640fcd3aef8de4ec764ec2f8fcd90c0ed50d9e7241f8fcd90c0ed50d9e7100f4fc9631ccd56d4c97c2e4ec9631ccd56d4c9' +
      '7c2e4eca2450bf8ca831e1c9a44c02f5cb881a23be8ccfe7d34f4b1c37dda4f87c3efdb4c471f3ad0ad8ab53946aedc3ed06d8ab53946aed' +
      'e76dc7e46cf3703e61c8bdd593b3cdc3f98421f55e7b5f72d8b53dcb7b00b4f725875ddbb33c07418f8334399d9fb3fd15378f8334399d9f' +
      'b33d193097b3f938a197e37f223c97b3f938a197e33f2e289b5b2811b2f7952c4c9b5b2811b2f7d5426d2f41b30f0bbf4a6b23f91234fbb0' +
      'f0ab7445d60371734d525b037839d70371734d525b03383ef59bb033504e6753b839dd9bb033504e67537839d6375074f24e430e7f737c03' +
      '4527ef34e47038a20310742bc86aee33bf0310742bc86aee38885b003373872c4d3333bd05303377c8d2343ba853213239cfe3cbe047059f' +
      '3dff030000ff0100000a01010101048110213f4848ffef10ffff0310fffffffffffffffffffffff31010ffffffffffffffffffffffffffff' +
      'fffb1015e0e0246c8548706b742b3b70cad0d0f4effff3bfa700000000ff0f000000000000000000000000803f0c',
  },
  {
    name: 'ring speed 4', mesh: 'ring', speed: 4,
    features: ['depth-first traversal', 'difference prediction', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'tagged symbols', 'topology splits', 'valence edgebreaker', 'wrap transform'],
    faces: 1280, points: 640, ids: [0, 1],
    reference: 'cf99352e9fd4c0d9390bc41db539896ff514c8ca0c946c2bfba07d7fc68dbd0a',
    data: '445241434f020201010000028005800a01ff091002be091f0fee0603010110ff04d46269801701020503bd29037d13c902060d8ef4328480' +
      '1601020403e9025d14bd280696e0ac845080200102050701020126011807007ce2004d3c84b4040102050be53f1c043f933e81fd04010101' +
      '014001000002ff00000000000100090300000201010903000103010101000f1799091902091919130108180718a401741b4991c3e7ff521c' +
      'd456e25cbac5192dedbda86d23063ac053d9e5b0986dc7bd215c8c8c9b7b966b68930390d02a2677b45be5da4b99f9146e13d7738e26ab3a' +
      'd2c636eb3cf6b6152adc0b7e29faaa0f724653a647972abe0390b02c842f1b4ae6109835f211e5da097e3cedc4c3095724cec5e6db9c485e' +
      '30bba1af6e8be7da538840c5f85ca4930332a7934c084dd2235834dcf3d33384d7ce46a2ed3494f55ffa7fd1a8cd078d8aa0bd3e7e1780b7' +
      '5d47dcff0ac0c30130fe88b1fdd5ef9e14c0015b004e3dc08c554437722840736f0096830082173063004d63445f19addf9a8449eb0a0ce0' +
      '405f0032e001289901f80c01a8f889e84ce704d8104787aefa01901f03303f04902e01d85c809a016c32230ac870fdba5e4cda562dc74e13' +
      '1a0085cc00ac140660892000360401b0d106d0a204e0c124a243e912604bfe0e5b0348562b290010ed0240e72200267301701801d0de00d0' +
      '39003701e08646d489eefa373199f4aa488e6de7ae492bf80c004a630092e20260d614004174001c880080480420041d008713c00486882a' +
      '85488047653bbcef9d6c3fbb0028c400e0b70d00b9a30078dd06c06742001a2d00b82801d0ee00d04900f700e098467403f9faed989974a7' +
      '358e0de8ad499fe85fdf555f00a0c202c0961380c2860078660300d61380c11d800223000b180158700790f00470b821a24b4d116056b01c' +
      '9ad135d9a276018cc045d65a15009a2b0130fc0c80da830088d604a0b12b007140003c140220220ec0b909c02603d40b605b1a110c04d6d7' +
      '093f935e14c4b10f7d35692213d6c7c58d1169351480bc8b00448e03a0341640b90e00d40028e3c0e009b0e00e30811140058c002ab80344' +
      '780234741251a1380830ac400e8d69976c61b700ba50236bab0449ed8a04c0f13200720702703a1380c8af00e0fd0520eb32003b5c00db6c' +
      '000c640360a01640360fc02406cc1740231a112618d6b7044993b673c1b1170d35692f1bd6a7409911f1d3a100ccc50340b41700b28100e8' +
      '3d02c0f10100647500804c0700e01a706ca0e104184107b88108e087440041d0016e38014a028a68cc1b0418d613870ac5493637560097dc' +
      '91956481a478f5d3cffd1a00b10901e8dc09c0e15700d8fe0200f5180098ce00406c06d0810a20910f205912e09d12e09d0f60990aa09003' +
      'de0d80d18c881f0eeb43c0a8497ba1e0d88b429ab49d0aeb5be2d08830f904c0ef1700923b00e00c028067300020830200181b00b00e01f0' +
      '8c04f099018a062649801e6e802d8200d61004b0461b208b1260e7ab88662c4580597170e8527764c7f304b04c205936340090b60300b32c' +
      '0080e101002b12004da70008ca05c02c19802f1180aa053817d81401a69401f6e00122e101269901f60c01a66247bcff90008fbee050a59e' +
      '9035204600fbc401f0aa11804da20010aa0500cd30004b9a0158a906c0ad05d0bc03cc2b60b2408907946d0132ad016ea9016a6d0136f580' +
      'f2fe88ade71260cb4b1c3a9409b22ef409809b5700a4e40270e317800cc1000ed40250df02586702d89601f812604d603503ee9a00b5b800' +
      'd5b600d39c00b56640fec688ae6a4e800df771e84c9d00bc1005a0422980034201f4d803609e04808f0480df03509e0250dc0097035a2a80' +
      '443e80644980774a80773e80652a80c23323da6743019ad307d0d00768a00798d901a0cc02d05e0380e01a0004b700b87b00242780a680d9' +
      '0720920b609b0d80816c000cd402c8e601983c34a24b70013c74010016c02e01e0bc01400f0240e20f00106f00d04700381bc076809a0460' +
      '1307e01c088087420044c401383701d84405a022807b00f00600cf0800f70a00305600807102c07d01c073007002b819003a2900da2d00b8' +
      '6801c0450980766100d00680ce01b809007700f0940070b70000a30500182900dc19003c09001f807b01a07302a0bd02808b15005c2408c0' +
      'd80dc07909c0e602d40c609b0070e200a00b0120110800883800e824009c0e6037403d02b0790370fe03c043a90070ad0130300b207b0760' +
      'f202660ca0790028b500b4d90020c80600412e006e1f00490aa02760ee0188dc02d8a60cc04d24c0fb24c0fb1ec0f21440e106bc1c005301' +
      '18f201305302c04b02c0f301285301287280bb01ed1440226a000d32016a6f01aa6b01a637016acb80fc08a424a09a017a4e005b5b006a5c' +
      '006b4d005b33006f026c09ac7e017cba03cab50099d500b7d300b5b5009b79403905461520f500b32d00273580ad3500ae2d80261e606601' +
      '132380902db025024c2503ecbd0344be034c2e03ec15024cbdc006039c21001533001f3c00253c80a432009f22009520007969809a812912' +
      'a0671b606b2080350301acc906c89a04d899818b06304a001e6d002d8200d81004c0861b80eb0380ce9c002436e0d440b30930720e70f310' +
      'c08f8800829c03dc6c0294d4c062030c2780093a008e440042200200320bc05f77000a4f00061c206e60e80458680798b808a0c2450015da' +
      '01223a011a6e60c001c213c0c11d400223000b1501d4c408a0823bc08427c0020e0c3740740230b403505c0460e122000bed00129d000e37' +
      '40e0c0e009d0e00e10f113c0368900824004f0031de0861360c4069a1a70360148ce01701e02001211809073009c4d00931a606c60e10428' +
      '2909609136401641006b080258c30db02509d04303d30c5091003edb005c0301b01908804d3680d62400cf0c60347095038c19024c3103ec' +
      'c1034cc203442a03ec29024cb9c0d6025c2200553200df3b80e43b00e532005f2100d50b7095006f2a30ea01655b804d6a805a6b805b5b80' +
      '4c3ca0cc02e50a987780b91640b31a00771ac0b61680330f309bc05a026c1980cf04b0bd05b0ae05a0de04b0b5b03e2ebc9ab410208e8de8' +
      '9e492f2ab0be4e2e8d088664005900809e0ca01319c081c6008e6c803b05a0b807a01c0900cfc6b1052d33694e63ebb77b0ca0c65f00757a' +
      '00240100000000ff3f00003333b3bfcdccccbe3333b3bf333333400e0003010108ff077103580c18281818034c034c581858280340341868' +
      '0c4cc00c0c4003680318402818403407804c039807981807404c4003400740680c0c182807b4030c74030c3403340c034c0740030cb45807' +
      '3407280358030c03180358f4e818a80c800c98030c688003808c6901b428070c8c29010c0c010198030c070d010c0f980b0101138c170c0d' +
      '01338027741b800b980358570c0cffffffffffffffb70cfff35803d80bcc070c0fd827c033c01b0c13400b0c0f0c400c031803344c0c0c80' +
      '280c0c03288035019818039868078c18800c800cb4684018180c1818580f68073418031840030c4c030c1803400c03b40c03280718180c0c' +
      '744c070c03346868071834031874030c80070c583458400c0c4003400c0c2874184c0c4c34038074404034038c034c4c34402858f20800f5' +
      'fbde359a7296680529e2b2ab721a570ea39a7c73d003ce5b4b15eb2d0ced78ad998b7ec79e77d0f51d5bf7d99e29d717ae2af9bc8d21a8a4' +
      '353aff2eb363b260f1ba198c11c23f3a3c0933a7cd9cfdf96a7a1e0dcc57a6da4545d3c90fdb837e3d04cc6aacda432e42f54611c5223717' +
      'dc4f7285de0f04293c31c22e25fb6bdf558135b412f2dc88864d59df48b9bee1ca5141fc999e8b4d591bb9c6c6c4d025914473b8edf0b462' +
      'a6ec6ba72aed886263cdc418b57c9cea239374723dad799e898869b08f9a9f71762d91a7ae5e63661d9dae891b899a29f0824863b4ec18a5' +
      '729aeb6baa34fd82686fe8ece8b48098cb42bfbdc6c24f40fcecb2a64d59df48b9c6d8e250f7fba29e7f59aa4e370dffd4679de9f7bbff18' +
      '3fc3104739f9dd4d89e303ba4c3660e7c8fb727d36edce52a9ea41cfc1e60fd56f61d10bdc54a9ea4a6bfcb169b456e3aa1386cfca3d3a24' +
      '05a1d6bc16fabc4b87c1a2353a3cabeaae2705cda3f7047dc22d1749f7e9a8f117f8a4e7fcd123081c6df2fd03570e19a93f1a47322bd67a' +
      '7d8216571b9d1f10103b1b776b64da0d3e07ebb23379559c288db7d0bb0f3607eb8492785b9c208d3dbbd4e2f67c495ed29f03e06043f90d' +
      'f0c7f67c675816a013dc643f8a79b399a1a59ebb36b05d9be1eab33614d506ae5b215029134c7bed15a0fdcf537eb15649aa0e3b6f0cfffa' +
      '04e0477ed056494c4d0beed4a05b8c22ebc6cd3811eb076036739b9e5b8ce3c3cb2f13db07ab78d261f03dc594b81949185c26d97b791410' +
      '5890ae0d3b3f261689737b0d74b817f0f6e9fa5106bfd85caf108bf9f5c28cd2e863f0f834b2af1ba1f6d4d08b6d4728e882e1f265fc653f' +
      '442883eb8ded8a7322b4bce18c176216aa383c3401c46757a3ace9433bc08c6814048c183557715cd54d610adafde536696e0756dcb9404d' +
      'a0c60cdcfa206065fc41162a42218e1d796c6c8781e2fd38cc79c499cc4b775c231bf52a83d25d15ee0fa48f45c44235be13b452f0d8fed9' +
      'c85bd08fd2b829f9a4d98d666291238acbcd9c5d83d4c0b01b9dfd05c38c476023dbf82db8f9350b2625e12e6a2223eb77789d62d2f0a3f3' +
      '9246edd3cb13876e62194119ace1ae2858b3dbbf2552ddfcc04e935331213433468e724fac6263f0aa901ea8bf4f6eabf311f07f0c899587' +
      '0a4b45121aa17c81866f1891824d588d848df44a4f2b870fbb64f4579c6ccb9089fd5448fb9e7a6be34695ed5986b1654cc7d5ab055505d8' +
      '756ff1d28b1c5f190767cbc439ca758bcd60613673919e5b30b5dfddc7b8d46cd711c15e97878fcad1f6da895974810c773d417ebea99063' +
      '1d62969cba25346e3fad4ede5cf66e0c007d994a9acb03b32e83962b4b9608306b0bfcea6f248c1890603553ab0376568db9551f996a6bfb' +
      '38ed35608251c0b8b4c4fadfa98d052fd4cbbb0b13a5601c4c99f1b125f55ec480abce84d6d65d107dac77e149bebdbdcecf906ccc37e395' +
      '148b9c22bbe8870e04ea72395c479529bc211e0cdcc43c1a1b12f810a148a8404869b189cdab338678a578d2639f7534d784d93c7232e943' +
      '480c77197fd2eeae5bdef7ac46244990ff030000ff0100000a',
  },
  {
    name: 'degenerate speed 1', mesh: 'degenerate', speed: 1,
    features: ['constrained multi-parallelogram prediction', 'depth-first traversal', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'topology splits', 'wrap transform'],
    faces: 61, points: 58, ids: [0],
    reference: '79b3ec6606e2289e22f91809f9f4a14b2a6de13d2f204b4dda0c44d81cdf0e64',
    indices: [
      0, 1, 2, 3, 4, 5, 6, 16, 8, 9, 10, 11, 12, 11, 14, 11, 10, 14, 14, 10, 15, 16, 15, 18, 18, 15, 19, 19, 15, 20,
      15, 10, 20, 10, 21, 20, 20, 21, 22, 21, 23, 22, 24, 22, 26, 22, 23, 26, 26, 23, 27, 28, 29, 30, 31, 30, 33, 34,
      33, 36, 33, 30, 36, 36, 30, 37, 30, 29, 37, 29, 27, 37, 27, 23, 37, 37, 23, 39, 23, 21, 39, 21, 40, 39, 41, 39,
      43, 39, 40, 43, 40, 44, 43, 45, 43, 47, 43, 44, 47, 47, 44, 48, 49, 48, 51, 48, 44, 51, 44, 11, 51, 11, 12, 51,
      51, 12, 53, 53, 12, 54, 12, 8, 54, 54, 8, 56, 56, 8, 57, 8, 16, 57, 57, 16, 7, 16, 18, 7, 55, 52, 50, 50, 52, 46,
      46, 52, 42, 42, 52, 38, 52, 7, 38, 38, 7, 32, 7, 18, 32, 32, 18, 35, 18, 19, 35, 35, 19, 25, 25, 19, 17, 19, 20,
      17, 20, 22, 17, 22, 24, 17, 24, 13, 17,
    ],
    values: [[
        10.023530006408691, 0, 0, 11.011764526367188, 0, 0, 12, 0, 0, 0, 0, 4.9882354736328125, 0.9882352948188782, 0,
        6.023529529571533, 0, 0, 6.023529529571533, 4, 0, 3.0117647647857666, 4, 0.9882352948188782, 0.9882352948188782,
        4.9882354736328125, 0, 3.0117647647857666, 3.0117647647857666, 0, 4, 3.0117647647857666, 0, 3.0117647647857666,
        4, 0.9882352948188782, 4, 4.9882354736328125, 2.023529529571533, 4, 0, 0, 0, 4, 0, 3.0117647647857666,
        3.0117647647857666, 0, 2.023529529571533, 4, 2.023529529571533, 2.023529529571533, 0.9882352948188782,
        0.9882352948188782, 0.9882352948188782, 3.0117647647857666, 0, 0.9882352948188782, 2.023529529571533,
        2.023529529571533, 0.9882352948188782, 2.023529529571533, 0.9882352948188782, 2.023529529571533,
        2.023529529571533, 0, 3.0117647647857666, 0.9882352948188782, 2.023529529571533, 2.023529529571533,
        0.9882352948188782, 0, 3.0117647647857666, 0, 0, 0.9882352948188782, 0.9882352948188782, 0, 0, 0, 0,
        2.023529529571533, 0, 0, 3.0117647647857666, 0, 0, 4.9882354736328125, 0, 0, 4, 0.9882352948188782,
        2.023529529571533, 4.9882354736328125, 0.9882352948188782, 0, 6.023529529571533, 3.0117647647857666, 0, 0,
        2.023529529571533, 0, 6.023529529571533, 3.0117647647857666, 0, 6.023529529571533, 2.023529529571533, 0, 0,
        2.023529529571533, 0.9882352948188782, 4.9882354736328125, 0.9882352948188782, 0.9882352948188782, 4, 4, 0, 0,
        2.023529529571533, 2.023529529571533, 4, 3.0117647647857666, 0, 4, 2.023529529571533, 0.9882352948188782,
        4.9882354736328125, 4.9882354736328125, 0, 0, 3.0117647647857666, 0, 4.9882354736328125, 4, 2.023529529571533,
        4.9882354736328125, 3.0117647647857666, 0, 6.023529529571533, 6.023529529571533, 0, 0.9882352948188782, 4, 0,
        6.023529529571533, 4.9882354736328125, 0, 6.023529529571533, 6.023529529571533, 0, 6.023529529571533,
        6.023529529571533, 0, 2.023529529571533, 4.9882354736328125, 0.9882352948188782, 4.9882354736328125,
        4.9882354736328125, 2.023529529571533, 0.9882352948188782, 6.023529529571533, 0, 4.9882354736328125,
        6.023529529571533, 0, 4, 4.9882354736328125, 0.9882352948188782, 2.023529529571533, 6.023529529571533, 0,
        3.0117647647857666, 4.9882354736328125, 0.9882352948188782, 2.023529529571533,
      ]],
    data: '445241434f020201010000003a3d003d0d02352603210116fffff46dd63dfd9f66a93d7bfa2cedda346fbba65a0cff013301ff0000010009' +
      '030000020401010105800205249fc9045907e505c9049760037901d90197600760a360ff4f60328e8cc1412897e8def12e89f066c394ff6e' +
      'ec089a7e305e4618d837df4c5bc51e685efa0784695040a2e1759fda728a4a4c87257607142381188bc08110500430da1285030101300000' +
      '000000ff0000000000000000000000000000000000404108',
  },
  {
    name: 'cylinder speed 1', mesh: 'cylinder', speed: 1,
    features: ['constrained multi-parallelogram prediction', 'depth-first traversal', 'geometric normal prediction', 'normal encoder', 'octahedron transform', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'wrap transform'],
    faces: 120, points: 93, ids: [0, 1, 2],
    reference: '88342c747437f1ae57a1cf742f75253b883ea366e0cc01a245626dc0de4d3196',
    data: '445241434f02020101000000437802780400205fd7755dd73e555555ad3e555555d5aa3e55555555adaa3e00aaaa5a00aaaa00ff0111dd0f' +
      'a6de56588ea4e6466dc05356958881dd0fa6de56588ea4e6466dc0535695888103ff00000001000101000100090300000201010903000103' +
      '01030902000202040101000f036922dd021fc904810a8d09e90113cf82675e7f41e6a91731c56d7e0128cde82f81ffffff0f002611ffffff' +
      '940800008048ed0240ed024a2200000002f8ff000000000000f0ff0100b50b00b60b00f87f00502200f0ff010022000000f0ff51bb0050bb' +
      'ff0f0049f4ff00a044b50b00b69b440000005422000000da2e00d82e0004004a040000000100000282da0580da4d2200f87f250280ff0700' +
      '0094080000008012950800b60300004a04000000241100001d7306f25490fc9f812e6f0885cd59f54789aa82154904705b557814400480fa' +
      '754200000000ff3f0000000000bf000080bf000000bf000000400e0603010105e907812f81055761010361013b6101ffffffffffffffffff' +
      'ffffffff9f7103ff07b03b6101036101264065b1d5ccef5e201ad066547010bb65ba389673d69d3a916bf9ce884b8b992ba6c7363add80ff' +
      '030000ff010000ff023f470a050101000d03e106a50961010f61010d219107110211021cd170d762fa19db68216b8e74d476d636a9de7208' +
      '9476f5923cb79f8000f8ffaafa3fcb4c00647b17404a4e00700b80b67a01a8bcc4321300d9b2cc841780ca4b006402c06d4a4e00687b5213' +
      '00dca6e47452534a4e7901a4e47417404a4e77019cd49417404a4e7701a4e49417404a4e77019cd47417404a4e00700270adca4b0064cb32' +
      '1300d9b2cca41700cb4c7a01a8bcc41700cb4c7a01b0ccc41700cb4c00605b17c05d007701dc05501700ccfe9fdd00881020aaa0e188fe9f' +
      'dd00881020aaa0215700000001024c4600000000ff0f000000000000000000000000803f0c',
  },
  {
    name: 'holed speed 2', mesh: 'holed', speed: 2,
    features: ['depth-first traversal', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'topology splits', 'wrap transform'],
    faces: 192, points: 130, ids: [0, 1],
    reference: '1feb816316d99f88bb6af244887586067238492fe4df293eb8e4ff800ae70314',
    data: '445241434f0202010100000078c00101c0010a01bf01170136effa745dbbae4fd735adaa3e5555adaaea535555adaaaa3e555555adaaaaea' +
      '535555554f555555f5a9aaaaaa6a555555559faaaaaa2aff0111f80988b45fa2385569c88002ff0000000100010009030000020103090200' +
      '0102010101000d0b1101990135031109250a251a350b11010388264d9585c36431c20921495c8c47cd7989e36e1efa52295206c3e57a8fce' +
      '05e01b6806a1f93fa5cc8c24ff1f731233cb4c0b0000ee0201bc00400c00f40200ef00c0140040292000038007019b00c002015101c00098' +
      '158007403e008c00500a022200e01920401b00c038206000d00900200800a00800d4028800c051004003e10402ea0104540510e021004014' +
      '000f800d00e000806001000f04c40102400400800302260100a40400202700005900007c00000001002c0b003400c002806700e029101805' +
      '08301180808200027580800900480700a804001d00cc00006500807f01403f00a00820c02880000601e00870110080b600006c0400d40020' +
      '08006a402006404200ab000012109005000001802200000400c40a00c00200e40300e00300fc0700140b00c2010014002c0300d805001004' +
      '00602000000501003402002c00400d00c02200817b00006b808048004006001000580400f0050030100000820100d20100d405002a01002c' +
      '03001700ca0100f90100000000ff0f0000000000bfd034c9bd000000bf0000803f0c050101000b0379026906510c410fb910fc03ed047503' +
      '7d012e7c203bd754d800d5292d2ed5957a2767970d7d905610a4bc64c35b83bfd67fcc0f0415a34371b70c564880d3cf9732ffbfdcbc91b5' +
      'dcf2065203f018bc58c526954a5a100a6113202dc71cc78bbe41df02f63ff8f3e0ba2821a6c2de00f26cf5a1c473fd478c937c6187628bf4' +
      'f110d99669582c73da29f4cc3297c90cf3f283ccb43c0fc0f3b33200dcdfce009caf630bd07ceecdc05ccd8c900cd0e6fbb488d054235202' +
      '4f82ecc0424a80504aae6a992aa8c85dc006800e608038c9456c62007e0000000e071a34d847f39e8700000000ff03000000000000000000' +
      '000000803f0a',
  },
  {
    name: 'sphere speed 2', mesh: 'sphere', speed: 2,
    features: ['depth-first traversal', 'geometric normal prediction', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'wrap transform'],
    faces: 352, points: 219, ids: [0, 1, 2],
    reference: '51e64ba7e1b61c4772b3040b3a26a617537f12f7084659514597f69b7d0cb859',
    data: '445241434f02020101000000c301e00202e0020d005defbaaeebfab4aaaaaa4ff551558faabea9eaa3aa1e55f53c55556da9d2962a6d3d55' +
      '55d5962a6da9d2963e555555ad96d26a29ad967e4d555555b55a4aaba5b45a6aed5355555555a5284529aa5555555555a52845294aabaaaa' +
      'aaaa00ff0111ff03ee6880f41404d709fe0500d906014003f107fcc9c9c9b1b78003ff000000000001010001000903000002010109030001' +
      '0301030902000202010101000f1ff90103210d6d25810aa8542ab437cafde1c3fae8aae1ec1654532c37dac0d7923ad43aaa20dc84897a40' +
      'a33e44cb256a60d6e8ffbf80bfd2ffff2b655648c8bdacc1231410e102d0a2354212c63801e0a32400e025bf0980ad371e40987600b5b600' +
      '756d040000a8018070cb1952eee4af18f0f80014333e00c6b0020044e2240140020200006d6c31806ac248126bf001409c640110a184008c' +
      '955a00b4e81a00f8261c01c021ba1e52a0c05c5152f45a31042c1100e18a28000212510008044e00f87aaa00c00ab60800a9fd2600aef1c2' +
      '0058237792e40c9845f28b01607c6300189f46009a761a80190b0d80cbce0900e126170048497103e0c55c0c4939c4b9225038b462202267' +
      '8bec7635000434a000b8da7901b092f30280250c04406a230180df5f1600850e3700e6949200402e8d072066a024b99e141601130116d36b' +
      'b800b0c4800020a202014044c5058025321100e16a3700f6563e00a41e2500e025c10980adbb0840b8620c893588b82239715f31f92e6b91' +
      '44a10400f4ae0054c33000d56001b0d69da438f900404e81591cdf1800c8a790c5222a10004814202e3a2f4b0080de0f00a0cafbec2260d5' +
      '9e2ec29e5fe522fa7c5e1b3609bd0060497a0130bb2a03400460e522facc9e2ec29efaec2260353b0098570400c0b23ebbc857b1a78bb427' +
      '58b9c83ea3d786503a2f0056625e00d00ecb00f8c057b9c83eb7a78bb4e73ebbc85741c986e75d0900d0eb32e4453420009028f7168f5f0c' +
      '00e413914571da030039c548926aac0058c33000d66001a8d63d2439f900204e815724df1800c6a750c5242a10004414202d422f4b0070de' +
      '0f0000cbfbdc225fd59e2dd29e91ac2119050a80ab251000aa3d2f00a014002d92e060d522fbcc9e2dd29e61ac6124b1060081a61600096c' +
      '1200ce8be02d1200fadc2260e518002c7b6f006877ea0150be97040094d83a00c01966008e9783245c04058bc41951000404a200106f4001' +
      '80357222af6e0eb5d887c4c9a24f709124e6703c0031050dc975a5ac08984c0440b8da0400b0a317002cb9eef1aac24400884b5c0060e2d7' +
      '01d0a648048054484000a0a436020000d504e0a235482246f10140f57ab5d80180c922a5b84e92a06206e0b83942c2c5540000498c68c528' +
      '443e00c6a416002e9a2800c29b0a0010894a61d12f0f60b1bc0200000000ff3f0000000080bf000080bf000080bf000000400e0603010107' +
      'ff0759097d0103a102a501a8fca501f901a501035403a8a803a8fc0f800b54132c075407fc0b2c03540f2c2c2c13540b5417540b542754ff' +
      'ffffffffffffffffffffffff772c03a80b542c735403542c2c03540f5417fc03510103510154035454510154fc07510154f90151014104f1' +
      '0239063d05f10189fa2d9cc2189973de2d93f4fee297ce2fce6cee0b5640a39b133fcd7e225ddb1f054558ba929a1c6b0122c992520a565f' +
      'd07f8af593b4d0eab42ec91e55acd21bace925958f59baca5e646af604d83292b6933a7dfd7249ba432eaf0a2297b60bfe2484d8cee8dfa4' +
      '413362359ac19dfacaafbd7599e2e6fac7be1c2c8373d100bbc2e33a86845e81f26304bedcea01b715367ceadc75bcff13154035774b4f84' +
      '9753b428a51812c3febcf070be4a7ff1e9a9ba258603ddde228033c45932a7f8e56c64a1f55fcd34a0024b35f964273eb2cdd65fc429f5e4' +
      '8a4889367a4c757e91bf5c31fd28b9b345f56f71bd638286ff030000ff010000ff02e2520a050101000d03a102790194078d05b906251955' +
      '154c034c3dc4bcb8eac1b71eb468d25aac572a437a26bae469f184df679eb113fae96f9d8c060c5b58a66631a633b1abacf73217b9da8a7a' +
      '6c6f9701a3dbe1f00fa63cecf0e105eac9ed1bc3859967b1b98d6cd7a00028223522b5f70bbe315c98b9e2612d5fcb572593dbc8760d0a80' +
      '6ab0a946ab46ab46cb7b88f70bbe315c98b9e261d12f99922999f6aa552593db48770d0a846ac0e982a2ceaff3ebfc3abfd630bc8778bfe0' +
      '1bc385992b1e16fdc60bd422d422d422d4220c6caf5a5532bb8d6cd7a000a8069b2e282201876cc8866cc886acef99d630bc8778bf008f71' +
      '61e68a8745bff3029edc0a8022526bb0a946eb82a2ce8f041cb27644f40740bcfb8a407c0ae8be02109f02baaf08c4a780ee2b01f1ee2b00' +
      'f1ee2b00f1ee2b02f1ec2b00f1ee2b04f1ee2b02f129a0fb0a417c0ae8be02109f02baaf08c4a780ee2b01f129a0fb0a403c00481e003b4e' +
      '2fc025878600c70a6602641fe809107d612640ec8a87807cd12f99ce0bd422acbbc4f6eb2ec2f6eb2eb0fdba0bc1f6eb2ec2f6eb2e04dba7' +
      'bbe0f6eb2ec2f6eb2ed0ab76954c6e23db352800aac1a60b8a933b933b933b38bd1c1a2a9879a0e785992b1e62fa60fa60fa600261fa5425' +
      '93dbc8760d0a806ab0f97ac9a1a18299077a5e98298b298b99db88ef99d6302e282608d90000000102c05400000000870f0000000000bd00' +
      '0000000000883f0c',
  },
  {
    name: 'box speed 2', mesh: 'box', speed: 2,
    features: ['depth-first traversal', 'geometric normal prediction', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'topology splits', 'wrap transform'],
    faces: 48, points: 54, ids: [0, 1, 2],
    reference: '917b1beb0377646290705de9c2ddf82ab6f32ef0c30c07378a170986066275da',
    data: '445241434f020201010000002030023004012710010eefd3ea9f3555d575a996aaaa522dff0111c009c0afe6b4a3e1c6de80c009c0afe6b4' +
      'a3e1c6de8003ff0000000100010100010009030000020101090300010301030902000202010101000f03012c2f01140600f010cd1f86ff3f' +
      '00f0fffbff0080ffdfff0300000000f0ff0300000000d0ff83010080ff1f0000000000f4ff04fa7f0000004000000000ff3f00000000e8ff' +
      '41040000000000ff3f0000000000bf000000bf000000bf0000803f0e06030101020101400100ff030000ff010000ff02e2430a050101000d' +
      '038d23f912237d090c779618c375b707206b31af82fffffffeffff028848ff030000f47f0828f8fffd8f8008fe7fff2320e0fff73f0202fe' +
      '7fff2320002a0000000102c74200000000ff0f000000000000000000000000803f0c',
  },
  {
    name: 'integer speed 2', mesh: 'integer', speed: 2,
    features: ['depth-first traversal', 'geometric normal prediction', 'integer encoder', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'wrap transform'],
    faces: 120, points: 91, ids: [0, 1, 2],
    reference: '24d02310b09bc52c9551f65f190ede48e3161db710ffdbc1e7b5ca84fd9abe95',
    data: '445241434f020201010000003e78027700001eefbaae6b0b5aadaaaa56b555d5aaaaaa56a952d5aaaaaa6a955255802a0a010110d810e0a0' +
      '2f549ade99781cb8afd955f85d42d810e0a02f549ade99781cb8afd955f85d4203ff00000001000101000100030300000101010903000103' +
      '01030902000202010101001003d119279512750e2104090111ddc0e7f2f65fbf59a4c555d74269ebdf8510a70f27000000803801809de2e1' +
      '449c803b050000001e4e00000020c60080c901b8530000808704009e02c0e400c030060000e0922f3900308c8731005872971c000080610c' +
      '0098dc920300c41800ee140000e0210180a7760a002012000000009ef2140040244402004fe1290000004402c04e01783801000000000080' +
      '4b0ef0140040244402004fe1290000004402c04e014c0e00106300000030f9920300c4781803002677c9010000004402004fe12900000044' +
      '02c04e01f0d8ffff102700000603010105e907893039045769010369013b6901ffffffffffffffffffffffffff9f8503ff07b43b69010369' +
      '0124143cef3e59bcc27b1b332149e53d2753a3e3f3e8b32aa2abd9f92bcac7ebe6b0e707fe81ff030000ff010000ff020f470a0501010106' +
      '8020c515c501e904036901ffff471101033904b4033504ffff276901032d036901038503ff1fb4031d0203c501110103d102ffffffffff57' +
      '5c0bb403b45c03b4ffffffffffffffffffffffffffffffffffff735cffff0fb4b4ffffffffffffffffffffffffffffffffffffffffffffff' +
      '6b5cffffffffffffffff8711015725a21eb5da1f6cb489c3f7ec904effd5c7ad0086643b79bfd64f01aaa28ad114281bad46af9a8e8d6207' +
      '191778b280339b7d4eff5daf0708833db26e2c148bee81db4ae168c8840b7ceef7746e1177abdaed24fac1827f5500000001022046000000' +
      '00ff0f000000000000000000000000803f0c',
  },
  {
    name: 'creased speed 2', mesh: 'creased', speed: 2,
    features: ['depth-first traversal', 'geometric normal prediction', 'integer encoder', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'topology splits', 'wrap transform'],
    faces: 96, points: 125, ids: [0, 1, 2, 3],
    reference: '8dd1922a6c783e3287968963e31efb3acf51d7ff8f117e35f66891bae14718a4',
    data: '445241434f020201010000004060036001015f1f011cefbaaeebbaaeebbaaeebba2eadaaaaaaaaaaaa2aadaaaaaaaaaaaa2aff0111fa055c' +
      '7e076581d00dc0dec2403ac455b5e3d4b99b52e00ba0eb32132153de8f90ef8204ff00000001000101000201000100090300000201030902' +
      '0001020101090300020301020204010301010101000f0301240109230110010201010f00026e0d43a602e7945bb04ecf9fab5f6900189680' +
      'dafedf950080ff07005f0900412d0435007c2588000080af8408b00480a04600960010000821d400009690100000009620be1200841a22be' +
      '1200024000821a00be1200000000200635008025030000c052024b0010ea102c01200022d400f095620000c0570200000000ff3f00000000' +
      '80bf00000000000080bf000000400e0501010106aa15591378fffffffffffffff36901f0ffffffd78907037899060378ffffff8fa5050378' +
      'a50503785f78f0fffffffffffffff77878974d0303e101b5040378ffffffffffffff776901ffffffffffffffffffff73783da4b53c8a31e5' +
      '5c25568ba36732c782c7b64b39d059aa8b2f6e72de1513ec615e63c864413408ab6d300fb95e947555ac8e0f5588747292e80fd9925c8142' +
      '0000000102944400000000ff0f000000000000000000000000803f0c060301010302013001101600c483393bb979ef26bac5c783113bb979' +
      'ef26ba0d82ff030000ff010000ff0287470a010101010449c93e3493343427344b34340a26f5c27661b4f2ec058128000000ff000000',
  },
  {
    name: 'creased positions last speed 2', mesh: 'creasedLast', speed: 2,
    features: ['depth-first traversal', 'geometric normal prediction', 'integer encoder', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'topology splits', 'wrap transform'],
    faces: 96, points: 125, ids: [0, 1, 2, 3],
    reference: 'f953c63f9714fa5323895c9f98eb69d9a28b4716eb53e73d8598c3736011c5c7',
    data: '445241434f020201010000004060036001015f1f011cefbaaeebbaaeebbaaeebba2eadaaaaaaaaaaaa2aadaaaaaaaaaaaa2aff0111fa055c' +
      '7e076581d00dc0dec2403ac455b5e3d4b99b52e00ba0eb32132153de8f90ef8204020100ff00000001000101000102020401020101000903' +
      '0003020103090200000201010903000103010101010449c93e3493343427344b34340a26f5c27661b4f2ec058128000000ff000000010101' +
      '000f0301240109230110010201010f00026e0d43a602e7945bb04ecf9fab5f6900189680dafedf950080ff07005f0900412d0435007c2588' +
      '000080af8408b00480a04600960010000821d400009690100000009620be1200841a22be1200024000821a00be1200000000200635008025' +
      '030000c052024b0010ea102c01200022d400f095620000c0570200000000ff3f0000000080bf00000000000080bf000000400e0501010106' +
      'aa15591378fffffffffffffff36901f0ffffffd78907037899060378ffffff8fa5050378a50503785f78f0fffffffffffffff77878974d03' +
      '03e101b5040378ffffffffffffff776901ffffffffffffffffffff73783da4b53c8a31e55c25568ba36732c782c7b64b39d059aa8b2f6e72' +
      'de1513ec615e63c864413408ab6d300fb95e947555ac8e0f5588747292e80fd9925c81420000000102944400000000ff0f00000000000000' +
      '0000000000803f0c060301010302013001101600c483393bb979ef26bac5c783113bb979ef26ba0d82ff030000ff010000ff0287470a',
  },
  {
    name: 'creased positions last speed 5', mesh: 'creasedLast', speed: 5,
    features: ['depth-first traversal', 'difference prediction', 'integer encoder', 'normal encoder', 'octahedron transform', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'topology splits', 'wrap transform'],
    faces: 96, points: 125, ids: [0, 1, 2, 3],
    reference: 'f953c63f9714fa5323895c9f98eb69d9a28b4716eb53e73d8598c3736011c5c7',
    data: '445241434f020201010000004060036001015f1f011cefbaaeebbaaeebbaaeebba2eadaaaaaaaaaaaa2aadaaaaaaaaaaaa2aff0111fa055c' +
      '7e076581d00dc0dec2403ac455b5e3d4b99b52e00ba0eb32132153de8f90ef8204000100010100020100ff00000103090200000201010903' +
      '0001030102020401020101000903000302010101000d03513be1011ff0e101071c8ba4f75b4f80000cc07fa42a00a82a0000004008000000' +
      '00000000420000000000000000ff0f000000000000000000000000803f0c0003010102ea06553cffff530101efacff5facffffff4754ffff' +
      'ffffaf54efac0d51d408a50da7e6d41917b7444fff030000ff0100000a010101010249c93e3493343427344b34340a26f5c27661b4f2ec05' +
      '8128000000ff000000010101000f0301240109230110010201010f00026e0d43a602e7945bb04ecf9fab5f6900189680dafedf950080ff07' +
      '005f0900412d0435007c2588000080af8408b00480a04600960010000821d400009690100000009620be1200841a22be1200024000821a00' +
      'be1200000000200635008025030000c052024b0010ea102c01200022d400f095620000c0570200000000ff3f0000000080bf000000000000' +
      '80bf000000400e',
  },
  {
    name: 'giant speed 2', mesh: 'giant', speed: 2,
    features: ['depth-first traversal', 'integer encoder', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'wrap transform'],
    faces: 24, points: 72, ids: [0, 1],
    reference: '5d9cb9ed631c3febcd66efe7d916c8a29dd89f0e5ba514914925cb36aa2f48d6',
    data: '445241434f0202010100000030180118000009dffb7deffb7ddffbbeff02cc400102c04002ff000000010001000303000001010309020001' +
      '020101010011035519592533550109f86af0458d57bf6f85fefffdfffeff024942c8b0182028290c61644ca549088a56a2c8812094559d46' +
      '3596010180ffffff7f0000050101000d27e4910b8d330986d5e4cd9b9a6fce57582d3a589ccb6935f4566491585cd11accac01d922ac6f71' +
      '8a656e00ae2816ef328a83cfaa88beff5eb448e80230dd585cd16be7e4a7db28fe5bd16705c001359758bccb7959ac58de45ac8f2e301025' +
      '40fe8fc5bbaca08b12902dc2fa16f3355bfd5f8b5a7145273f9c5959a2fbef2e57eeb95a9145f26f454345b15a29dd565cd1976b62025d51' +
      '58bccb7959ac585b51fcbbcbf351d1002c3a16eff256b368d544b3fec5d6cd56a6195d585cd16b87ea58be45ac6f714fb63d404a8fc5158d' +
      'c1cc1a902dc2fa169fd8e506608b62f12ea338f80018000000a0054073434a8700000000ff0f00000000000000000000a41f7d3f0c',
  },
  {
    name: 'typed speed 5', mesh: 'typed', speed: 5,
    features: ['depth-first traversal', 'integer encoder', 'parallelogram prediction', 'per-corner attributes', 'per-vertex attributes', 'quantized encoder', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'topology splits', 'wrap transform'],
    faces: 48, points: 54, ids: [0, 1, 2],
    reference: '3dc014d714149d21fe83d117780b3de8fda92239416e97df92bf170e1394f1c3',
    data: '445241434f020201010000002030023004012710010eefd3ea9f3555d575a996aaaa522dff0111c009c0afe6b4a3e1c6de80c009c0afe6b4' +
      'a3e1c6de8003ff0000000100010100010009030000020104010200010101040601000201010101000f03012c2f01140600f010cd1f86ff3f' +
      '00f0fffbff0080ffdfff0300000000f0ff0300000000d0ff83010080ff1f0000000000f4ff04fa7f0000004000000000ff3f00000000e8ff' +
      '41040000000000ff3f0000000000bf000000bf000000bf0000803f0e010101000903f9123101073101ed057d09411b10c2abf35ac2a81ed9' +
      '3b8c12dc3f681a82feb5d6d6939380e514500d002537f8f84261753540930100760800f6d7d7d6d6939340b433600f00ac585a5a5b4f4e02' +
      '78570300522e5b5b4f4e02f0df020020f0bed6d69393f700000081ffffff7f000000010101001703ad2a3fed057d0907ed050c44ecf8d964' +
      'befc0eb6b7cf8b2d00ec00000300044a00cc020013001048014007001800200003e00e00300040a0008003000c0010480150070018002000' +
      '07ca9a3b3ccacf3b',
  },
  {
    name: 'box sequential, two decoders', mesh: 'box', speed: 10,
    handmade: 'the one attribute decoder split into two, of 2 and 1 attributes',
    features: ['difference prediction', 'normal encoder', 'octahedron transform', 'quantized encoder', 'raw symbols', 'sequential uncompressed indices', 'tagged symbols', 'wrap transform'],
    faces: 48, points: 54, ids: [0, 1, 2],
    reference: '9c47c7ab5d26f4cb0dfdceccd3ea569cdc3f18f4529bc82a8582693d008d0b89',
    data: '445241434f020201000000303601000301030401010402040502030604060704040705070805090c0a0c0d0a0a0d0b0d0e0b0c0f0d0f100d' +
      '0d100e10110e121513151613131614161714151816181916161917191a171b1e1c1e1f1c1c1f1d1f201d1e211f21221f1f22202223202427' +
      '25272825252826282926272a282a2b28282b292b2c292d302e30312e2e312f31322f30333133343131343234353202020009030000010903' +
      '0001020301030902000202000101000f033101ed052be53806c8fd6f4570a407000080fe1f000000fe7f00a0ff0f00000000a0ff07000080' +
      'ff1f00f8ff0300000000e8ff010000e0ff37000000e0ff07000000ff1f00e8ff0500000000f8ff010000c0ff0700fe7f0100000000fe7f00' +
      '0000f0ffc9ff1f000000fc7f00000010000080ffffff07000000ff1f000000040000c0ffffff010000c0ff07000000e5ff07000000ff1f00' +
      '0000040000a0ffffff010000c0ff07000000010000f8ffff7f000000f0ff010000c0faff010000c0ff0700000001a0ff0700fe7f000000f0' +
      'ff0100004000f8ff0180ff1f000000fc7f00000020fb7f000000f8ff0100002000e8ff0180fe1f000000fe7f0000000800fe7f00a0ff0700' +
      '0080ff1f0000000000000000ff3f00000003010101ff07ad3afffffffffffffff72504fffffffffffffff731010962a736310c0cafff81ff' +
      '030000ff010000000000bf000000bf000000bf0000803f0e0a00010101018020891603090dffffffffffffffffffffffffffffffffffffff' +
      'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeb390e390e1dee7cc74264f4' +
      'e10622118d3e1a77020d80045066241ea3ced6f43aa48300000000ff0f000000000000000000000000803f0c',
  },
  {
    name: 'box sequential, normal bits 8', mesh: 'box', speed: 10,
    handmade: 'the quantization bits of the normals changed from 10 to 8', altersOutput: true,
    features: ['difference prediction', 'normal encoder', 'octahedron transform', 'quantized encoder', 'raw symbols', 'sequential uncompressed indices', 'tagged symbols', 'wrap transform'],
    faces: 48, points: 54, ids: [0, 1, 2],
    reference: 'c019193b68e7f9eb2c8f4ecfc669ba9cb44bf9c6e2af707895a4ced50dab5699',
    data: '445241434f020201000000303601000301030401010402040502030604060704040705070805090c0a0c0d0a0a0d0b0d0e0b0c0f0d0f100d' +
      '0d100e10110e121513151613131614161714151816181916161917191a171b1e1c1e1f1c1c1f1d1f201d1e211f21221f1f22202223202427' +
      '25272825252826282926272a282a2b28282b292b2c292d302e30312e2e312f31322f30333133343131343234353201030009030000010903' +
      '00010309020002020302000101000f033101ed052be53806c8fd6f4570a407000080fe1f000000fe7f00a0ff0f00000000a0ff07000080ff' +
      '1f00f8ff0300000000e8ff010000e0ff37000000e0ff07000000ff1f00e8ff0500000000f8ff010000c0ff0700fe7f0100000000fe7f0000' +
      '00f0ffc9ff1f000000fc7f00000010000080ffffff07000000ff1f000000040000c0ffffff010000c0ff07000000e5ff07000000ff1f0000' +
      '00040000a0ffffff010000c0ff07000000010000f8ffff7f000000f0ff010000c0faff010000c0ff0700000001a0ff0700fe7f000000f0ff' +
      '0100004000f8ff0180ff1f000000fc7f00000020fb7f000000f8ff0100002000e8ff0180fe1f000000fe7f0000000800fe7f00a0ff070000' +
      '80ff1f0000000000000000ff3f00000003010101ff07ad3afffffffffffffff72504fffffffffffffff731010962a736310c0cafff81ff03' +
      '0000ff01000000010101018020891603090dffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' +
      'ffffffffffffffffffffffffffffffffffffffffffffffffffeb390e390e1dee7cc74264f4e10622118d3e1a77020d80045066241ea3ced6' +
      'f43aa48300000000ff0f0000000000bf000000bf000000bf0000803f0e0800000000000000000000803f0c',
  },
  {
    name: 'knot speed 0', mesh: 'knot', speed: 0,
    features: ['constrained multi-parallelogram prediction', 'depth-first traversal', 'geometric normal prediction', 'normal encoder', 'octahedron transform', 'per-corner attributes', 'per-vertex attributes', 'prediction-degree traversal', 'quantized encoder', 'raw symbols', 'split symbols', 'tagged symbols', 'texture coordinates prediction', 'topology splits', 'valence edgebreaker', 'wrap transform'],
    faces: 1024, points: 585, ids: [0, 1, 2],
    reference: '556fa67a5ba81779539c2cacdd252f46f373ff1280e8c864ebb94a45b279201a',
    data: '445241434f020201010000028004800802ff070902f5071105a40703010110ff03d49e4af4376cab5a3fac890e643d86a54d2422c6d44fab' +
      'd74fabd74fabd74fabd74fabd74fabd74fabd74fabd74fabd74fabd74fabd74fab5bb562800d010205037922039d18ed040412d4cb730c00' +
      '0303ad0a553503ede1baffea3e3a010205071d016139850506b01658917fb2ae030102050bd93f28040a62d980fd03010101014001000003' +
      'ff0001000000010100010009030000020101090300010301030902000202040101000f1f8101e109811a6119a003206ea068c86a1361c08d' +
      'b99bdfccef2e2e3ff01cca745a8117448f42c07e4a9baabc634aa1b98476c1cd07b253dace367429c78ff89e070751d13cd7914a90f9a888' +
      '5d9097ec50d7265b55c0a73bade27277ab72aa7863697306c7c0f911f52852b3e20fd7c17e1870081ad6d7ff3f8c6f1a84292406b77f540f' +
      '7e4de40d8045842ea2681fa61d7656a16c338e34b8d0406661f283ab0af3a80aa3fba8246d550e9bcda0aa6a5c6c996a67d0bca060853b92' +
      'd0501d051a6218701fe7b6e504a4295a2a52dbd7e261a2cac0ce6bf7316b2c26440ea33c28262ecac82f445a06cd2cbc8e06177b08b5c507' +
      '0a872e7ca07fc0aa11385785d9e8fa2145c72b352e7654a92109324cb36488223e70231e61064345326062222553944385a0baa6d61c3270' +
      'd0445c94978bb2b992bac6b5f4e058520529979d0899b3192c54840d5243ea406a6b3f1415c98e442396f3634a599a0ce1aa93aed4379fb9' +
      '80a8e8287f14138d8687fa2cc082d48d92a6931a914631e7208105de291fdf165f9b5c8e0c61d5b1b17e184f139550df5029ab40858c26e2' +
      '68e5365e567b1e6c037e245441023247dbfb7752ddfb3cd0ba7939c77036e34bd5483f258031af8048b954908ad5e8762ef4aa874f9b23f2' +
      '309bf9b0ecbfd490c1134128c34dd07a7f25cdaecc35ac6fa26adf0be7659a886329431769e5d67faaf15c29d2ff607879e341d0c249b76c' +
      '905579aa112946abd2903993f28833a3ec12f5e1ba2199907f1d2a436fd4d1d1132d3d86665491f63a3e7779d44e03ea226882f744442b0b' +
      '325479f712f11f040413e55692efcdab8c82f03c5e70f19e07764f542383c64c88e78b70472e5d62c503f2901d07e07323200023234a7fc2' +
      '23ba5247d24a2d538e01896c5ee978722160d204a556ba80c9c58e1ba1b7e07d59636acc90b043458c609788d618e82b3eddd4597c230852' +
      'c4d33c58ce9bb96e9c263b062963032581903dae1d8810b7bdc0d4b050b6a0c6430ab6da7c82bc8cbdc01d4356376a4d64e46f6061f11dac' +
      '85fe96717597ccc18c9ac9c836c0c09e3850a0285556b91ebab5c08ed5b52ca36baf337410619638b0879b0470169ae1ea23eaa073a2dd34' +
      'b2096328ebd318b3630eb82a800070d30fe67c013663fa3a3219f02922ed4dbd7415fe6a20ba85b738842c11430437473c87f94208242913' +
      'e0ecaad347361829002c743f725c4ba4f341d886374e29905fd228115e8295782bd2d580315ec82b3b1c0ff4b2e84de8108b30caa35cfe03' +
      '769403640a194b37020bf3223524e424234c481b18067d311dd1113a7d55484a42d895ca0dc07280d10c0e3e4e6142003b5c648e47f02a61' +
      '6ec840e1e63c907858a5983dc22550aea03a735676d40d5c38e70d16f3c80e430aba1cc9bc82db7965002a3166200f40dbc88f36e1702839' +
      '01c0010df06a2df2ae3a52737db229db600a12285f20bcb58aec04403e3884700f2301e44f8ae96658252c6d7b338e23d7132afe017c3603' +
      'e90ee1c51a0165eb0a35fdb4057a694723c58681da4f251dcef729f4256888bf9888731314f8c4c3893c709780f8524df7c0a2f30ed4779f' +
      'da4e0c54c853a4c4a8126669eb7e27d54dd79e399a2245b334aa1aa83dc12fa91e0344fe24682099abbc949d7307b89f53353a4488a86089' +
      '58f76db71024cc0d0595605a1d5c7c50e92aaf6b3d75c56c51959746a48fb584a5475bbac30af57335498cd4b2e264c50e52409fb4e69292' +
      'e1509df45261b4a359e620488448b1c84127909a195621b5d71bcf387133d486712ae03c23ae56dc47cc90bfc12929d807926da3939acdbb' +
      'a3456ca51ce12e54eb1de9944b165b795d72798ca03fe3416984618643ef98fb7f68fee914fe09dc316f477da1458ab66a9cf7ee3a5b8d66' +
      '65527657f38f535061ca1a486d41057b0a4e6146bd146f52a0c5eefee48834a7bc5db9fef479f4d998ba4a98b606e00b1565b5c37b4296ac' +
      'e0239a4ebc943087345fdefda946e614512468c96b8e1391722232690f5d5c0b16f378a647572a9c58513dc8272d40d069367746ddc8a7ec' +
      '1e45d4814cc99018d19bb7d34d97fab00dc830693f7af433b3872fc40d94af6bf8f22a3b0e0dd144be99a66594b4dbf930a1907985160a32' +
      'a8bb16bab60563c431df96a056e38aeef8cb4688a9f025114cac7ba4205045495031b714aa0287d69f55c1b541cc6ce7a4c1694fa0009856' +
      '853bea02567f94174d654fe0228b9e8db6a34c4d9444661efca3077f6c4e542e3fd6859df5ff016121419844d7cdeae3546a5e5886b20c25' +
      '939661c330a921a70fee80f384f7d179c57d14229a444aa062b470bf485818a6483052db21597292cb80636cda82fe396db1c3225086cf2f' +
      '287bbf8ea4b3455508e79cdf925afc232e07701d3e6a52c2ba6e5011ff8a69482c1807791b37c18e2f2311d0a2b084f90301c695bc30002f' +
      '2513f089504abcb920d21b1d437147caa0af6aa5a734d85792e97a89c21c47530ee214c2a555e2fd6507398fc46ee2825b24695059256858' +
      '723cf138e722eb07753c0eec21c4c3890f56b82685880533c51f3bd3e019e6fcc844f6f0afe14869207cdf8162cef134228206de1699066a' +
      '4b082ec76c086906138e31b91aec78106ad1031bc0894cb6c97fccabc36f291a2656c3b48329842e08ca94c9967ef90801b4f35171931d1d' +
      '26d97032103a6b2ce1f4d5d4119b5c33e3d4d11ae32f295a6eb922eb51895cda3b0e26ba32b92b49974e8fe4697cb7ca8e9931a323a04d88' +
      '0d9a139dc076e9cdd0d7ba3d36f5d5cac9c7161c3510c6513662eefc232ecf5c5988d62d7bcab9d29216ce35892f1963f7ea2cf45fba084e' +
      '7ff634f77292ada9188c42f1b01d3620711f9e31da82457b5fce32288637bc139618f92e5960c7d9e83467d0f15c844c3749ff027645e005' +
      'ac562ca7a14374944274944274945ec7a531aebc8be1d7df3b14629b640caab49464b9545d0af3c723a61d9a5c9cb603b3eb0db4811ed83d' +
      'f7f6eefd57fdf204279dbc422bfdc283e49c6b7ebf48d476f7feb81fe17f7e8db701b316a7d3406002b4e92ec66dfc5f6c02966dac47b153' +
      '8f591cb705f198dff54100000000ff3f0000b41bc7bf84afe6bf73c763bff7b366400e0603010109ff070106810641052105a103c1032103' +
      '010381024104a103c102610281022102a101e101c101e0e0e04101e04080a0a04003800f40202040132020ffffffffffffffffffffffffff' +
      'ffc7200320032060402080e0c04060e061014101e0410241014102c102a1014104e102a1028104810341042104a10461044104bd058020a4' +
      'a12610cecb8393d0628445b18fb0074b0e196a17a5bb3a777dd992f76ff2795c7f84302f6b6e487e983f80183f1aba92e495cddd763dbbb5' +
      '3b51c101317cf514a82c649892a7311fb6aef9ad317bab37a3e83904c580e311eab06118f32a8e94e3356ffe44a342117a887d22458fe30f' +
      '0e08052864e7e2565f85722ae7932035db28e69a913fa41524b0575b969d319befac419a857cf4e9d70cb58cc04f4b056019e93e46e52741' +
      'ba807aaba53f302648b1f7c8ecdc1cd7c03d573f8a40c965e0dee18163e0a5b239e62691fe6cce4f0ab750627563157fc1a321db69560ba2' +
      '7fb9ec6e463f206393a3defdea5aeddcae2f0f40573177606a5752c28f87511d23c8de67fd7149a2202d9dffe409364f77961a83b2f90ce3' +
      'd6789721f6276e89e8eae3d838420f160eccb0049836a8b413caf0dca302ce752c18d527c0edc0ac639bc1b7dbd556a6bd1de0012ebd5839' +
      '5c6d59fbcbb0053173fd87e1144f06edc513eb6ad66554ecd444a1d50981cff5e710c14dc1ebd9dfaf78fe11ec6fc1721edf765fcd748ddc' +
      'c97f65a31ec772c56a15aa31d7c9b53007c5e6e5fa2bb97056a1203e9a4903bd9bef85066c7f90feb37c57c8e8320a5b44615357cf2b45fe' +
      'b85b58c3e00a80a20ef22e8c56af2373c6eabd412cfffa6a2bd90a4402abe5340fb551618a7f8cf5da0592dcd5d120b12b248c970f2fff78' +
      'e3752a462dbb34dce37fc334371de0c466a95ec93ad64872d15197aa949c1b819b0c2bc2b8e978b4471e88b68f088c81c99c2674213c0175' +
      'bb07ffe3dea10c9f551642a7219a182f5e60b49b29b0ce5a31da4976d9d647bb49afccde5b051befc738951283cbf73d767d2053fa428e99' +
      'cc93fb46b8ec100aec0b47256d8d30271d67130852f521132f50b96226b4753f4621793d7d360632440056b888cb889a817303e6da20353a' +
      'c6132a6d8c3f34405249ad1bfb50902ebe0c0c38b304f701d78dff030000ff010000ff03e269800a050101000d0338131cbd09851fe11570' +
      '1c74461364645de266d309598d7be821d5c0e18f4348e240b62fd23648493fb86855bae3074383717fd23f0618c582715dc7367cec25d561' +
      '48a11ae8f64bb2c0163cfc7047ab799e8937e4726baa74971f79cf074262c758860ad3fe2c8eddf62ec8ac87b16eb00b95c6016e02ae2338' +
      '6d5966fa2f880101807ffc8fa1732a82f140d02d67fd03fd793ea03881662a8825d88448b712c1c8fc002c115903e04262048046cd1b809d' +
      'be9000a8ab03ba015d87600240d9a9750068e5b204c0932935004b75ea003a45b904a095135f007c81190760d99d8000a8b6682200b669ba' +
      '080070a11c02409c277c00c04dc20620db9f580090915104c094123700b8213d001eaf600066f61c02a0eb6e670550f9d90980659d0e02a0' +
      '972d580048c99203b864a80d4053164500503189050057166c008ebdc107405a218700d066e92200be7d92088070a00002201c267200ba1d' +
      'f205009a9b4b006849a9031824e40d4049aa148098ba7b0090f4600200129ea00b3026e923008ac16a066015ae4000345d4a03b854c60f40' +
      '54135200664d010600d819400000f90102001209009d17780d007b048a03406601a20380a801a80360a503a403602f01e300c43200360087' +
      '0d02507ce67600bf2b4e06b0fa5c51007f5fe503a42c940d101b191240d8f5700073f94502f0befea7067323660940e4a6c901945d1b1240' +
      'cea0cf002bb79503ecccb412c0d64a7b01ecdd551cc0e574ff01ac9e382200b763ae0840f09e190250fce67a00c343b606503bdf57009187' +
      '450490f45137c0f6e03e40dcef620063f72302b0db3ea70551fbd50940e59d01027037ed540045b37603acec570d10f35444004f23850510' +
      '77556b008fb3b50750fa608600cc4eb92200bf77860840f19eff01145f391cc0ee83790184aeb612c0d94ee90001ff840334965605d0d57e' +
      '1f40e47c98008c8cf7a7028b4bce08c0e1ae8d01543d9b0f1033643340cb5ef9004323150550f6d35f007f97fd03fce7ff017f3e02e0a605' +
      '5b03a82ec1e1008c6940e700140ac09400d23f903880b007740da02184003807a874721a120604f3819d245874c4ec78eeacb43491b9d5a9' +
      '96335fd7aeed72476a1fa9806621081983b631289d83e251289e85d469689b8484c1e709d91e3db9a1bd223243596625b2152c973667c6d0' +
      'a9ba270aa056060aa6a06a0c2ae7a07712926721771a0a87a165005a859ba14a719ef478dedaac54d5b915cbd6b562d0c0c99a27aa1f2a60' +
      'ba003d47407801a01b60ba03a47f98dc87a3457856f68d5bc3eda6cfa5b7c6d65cb6b6e7d9ce7f4fcf6e1bfee7fea00986d5e06211ce36e1' +
      '73157e9761781d4617626c17f635bf66e377ede17ff38bc30b6795ad9876f0dcd69f07574f5a7f67815335d8d783a745785c85db5d18de86' +
      'd77df85b879115f8d4ed8123bb5dc6df6577af466db776ecdad58d2f17cfba7ee7ffa47fdffecb2c41e0a2c1c8cd3ac8d0060e72679db154' +
      'a3d418d2aada2bb2c4c7d3305be8bcc1f3578fa17f1c6a68a18d0e4269209804a249209a087ae92092169a48a17cf05113d66a8f242cb337' +
      'a1486436b95a050eda3b7bf312dac7218418b2082192087249a09904aa49a0980c4249218d181a48a070b0e58ab4c9eb4eec0851144c9646' +
      '5113d66e5d3c82f0016820602216c0b901a457d8e386154678ddf4c24b7f3e1b183b7abf78f25fcec46d9f07ef1e60791de6f7e18519d618' +
      '61930b7e79e099079eb9e096131eb9e18819b6173ff4dfa9f136b60e77077e7c16f36bd5dfa5b3c70f7f617c2136d8e18a1516d960960796' +
      '59e0990986f9e09317c6b8e18005f6d63aedc696b7e5c38b0d4bb58c593475e2ebdbbb37b8de7f0362320de481085dbe64da40b51a74e64e' +
      '472e0b0f284cd38cc13b27a17938a287a5786e6ae72775883a87a873844267a775647ac724792c6a47206be65afd5af4674f88ee680e2245' +
      'c66e9df326a0782caae724796872a72775844287a873863ac727756c7247a5783882272170ef7639ab84c92faa8e270eee4fad53dea8e563' +
      '07227a440247020000010355888000000000ff0f000000000000000000000000803f0c',
  },
  {
    name: 'holed speed 0', mesh: 'holed', speed: 0,
    features: ['constrained multi-parallelogram prediction', 'depth-first traversal', 'per-corner attributes', 'per-vertex attributes', 'prediction-degree traversal', 'quantized encoder', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'topology splits', 'wrap transform'],
    faces: 192, points: 130, ids: [0, 1],
    reference: '1feb816316d99f88bb6af244887586067238492fe4df293eb8e4ff800ae70314',
    data: '445241434f0202010100000078c00101c0010a01bf01170136effa745dbbae4fd735adaa3e5555adaaea535555adaaaa3e555555adaaaaea' +
      '535555554f555555f5a9aaaaaa6a555555559faaaaaa2aff0111f80988b45fa2385569c88002ff0001000100010009030000020103090200' +
      '0102040101000d0311011101990111015505250af10e4914f106110103882aa488ec8d1d077cfb8d25f0bf2e609f80d2846db6f963a6786e' +
      '5fcebcbd201fc11089cba24aa7aea5f54fcc8c24ff1f731233cb4c0b0000ee0201bc00400c802a00bc03005300002700803100b000203200' +
      '1003a005005b80008400004404008000000e009c0100f7000072020056006013000040000035000680a30000b980000c001e046c02000b04' +
      '440500036056001e00f900300280bc005c00a8000e804500001d01009403003500f00b003c005620100704680800404700001a0a00940300' +
      '8700802700f00d00c800801e00c000003500002c00800c800600e500005500780a04460100d20500320540011300900e005009003a009801' +
      '00ca00008c00400a0860040035003e08600700401000c03f00403100e00b004400001300801d00004100000602003c01803700b005800b00' +
      '1900b006006600f001004700804a00401e006003001601400500060200f00760801400400200b400800800c0020080000010002bff020643' +
      '9401c71051e35632f68c3b6e47fbbb86a623d45a000000000000ff0f0000000000bfd034c9bd000000bf0000803f0c050101000b03790269' +
      '06510c410fb910fc03ed0475037d012e7c203bd754d800d5292d2ed5957a2767970d7d905610a4bc64c35b83bfd67fcc0f0415a34371b70c' +
      '564880d3cf9732ffbfdcbc91b5dcf2065203f018bc58c526954a5a100a6113202dc71cc78bbe41df02f63ff8f3e0ba2821a6c2de00f26cf5' +
      'a1c473fd478c937c6187628bf4f110d99669582c73da29f4cc3297c90cf3f283ccb43c0fc0f3b33200dcdfce009caf630bd07ceecdc05ccd' +
      '8c900cd0e6fbb488d0542352024f82ecc0424a80504aae6a992aa8c85dc006800e608038c9456c62007e0000000e071a34d847f39e870000' +
      '0000ff03000000000000000000000000803f0a',
  },
  {
    name: 'skinned speed 0', mesh: 'skinned', speed: 0,
    features: ['constrained multi-parallelogram prediction', 'depth-first traversal', 'geometric normal prediction', 'integer encoder', 'normal encoder', 'octahedron transform', 'per-corner attributes', 'per-vertex attributes', 'prediction-degree traversal', 'quantized encoder', 'raw symbols', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'wrap transform'],
    faces: 112, points: 83, ids: [0, 1, 2, 3, 4, 5],
    reference: '3fed47a46aecb6781d7cf99b81cbe1c5ad7deb925e0c6bd72257a9f83b21d6a2',
    data: '445241434f020201010000004170057006001eefd3ea53adea53d5aaea5355adaaea5355d5aaaaea03aaaaaa5aa0aaaa0aff0111e60c322d' +
      'fb649e26afd28fe17980ff025c4eff025c4eff025c4ee60c322dfb649e26afd28fe1798006ff000100010001000002000003000004010001' +
      '0009030000020101090300010301040204000201010409040003020104040400040101020204010501040101000f033d31f90117f90103f1' +
      '03f103f901fc0d3220af6f132e60d2550fd92fa432d3ff0f004436aa0a5a241b003e0b010000e40f480000002d0000b4001000241b559d6c' +
      '00540248090000680180640300e80f0001fc2c0008801001c064038064a704901200000000000000000dec0344108262800e8099a6262a55' +
      '5c55d9d52a5a1a73000000000000ff3f00009a9999be000080bf9a9999be000000400e0603010106de074d2ef10683c4c4678d01ffffffff' +
      'ffffffffffffffffa76505ff57c467c4c42239c8d250078014e36f07d7b67ef16f012b202328ae3d4dbacf65b2eb21c6416f9280ff030000' +
      'ff010000ff0256460a040101010404053f03bc40066fd599fae77f182b048a951d8c402806e8504bdfed0c091c035860810c15036de28100' +
      '00000003000000040101010580024d3c8040ffffffe780bcb90110233c77144dfc29ac9133c4fbe793fd6f18eb035d076e405c0ab8828c77' +
      '36ee872e1b810939031b40870c15036de28100000000ff000000000000000000000000000000000000000000803f080401010105e704c53e' +
      '40ffffffffffffffffff57bc3340088edbe9f5f1d40f81182b048a951d8c402806e8504bdfed0c091c035860810c15036de28100000000e8' +
      '03000004010101078002a93a590129010330c330473007641b304f30300f30f330133030ff2364302044cc38bd3234d0365a6fa628922fe2' +
      '69dca4bee4a55c0a658cc6e9b1ecffff802fb40728071f6266c9572cba07aa5989253755820c5504a7b96f80044003c0868000000000ff00' +
      '0000',
  },
  {
    name: 'capsule speed 0', mesh: 'capsule', speed: 0,
    features: ['constrained multi-parallelogram prediction', 'depth-first traversal', 'geometric normal prediction', 'normal encoder', 'octahedron transform', 'per-corner attributes', 'per-vertex attributes', 'prediction-degree traversal', 'quantized encoder', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'wrap transform'],
    faces: 193, points: 120, ids: [0, 1, 2],
    reference: '7ba0b38101f1dd282a9679f13d6a40bc2c41d3bee3af2c660f6bc2a44b31ae00',
    data: '445241434f0202010100000072c10102c101080035efd3ea53adea53d5aaea5355adaaea5355d5aaaaea535555adaaaaea535555d5aaaaaa' +
      '5a5b555555d5aaaaaaaa3e55555555a51400ff0111ff02865ffa0704a9036f597a6103ff0001000000010100010009030000020101090300' +
      '010301030902000202040101000f0349101790dd074d077516dd072101902463ec5230873e43882d5ec7f6931032e3f0ed159e7c80f1a815' +
      '56d91d77b22fc6c3e75f85ffffffefe67518ff0f2d0140ff0700e109002ff70b401c25370188c30e0380000840f100c0e71609007caeb9be' +
      '53c424020000770360e81d0070119e000000fa851f96929b00c6dd01d0160f80b780f100c0e7fa1300f4aabd01c00d02f94d7ef03000e498' +
      '66000000c40088e3540020413c00dca278000050910048692ef01831890000c0dd000c3a15004c902a0088204e00e1000000e0e57002c06f' +
      'c112001e051f018020b407000d03c07e00a0e154010808270072301e00005df91300f0aa7ae1e14f20c3a90f1e06401cd30c000080180072' +
      'dc0f0032cc280078196ce1b46b7e00a0613801409d7700b80500030080370084f207001aae1200680e9802c0784a040000700218073c00da' +
      'e20dc0a06a060000400c003942a600289e54003041fd0020c31e06401c512500c47c05c0f157007e010c0000005300144f890000004e00e2' +
      '00469c682e0400ae851380eda5020009528d5b4a7c0150ec847062541fc60514e1ed008f9e018d16eca5e957849e827a2c4be13ad270753f' +
      'c5d7f808af81030101300000000000ff3f0000000000bf000080bf7178f3be000000400e060301000b030d050b9d0503610303906931139c' +
      '75f1944917c4b26aaa3233f624d0062311884db07e1484bf3ffffcf38f7313ac9fb191d4d03f02fc3b407ffff9e3bf00fe464241f8fbf3cf' +
      '3fff0be08fc0fea122cdfe08dcdfc0f919ccafc1f806b49f3f04f123b07fa8d4d03f02fc3b407ffffadf0f41fc0ddc8f40ffe15310630f7d' +
      '19c737117c0d946fb03811a667b13811946f6081f70ddc8f40ffe1539034fb23707f03e76730bf06e31bc0befe16789fc1f90ef0cffffeeb' +
      '4fe007dc3dfcf3cf45fcf7eb5f84f9fab3efc2f7303c6ec0f83d5caec1fc8fc370790fc1d7803c13d097c1d8fb01eb4f70f7f0cf3f17f1df' +
      'af7f11e6ebcfbe0bdf6f40f97f00442c6ec0f85998aec1fc442c9ec1f91b50ee00fffcefdf3ffdfdd30fff030000ff010000fe032896430a' +
      '050101000d17350399115915f106dd0d888823caf30553112e91790b626e849bc452dfc90f35d45a8b61c8671ed6cb819e0931e2dfacffaf' +
      'e8e93a2d9b8809b0091773254e250080bd9be826620260026cc2d5201940061c415ee2540200d87bcc088ee008ee5983096009b0f95683a9' +
      '4a3ca9e894a2538aa06912e4254e250000bdc78c258605614158100630357ad6580260026cc2d5602ad2b900a00b80ba00a00b00ba00a007' +
      '0a489a04796933090020ef216385ac4939a3e48c92334ace2839a3fc85323572d66002b8891e338263896101ebd1cd28ea56e9f98aba5ba2' +
      '0b80341cf2c4a6ba55aa7b25ba00a05b25ba00a89b25e72bea5e19a319060c73eb20c0fc3ab8090f75354806a422e994722e00ea02702e00' +
      'd36c782e00d16c782e00d16c982e0080a64990d51f76000000230b9f59b5e7ed77e3f46ab08000000000ff0f0000cdcc4cbd00000000cccc' +
      '8c3f0c',
  },
  {
    name: 'sphere 20-bit speed 0', mesh: 'sphere', speed: 0, bits: {POSITION: 20, NORMAL: 16, TEXCOORD_0: 16},
    features: ['constrained multi-parallelogram prediction', 'depth-first traversal', 'geometric normal prediction', 'normal encoder', 'octahedron transform', 'per-corner attributes', 'per-vertex attributes', 'prediction-degree traversal', 'quantized encoder', 'split symbols', 'standard edgebreaker', 'tagged symbols', 'texture coordinates prediction', 'wrap transform'],
    faces: 352, points: 219, ids: [0, 1, 2],
    reference: '578e36bc9383cefa972da767bcd5bb389c4b1fdcb814ca9cd23eb2a6491ebb09',
    data: '445241434f02020101000000c301e00202e0020d005defbaaeebfab4aaaaaa4ff551558faabea9eaa3aa1e55f53c55556da9d2962a6d3d55' +
      '55d5962a6da9d2963e555555ad96d26a29ad967e4d555555b55a4aaba5b45a6aed5355555555a5284529aa5555555555a52845294aabaaaa' +
      'aaaa00ff0111ff03ee6880f41404d709fe0500d906014003f107fcc9c9c9b1b78003ff000100000001010001000903000002010109030001' +
      '03010309020002020401010015374105a1025116851f5101a8542d6cc810eea6cfa61b7daf8e606b049f0dc996f8de039725fa812f8c96b0' +
      '7e301500b7e7415f38684dd4cafacf82b1aff4ffffb1aff463560f12d2db4bad061d249407c44d2e0040e4a25a8d1e243d182f3901004c3e' +
      '8a5a0040c84bbe090020e67ae878004006a690070014b5462d0010e4a5d50000a882560300c02e6e4c4e1d24a22963e43f2ec6005fe40300' +
      '2cc65ce4030030c6fc120200c86205790080510b000000c0f9c6c84500809bdc1e8c4048d46a987c00005c72ca620100fc1202130200c462' +
      'a9d500c0a7925603009f8afa460000648708b41600c0f174ecd00000a6cb027b0d2ba618a066220080f15ba14401004c0209250a008012c8' +
      'cb34008046e36b2000c0c6f0a70200a8d5c9370100acd5d8c50d0040ad4634651012989c6280211731f2176300002ef2196300002ef2351a' +
      '01005ea661a60100321a313901004a3ed46a000054296a0180208f17370080d4c59e020200b05212be820000b4aac2fa1e004024096b9c91' +
      '8b98bb95580300b007740f280080126b0b7a0100c42c91ad0c00800e81d05a0000ba026396000058d04b1f0f0070d1b81803007091bfa017' +
      '0080cc929a890000c86f55630100f438967c00006072822a00805abdab2400003ab9f40a060020a0ed783a0000a0b5d36501006087560c20' +
      '560cd8ebf82d000035132781000008254a090400402851f25b00006a26da4c0400307e0b231f00603106931300c0e4c3a8050084bc200f00' +
      '286a4b3e00002e393f150020ad2664180020ad06302100802c16463e0000638c28510000934016f44a2eea02d27c1b00407a924dd900000c' +
      'c804ad0500a02bb0921d000005bde949000040dfa643000040b6b2f05be5227164f680020028b156331100c0f8ad167e000061dd19840000' +
      '807ee90a040020b476412f00809825178d0000f4f117f900008b316f93000030e865d00b00206649ad0600f05f45dd0000582b850d0400d8' +
      '18965c040048d734f90000c0e4d46804008099b699080080fc16835e0000324b16f40200789bc4071400808935f25b00006c2632c6000060' +
      'e49b580300c00714a80800a8ccc92c0100c0a0f7921300a0e4a3a8050082bc751e00003a44930f00004ccec51800008cfcf15b00006c26ee' +
      '01050060620d9b240080718c25d60000f001ed2902002a738c31000018f9e3e50000282dabea0000b8a1a7a800000000314b000030e8fdaf' +
      '02006a356ba50000a81b1bc30000b081e99a0000928b324b000030e825bf0500c066628f230080351626270080c94726270000bcb8d36af4' +
      '20f1c1a85623000021434c4e2024a82963e4432e825515942800002ebc0a7a010058b293ad0c00200e81fc0be522337af780020030b15633' +
      '110000f9ad976900008d46cb2500008c7aea1701000048338e8c7291e0b725d60000f0011dbf0500c066a2b02e00800b3fd02f0000360885' +
      'd60200b81518b3040000835efa7800008dc6c51800008cfc920f00004cce200f00306ae9100100d879303901004a3e30f2010018636c2602' +
      '0020bf65620d00001fd0718c0000aa49f20105006062ad320700002a16970000a08da2b400009097e3860200b0aa03000000a8a232e80500' +
      '20b3a456030010b0a26e0000b895c2060200700c4b2e0200b06b32e8050010b30408010080cd5a630100f838fa090300800a32c600005ce4' +
      '93df02005033910f280080126bd5240100986334b10600600f2850110080997bcc7b5c641f2d23ff026d42b602a926eba7a011a2f649443d' +
      '9472a9b9a1d3faa37bb9a51e0b5a8ea6e6ec5f4d4db4bc0adbea34e684065503d1be820000000000ffff0f00000080bf000080bf000080bf' +
      '0000004014060301001103ed042ba8076d3a0ed497a93f43623664b00c16d26083e5fe0fff63f96ffbaff10ffb9ff63ffa9ffcbffbdf2040' +
      'eeff1e40f2ff23c0f43fd3ff8f00befff7009bff620173fee9fff1fea7ff97ff86ffd3ff9effd10258fed70468fccf03a4fd8f035cfedf03' +
      'f8fedbfe5bfe93fcbf0770f93f0e80f44f15d0e81f2020f2ff20b0d56f0900e0dfff8ff43ff6effbbff44f0b60f9dff4bfe7bfefffd2ffe6' +
      'ffc03f69009d3f5a40bc3f5500d2bf58c0e63fecbfc6fff07fee3fb9ff830069fff300f1fe680100fe030203fb4303c6fbc103d6fc130485' +
      'fafa0203fbba018dfe72ff9bff03ff35011aff8300b9ff25ffeffe5ffe1bfe23fd8ffd37facbfd8bfc3ffb43086cf50f0800f8070834fa3f' +
      '0888fca3ffd3f98ffea7fdeffe27ff378d1f1fa17a9fedb070bfc1b06a3f9570613f6260e74ea82048d788e7fff4bf36c4d8ffd2bfefbf7b' +
      '034dffc0ffe63fce4219ffb3bfc8bf17421cbfc5bf35bf4a01fbbe59424d7b1e80f1be6ec0c0bebe40a17eff3f80bf25c056ff048135bf59' +
      '424d7bf080f1fed0c0c07ea040a1be35bfc57f4dbb5982f17e1ec0c0be6e40a1bebe00807fffff56bf258035ff04414dbb5982f17ef0c0c0' +
      'fed0c085fd880180ff80c0aafd5442bc3f5a00c3bd0643daff3c80ea7db643eeff20c0347e7c4482748d78fe4fff6b438cfd2ffdfbfebb37' +
      'd0f40ffc6ffee32c94f13ffb8bfc7b21c4f15bfc5bf3ab14b0efd31e14b3e70118efeb060ceccbfd37faf7ff03f8eb0b14eaab31c4b94f10' +
      '58f3070f18ef0f0d0cec070834fa0f0800f8070a14eac7b9971458f35bfc1befe70188fc3ffb9306d0f9cf03a4fdef0124ff93fb3ffc9ff6' +
      '3ffa1fef7ffa4fe78ffe2ff2ff20d0e81f2080f44f1570f93f0e90fcbf07c0ee7ff2bfe1ffe5ffd83fd2ffe97fbcbf25c056ff8380c8bf58' +
      'c0e63f5500d23f5a40bc3f84c056ff38c0e5ff23c0f43f96ffb6ff1affb0ff9bff6201befff700d3ff8f000cffe7fe8ffea7fda7ffcff9c3' +
      'fe6bfcdf03f8fedbfe5bfe9ffec7fb1bfe5ffe8ffd23fdcbfd37fa03ffff0000ff7f0000ff02e2521005010100111b5d090fed0259231510' +
      '034c2f4b8b930bc7700a3aa26a3e23f1008c9f24d607b5f510630efb66a5aa369404665e2e5dc5f671d6525db3df58f5ef80c4c3f0f01dde' +
      '09da72dcf4b5d50b8dc17e898d962d06a622d4173110020ce6e401ca9307283fdfc2706df54263b05f060b7925a2ca91882a478a6017a381' +
      'ad08f5450c8400830919f897d5c8d95623675b8d9ced059e22cfb7305c5bbdd018ec97c1c25d7946548ba65fcca65fcca65fcc3656d28860' +
      '17a381ad88f4450c8400830919f897c4025f59a87864a1e291858a47162a1e198257cc059e22cfb7305c5bbdd018ec97c1425e7946548b41' +
      'c767c82c5b04b36c11ccb24530cb162194d58a8d953424d8c568602b227d110321c0604206fe25b1a057aa11d8e2e823f3e823f3e823f3e8' +
      '2bf3e823f38c7d342178c554e028f27c0bc3b5d50b8dc17e192ce4956744b518747c868079cb71d38400835979803264e05f5623674b2cf0' +
      '95858a47aa11d8e2e82333d1211a264b1801b083d86501b0d3c12e05629705c02e07bb14885d1600bb1cec5220765900ec20765900ec2076' +
      '5900ec20765900ec20765900ec20765900ec20765900ec72b04b81d86501b0cbc12e05629705c02e07bb14885d16003b1dec5220765900ec' +
      '72b04b81d86501b0cbc12ee5638c82a82942920d21a20f3abfbec12d69742ab4229058ba9c351d08249898a7273706fb25365ab6c1425e89' +
      'a872e419512d9a7e31071d9f21b36c11807987751680791c04531dd65900e66f104c7558670198bf4130d5619d0560fe06c1548775168079' +
      '1c04531dd65900e66f104c7558670198bf4130d5619d0560fe06c1548775168039606e63250d09763118988a505fc44008309890817f492c' +
      'f095a82942a2a608899a2224d91022fa06b7242290580602096663b05f060b776569a290a5894296260a599a286469a29022d8c568602b42' +
      '7d110321c0604206fea50f3abfbec12d89082496814082d918ec973b48fdee20f5ab81ad488c7d341f78c5100b7a25600e9803e68039d900' +
      '00000102c0540000000078f80000000000bd000000000000883f10',
  },
  {
    name: 'strip speed 0', mesh: 'strip', speed: 0,
    features: ['constrained multi-parallelogram prediction', 'per-vertex attributes', 'prediction-degree traversal', 'quantized encoder', 'raw symbols', 'valence edgebreaker', 'wrap transform'],
    faces: 65598, points: 65600, ids: [0],
    reference: 'fbf26bf96fb955b8f3de4f8647ec6871eb7c01fe9b7f59537bc99fab70c6e8f6',
    data: '445241434f02020101000002c08004be800400be80040000ff01119f80020102040704fd3f05c97500e0ba9e800201010307014001000000' +
      '000001ff00010100090300000204010101068d01213d610161010404043304049f0404ff3304a23a50ebd064007cc902b6bbeb9bca4d2309' +
      'c4b3eaafa1daf4497d4ad52eb94267a695c8101970aecb0c420e0871a55e081b5f4390dbcca176901477cc55a9082b5e7b2f3524d9a34dbb' +
      '68ab0cf42b5a23b698a06390128dde09fac4dcca0a9a5b80cb7ec81856c5b89e90a023d11f8afc29badbc6de8b03bd9a3a465811cf9c0358' +
      'f581e29db72c1adabe211de39bca152aa5fa4c86038a44391b9cca4d2309c4b3ea8f997bf549bde7886e3936929b95c8c87ca8721bccfdc2' +
      'f2251f710e48d117f9ffb99495f3ead932b2430ef42b5a23b69810148f2e97e40f2a0f6799008a1c90f2f30a990c5486e9f80b0469a47cc2' +
      'ea2adbf90847380eb2806a920a4c995929b04d37b99a92733e14cf1c04bdf6a94e34a62cb20ab10b4df000ebcde8ee8c37cc10be211de323' +
      '2f8e0dcb7f9ad6cdb9b97c799401d7977c970ae143721403ccc862ba25dae6c471dad35d9ab5db386b29c39cfda12108cd3383cb05f72924' +
      'd9a34dbb68ab0cf42b5a23b698101477cc55b90afac4dcca0afa6c52487dd82a3b4742e4cb0cb26800a4d9329fb1b01488c376c3003427c2' +
      '37d310ab8322c096f89d2cad7e03745daf76b3eeeacde8ee8c37cc10be996c48fa309ace611b14cfe4fb05079358f69acf9589621c5f5070' +
      'cb3ff397dc18541e6f846811c1616274ac846462f4f3860c545e7b2f3524d9a34dbb68ab0cf42b5a23b698a06390128dde09fac4dcca0a9a' +
      '5b80cb7ec81856c5b89e90a04bf02d8d33a50da35dcc6db0784e8d89a0343c88d4d8ba19f8f516def29e36cc10be211de39bca152aa5fa4c' +
      '86038a44391b242f8ead6269f5a9aea3f82d225be3f13da1d39894e6926811870e4ec12320658c8bd117f9ffd93ac39cfdd932b2430ef42b' +
      '5a23b69810148f2e97e40f2a0f6799008a1c901a1e018ecc55b90afac4dcf2f9a676f7eac418546e67da24fdfce5cc5b14975e73138318dc' +
      'bc90292432bcb9b94c937a0c5fb7b530504b038a44391b9cca152aa5fa5cc69203b6bbeb9bca4d2b1acdd64d2b1aa5efe388bf494519cf3b' +
      '0e4cc9a850a825dae6c471dad35d9ab513690da01177f4a8ee1bfae4e0fd6c74807323b69810148f2e97e40f2a0f6721c5c37b0f20050b99' +
      '0c54ae11c135bbdb485683371f813bf368201a60f6e860a3348cde58aa99cad09a3a4658f5a9be2eab7f032c9f53007cc902b6abbf53b48a' +
      '2db10b4df000ebe574ad997f6bcee4016d6bde7375ce156f3440782b6b59d2c50f2e3d7420443efbc7b40e65f85e4368e636ba48d42114ba' +
      'a025cffe5583cb05efb59810148f2e97e40f2a0f67210dcb1c90f2f30ac13533d6dcf2f9a6fe68ab0d5a5b6e67022c0e1a60f63080292ecc' +
      '6db0784e8d89a0343c88d4d8ba19f8f516def29e36cc10be211de39bca152aa5fa4c861387d285dfd85f6bfa4e42e21bee10c381e806dc44' +
      'c7213464b68121138ea850c02bc49b2051b078c750b812df241c16989e0f20050b990cf42b5a23b69810148f2e97e40f2a6f7323b6981014' +
      '77cc55b90afac4dcf2f9a676f7eac418546e67da24fdfce5cc5b14975e73138318dc7c7918b70197832288d4d8ba19f8f55eb7b5283ecc10' +
      'be211de39bca152aa5fa5cc69203360adf611477ad626911cfe4fbc52115bd82b2046ea8b66ad7564eba0bed3a38d1f626150411eeae6162' +
      '74ac143733f6e0fd6c74807323b69810148f2e97e40f2a0f6721c5c37b0f20050b990c54ae11c135bbdb485683371f813be3a791912da0b3' +
      '015ac52ac123302f2a22696911cf1c042d14cf9c0330b4ead720e95cc69203b6abbf53b48a2db10b4df090321214e4cef08abe2ebbf1126c' +
      'd4738ef1f4ce6d1067f54e330de63a1f9588c57dc9e66c74846811c13533d6dcba082b5e7baf1383cb05efb59810148f2e97e40f2af7c559' +
      'b47b86008a1c906274ac8464623ca4f5b262976382a51ed05088a28d20322247037af9375ab9f2a1886c1ac8adf190324272b402ba29df26' +
      '9f36cc10be211de39bca152aa5c22a03745daf4e6bfa4e42e21bee10c381e806dc44c7213464b68121138ea850c02bc49b20c13abb7e6404' +
      '4f8670a3121a948205348a5e35b2111cd2f0fb1d3524d9a34dbb68ab0cf4b3084135245174f50828ae1b715dd4ac655b7434d6092ae4689e' +
      '053215ad98d0b51558f971e4120430fd46e2764b8b9630504b038a44391b9cca4d2309ec2c1adabe211de39bca152aa5c22a032c9f53504b' +
      'abedee6cc30024fbdc781bef5608cfd7377ae509f024a57a9071dad35d9ab5430e0411eeae350bd2490f6d742067210dcb1c90f283e3206d' +
      '74206721c5c3f3ead932b2430ef4b308c92954ae1171555e0eb88498f9b80c19d992109eaac36194dc12935806b3877a0c17ded0bb4b6b16' +
      '033a3ecc10be211de39bca152aa57a62c3d75cc69203360adff1f6a9be2ebbf18aaea3f82d42939c40225d0922be91d7e878da24d5f1a593' +
      '827b5b21326a662dd42114baa0f5d4bc67838347ab18ecd8a34dbb68ab0cf42b5a23b698a06390128dde09fac4dcca0a9a5b80cb7ed82a3b' +
      '474ae8980cb26800a4111c1b26c04e67bfc9e4eaef73beef462fe61c04bdf6a94e34a62c1adabe211de39bca152aa5fa5cc652cb55391b24' +
      '2f8ead6269f5a9aea3f82d225be3f13da1d39894e6926811870e4ec1eb93827b5b21326a662dd42114ba48a43b8a25e60e5e8818ecd8a34d' +
      'bb68ab0cf42b5a230ed3747f90a296b22ebf35799b258e5bb80ded8f36db99d3c53e3cef311a60f63080292ecc6db0784e8d89a0343c88d4' +
      '885e91ded6152aa5fa5cc652cb55391b9cca152aa5fa5cc69203b6bbeb9bca4d2309c4b39a3a4658115fd5b46a73b639187735c3c021ccfd' +
      '927b9071dad35d9ab5430e0411ee860c5486e9206d74206721c5c37b0f20a576057a2e0f6d74206721c5c3f3ead93ac37c129e9d6b25ba50' +
      '482b70842448b601ccfdca00dec7a411975e73b3f84bc3bc90292432bcb9b94c937a0c5fb7b5283ecc10be211de39bca152aa5fa5cc69203' +
      '360adff1f6a9be2ebbf18aaea3f82d42939c40225d0922be91d7e878da249db89003332b32b844995b80b362d8f1c4f5ca48a43bba34d35c' +
      'ab9918ecd8a34dbb68ab0cf42b5a23b698a06390a2965aba48d42114bab0b5905e8424482ec705cd0efdddc7f4933068733831411008d0e5' +
      '9c0057e6e59c0027028b4e34a62c1adabe211de39bca152aa5fa5cc652cb55391b242f8ead6269f5a9aea3f82d225be361c8d23e64b68121' +
      '138ea850c02bc47b9751ebf038af5bb8cd241c16989e0f20050b990cf42b5a23b69810148f2e97e40f2a0f6799008a1c9062f4f3ae3533d6' +
      'dcf2f9a6fe68ab0d5a5b6e67022c0e1a60f63080292ecc6db0784e8d89a0343c88d4d8ba19f0d6152aa5fa5cc69203b6dfc047626b498699' +
      'd00242007cc902b6bbeb232f8ead626911cfe4fbc52115bd82b2046e182f9a120415b87de5d842648538150411eeae6162f4f3ae350bd249' +
      '0f6d74206721c5c3f3eaa1814dd21383cb05efb598101477f4a8ee1bfa6c52a011a776f7eac4c8ba9202ccfdca00dec7a419d982c80ed6de' +
      'f406940efe93276b54831db6bbeb9bca15125f4d4903745daf76b3eeeacde8ee8c37cc10be996c48fa30daadf1903242db41fb276dd7e1bf' +
      'd3cc5b14e7a8a8f141af70ce3d83d06c150469a484646274ac143733f6e0fd6c0c912323b69810148f2e97e40f2a0f6721c5c37b0f20050b' +
      'c13533d6dcca0a9adb48feb81ccd5b7b2b15808f7ab59b8cb3d62a7112ab3ac30034b70197832288d4885e91ded6152aa5fa5cc69203b6ab' +
      'bf53b48a2db10ba52a1d4f12a4ed5a8609f0d08b0c07940efe939f4e73b3609f7b352441532d80a4dad8f3c85d3874846811c13533d6dcca' +
      '0ad2f0fb9d1383cb7d4f03efeeb59810148f2e97e40f2a0f6799008a9c1b31be0d7364623ca4f5b262976382a51ed05088a28d2032224703' +
      '7af9375ab9f2a1886c1a604e6bfa4e4272b402ba29df269f36cc10be211de39bca4d2309ec2c1adabe216dd81c319ace618328c8052cbd6e' +
      '39bbe5540e7c9405e7a8a8110498bba03197e7fa6e16ec092b93d28ba497134e39ebd932b2b36e74206721c5c3f3eaa1814dd21383cb05ef' +
      'b598a06390a2965aba488c2c1fed27a08be9ee687d20443e93d8cf908e0163fdd5def406940efe93276b54831db6bbeb9bca15125f4d4903' +
      '745daf76b3eeeacde8ee8c37cc10be996c48fa30daadf1903242dbc987de663ffc7a586e8d98d07d54e530e25d4639738c8b41c6eaec6fd2' +
      '185174a562c19c1b3196759d350b02fc1d3524d9a34dbb68ab0cf42b5a230ed3747fd8f1c445193fdb121fed27a08be9ee687d20443e93d8' +
      'cf908e0163bd325ab99a9273a628c8adf190324272b45a8609d821cac252e95cc69203b6abbf53b48a2db10ba52a1d4f4272b402bab97c79' +
      '9401af81e80ec311d93e0c562cf5bdc86a9a319746dbf9a0a36b1439af33db13ba48d4216c2e0787beae0f2a0f6721c5c3f3eaa1814d5235' +
      '24d9a3cd61872966f2f30ac135337e523061d85a4678cd6cb2995afa1fee8c25ec5856f2620a114916bb2dcdeb1bf9350adf611477ad6241' +
      'b48a2db10b4df000ebcde8ee8c3764397b0b4df000ebe574ada9f18aaea320e715f74cdb1b71121beecb55a3e8c89aec497b0c2ab45840f8' +
      '7c652d8c2cdf246cfac99f129e359bae0f2a0f6721c5c3f3eaa1814d5285f31233e4800f8d0f20050bc1353316c43051f09df125ac908c63' +
      '829a1dc6188e41e6a55488665a45c9f4497d4a6d3242e21b9ecab94c93aa4b6b160342007cc902b6abbf53b48a2db10b4df0903212a4ed02' +
      'bab97c79bcb9c1f08218dc149f3e0c562cf5bdc86a9a31df032ab45840f87c6535b812df241cb639aefd2967f7992fc9c01383cb05efb598' +
      '10148f2e97e40f2a0f6799008a9c1b71059aa063d879ef9df125ac908c63829a1dc64860cb13b1e334cb6c93b7f4497d4a6d3242e21bee10' +
      'a3bfdf8b0c5fb7b530007cc902b6abbf53b48a2db10ba52a1d4f4272b402bab97c799401af81e80ec311d93e0c562cf52da68710272e5c51' +
      'fd301b92686b8e2427948205241a9462c11c9062f4f3860cf42b5a23b69810148f2e97e40f2a6f7323b698a063d8f1c4451957d9907e5ab3' +
      'd770cf7c241c3a7b1f5b891d3ce2c4e2feda27bb2dcdeb1bf9350adf611477ad6241b48a2db10b4df000ebcde8ee8c37cc70ca0b4df000eb' +
      'e574ada9f18a56b619f3be968e993a6b9fdb9068dd131c33d57b966e520bfcda6c155c5832a44d5e059aa063d8815d5abaa025cfae0f2a0f' +
      '6721c5c3f3eaa1814dd21383cb05ef0dd3747fd8f1c4451957d9905e849cc770cf7c245c2cc6188e41e6a55488667ad627bb2db5e41c31da' +
      'adf100632e5131704e31a3bfdfbb4b6b160342007cc902b6abbf53b48a2db10ba52a1d4f42e21bee10ab8322c894376836033ed927c9f91b' +
      '33d57b966e6af2a5baea2ad39d2c1fedbfc2fcdabd4d8395f3eaa1814dd21383cb05efb59810148f2e97e40f2a0f6799008a9c1b31be0ddb' +
      '585e5dd4cc1749ac908c63829a1dc668623360ac1967a6259745140ba5efdbbb95b032daadf100ebcdf8f2aa7f03745daf76b3eeeacde8ee' +
      '8c37cc10be996c48ea3ecf1c042d14cfe4fb05079358f69acf9589621c5f5070cb3ff397dc18541e6f846811c1616274ac846462f4f3860c' +
      '545e7b2f3524d9a34dbb68ab0cf42b5a23b698a06390128dde09824763975080fd0943d990666b91832ec705cd0efdddc7f4933068733831' +
      '411008d0e524d45b3212a4ed5a8609f0f29e36cc10be211de39bca152aa5fa4c86038a44391b242f8ead6269f5a9aea3f82d225be3f13da1' +
      'd39894e6926811870e4ec12320658c8bd117f9ffd93ac39416e19564f2f30a990cf42b5a23b69810148f2e97e40f2a6f7323b698101477cc' +
      '55b90afac4dcf2f9a676f7eac418546e67da24fdfce5cc5b14975e73138318dcbc90292432bcb9b94c937a0c5fb7b530504b038a44391b9c' +
      'ca152aa5fa5cc69203b6bbeb9bca4d2309ecf4a9be2e2bd03d22a5064c3caff1d737bacae90b69ac677c62152b32b844995b80b362d8f1c4' +
      'f5ca48a43bba34838347ab18ecd8a34dbb68ab0cf42b5a23b698a06390a296b22ebf9d6b25ba50482b70842448b601ccfdca00dec7a41197' +
      '5e73b3f84bc3bc90292432bcb9b97c7914869988e4b136cc10be211de39bca152aa5fa5cc69203360adff1f699aee3e59c0057e6157fa6fa' +
      '43629d2597b57b70d56ad7564eba0b55911cb7321b5f4368e636ba48d4216c2ebf359bfe5583cb05efb59810148f2e97e40f2a0f67210dcb' +
      '1c90f2f30ac13533d6dcf2f9a6fe68ab0d5a5b6e67022c0e1a60f63080292ecc6db0784e8d89a07c795c2b9bacd3885e91ded6152aa5fa5c' +
      'c69203b6abbf53b48a2db1d351c69203b6bbeb9bca4d2b1acdd62db5e4248460e43269bb6a9405e7a8a8f141af488259bb1749ac6883957b' +
      '0f7874ac8464f2f30a990cf42b5a23b69810148f2e97e40f2a0f6799008a1c9062f4f3ae3533d6dcf2f9a6fe68ab0d5a5b6e67da24857a50' +
      '59b30386147af9375ab9f2a188f406ab8459a9714481220d3f773d3ba1b38a2db10b4df000ebcde8ee8c37cc10be996c48fa309ace618328' +
      'c8052cbd6e39bbe554766191d36dbfd03a23db9ebab268f125ac6883957399cd99250b9062f4f3860cf42b5a2b2a24d9a34dbb68ab0cf42b' +
      '5a23b698184fe712133f730c14ba50b8121fed27a08be9ee687d20443e93d8cf908e0163fdd5def406940efe93276b54831db6bbeb9bca4d' +
      '2309ec2c1adabe211de39bca152aa5fa5cc652cb55391b242fe61c042d143ffe0dd82ad5a12597b57b70d56ad7564eba0b55911cb7321b5f' +
      '43d0f8f36c2334193f730c14baa0f5d4bc6783cb05efb59810148f2e97e40f2a0f6799008a1c906274ac8464623ca4f5b262978be9ee10d3' +
      '5088a28d20322247037af9375ab9f2a1886c1ac8adf190324272b402ba29df269f36cc10be211de39bca152aa5fa4c86038a4481220d3fcf' +
      '1c042d143ffe0d900f5cbbe5540e7c94f5a46217d8cbbd99200656c54899a57b6635b812df241c169816ebd932b2b36e74206721c5c3f3ea' +
      'a1814d5235245174f5800f8d0f20050bc135337e523061d85a4678cd6cb2995afa1fee8c1d2aedc027368276e3e16bd9ef73beef462f8ead' +
      '6241b48a2db10ba52a1d4f1214e4be7e03745daf76b3f6fe396f1d88ce61abf6a9aea320e715f74cdb1b7112630c562cf5bdc86a9a31df03' +
      '2ab45840f87c652d8c2cdf246cfac9bffda1814d523524d9a3cd6187013833704d523524d9a34d8395f3ead932b2430e0411eeae61dad35d' +
      'ca20fe4455c1ced222d03659c52ac123302f2aba45c971c80c7896dc10ab8322c096a04c93aa4b6b160342007cc902b6abbf53b48a2db10b' +
      'a52a1d4f12a4ed02bab97c799401af81e80ec311d93e0c562cf5bdc86a9a319746dbf9a0a36b1439af33db13ba48a43b8a25e60e5e80162a' +
      '0f6721c5c3f3eaa1814d523524d9a34d8395f3ead93ac39cfdd93ac3ecbb45751be0c901ad952d8d0844c7a08c46dd34bc6761349fc5c160' +
      '2288d488beef462f8ead6241b48a2db10b4df000ebcde8ee8c37cc10be996c48ea3ecf9c0358f5a9be2e2bd015f74cdb1b71121beecb55a3' +
      'e8c89aec497b0c02d6090242da290411eeae3533d6dcba082b5e7b2f3524d9a34dbb68ab0cf42b5a23eed65f9273637f90a296b22ebf3579' +
      '9b258e5bb80ded8f36dbf9084790cf144905cfd717543842361aab3ac3c02c75cee574ada9f18a4e34a62c1adabe216dd80c3f773d3bc92c' +
      '1adabe211de3232f8ead6241b4ea8f997bf549bde7886e3936ba1917848e1748ac7c06420eb87c302181aa00a5bffdb99495f3ead932b243' +
      '0ef42b5a23b69810148f2e97e40fda902323b69810148f3e9bca0ad2c0490f35337e52487dd82a3b4742e4cb0cb26800a4d9329fb1b01488' +
      'c376c30034dfb9b97c79148609f0f29e3664397b0b4df000ebcde8ee8c37cc10be211de3232f8ead6269f5a9be2e2bd0157fa65a45c12378' +
      'dc0fb964906115a38e307ea825dae6c471dad35d9ab5db386b29c39cfda12108cd33838347ab18ecd8a34dbb68ab0cf42b5a23b698101477' +
      'cc55b90afac4dcca0afa6c52487dd82a3b4742e4cb0cb26800a4d9329f494571a4c3766b77d6cdb9b97c79bcb929af2cad7e03745daf76b3' +
      'eeeacde8eebc5da68d36cc70ca0b4df0903212a4ed02bab9343cc894376836db6b6e037694e6926811870e4ec1eb93827b5b21326a662dd4' +
      '2114ba48a43bba34d35cab9918ecd8a34dbb68ab0cf42b5a230ed3747f90a296b22ebf35799b258e5bb80ded8f36dbf9084790cf144905cf' +
      'd7175438c2bf7b4225e29e89a0343c88d4d8ba19f0d6152aa5fa5cc69203b6abbf53b48afd5ee95cc69203b6abbf7bf5a94e347eb39a3a46' +
      '58115fd5b46a73fe769c1497bfe9f1e6095937302a7fef24dfa59b258e33db6b2ebf359bfe5583cb05efb59810148f2e97e40f2a6f7323b6' +
      '9810148f3e9bba082b86e92035337e52487dd82a3b87c1ee0cccfdca00dec7a411975e73b3f84bc3bc90292432bcb9b94c937a0c5fb7b528' +
      '3ecc10be211de39bca152aa5fa5cc69203b6bbeb9bca4d2b1acdd64d135b2df9ad1dd3724db639187735c3c021ccfd927b9071dad35d9ab5' +
      'db386b29c39cfda12108cd33838347ab18ecd8a34deb72ed9a37ab0cf42b5a23b698a06390a2965aba48d42114ba50482b70842448b601cc' +
      'fdca00dec7a411975e733831514f3b8f292432bcb9b97c7914869988e4b136cc10be211de39bca152aa5fa5cc652cb55391b242f8ead6269' +
      'f5a9aea3f82d42939c40225d0922be91d7e878da24d5f1ad15c2e96ccd38af5bb8cd241c16989e0f2095e3f80bf42b5a23b69810148f2e97' +
      'e40f2a0f67210dcb1c9062f4f3ae3533d6dcf2f9a6fe68ab0d5a5b6e67022c0e1a60f63080292ecc6db0784e8d89a0343c88d4d8ba19f8f5' +
      '16def29e36cc10be211de39bca152aa5c22a03745daf76b37e3212a4ed02bac16022c8943768360351b9660e7c9405e7a8a8f141af488259' +
      'bb1749ac6883957399cd61872966f2f30a990cf42b5a23b69810148f2e97e40fda902323b698101477cc55b90afac4dcf2f9a676f7eac4c8' +
      'ba9202ccfdca00e6cc5b14975e73b3f84bc3bc90292432bcb9b94c937a0c5fb7b5283ecc10bee90fc1190038d0ca152aa5fa5cc69203360a' +
      'df6114cf1c042d14cfe4fbc52115bd82b2046ea8b66ad7564eba0bed3a38d1f626150469a484646274ac143733f6e0fd6c74807323b69810' +
      '148f2e97e40f2a0f6721c5c37b0f20050bc13533d6dcca0a9adb485683371f813bf368201a60f6e8302ab4a56c0bdb34dc10696911cf1c04' +
      '2d14cf9c0330b4ead720e95cc69203b6abbf53b48a2db10b4df0903212a4ed5a8609f0d08b0c07940efe939f4e73b3609f7b352441532d80' +
      'a4dad8f3c85d3874846811c13533d6dcca0ad2f0fb9d1383cb05efb59810148f2e97e40f2a0f67210dcb1c90f2f30ac13533d6dcf2f9a6fe' +
      '685bd090d43c17f0191f173ded23234191484e12ab3a6b77af99d4f0bb95303fcf9c0358f581ca50c65cc69203b6abbf53b48a2db1d351c6' +
      '9203b6bbeb9bca4d2b1aa5ef737efbc91272e43269bb6a9405e7a8a8f141af488259bb1749ac6883957399cd61872966f2f30a990cf42b5a' +
      '7bf8ca11b69810148f2e97e40fda902323b698a06390a2965aba488c2c1fed27a08b511b36ad8d423e93109dd63e7961dc12ab3a6b77afd9' +
      '94276b54831db6bbeb9bca152aa5c22a03745daf76b3eeeacde8ee8c37cc10be996c48fa30daadf19032426a46464916bbe554766191d36d' +
      'bfd08a096503342076e7fa6e16ec0943e9567aa4cf7ae0af0f2095e3206d0c912323b69810148f2e97e40f2a0f67210dcb1c9062f4f3ae35' +
      'bbd3ac1e61103b2fd8ee687d20443e93d8cf908e0163fdd5def406940efe93276b54831d360adff1f6a94e34a62c1adabe211de39bca152a' +
      'a5fa5cc652cb55391b242fe61c042d143ffeb5e762712620fc1247263c0548bcaee2e408fc900f120756c54899a57b6635b812df241c1698' +
      '16eba12108cd3383cb05efb59810148f2e97e40f2a0f6799008a1c906274ac8464623ca4f5b262976382a51ed05088a28d20322247037af9' +
      '375ab9f2a1886c1a604e6bfa4e4272b402ba29af0611b6738d36cc10be211de39bca15125f4d4903745dbf267c89ca9d3efa82a88e766b8f' +
      'f4d6aa99c737851d523f2f633b2ec705067eee5a8208a316dad8a8af13d35cab91162a0f6721c5c3f3eaa1814d523524d9a3cd6187013833' +
      '1008cd33d314d510564368e6ae30c62adbf90847380eb2806a32c49c152ba06253ca0b508d89a8602288d4885e91ded6152aa5fa4c86038a' +
      '44391b9cca152aa5fa5cc69203b6bbeb9bca4d2b1acdd64d2b1aa5efe388bf494519cf5344fc0678fbfdfff9fcfffffabf8abd8004ff31d4' +
      '4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4be3508100000000000000ff' +
      'ff0000000000000ad7a3bc000000002d32834210',
  },
];
