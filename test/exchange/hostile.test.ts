// Defects found by review in the importers and exporters: hostile headers, growth of the work with the size of the
// input, names and line ends.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { uniqueName } from '../../src/exchange/content.ts';
import { exportGltf, exportObj, importObj, importPly, importStl } from '../../src/exchange/index.ts';
import { decode } from './decode.ts';
import { readAccessor, readGlb, validate } from './gltf-validate.ts';

const XYZ = 'property float x\nproperty float y\nproperty float z\n';
const FACE = 'element face 1\nproperty list uchar int vertex_indices\n';

test('PLY refuses a type named after a property of every object', async () => {
  for (const type of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
    const file = (format: string, property: string): string => `ply\nformat ${format} 1.0\nelement junk 1000\n${property}\nend_header\n`;
    for (const format of ['ascii', 'binary_little_endian']) {
      for (const property of [`property ${type} q`, `property list uchar ${type} q`, `property list ${type} int q`]) {
        await assert.rejects(importPly(new TextEncoder().encode(file(format, property))),
          { name: 'EngineError', message: new RegExp(`importPly: line 4: unknown type '${type}'`) }, `${format}: ${property}`);
      }
    }
  }
});

test('unique names do not count from 2 every time and never give a taken name', () => {
  class Counting extends Set<string> {
    lookups = 0;
    override has(name: string): boolean { this.lookups++; return super.has(name); }
  }
  const used = new Counting();
  for (let i = 0; i < 4000; i++) uniqueName('part', used);
  assert.equal(used.size, 4000);
  assert.ok(used.lookups <= 3 * 4000, `${used.lookups} lookups for 4000 names`);
  const taken = new Set(['a.2']);
  assert.deepEqual(['a', 'a', 'a', 'a.3', 'a'].map((n) => uniqueName(n, taken)), ['a', 'a.3', 'a.4', 'a.3.2', 'a.5']);
});

test('OBJ continuation lines join, and a long run of them can be stopped', async () => {
  const joined = await importObj('v 0 \\\r\n0 \\\n0\nv 1 0 0\nv 0 1 0\nf 1 \\\n2 \\\n3\n');
  assert.deepEqual(decode(joined.meshes[0]).indices, [0, 1, 2]);
  const text = `v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n#${'\\\n'.repeat(100000)}`;
  const abort = new AbortController();
  const parse = importObj(text, { signal: abort.signal });
  setTimeout(() => abort.abort(new Error('stop')), 0);
  await assert.rejects(parse, /stop/);
});

test('material names are read alike from usemtl and newmtl, and survive a round trip', async () => {
  const names = ['Material #25', 'wood  dark', 'a\\b', '#1', 'tab\there'];
  const triangle = 'v 0 0 0\nv 1 0 0\nv 0 1 0\n';
  const obj = `mtllib m\n${triangle}${names.map((n) => `  usemtl  ${n}  \nf 1 2 3\n`).join('')}`;
  const mtl = names.map((n, i) => `newmtl ${n}\nKd ${i / 8} 0 0\n`).join('');
  const source = await importObj(obj, { resolve: () => mtl });
  assert.deepEqual(source.materials.map((m) => m.name), names);
  assert.deepEqual(source.materials.map((m) => (m.color as number[])[0]), [0, 0.125, 0.25, 0.375, 0.5]);
  assert.ok(!source.losses.some((l) => l.element.startsWith('usemtl') || l.element.startsWith('newmtl')), JSON.stringify(source.losses));
  const out = exportObj(source);
  const back = await importObj(out.obj, { resolve: () => out.mtl });
  assert.deepEqual(back.materials.map((m) => m.name), names);
  assert.ok(!back.losses.some((l) => l.element.startsWith('usemtl')), JSON.stringify(back.losses));
  assert.deepEqual(out.losses.filter((l) => l.element.startsWith('material') && l.element.endsWith('.name')), []);
});

test('exportObj reports a material or mesh name it has to change and keeps meshes of one name apart', async () => {
  const { meshes } = await importObj('v 0 0 0\nv 1 0 0\nv 0 1 0\no a\nf 1 2 3\n');
  const out = exportObj({ meshes: [meshes[0], meshes[0]], materials: [{ name: 'trail\\' }] });
  const back = await importObj(out.obj, { resolve: () => out.mtl });
  assert.deepEqual(back.meshes.map((m) => m.name), ['a', 'a.2']);
  assert.deepEqual(back.materials.map((m) => m.name), ['trail']);
  assert.deepEqual(out.losses.map((l) => l.element).sort(), ["material 'trail\\'.name", "mesh 'a'.name"]);
});

