import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { parseGlb, readFloatAccessor, readNodes, readUintAccessor } from '../../src/pack/glb.ts';
import { GltfBuilder, simpleGlb } from './fixtures.ts';

const TRI = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2] };

test('accessors decode every component type, normalised integers and interleaved strides', () => {
  const g = new GltfBuilder();
  const n = 3;
  const [pos, nrm, uv, col] = g.interleaved(n, [
    { values: [0, 0, 0, 1, 0, 0, 0, 1, 0], type: 'VEC3' },
    { values: [0, 0, 127, 0, 0, -127, 0, -128, 0], type: 'VEC3', componentType: 5120, normalized: true },
    { values: [0, 0, 65535, 0, 32768, 65535], type: 'VEC2', componentType: 5123, normalized: true },
    { values: [255, 0, 128, 255, 0, 0, 0, 0, 0, 0, 0, 0], type: 'VEC4', componentType: 5121, normalized: true },
  ]);
  const shorts = g.accessor([-32767, 0, 32767, -32768], 'SCALAR', { componentType: 5122, normalized: true });
  const rawShorts = g.accessor([-7, 300], 'SCALAR', { componentType: 5122 });
  const u32 = g.accessor([0, 70000, 4294967295], 'SCALAR', { componentType: 5125 });
  const u8 = g.accessor([0, 1, 2, 255], 'SCALAR', { componentType: 5121 });
  g.scene([]);
  const glb = parseGlb(g.glb(), 'fixture.glb');
  const close = (a: Float32Array, b: number[]) => b.forEach((v, i) => assert.ok(Math.abs(a[i] - v) < 1e-6, `${a[i]} vs ${v} at ${i}`));
  close(readFloatAccessor(glb, pos, 'pos', ['VEC3']).data, [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  close(readFloatAccessor(glb, nrm, 'nrm', ['VEC3']).data, [0, 0, 1, 0, 0, -1, 0, -1, 0]); // −128 clamps to −1
  close(readFloatAccessor(glb, uv, 'uv', ['VEC2']).data, [0, 0, 1, 0, 32768 / 65535, 1]);
  close(readFloatAccessor(glb, col, 'col', ['VEC4']).data, [1, 0, 128 / 255, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
  close(readFloatAccessor(glb, shorts, 's', ['SCALAR']).data, [-1, 0, 1, -1]);
  close(readFloatAccessor(glb, rawShorts, 's', ['SCALAR']).data, [-7, 300]); // KHR_mesh_quantization style
  assert.deepEqual([...readUintAccessor(glb, u32, 'u32', ['SCALAR']).data], [0, 70000, 4294967295]);
  assert.deepEqual([...readUintAccessor(glb, u8, 'u8', ['SCALAR']).data], [0, 1, 2, 255]);
  assert.throws(() => readUintAccessor(glb, shorts, 'x', ['SCALAR']), /unsigned integer/);
  assert.throws(() => readFloatAccessor(glb, pos, 'x', ['VEC2']), /is VEC3, expected VEC2/);
});

test('out-of-bounds views, accessors and indices fail with the file name', () => {
  const g = new GltfBuilder();
  const acc = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3');
  g.json.accessors[acc].count = 4; // one element past the view
  g.scene([]);
  const glb = parseGlb(g.glb(), 'broken.glb');
  assert.throws(() => readFloatAccessor(glb, acc, 'POSITION', ['VEC3']), /broken\.glb: accessors\[0\] \(POSITION\) needs 48 bytes but bufferView 0 has 36/);
  assert.throws(() => readFloatAccessor(glb, 99, 'POSITION', ['VEC3']), /missing accessor 99/);
  g.json.bufferViews[0].byteLength = 1e9;
  assert.throws(() => readFloatAccessor(parseGlb(g.glb(), 'big.glb'), acc, 'POSITION', ['VEC3']), /outside buffer 0/);

  const bad = simpleGlb({ ...TRI, indices: [0, 1, 3] });
  assert.throws(() => buildPack([{ file: 'idx.glb', bytes: bad }], { codecs: nodeCodecs }), /idx\.glb: .*index 3 at 2 is out of range \(3 vertices\)/);
  const nan = simpleGlb({ ...TRI, positions: [0, 0, 0, Number.NaN, 0, 0, 0, 1, 0] });
  assert.throws(() => buildPack([{ file: 'nan.glb', bytes: nan }], { codecs: nodeCodecs }), /nan\.glb: .*non-finite value at vertex 1/);
});

test('container errors are reported clearly', () => {
  const good = simpleGlb(TRI);
  assert.throws(() => parseGlb(new Uint8Array(10), 'tiny.glb'), /tiny\.glb: not a GLB/);
  const notGlb = good.slice();
  notGlb[0] = 0;
  assert.throws(() => parseGlb(notGlb, 'x.glb'), /missing 'glTF' magic/);
  assert.throws(() => parseGlb(good.subarray(0, good.length - 8), 'cut.glb'), /cut\.glb: GLB header says \d+ bytes but the file has \d+ \(truncated\)/);
  const badJson = good.slice();
  badJson[20] = 0x7d; // '}' first: invalid JSON
  assert.throws(() => parseGlb(badJson, 'json.glb'), /JSON chunk is not valid/);
});

test('unsupported features fail with the file and feature named; sparse accessors and morph targets are read', () => {
  const withExt = (required: string[]) => {
    const g = new GltfBuilder();
    g.json.extensionsUsed = required;
    g.json.extensionsRequired = required;
    g.scene([]);
    return g.glb();
  };
  assert.throws(() => parseGlb(withExt(['KHR_draco_mesh_compression']), 'd.glb'), /d\.glb: requires KHR_draco_mesh_compression \(Draco mesh compression\)/);
  // meshopt compression is decoded (test/pack/meshopt-glb.test.ts).
  assert.deepEqual(parseGlb(withExt(['EXT_meshopt_compression', 'KHR_meshopt_compression']), 'm.glb').warnings, []);
  // KTX2 images of Basis Universal data are decoded (test/pack/basis-glb.test.ts).
  assert.deepEqual(parseGlb(withExt(['KHR_texture_basisu']), 'b.glb').warnings, []);
  assert.throws(() => parseGlb(withExt(['VENDOR_thing']), 'v.glb'), /requires extension VENDOR_thing/);
  const ok = parseGlb(withExt(['EXT_texture_webp', 'KHR_texture_transform', 'KHR_mesh_quantization', 'EXT_mesh_gpu_instancing']), 'ok.glb');
  assert.deepEqual(ok.warnings, []);

  // Sparse accessor: its elements replace the base's; an index out of range is refused, naming the accessor.
  const sparseGlb = (index: number): Uint8Array => {
    const g = new GltfBuilder();
    const pos = g.accessor(TRI.positions, 'VEC3');
    const idx = g.bufferView(new Uint8Array(new Uint16Array([index, 0]).buffer));
    const val = g.bufferView(new Uint8Array(new Float32Array([0.5, 0.5, 2]).buffer));
    g.json.accessors[pos].sparse = { count: 1, indices: { bufferView: idx, componentType: 5123 }, values: { bufferView: val } };
    const mesh = g.mesh({ primitives: [{ attributes: { POSITION: pos } }] });
    g.scene([g.node({ mesh })]);
    return g.glb();
  };
  assert.deepEqual([...readFloatAccessor(parseGlb(sparseGlb(2), 's.glb'), 0, 'p', ['VEC3']).data], [0, 0, 0, 1, 0, 0, 0.5, 0.5, 2]);
  assert.throws(() => buildPack([{ file: 's.glb', bytes: sparseGlb(7) }], { codecs: nodeCodecs }), /s\.glb: accessors\[0\] .* sparse index 7 at 0 is out of range \(3 elements\)/);

  // External URIs.
  const ext = new GltfBuilder();
  ext.json.buffers = [{ uri: 'data.bin', byteLength: 4 }];
  ext.scene([]);
  const extBytes = ext.glb();
  assert.throws(() => parseGlb(extBytes, 'e.glb'), /external and data URIs are not supported/);

  // Morph targets with sparse deltas: packed with the geometry (test/pack/morph.test.ts has the details).
  const mt = new GltfBuilder();
  const p = mt.accessor(TRI.positions, 'VEC3');
  const nn = mt.accessor(TRI.normals, 'VEC3');
  const delta = mt.accessor(TRI.positions, 'VEC3');
  mt.json.accessors[delta].sparse = { count: 1, indices: { bufferView: 0, componentType: 5123 }, values: { bufferView: 0 } };
  const m2 = mt.mesh({ primitives: [{ attributes: { POSITION: p, NORMAL: nn }, targets: [{ POSITION: delta }] }] });
  mt.scene([mt.node({ mesh: m2, name: 'face' })]);
  const r = buildPack([{ file: 'morph.glb', bytes: mt.glb() }], { codecs: nodeCodecs });
  assert.ok(!r.warnings.some((w) => /morph/.test(w)), r.warnings.join('\n'));
  assert.equal(r.toc.meshes[0].indexCount, 3);
  assert.equal(r.toc.meshes[0].morph?.targets, 1);
});

test('node hierarchy: TRS and matrix nodes compose; cycles and double parents are rejected', () => {
  const g = new GltfBuilder();
  const child = g.node({ translation: [0, 2, 0] });
  const parent = g.node({ children: [child], matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 1, 0, 0, 1] });
  g.scene([parent]);
  const nodes = readNodes(parseGlb(g.glb(), 'h.glb'));
  const w = nodes.world[child] as Float64Array;
  assert.deepEqual([w[0], w[5], w[12], w[13], w[14]], [2, 2, 1, 4, 0]);

  const cyc = new GltfBuilder();
  cyc.node({ children: [1] });
  cyc.node({ children: [0] });
  cyc.json.scenes = [{ nodes: [] }];
  assert.throws(() => readNodes(parseGlb(cyc.glb(), 'c.glb')), /more than one parent|cycle/);
  const cyc2 = new GltfBuilder();
  cyc2.node({ children: [1] });
  cyc2.node({ children: [2] });
  cyc2.node({ children: [1] });
  assert.throws(() => readNodes(parseGlb(cyc2.glb(), 'c2.glb')), /more than one parent/);
  const loop = new GltfBuilder();
  loop.node({ children: [1] });
  loop.node({ children: [2] });
  loop.node({ children: [0] });
  assert.throws(() => readNodes(parseGlb(loop.glb(), 'l.glb')), /cycle/);
});
