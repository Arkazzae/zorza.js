import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { PackError, UNORM16_MAX } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { buildPack } from '../../src/pack/build.ts';
import { decodeDraco } from '../../src/pack/draco.ts';
import type { DracoMesh } from '../../src/pack/draco.ts';
import { bufferViewBytes, dracoAccessors, GlbError, parseGlb } from '../../src/pack/glb.ts';
import type { PackBudget as Budget } from '../../src/pack/glb.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { encodeTaggedSymbols } from './draco-encode.ts';
import { f32, header, i32 } from './draco-streams.ts';
import { GltfBuilder, grid } from './fixtures.ts';
import { dracoMeshes } from './draco-meshes.ts';
import type { DracoMeshSpec, DracoValueType } from './draco-meshes.ts';
import { VECTORS } from './draco-vectors.ts';
import type { DracoVector } from './draco-vectors.ts';
import { meshoptGlb, readGlb, writeGlb } from './meshopt-encode.ts';

const DRACO = 'KHR_draco_mesh_compression';
const pack = (bytes: Uint8Array) => buildPack([{ file: 'd.glb', bytes }], { codecs: nodeCodecs });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const unhex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const vector = (name: string): DracoVector => VECTORS.find((v) => v.name === name)!;
const decoded = (v: DracoVector): DracoMesh => decodeDraco(unhex(v.data), { faces: v.faces, points: v.points }, (m) => {
  throw new GlbError(m);
}, { bytes() {}, steps() {} });
const edit = (glb: Uint8Array, change: (json: any) => void): Uint8Array => {
  const { json, bin } = readGlb(glb);
  change(json);
  return writeGlb(json, bin);
};
const refuses = (bytes: Uint8Array, re: RegExp): void => {
  assert.throws(() => pack(bytes), (e: unknown) => e instanceof GlbError && re.test(e.message), String(re));
};

/** glTF accessor component type and normalisation of each encoder value type, by attribute name. */
function format(name: string, type: DracoValueType): { componentType: number; normalized?: boolean } {
  if (type === 'f32') return { componentType: 5126 };
  if (type === 'u8') return name === 'COLOR_0' ? { componentType: 5121, normalized: true } : { componentType: 5121 };
  if (type === 'u16') return { componentType: 5123 };
  throw new Error(`no glTF format for ${type}`);
}

interface ModelOptions {
  /** Keep the primitive compressed (the extension), or store the decoded data in plain accessors (the twin). */
  compressed: boolean;
  indexType?: number;
  mode?: number;
  /** An uncompressed morph target on POSITION, in decoded vertex order. */
  morph?: boolean;
  /** A sparse override of TEXCOORD_0's elements 1 and 7. */
  sparse?: boolean;
  /** Names to leave out of the primitive and the extension. */
  skip?: string[];
  /** Compressed, with the decoded data also stored in the accessors and the extension only used, not required. */
  fallback?: boolean;
}

const TYPED: Record<string, (values: ArrayLike<number>) => Uint8Array> = {
  5126: (v) => new Uint8Array(Float32Array.from(v).buffer),
  5121: (v) => Uint8Array.from(v),
  5123: (v) => new Uint8Array(Uint16Array.from(v).buffer),
  5125: (v) => new Uint8Array(Uint32Array.from(v).buffer),
};

/**
 * A model of one Draco primitive (`compressed`), or its uncompressed twin that stores the decoded mesh in plain
 * accessors. Both have the same JSON otherwise, so they must pack to the same bytes.
 */