test('every text format ends lines at LF, CR LF or a lone CR', async () => {
  const obj = ['mtllib m', 'v 0 0 0', 'v 1 0 0', 'v 0 1 0', 'usemtl red', 'f 1 2 3', ''];
  const ply = ['ply', 'format ascii 1.0', 'element vertex 3', ...XYZ.trim().split('\n'), ...FACE.trim().split('\n'), 'end_header', '0 0 0', '1 0 0', '0 1 0', '3 0 1 2', ''];
  const stl = ['solid s', 'facet normal 0 0 1', 'outer loop', 'vertex 0 0 0', 'vertex 1 0 0', 'vertex 0 1 0', 'endloop', 'endfacet', 'endsolid s', ''];
  for (const end of ['\n', '\r\n', '\r']) {
    const r = await importObj(obj.join(end), { resolve: () => ['newmtl red', 'Kd 1 0 0', ''].join(end) });
    assert.equal(r.meshes.length, 1, JSON.stringify(end));
    assert.deepEqual(r.materials[0].color, [1, 0, 0]);
    assert.equal((await importPly(ply.join(end))).meshes[0].vertexCount, 3);
    assert.equal((await importStl(new TextEncoder().encode(stl.join(end)))).meshes[0].name, 's');
    await assert.rejects(importObj(['v 0 0 0', 'v 1', ''].join(end)), /line 2: /);
    await assert.rejects(importPly([...ply.slice(0, 10), '0 q 0', ...ply.slice(11)].join(end)), /line 11: 'q' is not a number/);
  }
});

test('a binary PLY whose header ends lines with CR may start its data with the byte of LF', async () => {
  for (const end of ['\n', '\r\n', '\r']) {
    const head = new TextEncoder().encode(['ply', 'format binary_little_endian 1.0', 'element vertex 3', ...XYZ.trim().split('\n'), ...FACE.trim().split('\n'), 'end_header', ''].join(end));
    const data = new DataView(new ArrayBuffer(36 + 13));
    // A float whose first little-endian byte is 0x0a.
    data.setUint32(0, 0x3f80000a, true);
    data.setFloat32(12, 2, true);
    data.setFloat32(28, 1, true);
    data.setUint8(36, 3);
    [0, 1, 2].forEach((v, i) => data.setInt32(37 + i * 4, v, true));
    const r = await importPly(new Uint8Array([...head, ...new Uint8Array(data.buffer)]));
    assert.ok(Math.abs(decode(r.meshes[0]).positions[0][0] - 1) < 1e-3, JSON.stringify(end));
  }
});

test('an ASCII PLY may hold nan and inf in what is not read', async () => {
  const text = `ply\nformat ascii 1.0\nelement vertex 3\n${XYZ}property float quality\nproperty list uchar float extra\n${FACE}property float area\nelement other 1\nproperty int id\nend_header\n`
    + '0 0 0 nan 2 inf -inf\n1 0 0 -nan 0\n0 1 0 inf 1 nan\n3 0 1 2 NaN\n-1.#IND\n';
  assert.equal((await importPly(text)).meshes[0].vertexCount, 3);
  await assert.rejects(importPly(text.replace('0 0 0 nan 2', '0 0 0 nan x')), /line \d+: 'x' is not an integer/);
  await assert.rejects(importPly(text.replace('0 0 0 nan', '0 nan 0 nan')), /'nan' is not a number/);
});

test('glTF export reports lightmap UVs it does not write', () => {
  const mesh = buildMesh({ name: 'lit', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], lightmapUvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] });
  const out = exportGltf({ nodes: [{ id: 'a', mesh: 0 }, { id: 'b', mesh: 0, tint: [1, 0, 0, 1] }], meshes: [mesh], materials: [{}] });
  assert.deepEqual(out.losses.filter((l) => l.element.startsWith('mesh')).map((l) => l.element), ["mesh 'lit'.lightmapUvs"]);
});

test('glTF export writes tangents only where a primitive refers to them', () => {
  const mesh = buildMesh({ name: 'm', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] });
  const image = { width: 1, height: 1, data: new Uint8Array([128, 128, 255, 255]) };
  const write = (materials: object[]) => {
    const asset = readGlb(exportGltf({ nodes: materials.map((_, i) => ({ id: i, mesh: 0, materials: [i] })), meshes: [mesh], materials, textures: [{ image, usage: 'normal' }] }).files[0].bytes);
    validate(asset);
    return asset;
  };
  const none = write([{}]);
  assert.equal(none.json.accessors.filter((a: { type: string }) => a.type === 'VEC4').length, 0);
  // The first placement has no normal map, the two after it share one accessor.
  const some = write([{}, { normalTexture: 0 }, { normalTexture: 0, color: [1, 0, 0] }]);
  assert.equal(some.json.accessors.filter((a: { type: string }) => a.type === 'VEC4').length, 1);
  const found = some.json.meshes.map((m: any) => m.primitives[0].attributes.TANGENT);
  assert.equal(found[0], undefined);
  assert.equal(found[1], found[2]);
  assert.equal(readAccessor(some, found[1]).length, 12);
});

