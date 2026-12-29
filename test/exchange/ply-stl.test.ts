import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportObj, exportPly, exportStl, importPly, importStl } from '../../src/exchange/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { close, corners, decode } from './decode.ts';

/** The same square, a quad and a triangle, in the three PLY encodings, with a list of each index type. */
function ply(format: 'ascii' | 'binary_little_endian' | 'binary_big_endian', indexType = 'int', countType = 'uchar'): Uint8Array {
  const header = [
    'ply', `format ${format} 1.0`, 'comment fixture', 'element vertex 4',
    'property float x', 'property float y', 'property double z', 'property float nx', 'property float ny', 'property float nz',
    'property float confidence', 'property float s', 'property float t', 'property uchar red', 'property uchar green', 'property uchar blue',
    'property list uchar float weights',
    'element face 1', `property list ${countType} ${indexType} vertex_indices`, 'property ushort flags',
    'element edge 1', 'property int vertex1', 'end_header', '',
  ].join('\n');
  const vertices = [
    [0, 0, 0, 0, 0, 1, 9, 0, 0, 255, 0, 0],
    [1, 0, 0, 0, 0, 1, 9, 1, 0, 0, 128, 0],
    [1, 1, 0, 0, 0, 1, 9, 1, 0.75, 0, 0, 255],
    [0, 1, 0, 0, 0, 1, 9, 0, 1, 255, 255, 255],
  ];
  if (format === 'ascii') {
    const body = [...vertices.map((v) => `${v.join(' ')} 2 0.5 0.5`), '4 0 1 2 3 7', '0'].join('\n');
    return new TextEncoder().encode(`${header}${body}\n`);
  }
  const little = format === 'binary_little_endian';
  const out: number[] = [];
  const push = (type: string, value: number): void => {
    const size = { uchar: 1, char: 1, ushort: 2, short: 2, int: 4, uint: 4, float: 4, double: 8 }[type]!;
    const view = new DataView(new ArrayBuffer(size));
    if (type === 'float') view.setFloat32(0, value, little);
    else if (type === 'double') view.setFloat64(0, value, little);
    else if (size === 1) view.setUint8(0, value);
    else if (size === 2) view.setUint16(0, value, little);
    else view.setUint32(0, value, little);
    out.push(...new Uint8Array(view.buffer));
  };
  for (const v of vertices) {
    v.forEach((value, i) => push(i === 2 ? 'double' : i >= 9 ? 'uchar' : 'float', value));
    push('uchar', 2); push('float', 0.5); push('float', 0.5);
  }
  push(countType, 4);
  for (const i of [0, 1, 2, 3]) push(indexType, i);
  push('ushort', 7);
  push('int', 0);
  return new Uint8Array([...new TextEncoder().encode(header), ...out]);
}

const srgb = (b: number): number => ((b / 255 + 0.055) / 1.055) ** 2.4;

test('PLY in three encodings and every index type', async () => {
  for (const format of ['ascii', 'binary_little_endian', 'binary_big_endian'] as const) {
    for (const [index, count] of [['int', 'uchar'], ['uchar', 'ushort'], ['ushort', 'int'], ['uint', 'uint'], ['short', 'char']]) {
      const r = await importPly(ply(format, index, count));
      const d = decode(r.meshes[0]);
      close(d.positions, [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]]);
      close(d.normals, Array(4).fill([0, 0, 1]));
      close(d.uvs, [[0, 1], [1, 1], [1, 0.25], [0, 0]]);
      close(d.colors, [[1, 0, 0, 1], [0, srgb(128), 0, 1], [0, 0, 1, 1], [1, 1, 1, 1]], 1 / 255);
      assert.deepEqual(d.indices, [0, 1, 2, 0, 2, 3]);
      assert.deepEqual(r.losses.map((l) => l.element), ['vertex.confidence', 'vertex.weights', 'face.flags', 'element edge']);
    }
  }
});

test('PLY linear colours and a point cloud', async () => {
  const head = 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty float red\nproperty float green\nproperty float blue\nproperty float alpha\n';
  const body = '0 0 0 0.5 0 0 0.2\n1 0 0 0.5 0 0 1\n0 1 0 0.5 0 0 1\n';
  const r = await importPly(`${head}element face 1\nproperty list uchar int vertex_index\nend_header\n${body}3 0 1 2\n`);
  close(decode(r.meshes[0]).colors[0], [0.5, 0, 0, 0.2], 1 / 255);
  assert.equal(r.materials[0].alphaMode, 'blend');
  const cloud = await importPly(`${head}end_header\n${body}`);
  assert.equal(cloud.meshes.length, 0);
  assert.equal(cloud.losses[0].element, 'element vertex');
});

