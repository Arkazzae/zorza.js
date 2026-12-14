import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { sphere } from '../../src/asset/primitives.ts';
import { buildPack } from '../../src/pack/build.ts';
import { GlbError, bufferViewBytes, parseGlb } from '../../src/pack/glb.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, fakePng, grid } from './fixtures.ts';
import {
  colorInput, encodeTriangles, exponentialInput, meshoptGlb, octahedralInput, quaternionInput, readGlb, replaceView, writeGlb,
} from './meshopt-encode.ts';
import type { ViewPlan } from './meshopt-encode.ts';
import { VECTORS } from './meshopt-vectors.ts';

const EXT = 'EXT_meshopt_compression', KHR = 'KHR_meshopt_compression';
const pack = (bytes: Uint8Array) => buildPack([{ file: 'm.glb', bytes }], { codecs: nodeCodecs });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const viewOf = (g: GltfBuilder, accessor: number): number => g.json.accessors[accessor].bufferView;
const edit = (glb: Uint8Array, change: (json: any) => void): Uint8Array => {
  const { json, bin } = readGlb(glb);
  change(json);
  return writeGlb(json, bin);
};

/**
 * A grid with every kind of buffer view the packer reads: interleaved positions and UVs, normals, 16-bit indices,
 * a morph target with sparse deltas on implicit zeros, an image, and a rotation track with its key times.
 */
function richModel(): { glb: Uint8Array; plans: ViewPlan[] } {
  const g = new GltfBuilder();
  const { positions, normals, uvs, indices } = grid(4);
  const [pos, uv] = g.interleaved(25, [{ values: positions, type: 'VEC3' }, { values: uvs, type: 'VEC2' }]);
  g.json.accessors[pos].min = [-0.5, 0, -0.5];
  g.json.accessors[pos].max = [0.5, 0, 0.5];
  const nrm = g.accessor(normals, 'VEC3');
  const idx = g.accessor(indices, 'SCALAR', { componentType: 5123 });
  const sparseIndices = g.bufferView(new Uint8Array(new Uint16Array([3, 17]).buffer));
  const sparseValues = g.bufferView(new Uint8Array(new Float32Array([0, 0.25, 0, 0, -0.5, 0.125]).buffer));
  const delta = g.json.accessors.push({
    componentType: 5126, count: 25, type: 'VEC3',
    sparse: { count: 2, indices: { bufferView: sparseIndices, componentType: 5123 }, values: { bufferView: sparseValues } },
  }) - 1;
  const png = new Uint8Array(52);
  png.set(fakePng(4, 4, 9));
  const image = g.image(png, 'image/png', 'tile');
  const material = g.material({ pbrMetallicRoughness: { baseColorTexture: { index: g.texture(image) } } });
  const mesh = g.mesh({ name: 'grid', primitives: [{ attributes: { POSITION: pos, NORMAL: nrm, TEXCOORD_0: uv }, indices: idx, material, targets: [{ POSITION: delta }] }] });
  const node = g.node({ mesh, name: 'grid' });
  g.scene([node]);
  const times = g.accessor([0, 0.5, 1, 1.5], 'SCALAR', { minMax: true });
  const turns = g.accessor([0, 0, 0, 1, 0, 0.38268343, 0, 0.9238795, 0, 0.70710677, 0, 0.70710677, 0, 0.9238795, 0, 0.38268343], 'VEC4');
  g.animation({ name: 'turn', samplers: [{ input: times, output: turns }], channels: [{ sampler: 0, target: { node, path: 'rotation' } }] });
  const plans: ViewPlan[] = [
    { view: viewOf(g, pos), mode: 'ATTRIBUTES', byteStride: 20 },
    { view: viewOf(g, nrm), mode: 'ATTRIBUTES', byteStride: 12 },
    { view: viewOf(g, idx), mode: 'TRIANGLES', byteStride: 2 },
    { view: sparseIndices, mode: 'INDICES', byteStride: 2 },
    { view: sparseValues, mode: 'ATTRIBUTES', byteStride: 12 },
    { view: g.json.images[image].bufferView, mode: 'ATTRIBUTES', byteStride: 4 },
    { view: viewOf(g, times), mode: 'ATTRIBUTES', byteStride: 4 },
    { view: viewOf(g, turns), mode: 'ATTRIBUTES', byteStride: 16 },
  ];
  return { glb: g.glb(), plans };
}