function model(v: DracoVector, spec: DracoMeshSpec, o: ModelOptions): Uint8Array {
  const mesh = decoded(v);
  const g = new GltfBuilder();
  g.json.accessors = [];
  const stream = o.compressed ? g.bufferView(unhex(v.data)) : -1;
  const attributes: Record<string, number> = {};
  const ids: Record<string, number> = {};
  spec.attributes.forEach((a, k) => {
    if (o.skip?.includes(a.name)) return;
    const values = mesh.attributes.find((x) => x.uniqueId === v.ids[k])!.values;
    const { componentType, normalized } = format(a.name, a.type);
    const type = ['SCALAR', 'VEC2', 'VEC3', 'VEC4'][a.components - 1];
    const acc: any = { componentType, count: v.points, type, ...(normalized ? { normalized } : {}) };
    if (a.name === 'POSITION') {
      acc.min = [0, 1, 2].map((c) => Math.min(...Array.from({ length: v.points }, (_, i) => values[i * 3 + c])));
      acc.max = [0, 1, 2].map((c) => Math.max(...Array.from({ length: v.points }, (_, i) => values[i * 3 + c])));
    }
    if (!o.compressed || o.fallback) acc.bufferView = g.bufferView(TYPED[componentType](values));
    if (o.sparse && a.name === 'TEXCOORD_0') {
      acc.sparse = {
        count: 2,
        indices: { bufferView: g.bufferView(new Uint8Array(Uint16Array.from([1, 7]).buffer)), componentType: 5123 },
        values: { bufferView: g.bufferView(new Uint8Array(Float32Array.from([0.25, 0.5, 0.75, 1]).buffer)) },
      };
    }
    attributes[a.name] = g.json.accessors.push(acc) - 1;
    ids[a.name] = v.ids[k];
  });
  const indexType = o.indexType ?? 5125;
  const indices = g.json.accessors.push({
    componentType: indexType, count: v.faces * 3, type: 'SCALAR', ...(o.compressed && !o.fallback ? {} : { bufferView: g.bufferView(TYPED[indexType](mesh.indices)) }),
  }) - 1;
  const prim: any = { attributes, indices, ...(o.mode !== undefined ? { mode: o.mode } : {}) };
  if (o.morph) {
    const deltas = Array.from({ length: v.points * 3 }, (_, i) => (i % 3 === 1 ? ((i / 3) % 5) * 0.01 : 0));
    prim.targets = [{ POSITION: g.accessor(deltas, 'VEC3') }];
  }
  if (o.compressed) {
    prim.extensions = { [DRACO]: { bufferView: stream, attributes: ids } };
    g.json.extensionsUsed = [DRACO];
    if (!o.fallback) g.json.extensionsRequired = [DRACO];
  }
  const node = g.node({ mesh: g.mesh({ name: 'drawn', primitives: [prim] }), name: 'drawn' });
  g.scene([node]);
  return g.glb();
}

const MESHES = dracoMeshes();

test('a Draco primitive packs to the same bytes as its decoded data stored uncompressed', () => {
  for (const name of ['cylinder speed 5', 'sphere speed 2', 'knot speed 0', 'holed unquantized speed 5', 'box sequential']) {
    const v = vector(name), spec = MESHES[v.mesh];
    const compressed = model(v, spec, { compressed: true });
    assert.deepEqual(parseGlb(compressed, 'd.glb').warnings, [], 'the extension is supported, required or not');
    const got = pack(compressed), want = pack(model(v, spec, { compressed: false }));
    assert.equal(sha(got.bytes), sha(want.bytes), name);
    assert.deepEqual(got.warnings, want.warnings);
  }
});

test('the packed Draco mesh, read back through the pack reader, is the source model within the quantization bounds', async () => {
  const v = vector('cylinder speed 5'), spec = MESHES[v.mesh];
  const content = await (await openPack(pack(model(v, spec, { compressed: true })).bytes)).content();
  assert.equal(content.meshes.length, 1);
  const m = content.meshes[0];
  const r = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  const dv = new DataView(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength);
  const wide = m.indexFormat === 'uint32';
  const index = (i: number): number => (wide ? dv.getUint32(i * 4, true) : dv.getUint16(i * 2, true));
  const src = spec.attributes[0].values, srcIdx = spec.indices;
  // Draco's 14-bit grid over the model's extent (2), then the pack's 16-bit grid over its box.
  const ext = [0, 1, 2].map((c) => m.aabbMax[c] - m.aabbMin[c]);
  const tol = 2 / (2 ** 14 - 1) / 2 * Math.sqrt(3) + Math.max(...ext) / UNORM16_MAX / 2 * Math.sqrt(3) + 1e-6;
  const at = (p: ArrayLike<number>, i: number): number[] => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]];
  const near = (a: number[], b: number[]): boolean => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= tol;
  const count = m.submeshes.reduce((n, s) => n + s.indexCount, 0);
  assert.equal(count, srcIdx.length, 'every source triangle is kept');
  // As sets of triangles over positions: Draco and the packer both reorder vertices and turn corners.
  for (let t = 0; t < srcIdx.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => at(src, srcIdx[t + k]));
    let found = false;
    for (let u = 0; u < count && !found; u += 3) {
      const [x, y, z] = [0, 1, 2].map((k) => at(r.positions, index(u + k)));
      found = [[x, y, z], [y, z, x], [z, x, y]].some(([p, q, s]) => near(p, a) && near(q, b) && near(s, c));
    }
    assert.ok(found, `source triangle ${t / 3}`);
  }
});