test('PLY round trip', async () => {
  const source = await importPly(ply('ascii'));
  const out = exportPly(source);
  const back = await importPly(out.bytes);
  const a = decode(source.meshes[0]), b = decode(back.meshes[0]);
  close(b.positions, a.positions, 2 / 65535);
  close(b.normals, a.normals, 2e-4);
  close(b.uvs, a.uvs, 2 / 65535);
  close(b.colors, a.colors, 1 / 255);
  assert.deepEqual(b.indices, a.indices);
});

test('PLY refuses truncated and hostile files with the place', async () => {
  const good = ply('binary_little_endian');
  await assert.rejects(importPly(good.subarray(0, good.length - 3)), /byte \d+/);
  await assert.rejects(importPly(good.subarray(0, good.length - 60)), /byte \d+/);
  await assert.rejects(importPly(new Uint8Array([...good, 0])), /1 bytes after the last element/);
  const text = new TextDecoder().decode(ply('ascii'));
  await assert.rejects(importPly(text.replace('element vertex 4', 'element vertex 4000000000')), /more than limits.vertices/);
  await assert.rejects(importPly(text.replace('element vertex 4', 'element vertex 5000000')), /5000000 records .* more than/);
  await assert.rejects(importPly(text.replace('element face 1', 'element face 1999999')), /records of at least/);
  await assert.rejects(importPly(text.replace('4 0 1 2 3 7', '4 0 1 2 9 7')), /line \d+: vertex index 9, of 4/);
  await assert.rejects(importPly(text.replace('4 0 1 2 3 7', '200 0 1 2 3 7')), /line \d+: a face of 200 corners/);
  await assert.rejects(importPly(text.replace('property float nx', 'property half nx')), /line \d+: unknown type 'half'/);
  await assert.rejects(importPly('ply\nformat ascii 1.0\n'), /no 'end_header'/);
  await assert.rejects(importPly('plx\n'), /line 1: not a PLY/);
});

/** Binary STL bytes: each triangle is a normal and three corners. */
function stl(triangles: number[][], header = 'fixture'): Uint8Array {
  const out = new Uint8Array(84 + triangles.length * 50);
  out.set(new TextEncoder().encode(header));
  const view = new DataView(out.buffer);
  view.setUint32(80, triangles.length, true);
  triangles.forEach((t, i) => t.forEach((v, k) => view.setFloat32(84 + i * 50 + k * 4, v, true)));
  return out;
}

const TWO = [[0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]];

test('binary STL, also with a header that starts with solid; a zero normal comes from the winding', async () => {
  for (const header of ['fixture', 'solid facet endsolid']) {
    const r = await importStl(stl(TWO, header));
    const d = decode(r.meshes[0]);
    close(corners(d), [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]]);
    close(d.normals, Array(6).fill([0, 0, 1]));
  }
});

test('ASCII STL, two solids', async () => {
  const facet = 'facet normal 0 0 1\n outer loop\n  vertex 0 0 0\n  vertex 2 0 0\n  vertex 0 2 0\n endloop\nendfacet\n';
  const r = await importStl(new TextEncoder().encode(`solid one\n${facet}endsolid one\nsolid\n${facet}endsolid\n`), { unit: 'cm', up: 'z' });
  assert.deepEqual(r.meshes.map((m) => m.name), ['one', 'stl']);
  close(corners(decode(r.meshes[0])), [[0, 0, 0], [0.02, 0, 0], [0, 0, -0.02]]);
  close(decode(r.meshes[0]).normals[0], [0, 1, 0]);
});

test('welding merges positions and smooths', async () => {
  const d = decode((await importStl(stl(TWO), { weld: true })).meshes[0]);
  assert.equal(d.positions.length, 4);
  assert.deepEqual(d.indices, [0, 1, 2, 1, 3, 2]);
  const near = [TWO[0], TWO[1].map((v, i) => i === 3 ? 1.001 : v)];
  assert.equal(decode((await importStl(stl(near), { weld: true })).meshes[0]).positions.length, 5);
  assert.equal(decode((await importStl(stl(near), { weld: 0.01 })).meshes[0]).positions.length, 4);
});

test('STL round trip keeps every corner', async () => {
  const source = await importStl(stl(TWO), { weld: true });
  const back = await importStl(exportStl(source, { unit: 'mm', up: 'z' }).bytes, { unit: 'mm', up: 'z' });
  close(corners(decode(back.meshes[0])), corners(decode(source.meshes[0])), 2 / 65535);
  close(decode(back.meshes[0]).normals, Array(6).fill([0, 0, 1]), 2e-4);
});