test('a model stored with meshopt packs to the same bytes as stored uncompressed', () => {
  const { glb, plans } = richModel();
  const want = pack(glb);
  assert.equal(want.toc.meshes[0].morph?.targets, 1);
  assert.equal(want.toc.models[0].clips.length, 1);
  for (const extension of [EXT, KHR] as const) {
    for (const fallback of ['tagged', 'untagged'] as const) {
      const compressed = meshoptGlb(glb, extension, plans, fallback);
      const parsed = parseGlb(compressed, 'm.glb');
      assert.deepEqual(parsed.warnings, []);
      assert.deepEqual([...(parsed.fallback ?? [])], [1], 'buffer 1 is the fallback, with no bytes in the file');
      const got = pack(compressed);
      assert.equal(sha(got.bytes), sha(want.bytes), `${extension}, ${fallback} fallback`);
      assert.deepEqual(got.warnings, want.warnings);
    }
  }
});

test('lossy filters pack as their decoded bytes would, within stated bounds of the source', () => {
  // A sphere with normals (OCTAHEDRAL, 12 bits in 16-bit fields), positions (EXPONENTIAL, 15-bit mantissas), colours
  // (COLOR, 8 bits) and a rotation track (QUATERNION, 12 bits); the source holds the quantized values filters start from.
  const s = sphere(1, 8, 6);
  const n = s.positions.length / 3;
  const g = new GltfBuilder();
  g.json.extensionsUsed = ['KHR_mesh_quantization'];
  g.json.extensionsRequired = ['KHR_mesh_quantization'];
  const pos = g.accessor(s.positions, 'VEC3', { minMax: true });
  const normals4 = Array.from({ length: n * 4 }, (_, k) => (k % 4 === 3 ? 0 : s.normals[(k >> 2) * 3 + (k % 4)]));
  const nrmView = g.bufferView(new Uint8Array(n * 8), { byteStride: 8 });
  const nrm = g.json.accessors.push({ bufferView: nrmView, componentType: 5122, normalized: true, count: n, type: 'VEC3' }) - 1;
  const colours = Array.from({ length: n * 4 }, (_, k) => (k % 4 === 3 ? 1 : s.normals[(k >> 2) * 3 + (k % 4)] * 0.5 + 0.5));
  const col = g.accessor(colours.map((c) => Math.round(c * 255)), 'VEC4', { componentType: 5121, normalized: true });
  const idx = g.accessor(s.indices, 'SCALAR', { componentType: 5123 });
  const node = g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: pos, NORMAL: nrm, COLOR_0: col }, indices: idx }] }), name: 'ball' });
  g.scene([node]);
  const keys = 9;
  const quats = Array.from({ length: keys }, (_, i) => [0, Math.sin(i * 0.3), 0, Math.cos(i * 0.3)]).flat();
  const times = g.accessor(Array.from({ length: keys }, (_, i) => i / 8), 'SCALAR', { minMax: true });
  const rotView = g.bufferView(new Uint8Array(keys * 8));
  const rot = g.json.accessors.push({ bufferView: rotView, componentType: 5122, normalized: true, count: keys, type: 'VEC4' }) - 1;
  g.animation({ name: 'spin', samplers: [{ input: times, output: rot }], channels: [{ sampler: 0, target: { node, path: 'rotation' } }] });
  const source = g.glb();
  const lossy: ViewPlan[] = [
    { view: nrmView, mode: 'ATTRIBUTES', byteStride: 8, filter: 'OCTAHEDRAL', source: octahedralInput(normals4, n, 8, 12) },
    { view: viewOf(g, pos), mode: 'ATTRIBUTES', byteStride: 12, filter: 'EXPONENTIAL', source: exponentialInput(s.positions, 15) },
    { view: viewOf(g, col), mode: 'ATTRIBUTES', byteStride: 4, filter: 'COLOR', source: colorInput(colours, n, 4, 8) },
    { view: rotView, mode: 'ATTRIBUTES', byteStride: 8, filter: 'QUATERNION', source: quaternionInput(quats, keys, 12) },
    { view: viewOf(g, idx), mode: 'TRIANGLES', byteStride: 2 },
  ];
  const compressed = meshoptGlb(source, KHR, lossy);
  const parsed = parseGlb(compressed, 'm.glb');
  let twin = source;
  const decoded = new Map<number, DataView>();
  for (const plan of lossy.slice(0, 4)) {
    const bytes = bufferViewBytes(parsed, plan.view, 'test');
    decoded.set(plan.view, new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    twin = replaceView(twin, plan.view, bytes);
  }
  assert.equal(sha(pack(compressed).bytes), sha(pack(twin).bytes), 'the packer reads decoded views as stored ones');
  // Bounds against the source: normals within 2.5 steps of the 12-bit grid (0.07°), positions within 2^−15 relative,
  // colours within 3/255, rotations within 1.5 units of 1/(√2 · 2047) + 1/32767 per component.
  const nv = decoded.get(nrmView)!, pv = decoded.get(viewOf(g, pos))!, cv = decoded.get(viewOf(g, col))!, rv = decoded.get(rotView)!;
  for (let i = 0; i < n; i++) {
    const d = [0, 1, 2].map((c) => nv.getInt16(i * 8 + c * 2, true) / 32767);
    const dot = d[0] * s.normals[i * 3] + d[1] * s.normals[i * 3 + 1] + d[2] * s.normals[i * 3 + 2];
    assert.ok(Math.acos(Math.min(1, dot / Math.hypot(...d))) <= 2.5 / 2047, `normal ${i}`);
    for (let c = 0; c < 3; c++) {
      const v = s.positions[i * 3 + c];
      assert.ok(Math.abs(pv.getFloat32((i * 3 + c) * 4, true) - v) <= Math.abs(v) * 2 ** -15, `position ${i}.${c}`);
    }
    for (let c = 0; c < 4; c++) assert.ok(Math.abs(cv.getUint8(i * 4 + c) / 255 - colours[i * 4 + c]) <= 3 / 255, `colour ${i}.${c}`);
  }
  for (let k = 0; k < keys; k++) {
    const q = quats.slice(k * 4, k * 4 + 4), d = [0, 1, 2, 3].map((c) => rv.getInt16((k * 4 + c) * 2, true) / 32767);
    const sign = Math.sign(q[0] * d[0] + q[1] * d[1] + q[2] * d[2] + q[3] * d[3]); // q and −q are one rotation
    for (let c = 0; c < 4; c++) assert.ok(Math.abs(d[c] * sign - q[c]) <= 1.5 * (1 / (Math.SQRT2 * 2047) + 1 / 32767), `rotation ${k}.${c}`);
  }
});