test('morph targets, sparse storage and index types on a Draco primitive read as on an uncompressed one', () => {
  const v = vector('cylinder speed 5'), spec = MESHES[v.mesh];
  for (const o of [{ morph: true }, { sparse: true }, { indexType: 5123 }, { indexType: 5121 }]) {
    const got = pack(model(v, spec, { compressed: true, ...o })), want = pack(model(v, spec, { compressed: false, ...o }));
    assert.equal(sha(got.bytes), sha(want.bytes), JSON.stringify(o));
  }
  // TRIANGLE_STRIP: the stream holds 120 faces, and they are packed as those 120 triangles, the same bytes as the
  // decoded list stored plainly as TRIANGLES (a strip reading of the 360 indices would make 358).
  const strip = pack(model(v, spec, { compressed: true, mode: 5 }));
  assert.equal(sha(strip.bytes), sha(pack(model(v, spec, { compressed: false })).bytes));
  assert.equal(strip.toc.meshes[0].submeshes.reduce((n, s) => n + s.indexCount, 0), 360);
  assert.equal(pack(model(v, spec, { compressed: true, morph: true })).toc.meshes[0].morph?.targets, 1);
  // An accessor the extension names ignores its own bufferView (here junk bytes); one it does not name, a TEXCOORD_1
  // stored plainly, is read from its view, compressed primitive or not.
  const append = (glb: Uint8Array, bytes: Uint8Array, change: (json: any, view: number) => void): Uint8Array => {
    const { json, bin } = readGlb(glb);
    const at = Math.ceil(bin.length / 4) * 4;
    const grown = new Uint8Array(at + bytes.length);
    grown.set(bin);
    grown.set(bytes, at);
    json.buffers[0].byteLength = grown.length;
    change(json, json.bufferViews.push({ buffer: 0, byteOffset: at, byteLength: bytes.length }) - 1);
    return writeGlb(json, grown);
  };
  const junk = append(model(v, spec, { compressed: true }), new Uint8Array(v.points * 12).fill(0x7f), (j, view) => {
    j.accessors[j.meshes[0].primitives[0].attributes.POSITION].bufferView = view;
  });
  assert.equal(sha(pack(junk).bytes), sha(pack(model(v, spec, { compressed: false })).bytes), 'a named accessor\'s own bufferView is ignored');
  const uv1 = new Float32Array(v.points * 2).map((_, i) => (i % 7) / 7);
  const withUv1 = (glb: Uint8Array): Uint8Array => append(glb, new Uint8Array(uv1.buffer), (j, view) => {
    j.meshes[0].primitives[0].attributes.TEXCOORD_1 = j.accessors.push({ bufferView: view, componentType: 5126, count: v.points, type: 'VEC2' }) - 1;
  });
  assert.equal(sha(pack(withUv1(model(v, spec, { compressed: true }))).bytes), sha(pack(withUv1(model(v, spec, { compressed: false }))).bytes));
  // Attributes the extension does not name are read from their own accessors: a TEXCOORD_0 stored plainly beside it.
  const plainUv = edit(model(v, spec, { compressed: true }), (j) => {
    delete j.meshes[0].primitives[0].extensions[DRACO].attributes.TEXCOORD_0;
  });
  refuses(plainUv, /accessors\[\d+\] \(meshes\[0\]\.primitives\[0\] \('drawn'\) TEXCOORD_0\) has no bufferView \(implicit zeros\)/);
});

