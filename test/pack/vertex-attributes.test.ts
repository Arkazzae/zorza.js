// Application vertex attributes through the packer and the reader (PackInput.attributes, TocMesh.attributes): a
// selected glTF attribute `_name` is kept as float32 beside its vertices through welding, cache reordering, mirrored
// seams and chunks of at most 65 535 vertices; parts with other attributes become other meshes; unselected ones are
// ignored as before; and a mesh packed from a file gives each vertex the value a mesh built in code from the same
// arrays gives it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh as buildMeshInCode } from '../../src/asset/mesh-builder.ts';
import { VERTEX_OFFSET_POSITION, dequantizeUnorm16, validatePackToc, vertexStrideOf } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { attributeValues, attributesOf } from '../../src/asset/vertex-attributes.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import type { PackResult } from '../../src/pack/build.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { buildHookStreams } from '../../src/render/hook-streams.ts';
import { checkHookDesc, engineModuleNames } from '../../src/render/hooks.ts';
import { buildMeshArena } from '../../src/render/meshes.ts';

/** A quad whose second triangle (0, 2, 3) is mirrored in UV against the first: with a normal map, a seam to split. */
const QUAD = { positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 2, 1] };

interface Prim {
  positions: number[];
  indices?: number[];
  uvs?: number[];
  /** glTF attribute name → values and accessor options. */
  extra?: Record<string, { values: number[]; type: string; componentType?: number; normalized?: boolean }>;
  normalMapped?: boolean;
}

/** One node (identity transform) per primitive list; every primitive with the same material. */
function glb(nodes: Prim[][]): Uint8Array {
  const g = new GltfBuilder();
  const normal = g.texture(g.image(fakePng(8, 8, 1), 'image/png', 'n'));
  const plain = g.material({ name: 'plain' }), mapped = g.material({ name: 'mapped', normalTexture: { index: normal } });
  const ids = nodes.map((prims, i) => {
    const primitives = prims.map((p) => {
      const count = p.positions.length / 3;
      const attributes: Record<string, number> = {
        POSITION: g.accessor(p.positions, 'VEC3', { minMax: true }),
        NORMAL: g.accessor(Array.from({ length: count * 3 }, (_, k) => (k % 3 === 2 ? 1 : 0)), 'VEC3'),
        ...(p.uvs ? { TEXCOORD_0: g.accessor(p.uvs, 'VEC2') } : {}),
      };
      for (const [key, a] of Object.entries(p.extra ?? {})) attributes[key] = g.accessor(a.values, a.type, { componentType: a.componentType, normalized: a.normalized });
      return {
        attributes, material: p.normalMapped ? mapped : plain,
        ...(p.indices ? { indices: g.accessor(p.indices, 'SCALAR', { componentType: 5125 }) } : {}),
      };
    });
    return g.node({ name: `node${i}`, mesh: g.mesh({ name: `mesh${i}`, primitives }) });
  });
  g.scene(ids);
  return g.glb();
}

const pack = (bytes: Uint8Array, attributes?: string[]): PackResult => buildPack([{ file: 'attrs.glb', bytes, ...(attributes ? { attributes } : {}) }], { codecs: nodeCodecs });

/** Each vertex's position (dequantised) and the values of `name`, as 'x,y,z|v,…' strings, sorted. */
function pairs(m: MeshDesc, name: string): string[] {
  const stride = vertexStrideOf(m.layout), view = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const values = attributeValues(m, name)!, size = values.length / m.vertexCount, out: string[] = [];
  for (let v = 0; v < m.vertexCount; v++) {
    const p = [0, 1, 2].map((c) => dequantizeUnorm16(view.getUint16(v * stride + VERTEX_OFFSET_POSITION + c * 2, true), m.aabbMin[c], m.aabbMax[c] - m.aabbMin[c]).toFixed(4));
    out.push(`${p.join(',')}|${[...values.subarray(v * size, v * size + size)].map((x) => x.toFixed(4)).join(',')}`);
  }
  return out.sort();
}