test('STL refuses truncated and corrupted files', async () => {
  const good = stl(TWO, 'solid');
  await assert.rejects(importStl(good.subarray(0, 170)), /byte 80: 2 triangles need 184 bytes, the file has 170/);
  await assert.rejects(importStl(good.subarray(0, 40)), /fewer than the 84/);
  const huge = stl(TWO);
  new DataView(huge.buffer).setUint32(80, 0xffffffff, true);
  await assert.rejects(importStl(huge), /4294967295 triangles need/);
  const nan = stl(TWO);
  new DataView(nan.buffer).setFloat32(84 + 50 + 16, NaN, true);
  await assert.rejects(importStl(nan), /byte 150: a coordinate is not a finite/);
  await assert.rejects(importStl('solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\n'), /line 4: the file ends/);
  await assert.rejects(importStl('solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 q\n'), /line 4: 'q' is not a finite/);
  await assert.rejects(importStl(stl(TWO), { limits: { triangles: 1 } }), /more than limits.triangles/);
});

test('a signal stops binary STL and PLY parses from outside', async () => {
  const many = stl(Array.from({ length: 600000 }, () => TWO[0]));
  const head = 'ply\nformat ascii 1.0\nelement vertex 400000\nproperty float x\nproperty float y\nproperty float z\nend_header\n';
  const points = new TextEncoder().encode(head + '1 2 3\n'.repeat(400000));
  for (const run of [(signal: AbortSignal) => importStl(many, { signal }), (signal: AbortSignal) => importPly(points, { signal })]) {
    const abort = new AbortController();
    const parse = run(abort.signal);
    setTimeout(() => abort.abort(new Error('stop')), 1);
    await assert.rejects(parse, /stop/);
  }
});

test('a mesh kept once is written where each copy stands, a mirrored one wound outwards', async () => {
  const h = Math.SQRT1_2;
  // The second copy is scaled by (2, 1, -1), turned a quarter round +Y and moved: (x, y, z) goes to (-z + 10, y, -2x).
  const mesh = {
    ...buildMesh({ name: 'wheel', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], indices: [0, 1, 2] }),
    placements: [
      { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], node: 0, instance: -1 },
      { position: [10, 0, 0], rotation: [0, h, 0, h], scale: [2, 1, -1], node: 1, instance: -1 },
    ] as const,
  };
  const want = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [10, 0, 0], [10, 0, -2], [10, 1, -2]];
  const back = await importStl(exportStl({ meshes: [mesh] }).bytes);
  const d = decode(back.meshes[0]);
  close(corners(d).sort(), [...want].sort(), 1e-3);
  const ply = await importPly(exportPly({ meshes: [mesh] }).bytes);
  const p = decode(ply.meshes[0]);
  // Mirrored: the face that looked along +Z looks along -X, and its winding agrees with its normal.
  for (const [t, normal] of [[0, [0, 0, 1]], [3, [-1, 0, 0]]] as const) {
    const [a, b, c] = [0, 1, 2].map((k) => p.positions[p.indices[t + k]]);
    const u = b.map((v: number, i: number) => v - a[i]), w = c.map((v: number, i: number) => v - a[i]);
    const face = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const length = Math.hypot(...face);
    close([face.map((v) => v / length)], [normal as unknown as number[]], 1e-3);
    close([p.normals[p.indices[t]]], [normal as unknown as number[]], 1e-3);
  }
  const obj = exportObj({ meshes: [mesh] });
  assert.equal(obj.obj.match(/^o /gm)?.length, 2);
});

test('a PLY header cut after `format` says that the line names none', async () => {
  await assert.rejects(importPly('ply\nformat'), /importPly: line 2: the format line names no format/);
});

test('a copy with a scale of 0 on an axis is written flat, with the flat surface\'s normals, and listed as a loss', () => {
  const flat = (scale: [number, number, number]) => exportObj({ meshes: [{
    ...buildMesh({ name: 'flag', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], indices: [0, 1, 2] }),
    placements: [{ position: [0, 0, 0], rotation: [0, 0, 0, 1], scale, node: 0, instance: -1 }],
  }] });
  for (const [scale, normal] of [[[1, 1, 0], '0 0 1'], [[0, 1, 1], '1 0 0'], [[1, -1, 0], '0 0 -1'], [[0, 0, 1], '0 0 1']] as const) {
    const out = flat([...scale]);
    const normals = out.obj.match(/^vn .*/gm)!.map((line) => line.slice(3).split(' ').map((v) => Number(v) + 0).join(' '));
    assert.deepEqual([...new Set(normals)], [normal], `scale ${scale}`);
    assert.ok(out.losses.some((l) => l.element === "mesh 'flag'.placements"), 'the loss is listed');
  }
  assert.ok(!flat([1, 1, 1]).losses.some((l) => l.element.endsWith('.placements')));
});