test('integer, normalized and quantized attributes of a skinned Draco primitive keep their types', () => {
  const v = vector('skinned speed 0'), spec = MESHES[v.mesh];
  const skin = (glb: Uint8Array): Uint8Array => {
    const g = readGlb(glb);
    const json = g.json;
    // Four joints up the cylinder, with identity inverse binds, stored after the model's own bytes.
    const ibm = new Float32Array(64);
    for (let k = 0; k < 4; k++) for (let d = 0; d < 4; d++) ibm[k * 16 + d * 5] = 1;
    const at = Math.ceil(g.bin.length / 4) * 4;
    const bin = new Uint8Array(at + ibm.byteLength);
    bin.set(g.bin);
    bin.set(new Uint8Array(ibm.buffer), at);
    json.buffers[0].byteLength = bin.length;
    json.bufferViews.push({ buffer: 0, byteOffset: at, byteLength: ibm.byteLength });
    json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType: 5126, count: 4, type: 'MAT4' });
    const joints = [1, 2, 3, 4].map((k) => json.nodes.push({ name: `bone${k}`, translation: [0, k === 1 ? -1 : 0.6, 0] }) - 1);
    json.nodes[0].children = joints.slice(0, 1);
    for (let k = 0; k < 3; k++) json.nodes[joints[k]].children = [joints[k + 1]];
    json.nodes[0].skin = 0;
    json.skins = [{ joints, inverseBindMatrices: json.accessors.length - 1 }];
    return writeGlb(json, bin);
  };
  const got = pack(skin(model(v, spec, { compressed: true, skip: ['_JOINTS16'] })));
  const want = pack(skin(model(v, spec, { compressed: false, skip: ['_JOINTS16'] })));
  assert.equal(sha(got.bytes), sha(want.bytes));
  assert.equal(got.toc.meshes[0].layout, 'skinned');
  assert.equal(got.toc.meshes[0].vertexColors, true);
});

/** The Draco model with a second mesh beside it, a grid stored plainly: three more views to compress with meshopt. */
function withGrid(v: DracoVector, spec: DracoMeshSpec, compressed: boolean): { glb: Uint8Array; views: number[] } {
  const { json, bin } = readGlb(model(v, spec, { compressed }));
  // A second mesh, a grid stored plainly, placed beside the first.
  const g = grid(3);
  const start = Math.ceil(bin.length / 4) * 4;
  const parts = [new Float32Array(g.positions), new Float32Array(g.normals), new Uint16Array(g.indices)];
  let length = start;
  const views: number[] = [];
  const offsets = parts.map((p) => {
    const o = Math.ceil(length / 4) * 4;
    length = o + p.byteLength;
    return o;
  });
  const out = new Uint8Array(Math.ceil(length / 4) * 4);
  out.set(bin);
  parts.forEach((p, k) => {
    out.set(new Uint8Array(p.buffer), offsets[k]);
    views.push(json.bufferViews.push({ buffer: 0, byteOffset: offsets[k], byteLength: p.byteLength }) - 1);
  });
  json.buffers[0].byteLength = out.length;
  const acc = (view: number, componentType: number, count: number, type: string): number => json.accessors.push({ bufferView: view, componentType, count, type }) - 1;
  const n = g.positions.length / 3;
  const positions = acc(views[0], 5126, n, 'VEC3');
  json.accessors[positions].min = [-0.5, 0, -0.5];
  json.accessors[positions].max = [0.5, 0, 0.5];
  json.meshes.push({ name: 'floor', primitives: [{ attributes: { POSITION: positions, NORMAL: acc(views[1], 5126, n, 'VEC3') }, indices: acc(views[2], 5123, g.indices.length, 'SCALAR') }] });
  json.nodes.push({ mesh: 1, name: 'floor', translation: [3, 0, 0] });
  json.scenes[0].nodes.push(json.nodes.length - 1);
  return { glb: writeGlb(json, out), views };
}

/** The Draco model with the grid's three views compressed with KHR_meshopt_compression. */
function meshoptDraco(v: DracoVector, spec: DracoMeshSpec): Uint8Array {
  const withDraco = withGrid(v, spec, true);
  return meshoptGlb(withDraco.glb, 'KHR_meshopt_compression', [
    { view: withDraco.views[0], mode: 'ATTRIBUTES', byteStride: 12 },
    { view: withDraco.views[1], mode: 'ATTRIBUTES', byteStride: 12 },
    { view: withDraco.views[2], mode: 'TRIANGLES', byteStride: 2 },
  ]);
}