test('a selected attribute is kept beside its vertices through the seam split, and normalized integers become floats', async () => {
  const r = pack(glb([[{
    ...QUAD, normalMapped: true,
    extra: {
      _here: { values: QUAD.positions, type: 'VEC3' },
      _bend: { values: [0, 64, 255, 128], type: 'SCALAR', componentType: 5121, normalized: true },
      _unused: { values: [1, 2, 3, 4], type: 'SCALAR' },
    },
  }]]), ['here', 'bend']);
  const [m] = r.toc.meshes;
  assert.deepEqual(m.attributes?.map((a) => [a.name, a.size]), [['here', 3], ['bend', 1]]);
  assert.equal(m.vertexCount, 6, 'the mirrored seam split vertices 0 and 2');
  assert.ok(r.warnings.some((w) => /attribute _unused is ignored \(keep it with --attribute unused\)/.test(w)), r.warnings.join('\n'));
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), r.toc.sections[0].offset));
  assert.ok(r.stats.sections.some((s) => s.name === 'mesh/attrs/attribute/here'), r.stats.sections.map((s) => s.name).join(', '));

  const mesh = (await (await openPack(r.bytes)).content()).meshes[0];
  assert.deepEqual(attributesOf(mesh).map((a) => [a.name, a.size, a.data.byteLength]), [['here', 3, 72], ['bend', 1, 24]]);
  for (const line of pairs(mesh, 'here')) {
    const [p, v] = line.split('|');
    assert.equal(p, v, 'each vertex holds its own position');
  }
  assert.deepEqual(pairs(mesh, 'bend').map((l) => l.split('|')[1]).sort(), ['0.0000', '0.0000', '0.2510', '0.5020', '1.0000', '1.0000']);
});

test('normalized bytes are kept as unorm8x4 from two values a vertex; a scalar stays float32, which older readers read', () => {
  const bytes = { componentType: 5121, normalized: true };
  const r = pack(glb([[{ ...QUAD, extra: { _one: { values: [0, 64, 255, 128], type: 'SCALAR', ...bytes }, _two: { values: [0, 64, 255, 128, 1, 2, 3, 4], type: 'VEC2', ...bytes } } }]]), ['one', 'two']);
  assert.deepEqual(r.toc.meshes[0].attributes?.map((x) => x.format), [undefined, 'unorm8x4']);
});

test('the same arrays give each vertex the same values packed from a file and built in code', async () => {
  const bend = [0.5, -2, 7.25, 1e-3];
  const r = pack(glb([[{ ...QUAD, normalMapped: true, extra: { _bend: { values: bend, type: 'SCALAR' } } }]]), ['bend']);
  const packed = (await (await openPack(r.bytes)).content()).meshes[0];
  const built = buildMeshInCode({ name: 'quad', ...QUAD, normals: Array(12).fill(0).map((_, k) => (k % 3 === 2 ? 1 : 0)), attributes: [{ name: 'bend', size: 1, values: bend }] });
  assert.equal(packed.vertexCount, built.vertexCount);
  assert.deepEqual(pairs(packed, 'bend'), pairs(built, 'bend'));
});

test('vertices that differ only in an attribute are not welded; equal ones are', () => {
  // Two triangles sharing an edge, given unshared: welding joins the two copies of the edge unless their values differ.
  const positions = [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
  const same = pack(glb([[{ positions, extra: { _w: { values: [1, 2, 3, 2, 5, 3], type: 'SCALAR' } } }]]), ['w']);
  assert.equal(same.toc.meshes[0].vertexCount, 4);
  const apart = pack(glb([[{ positions, extra: { _w: { values: [1, 2, 3, 9, 5, 3], type: 'SCALAR' } } }]]), ['w']);
  assert.equal(apart.toc.meshes[0].vertexCount, 5, 'vertex 1 and its copy hold other values');
  // Without the selection the attribute is ignored, and the copies weld.
  const ignored = pack(glb([[{ positions, extra: { _w: { values: [1, 2, 3, 9, 5, 3], type: 'SCALAR' } } }]]));
  assert.equal(ignored.toc.meshes[0].vertexCount, 4);
  assert.ok(!('attributes' in ignored.toc.meshes[0]));
});

test('parts with other attributes are packed as other meshes, named after them; a large mesh keeps them in every chunk', async () => {
  const r = pack(glb([
    [{ ...QUAD }],
    [{ ...QUAD, extra: { _bend: { values: [1, 2, 3, 4], type: 'SCALAR' } } }],
  ]), ['bend']);
  assert.deepEqual(r.toc.meshes.map((m) => [m.name, m.attributes?.map((a) => a.name) ?? []]), [['attrs#static', []], ['attrs#static@bend', ['bend']]]);

  // Two grids of 40 000 vertices: more than one uint16 chunk holds, so the mesh is written as two.
  const grid = (dx: number): Prim => {
    const n = 200, positions: number[] = [], indices: number[] = [];
    for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) positions.push(dx + x / 10, 0, z / 10);
    for (let z = 0; z < n - 1; z++) for (let x = 0; x < n - 1; x++) { const v = z * n + x; indices.push(v, v + n, v + 1, v + 1, v + n, v + n + 1); }
    return { positions, indices, extra: { _here: { values: positions, type: 'VEC3' } } };
  };
  const big = pack(glb([[grid(0)], [grid(30)]]), ['here']);
  assert.ok(big.toc.meshes.length >= 2, `${big.toc.meshes.length} chunks`);
  const content = await (await openPack(big.bytes)).content();
  for (const mesh of content.meshes) {
    for (const line of pairs(mesh, 'here')) {
      const [p, v] = line.split('|').map((s) => s.split(',').map(Number));
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(p[c] - v[c]) <= 60 / 65535 + 1e-4, `${mesh.name}: ${line}`);
    }
  }
});