test('PLY names the texture a MeshLab comment refers to', async () => {
  const r = await importPly(`ply\nformat ascii 1.0\ncomment TextureFile skin 1.png\ncomment made by hand\nelement vertex 3\n${XYZ}${FACE}end_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n`);
  assert.deepEqual(r.losses.map((l) => l.element), ['comment TextureFile skin 1.png']);
});

test('PLY 32-bit integer colours are read as 0 to 255', async () => {
  const head = (type: string): string => `ply\nformat ascii 1.0\nelement vertex 3\n${XYZ}property ${type} red\nproperty ${type} green\nproperty ${type} blue\n${FACE}end_header\n`;
  for (const type of ['int', 'uint']) {
    const r = await importPly(`${head(type)}0 0 0 255 0 0\n1 0 0 0 255 0\n0 1 0 0 0 255\n3 0 1 2\n`);
    assert.deepEqual(decode(r.meshes[0]).colors.map((c) => c.slice(0, 3)), [[1, 0, 0], [0, 1, 0], [0, 0, 1]], type);
    assert.deepEqual(r.losses, []);
    const over = await importPly(`${head(type)}0 0 0 65535 0 0\n1 0 0 0 300 0\n0 1 0 0 0 255\n3 0 1 2\n`);
    assert.deepEqual(over.losses.map((l) => l.element), ['vertex.red', 'vertex.green']);
    assert.match(over.losses[0].detail, /above 255/);
    assert.equal(decode(over.meshes[0]).colors[0][0], 1);
  }
});

test('PLY faces may come before the vertices', async () => {
  const header = (format: string): string => `ply\nformat ${format} 1.0\nelement face 2\nproperty list uchar int vertex_indices\nproperty uchar flags\nelement vertex 4\n${XYZ}element edge 1\nproperty int a\nend_header\n`;
  const quad = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]];
  const ascii = `${header('ascii')}4 0 1 2 3 7\n3 0 1 2 9\n${quad.map((v) => v.join(' ')).join('\n')}\n5\n`;
  const data: number[] = [];
  const int = (v: number): void => { data.push(v & 255, 0, 0, 0); };
  data.push(4); [0, 1, 2, 3].forEach(int); data.push(7, 3); [0, 1, 2].forEach(int); data.push(9);
  data.push(...new Uint8Array(new Float32Array(quad.flat()).buffer));
  int(5);
  const binary = new Uint8Array([...new TextEncoder().encode(header('binary_little_endian')), ...data]);
  for (const file of [ascii, binary]) {
    const r = await importPly(file);
    assert.equal(r.meshes[0].vertexCount, 4);
    assert.deepEqual(decode(r.meshes[0]).indices, [0, 1, 2, 0, 2, 3, 0, 1, 2]);
    assert.deepEqual(r.losses.map((l) => l.element).sort(), ['element edge', 'face.flags']);
  }
  await assert.rejects(importPly(ascii.replace('3 0 1 2 9', '3 0 1 4 9')), /line \d+: vertex index 4, of 4/);
  await assert.rejects(importPly(`ply\nformat ascii 1.0\n${FACE}end_header\n3 0 1 2\n`), /element 'face' without an element 'vertex'/);
});

test('STL reports the colour in a Magics header', async () => {
  const bytes = new Uint8Array(84 + 50);
  bytes.set(new TextEncoder().encode('COLOR='));
  bytes.set([255, 0, 0, 255], 6);
  const view = new DataView(bytes.buffer);
  view.setUint32(80, 1, true);
  view.setFloat32(84 + 24, 1, true);
  view.setFloat32(84 + 40, 1, true);
  const r = await importStl(bytes);
  assert.deepEqual(r.losses.map((l) => l.element), ['header COLOR=']);
});

test('the time of a run of continuation lines grows with its length, not with the square', async () => {
  const time = async (lines: number): Promise<number> => {
    const text = `#${'\\\n'.repeat(lines)}`;
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
      const start = performance.now();
      await importObj(text);
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };
  // Eight times the lines: linear work takes about 8 times as long, quadratic about 64. The floor hides timer noise.
  const short = Math.max(await time(25000), 2), long = await time(200000);
  assert.ok(long < 30 * short, `${short} ms, then ${long} ms`);
});