test('a compressed view is decoded once, however many readers it has', () => {
  const { glb, plans } = richModel();
  const parsed = parseGlb(meshoptGlb(glb, KHR, plans), 'm.glb');
  const first = bufferViewBytes(parsed, plans[0].view, 'POSITION');
  assert.equal(bufferViewBytes(parsed, plans[0].view, 'TEXCOORD_0'), first);
  assert.deepEqual(first, bufferViewBytes(parseGlb(glb, 'm.glb'), plans[0].view, 'POSITION'));
});

test('compressed views and fallback buffers that break the rules fail with the file and the view named', () => {
  const { glb, plans } = richModel();
  const compressed = meshoptGlb(glb, KHR, plans);
  const nrm = plans[1].view, idx = plans[2].view;
  const refuses = (bytes: Uint8Array, re: RegExp) => assert.throws(() => pack(bytes), (e: unknown) => e instanceof GlbError && re.test(e.message));
  refuses(edit(compressed, (j) => (j.bufferViews[nrm].extensions[EXT] = j.bufferViews[nrm].extensions[KHR])),
    new RegExp(`^m\\.glb: bufferViews\\[${nrm}\\] uses both EXT_meshopt_compression and KHR_meshopt_compression$`));
  refuses(edit(compressed, (j) => (j.bufferViews[nrm].extensions[KHR].mode = 'POINTS')),
    new RegExp(`^m\\.glb: bufferViews\\[${nrm}\\] \\(KHR_meshopt_compression\\): mode 'POINTS' is not ATTRIBUTES, TRIANGLES or INDICES$`));
  refuses(edit(compressed, (j) => (j.bufferViews[nrm].extensions[KHR].filter = 'NORMALS')), /bufferViews\[\d+\] \(KHR_meshopt_compression\): filter 'NORMALS' is not one/);
  refuses(edit(meshoptGlb(glb, EXT, plans), (j) => (j.bufferViews[nrm].extensions[EXT].filter = 'COLOR')),
    /bufferViews\[\d+\] \(EXT_meshopt_compression\): filter 'COLOR' is not one that EXT_meshopt_compression defines/);
  refuses(edit(compressed, (j) => (j.bufferViews[nrm].extensions[KHR].byteLength -= 1)),
    /bufferViews\[\d+\] \(KHR_meshopt_compression\): 44 compressed bytes cannot hold 25 elements of 12 bytes in mode ATTRIBUTES \(it takes at least 45\)/);
  refuses(edit(compressed, (j) => (j.bufferViews[nrm].extensions[KHR].byteLength = 1e6)), /bufferViews\[\d+\] KHR_meshopt_compression \(offset \d+, length 1000000\) is outside buffer 0/);
  refuses(edit(compressed, (j) => (j.bufferViews[nrm].extensions[KHR].count = 2 ** 40)),
    /bufferViews\[\d+\] \(KHR_meshopt_compression\): count 1099511627776 × byteStride 12 is \d+ bytes, but the bufferView's byteLength is 300/);
  // Fallback buffers: never read, never the source of compressed bytes, as long as their views, and only where allowed.
  refuses(edit(compressed, (j) => delete j.bufferViews[nrm].extensions),
    new RegExp(`^m\\.glb: bufferViews\\[${nrm}\\] reads buffers\\[1\\], a meshopt fallback buffer without bytes, but is not compressed$`));
  refuses(edit(compressed, (j) => (j.bufferViews[nrm].extensions[KHR].buffer = 1)), /bufferViews\[\d+\] KHR_meshopt_compression reads buffers\[1\], a fallback buffer without bytes/);
  refuses(edit(compressed, (j) => (j.buffers[1].byteLength = 10)), /bufferViews\[\d+\] \(offset \d+, length \d+\) is outside buffer 1 \(10 bytes\)/);
  refuses(edit(meshoptGlb(glb, KHR, plans, 'untagged'), (j) => (j.extensionsRequired = [])), /^m\.glb: buffers\[1\] has no URI; only buffer 0 may refer to the GLB BIN chunk$/);
  // A version 1 stream behind EXT; a triangle stream that reads an edge never written; one that names a vertex the
  // primitive does not have.
  const v1 = VECTORS.find((v) => v.name === 'sphere positions f32')!.streams.find((s) => s.version === 1)!.data;
  const swap = (bytes: Uint8Array, extension: string, view: number, stream: Uint8Array, count: number, byteStride: number, mode: string): Uint8Array => {
    const { json, bin } = readGlb(bytes);
    const at = Math.ceil(bin.length / 4) * 4;
    const grown = new Uint8Array(at + stream.length);
    grown.set(bin);
    grown.set(stream, at);
    json.buffers[0].byteLength = grown.length;
    json.bufferViews[view] = { buffer: 1, byteOffset: 0, byteLength: count * byteStride, extensions: { [extension]: { buffer: 0, byteOffset: at, byteLength: stream.length, byteStride, count, mode } } };
    json.buffers[1].byteLength = Math.max(json.buffers[1].byteLength, count * byteStride);
    if (!json.extensionsUsed.includes(extension)) json.extensionsUsed.push(extension);
    return writeGlb(json, grown);
  };
  const hexBytes = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
  refuses(swap(compressed, EXT, plans[1].view, hexBytes(v1), 63, 12, 'ATTRIBUTES'), /\(EXT_meshopt_compression\): uses attribute stream version 1 \(header byte 0xa1\), which only KHR_meshopt_compression defines/);
  refuses(swap(compressed, KHR, idx, Uint8Array.from([0xe1, ...new Array(32).fill(0x10), ...new Array(16).fill(0)]), 96, 2, 'TRIANGLES'),
    new RegExp(`^m\\.glb: bufferViews\\[${idx}\\] \\(KHR_meshopt_compression\\): triangle 0 reads entry 1 of the edge FIFO, which holds 0$`));
  const far = encodeTriangles([0, 1, 2, 2, 1, 25, ...new Array(90).fill(0)]).data;
  refuses(swap(compressed, KHR, idx, far, 96, 2, 'TRIANGLES'), /^m\.glb: meshes\[0\]\.primitives\[0\] .*index 25 at 5 is out of range \(25 vertices\)/);
});