test('a selection the file cannot give fails, naming it; a TOC whose attributes do not add up is refused', () => {
  const bytes = glb([[{ ...QUAD, extra: { _bend: { values: [1, 2, 3, 4], type: 'SCALAR' } } }]]);
  assert.throws(() => pack(bytes, ['twist']), /attrs\.glb: attribute 'twist' is selected, but no primitive has a _twist attribute/);
  assert.throws(() => pack(bytes, ['normal']), /attrs\.glb: attribute 'normal' is a built-in vertex input/);
  assert.throws(() => pack(bytes, ['bend', 'bend']), /attribute 'bend' is selected twice/);
  const r = pack(bytes, ['bend']);
  const end = r.toc.sections[0].offset;
  const bad = (edit: (toc: any) => void, message: RegExp): void => {
    const toc = JSON.parse(JSON.stringify(r.toc));
    edit(toc);
    assert.throws(() => validatePackToc(toc, end), message);
  };
  bad((t) => { t.meshes[0].attributes[0].size = 2; }, /meshes\[0\]\.attributes\[0\]\.section: holds 16 bytes, expected 4 × 8/);
  bad((t) => { t.meshes[0].attributes[0].name = 'uv0'; }, /meshes\[0\]\.attributes: attribute 0 'uv0' is a built-in vertex input/);
  bad((t) => { t.meshes[0].attributes = []; }, /meshes\[0\]\.attributes: is empty/);
});

test('a mesh\'s attributes are checked when packing: at most 4, unique in any case, one size across the model', () => {
  const extra = (names: string[]) => Object.fromEntries(names.map((n) => [`_${n}`, { values: [1, 2, 3, 4], type: 'SCALAR' }]));
  const five = glb([[{ ...QUAD, extra: extra(['a1', 'b1', 'c1', 'd1', 'e1']) }]]);
  assert.throws(() => pack(five, ['a1', 'b1', 'c1', 'd1', 'e1']), /attrs\.glb: meshes\[0\]\.primitives\[0\] \('node0'\) has 5 attributes; a mesh has at most 4/);
  assert.throws(() => pack(glb([[{ ...QUAD, extra: extra(['bend', 'BEND']) }]]), ['bend', 'BEND']), /attribute 'BEND' is selected twice/);
  const sizes = glb([
    [{ ...QUAD, extra: { _bend: { values: [1, 2, 3, 4], type: 'SCALAR' } } }],
    [{ ...QUAD, extra: { _bend: { values: [1, 2, 3, 4, 5, 6, 7, 8], type: 'VEC2' } } }],
  ]);
  assert.throws(() => pack(sizes, ['bend']), /attrs\.glb: attribute 'bend' is SCALAR in some primitives and VEC2 in others; a mesh attribute has one size/);
});