test('Draco primitives and meshopt buffer views in one file', () => {
  const v = vector('cylinder speed 5'), spec = MESHES[v.mesh];
  const plain = withGrid(v, spec, false), both = meshoptDraco(v, spec);
  const parsed = parseGlb(both, 'd.glb');
  assert.deepEqual(parsed.warnings, []);
  assert.deepEqual(parsed.json.extensionsRequired.sort(), [DRACO, 'KHR_meshopt_compression']);
  assert.equal(sha(pack(both).bytes), sha(pack(plain.glb).bytes));
});

test('Draco primitives that break the extension\'s rules fail, naming the file and the primitive', () => {
  const v = vector('cylinder speed 5'), spec = MESHES[v.mesh];
  const good = model(v, spec, { compressed: true });
  const where = "^d\\.glb: meshes\\[0\\]\\.primitives\\[0\\] \\('drawn'\\) \\(KHR_draco_mesh_compression\\): ";
  const prim = (j: any): any => j.meshes[0].primitives[0];
  const ext = (j: any): any => prim(j).extensions[DRACO];
  refuses(edit(good, (j) => (j.accessors[prim(j).indices].count -= 3)), new RegExp(`${where}holds 120 triangles, but the indices accessor has 119$`));
  refuses(edit(good, (j) => (j.accessors[prim(j).indices].count -= 1)), new RegExp(`${where}needs whole triangles, but the indices accessor has 359 elements$`));
  refuses(edit(good, (j) => {
    for (const a of Object.values(prim(j).attributes) as number[]) j.accessors[a].count += 1;
  }), new RegExp(`${where}holds 93 points, but the attribute accessors have 94$`));
  refuses(edit(good, (j) => (j.accessors[prim(j).attributes.NORMAL].count += 1)), new RegExp(`${where}attribute NORMAL has 94 elements but POSITION has 93$`));
  refuses(edit(good, (j) => (ext(j).attributes.NORMAL = 9)), new RegExp(`${where}gives attribute NORMAL the id 9, which the decoded mesh does not have \\(it has 0, 1, 2\\)$`));
  refuses(edit(good, (j) => (ext(j).attributes.NORMAL = 'one')), new RegExp(`${where}gives attribute NORMAL the id one, not a non-negative integer$`));
  refuses(edit(good, (j) => (j.accessors[prim(j).attributes.TEXCOORD_0].type = 'VEC3')),
    new RegExp(`${where}attribute TEXCOORD_0 \\(accessors\\[2\\]\\) is VEC3, but the decoded attribute has 2 components$`));
  refuses(edit(good, (j) => (ext(j).attributes.TEXCOORD_1 = 2)), new RegExp(`${where}names attribute TEXCOORD_1, which the primitive does not have$`));
  refuses(edit(good, (j) => delete prim(j).indices), new RegExp(`${where}is on a primitive without indices; the extension decodes indexed triangles, and their count comes from the indices accessor$`));
  refuses(edit(good, (j) => (prim(j).mode = 6)), new RegExp(`${where}is on a primitive of mode 6; the extension allows TRIANGLES \\(4\\) and TRIANGLE_STRIP \\(5\\)$`));
  refuses(edit(good, (j) => (prim(j).mode = 1)),
    /^d\.glb: meshes\[0\]\.primitives\[0\] \('drawn'\) uses KHR_draco_mesh_compression with mode 1; the extension allows TRIANGLES \(4\) and TRIANGLE_STRIP \(5\)$/);
  const knot = model(vector('knot speed 0'), MESHES.knot, { compressed: true });
  refuses(edit(knot, (j) => (j.accessors[prim(j).indices].componentType = 5121)), new RegExp(`${where}decodes index \\d+, which the indices accessor's componentType 5121 cannot hold$`));
  refuses(edit(good, (j) => (j.accessors[prim(j).indices].componentType = 5126)), new RegExp(`${where}needs an indices accessor of unsigned byte, short or int, not componentType 5126$`));
  refuses(edit(good, (j) => (j.accessors[prim(j).attributes.TEXCOORD_0].componentType = 5123)),
    new RegExp(`${where}attribute TEXCOORD_0 \\(accessors\\[2\\]\\) has componentType 5123 without normalized, but the decoded attribute holds floats$`));
  refuses(edit(good, (j) => (prim(j).attributes.NORMAL = prim(j).attributes.POSITION)), new RegExp(`${where}attribute NORMAL uses accessors\\[0\\], which already holds other decoded data$`));
  refuses(edit(good, (j) => (ext(j).bufferView = 40)), /^d\.glb: meshes\[0\]\.primitives\[0\] \('drawn'\) KHR_draco_mesh_compression refers to missing bufferView 40$/);
  refuses(edit(good, (j) => (j.bufferViews[ext(j).bufferView].byteLength -= 9)), new RegExp(`${where}the stream ends at byte \\d+ while reading`));
  refuses(edit(good, (j) => (prim(j).extensions[DRACO] = 7)), new RegExp(`${where}is not an object$`));
  refuses(edit(good, (j) => delete ext(j).attributes), new RegExp(`${where}has no attributes object$`));
  refuses(edit(good, (j) => (j.accessors[prim(j).indices].componentType = 'constructor')), /unknown componentType constructor$/);
  refuses(edit(good, (j) => (j.accessors[prim(j).attributes.NORMAL].type = 'toString')), /unknown type toString$/);
  refuses(edit(good, (j) => (ext(j).attributes.constructor = 0)), /names attribute constructor, which the primitive does not have$/);
});

