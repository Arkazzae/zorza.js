// Compare the unmodified SimpleInstancing sample with four translation-only grids.
// node bench/quality/instancing-expansion.ts [SimpleInstancing.glb] [--out dir] [--pack-runs n]
// The default collects counts only. Use --pack-runs on an idle host under the exclusive benchmark lock.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildPack, glbFromGltf } from '../../src/pack/index.ts';
import { parseGlb } from '../../src/pack/glb.ts';

const EXT = 'EXT_mesh_gpu_instancing';
const FILE = 'SimpleInstancing.glb';
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Accept the dedicated, tightly packed index, position, normal and TRS views of this sample only. */
function inspect(bytes: Uint8Array) {
  const { json, buffers } = parseGlb(bytes, FILE);
  const attrs = json.nodes[0].extensions?.[EXT]?.attributes;
  const primitive = json.meshes[0].primitives[0];
  assert.equal(json.nodes.length, 1);
  assert.equal(json.nodes[0].mesh, 0);
  assert.equal(json.meshes[0].primitives.length, 1);
  assert.equal(primitive.indices, 0);
  assert.deepEqual(primitive.attributes, { POSITION: 1, NORMAL: 2 });
  const trs = attrs?.ROTATION !== undefined;
  assert.deepEqual(attrs, trs ? { TRANSLATION: 3, ROTATION: 4, SCALE: 5 } : { TRANSLATION: 3 });
  const count = json.accessors[3].count;
  assert.ok(Number.isSafeInteger(count) && count > 0);
  const widths = trs ? [1, 3, 3, 3, 4, 3] : [1, 3, 3, 3];
  assert.equal(json.accessors.length, widths.length);
  assert.equal(json.bufferViews.length, widths.length);
  let offset = 0;
  for (const [i, width] of widths.entries()) {
    const accessor = json.accessors[i], view = json.bufferViews[i];
    assert.equal(accessor.bufferView, i);
    assert.equal(accessor.byteOffset ?? 0, 0);
    assert.equal(accessor.componentType, i === 0 ? 5125 : 5126);
    assert.equal(accessor.type, width === 1 ? 'SCALAR' : 'VEC' + width);
    if (i >= 3) assert.equal(accessor.count, count);
    assert.equal(view.buffer, 0);
    assert.equal(view.byteOffset ?? 0, offset);
    assert.equal(view.byteLength, accessor.count * width * 4);
    assert.equal(view.byteStride, undefined);
    offset += view.byteLength;
  }
  assert.equal(offset, buffers[0].length);
  return { json, bin: buffers[0], count, trs };
}

/** Keep geometry bytes intact, replacing all instance data with a float32 grid at a spacing of 2.5 model units. */
export async function* translationGrids(original: Uint8Array) {
  const { json, bin } = inspect(original);
  const shape = bin.subarray(0, json.bufferViews[3].byteOffset);
  json.accessors.length = json.bufferViews.length = 4;
  json.nodes[0].extensions[EXT].attributes = { TRANSLATION: 3 };
  for (const side of [1, 2, 5, 10]) {
    const count = side ** 3;
    const translations = new Uint8Array(count * 12), out = new DataView(translations.buffer);
    for (let i = 0; i < count; i++) {
      out.setFloat32(i * 12, (i % side) * 2.5, true);
      out.setFloat32(i * 12 + 4, (Math.floor(i / side) % side) * 2.5, true);
      out.setFloat32(i * 12 + 8, Math.floor(i / (side * side)) * 2.5, true);
    }
    json.buffers = [{ uri: 'shape', byteLength: shape.length }, { uri: 'grid', byteLength: translations.length }];
    json.bufferViews[3] = { buffer: 1, byteLength: translations.length };
    json.accessors[3] = {
      bufferView: 3, componentType: 5126, count, type: 'VEC3',
      min: [0, 0, 0], max: Array(3).fill((side - 1) * 2.5),
    };
    const bytes = await glbFromGltf(JSON.stringify(json), { resolve: uri => uri === 'shape' ? shape : translations });
    yield { count, bytes };
  }
}