test('attributes survive the skinned, rigidly animated, morphed and flat-shaded paths', async () => {
  const here = (positions: number[]) => ({ _here: positions });
  /** A GLB whose primitives carry _here (their positions) unless `without`; `build` adds what makes the path. */
  const make = (build: (g: GltfBuilder, prim: (extra?: Record<string, number>, opts?: { normals?: boolean; without?: boolean }) => any) => void): Uint8Array => {
    const g = new GltfBuilder();
    const prim = (extra: Record<string, number> = {}, opts: { normals?: boolean; without?: boolean } = {}) => ({
      attributes: {
        POSITION: g.accessor(QUAD.positions, 'VEC3', { minMax: true }),
        ...(opts.normals === false ? {} : { NORMAL: g.accessor(Array.from({ length: 12 }, (_, k) => (k % 3 === 2 ? 1 : 0)), 'VEC3') }),
        TEXCOORD_0: g.accessor(QUAD.uvs, 'VEC2'),
        ...(opts.without ? {} : { _here: g.accessor(here(QUAD.positions)._here, 'VEC3') }),
        ...extra,
      },
      indices: g.accessor(QUAD.indices, 'SCALAR', { componentType: 5123 }),
    });
    build(g, prim);
    return g.glb();
  };
  const check = async (label: string, bytes: Uint8Array, names: string[]): Promise<void> => {
    const r = pack(bytes, ['here']);
    const content = await (await openPack(r.bytes)).content();
    assert.deepEqual(r.toc.meshes.map((m) => m.name), names, label);
    for (const mesh of content.meshes) {
      if (attributesOf(mesh).length === 0) continue;
      for (const line of pairs(mesh, 'here')) {
        const [p, v] = line.split('|');
        assert.equal(p, v, `${label}: ${mesh.name}: ${line}`);
      }
    }
    assert.ok(content.meshes.some((m) => attributesOf(m).length > 0), `${label}: a mesh keeps 'here'`);
  };
  // Skinned: kept in mesh space, every vertex on joint 0.
  await check('skinned', make((g, prim) => {
    const p = prim({ JOINTS_0: g.accessor(Array(16).fill(0), 'VEC4', { componentType: 5121 }), WEIGHTS_0: g.accessor(Array.from({ length: 16 }, (_, k) => (k % 4 === 0 ? 1 : 0)), 'VEC4') });
    const root = g.node({ name: 'root' });
    const skin = g.skin({ name: 'rig', joints: [root], inverseBindMatrices: g.accessor([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 'MAT4') });
    g.scene([root, g.node({ name: 'skinned', mesh: g.mesh({ primitives: [p] }), skin })]);
  }), ['attrs']);
  // Rigid node animation: one skinned mesh on a skeleton made from the moving node, baked at rest.
  await check('rigid', make((g, prim) => {
    const flap = g.node({ name: 'flap', mesh: g.mesh({ primitives: [prim()] }) });
    const body = g.node({ name: 'body', mesh: g.mesh({ primitives: [prim()] }) });
    const times = g.accessor([0, 1], 'SCALAR', { minMax: true }), turn = g.accessor([0, 0, 0, 1, 0, 0, Math.SQRT1_2, Math.SQRT1_2], 'VEC4');
    g.animation({ name: 'open', samplers: [{ input: times, output: turn }], channels: [{ sampler: 0, target: { node: flap, path: 'rotation' } }] });
    g.scene([body, flap]);
  }), ['attrs']);
  // Morph targets: a mesh per morphed node, split by attributes; the deltas leave 'here' alone.
  await check('morphed', make((g, prim) => {
    const target = () => [{ POSITION: g.accessor(Array(12).fill(0.25), 'VEC3') }];
    const mesh = g.mesh({ primitives: [{ ...prim(), targets: target() }, { ...prim({}, { without: true }), targets: target() }], weights: [0] });
    g.scene([g.node({ name: 'blob', mesh })]);
  }), ['attrs#morph:blob', 'attrs#morph:blob@here']);
  // No NORMAL: unwelded for flat normals, then welded back.
  await check('flat', make((g, prim) => {
    g.scene([g.node({ name: 'flat', mesh: g.mesh({ primitives: [prim({}, { normals: false })] }) })]);
  }), ['attrs']);
});

test('a packed mesh and the same mesh built in code give a hook the same stream, mirrored seam copies included', async () => {
  // The hook reads `here` (each vertex's own position) and `bend`, in the order it declares, which is not the mesh's.
  const hook = { id: 1, ...checkHookDesc({
    name: 'h', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + v.attributes.here * v.attributes.bend, v.normal, v.tangent); }',
    maxDisplacement: 10, attributes: { here: 'vec3f', bend: 'f32' },
  }, engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl)) };
  const bend = [0.5, -2, 7.25, 1e-3];
  const r = pack(glb([[{ ...QUAD, normalMapped: true, extra: { _bend: { values: bend, type: 'SCALAR' }, _here: { values: QUAD.positions, type: 'VEC3' } } }]]), ['bend', 'here']);
  const packed = (await (await openPack(r.bytes)).content()).meshes[0];
  const built = buildMeshInCode({
    name: 'quad', ...QUAD, normals: Array(12).fill(0).map((_, k) => (k % 3 === 2 ? 1 : 0)),
    attributes: [{ name: 'bend', size: 1, values: bend }, { name: 'here', size: 3, values: QUAD.positions }],
  });
  assert.equal(packed.vertexCount, 6, 'the mirrored seam split two vertices');
  /** Each vertex's position and its part of the hook's stream (here xyz, bend), as strings, sorted. */
  const streamed = (m: MeshDesc): string[] => {
    const arena = buildMeshArena([m], 1).tables;
    const f = new Float32Array(buildHookStreams([m], arena, [hook]).data.get(1)![0]!.buffer);
    const stride = vertexStrideOf(m.layout), view = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength), out: string[] = [];
    for (let v = 0; v < m.vertexCount; v++) {
      const p = [0, 1, 2].map((c) => dequantizeUnorm16(view.getUint16(v * stride + VERTEX_OFFSET_POSITION + c * 2, true), m.aabbMin[c], m.aabbMax[c] - m.aabbMin[c]).toFixed(4));
      const s = [...f.subarray(v * 4, v * 4 + 4)].map((x) => x.toFixed(4));
      assert.deepEqual(s.slice(0, 3), p, `vertex ${v} of ${m.name}: its own position in the stream, a seam copy too`);
      out.push(`${p.join(',')}|${s.join(',')}`);
    }
    return out.sort();
  };
  assert.deepEqual(streamed(packed), streamed(built));
});