test('Draco float UVs round to the nearest normalized uint16 value', () => {
  const v = vector('cylinder speed 5'), spec = MESHES[v.mesh];
  const input = model(v, spec, { compressed: true });
  const uvId = v.ids[spec.attributes.findIndex((a) => a.name === 'TEXCOORD_0')];
  const uv = decoded(v).attributes.find((a) => a.uniqueId === uvId)!.values;
  const normalized = edit(input, (j) => {
    const prim = j.meshes[0].primitives[0];
    Object.assign(j.accessors[prim.attributes.TEXCOORD_0], { componentType: 5123, normalized: true });
  });
  const glb = parseGlb(normalized, 'uv.glb');
  const prim = glb.json.meshes[0].primitives[0];
  const bytes = dracoAccessors(glb, prim, 'primitive')!.get(prim.attributes.TEXCOORD_0)!;
  const values = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const onGrid = Array.from(uv, (u) => Math.min(1, Math.max(0, u)) * UNORM16_MAX);
  assert.ok(onGrid.some((u) => Math.round(u) !== Math.floor(u)), 'this vector distinguishes rounding from flooring');
  assert.deepEqual(Array.from(uv, (_, i) => values.getUint16(i * 2, true)), onGrid.map(Math.round));
  assert.equal(pack(normalized).toc.meshes.length, 1);
});