/** Measure section lengths before compression, independently checking counts against the pack TOC. */
export function expansion(bytes: Uint8Array, runs = 0) {
  assert.ok(Number.isSafeInteger(runs) && runs >= 0 && runs <= 100, 'expected 0 to 100 pack runs');
  const { json, bin, count, trs } = inspect(bytes);
  const input = [{ file: FILE, bytes }];
  const pack = buildPack(input);
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const repeat = buildPack(input);
    times.push(performance.now() - start);
    assert.deepEqual(repeat.bytes, pack.bytes);
  }

  const { assets, sections } = pack.stats;
  assert.equal(assets[0].meshes.length, 1);
  const mesh = assets[0].meshes[0];
  assert.equal(mesh.instancedNodes, 1);
  assert.equal(mesh.instances, count);
  assert.ok(sections.every(s => s.kind === 'vertices' || s.kind === 'indices'));
  const raw = (kind: string) => sections.reduce((total, s) => total + (s.kind === kind ? s.rawLength : 0), 0);
  const vertexBytes = raw('vertices'), indexSectionBytes = raw('indices');
  assert.equal(vertexBytes + indexSectionBytes, mesh.rawBytes);
  assert.equal(vertexBytes, pack.toc.meshes.reduce((n, m) => n + m.vertexCount * m.vertexStride, 0));
  // Each chunk has its own four-byte boundary, even for an odd number of uint16 indices.
  let indexBytes = 0, indexPaddingBytes = 0;
  for (const chunk of pack.toc.meshes) {
    const payload = chunk.indexCount * (chunk.indexFormat === 'uint16' ? 2 : 4);
    const padded = Math.ceil(payload / 4) * 4;
    assert.equal(pack.toc.sections[chunk.indices].rawLength, padded);
    indexBytes += payload;
    indexPaddingBytes += padded - payload;
  }
  assert.equal(indexSectionBytes, indexBytes + indexPaddingBytes);
  assert.equal(mesh.instanced.triangles * 3, json.accessors[0].count * count);

  const firstVertex = json.bufferViews[1].byteOffset, firstTransform = json.bufferViews[3].byteOffset;
  return {
    instances: count, transforms: trs ? 'TRS' : 'translation',
    glb: {
      sha256: hash(bytes), fileBytes: bytes.length, vertexBytes: firstTransform - firstVertex,
      indexBytes: firstVertex, transformBytes: bin.length - firstTransform,
    },
    pack: {
      sha256: hash(pack.bytes), fileBytes: pack.bytes.length, vertexBytes, indexBytes, indexPaddingBytes, indexSectionBytes,
      // Current static baking stores the transforms in the vertices. There is no separate per-copy section.
      transformBytes: 0, triangles: mesh.instanced.triangles, vertices: mesh.vertices, submeshes: mesh.submeshes,
    },
    packMs: runs ? times : null,
    frameMs: null,
  };
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { out: { type: 'string' }, 'pack-runs': { type: 'string', default: '0' } },
  });
  assert.ok(positionals.length <= 1, 'expected one input GLB');
  const file = positionals[0] ?? join('bench', '.models', 'SimpleInstancing', FILE);
  const source = readFileSync(file), runs = Number(values['pack-runs']);
  const rows = [expansion(source, runs)];
  assert.equal(rows[0].instances, 125);
  assert.equal(rows[0].transforms, 'TRS');
  if (values.out) mkdirSync(values.out, { recursive: true });
  for await (const { count, bytes } of translationGrids(source)) {
    rows.push(expansion(bytes, runs));
    if (values.out) writeFileSync(join(values.out, 'translations-' + count + '.glb'), bytes, { flag: 'wx' });
  }
  console.log(JSON.stringify({ node: process.version, file, rows }, null, 2));
}