test('Draco uint32 and signed normalized attributes convert to float accessor values', () => {
  const integer = (symbols: number[], min: number, max: number): number[] =>
    [0, 1, 1, ...encodeTaggedSymbols(symbols, 1), ...i32(min), ...i32(max)];
  const g = new GltfBuilder();
  // One sequential triangle with a float POSITION, uint32 values 0, 2^31, 2^32−1 and normalized int8 values −128, −127, 127.
  const stream = g.bufferView(Uint8Array.from([
    ...header(0), 1, 3, 1, 0, 1, 2,
    1, 3,
    0, 9, 3, 0, 0, 4, 6, 1, 0, 1, 4, 1, 1, 1, 2,
    0, 1, 1,
    ...[0, 0, 0, 1, 0, 0, 0, 1, 0].flatMap(f32),
    ...integer([0, 0xffffffff, 0xfffffffe], -0x80000000, 0x7fffffff),
    ...integer([255, 2, 508], -128, 127),
  ]));
  g.json.accessors = [
    { componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
    { componentType: 5126, count: 3, type: 'SCALAR' },
    { componentType: 5126, count: 3, type: 'SCALAR' },
    { componentType: 5123, count: 3, type: 'SCALAR' },
  ];
  const attributes = { POSITION: 0, _WIDE: 1, _SIGNED: 2 };
  const primitive = { attributes, indices: 3, extensions: { [DRACO]: { bufferView: stream, attributes } } };
  g.json.extensionsRequired = [DRACO];
  g.scene([g.node({ mesh: g.mesh({ primitives: [primitive] }) })]);
  const glb = parseGlb(g.glb(), 'types.glb');
  const converted = dracoAccessors(glb, glb.json.meshes[0].primitives[0], 'primitive')!;
  const floats = (index: number): number[] => {
    const bytes = converted.get(index)!;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Array.from({ length: 3 }, (_, i) => view.getFloat32(i * 4, true));
  };
  assert.deepEqual(floats(1), [0, 0x80000000, Math.fround(0xffffffff)]);
  assert.deepEqual(floats(2), [-1, -1, 1]);
});

test('a second Draco primitive sharing the decoded stream must agree with its point count', () => {
  const v = vector('cylinder speed 5'), spec = MESHES[v.mesh];
  const input = model(v, spec, { compressed: true });
  const shared = (extraPoints: number): Uint8Array => edit(input, (j) => {
    const mesh = j.meshes[0];
    const second = structuredClone(mesh.primitives[0]);
    for (const [name, index] of Object.entries<number>(second.attributes)) {
      const accessor = j.accessors[index];
      second.attributes[name] = j.accessors.push({ ...accessor, count: accessor.count + extraPoints }) - 1;
    }
    mesh.primitives.push(second);
  });
  assert.equal(pack(shared(0)).toc.meshes.length, 1);
  refuses(shared(1), /^d\.glb: meshes\[0\]\.primitives\[1\] .*\(KHR_draco_mesh_compression\): decodes to 93 points, but the attribute accessors have 94$/);
});

test('a Draco stream that fails to decode fails the file, even with uncompressed data to fall back on', () => {
  // The extension only used, and the decoded data also stored in the accessors: the stream is still what is read.
  const v = vector('cylinder speed 5'), spec = MESHES[v.mesh];
  const withFallback = model(v, spec, { compressed: true, fallback: true });
  assert.equal(sha(pack(withFallback).bytes), sha(pack(model(v, spec, { compressed: false })).bytes));
  const view = (j: any) => j.bufferViews[j.meshes[0].primitives[0].extensions[DRACO].bufferView];
  refuses(edit(withFallback, (j) => (view(j).byteLength -= 9)),
    /^d\.glb: meshes\[0\]\.primitives\[0\] \('drawn'\) \(KHR_draco_mesh_compression\): the stream ends at byte \d+ while reading/);
});

test('one budget bounds what a file decodes, meshopt views and Draco primitives together', () => {
  const v = vector('cylinder speed 5'), spec = MESHES[v.mesh];
  const budgeted = (bytes: Uint8Array, budget: Budget) => buildPack([{ file: 'd.glb', bytes }], { codecs: nodeCodecs, budget });
  // Inspect the exact decoder charges before downstream mesh construction spends from the same budget.
  function decodeOnly(bytes: Uint8Array, budget: Budget) {
    const file = parseGlb(bytes, 'd.glb', { budget: { bytes: 2 ** 31, steps: 2 ** 30, ...budget } });
    const prims = file.json.meshes[0].primitives;
    for (let i = 0; i < prims.length; i++) {
      dracoAccessors(file, prims[i], `meshes[0].primitives[${i}] ('drawn${i ? '#' + i : ''}')`);
    }
    for (const [i, view] of (file.json.bufferViews ?? []).entries()) {
      if (view.extensions?.KHR_meshopt_compression) bufferViewBytes(file, i, 'meshopt');
    }
    return file.budget;
  }
  /** Refused past the budget, naming the file, what was charged, how much, the running total and the limit. */
  const over = (bytes: Uint8Array, budget: Budget, unit: 'bytes' | 'steps', what: string, amount: number, total: number) =>
    assert.throws(() => decodeOnly(bytes, budget), (e: unknown) => e instanceof GlbError && e.message.startsWith('d.glb: ') &&
      e.message.includes(`${what} needs ${amount} ${unit}`) && e.message.includes(`total to ${total},`) &&
      e.message.includes(`${budget[unit]} ${unit} (PackBuildOptions.budget.${unit})`));
  const at = "meshes[0].primitives[0] ('drawn') (KHR_draco_mesh_compression)";
  // The decode's own charges, in order (draco.test.ts pins them), then the accessors' copies: here 4,416 bytes, as
  // much as the decoded output (120 triangles of uint32 indices, 93 points of 3 + 3 + 2 floats).
  const bytes: [string, number][] = [], steps: [string, number][] = [];
  decodeDraco(unhex(v.data), { faces: v.faces, points: v.points }, (m) => {
    throw new GlbError(m);
  }, { bytes: (n, what) => bytes.push([what, n]), steps: (n, what) => steps.push([what, n]) });
  const sum = (list: [string, number][]) => list.reduce((total, [, n]) => total + n, 0);
  const decode = sum(bytes), work = sum(steps);
  const draco = model(v, spec, { compressed: true });
  assert.equal(decodeOnly(draco, { bytes: decode + 4416 }).bytes, decode + 4416);
  over(draco, { bytes: decode + 4415 }, 'bytes', `${at} accessors`, 4416, decode + 4416);
  over(draco, { bytes: decode - 1 }, 'bytes', `${at} ${bytes[bytes.length - 1][0]}`, bytes[bytes.length - 1][1], decode);
  const [firstWhat, first] = bytes.find(([, n]) => n > 0) as [string, number];
  over(draco, { bytes: first - 1 }, 'bytes', `${at} ${firstWhat}`, first, first);
  // Steps: the decode's loops and walks, then the copies, one step per value (360 indices, 93 × 8 floats).
  assert.ok(steps.some(([what]) => what === 'walks around vertices'));
  assert.equal(decodeOnly(draco, { steps: work + 1104 }).steps, work + 1104);
  over(draco, { steps: work + 1103 }, 'steps', `${at} accessors`, 1104, work + 1104);
  over(draco, { steps: work - 1 }, 'steps', `${at} ${steps[steps.length - 1][0]}`, steps[steps.length - 1][1], work);
  // Two primitives on one Draco stream decode it, and pay for it, once; each pays for its own accessor copies.
  const shared = edit(draco, (j) => j.meshes[0].primitives.push(structuredClone(j.meshes[0].primitives[0])));
  assert.equal(decodeOnly(shared, { bytes: decode + 2 * 4416 }).bytes, decode + 2 * 4416);
  over(shared, { bytes: decode + 2 * 4416 - 1 }, 'bytes', "meshes[0].primitives[1] ('drawn#1') (KHR_draco_mesh_compression) accessors", 4416, decode + 2 * 4416);
  // meshopt: the grid's 16 positions and 16 normals (192 bytes each) and 54 indices (108 bytes) add 492 bytes.
  const both = meshoptDraco(v, spec);
  assert.equal(decodeOnly(both, { bytes: decode + 4416 + 492 }).bytes, decode + 4416 + 492);
  assert.throws(() => decodeOnly(both, { bytes: decode + 4416 + 491 }), (e: unknown) => e instanceof GlbError &&
    e.message.startsWith('d.glb: bufferViews[') && e.message.includes(`total to ${decode + 4416 + 492},`) &&
    e.message.endsWith(` ${decode + 4416 + 491} bytes (PackBuildOptions.budget.bytes)`));
  // Packing also needs geometry and placement memory. A budget sufficient only to decode must refuse the file.
  assert.throws(() => budgeted(both, { bytes: decode + 4416 + 492 }), /PackBuildOptions.budget.bytes/);
  assert.throws(() => budgeted(draco, { steps: work + 1104 }), /PackBuildOptions.budget.steps/);
  assert.equal(budgeted(draco, {}).toc.meshes.length, 1);
  const meshoptOnly = meshoptGlb(withGrid(v, spec, false).glb, 'KHR_meshopt_compression', [{ view: withGrid(v, spec, false).views[0], mode: 'ATTRIBUTES', byteStride: 12 }]);
  assert.equal(decodeOnly(meshoptOnly, { bytes: 192 }).bytes, 192);
  assert.throws(() => decodeOnly(meshoptOnly, { bytes: 191 }), /needs 192 bytes, .*over its budget of 191 bytes/);
  const bad = (budget: unknown, message: string) => assert.throws(() => budgeted(draco, budget as Budget), (e: unknown) => e instanceof PackError && e.message === message);
  bad({ bytes: -1 }, 'PackBuildOptions.budget.bytes -1 is not a non-negative integer');
  bad({ steps: 1.5 }, 'PackBuildOptions.budget.steps 1.5 is not a non-negative integer');
  bad(7, 'PackBuildOptions.budget 7 is not an object');
});
