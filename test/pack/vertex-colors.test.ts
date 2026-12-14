// Vertex colours (glTF COLOR_0) and KHR_materials_unlit through the packer and the reader
// (ARCHITECTURE §5, §8): COLOR_0 of every accessor type the core spec allows lands as unorm8 RGBA in
// uv.zw, a mesh without it packs as before, the lightmap UV gives way to it, and an unlit material
// reaches the renderer's MaterialDesc with its base colour only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERTEX_OFFSET_COLOR, VERTEX_OFFSET_UV, validatePackToc, type PackToc } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GlbError } from '../../tools/pack/glb.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';

const QUAD = { positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3] };

interface Color { values: number[]; type: 'VEC3' | 'VEC4' | 'VEC2'; componentType?: number; normalized?: boolean }

/** One quad per entry (each its own node, mesh and position), all with material 0 unless `material` says otherwise. */
function quads(parts: { color?: Color; uv1?: number[]; at?: number }[], material: any = { pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }): Uint8Array {
  const g = new GltfBuilder();
  const m = g.material(material);
  const nodes = parts.map((p, k) => {
    const attributes: Record<string, number> = {
      POSITION: g.accessor(QUAD.positions.map((v, i) => (i % 3 === 0 ? v + (p.at ?? k) * 2 : v)), 'VEC3', { minMax: true }),
      NORMAL: g.accessor(QUAD.normals, 'VEC3'),
    };
    if (p.color) attributes.COLOR_0 = g.accessor(p.color.values, p.color.type, { componentType: p.color.componentType, normalized: p.color.normalized });
    if (p.uv1) attributes.TEXCOORD_1 = g.accessor(p.uv1, 'VEC2');
    const mesh = g.mesh({ primitives: [{ attributes, indices: g.accessor(QUAD.indices, 'SCALAR', { componentType: 5123 }), material: m }] });
    return g.node({ name: `q${k}`, mesh });
  });
  g.scene(nodes);
  return g.glb();
}

/** Colour bytes (uv.zw) of every vertex of the mesh, keyed by its position "x,y". */
function colorsByPosition(mesh: MeshDesc): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const dv = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
  for (let v = 0; v < mesh.vertexCount; v++) {
    const o = v * 24;
    const p = [0, 1].map((c) => Math.round(mesh.aabbMin[c] + (dv.getUint16(o + c * 2, true) / 65535) * (mesh.aabbMax[c] - mesh.aabbMin[c])));
    out.set(p.join(','), [0, 1, 2, 3].map((c) => dv.getUint8(o + VERTEX_OFFSET_COLOR + c)));
  }
  return out;
}

async function packed(glb: Uint8Array): Promise<{ toc: PackToc; warnings: string[]; mesh: MeshDesc; json: string }> {
  const r = buildPack([{ file: 'c.glb', bytes: glb }], { codecs: nodeCodecs });
  const pack = await openPack(r.bytes);
  const content = await pack.content();
  const tocBytes = r.bytes.subarray(32, 32 + new DataView(r.bytes.buffer, r.bytes.byteOffset).getUint32(16, true));
  return { toc: r.toc, warnings: r.warnings, mesh: content.meshes[0], json: new TextDecoder().decode(tocBytes) };
}

test('COLOR_0 round trip: float, normalised byte and normalised short, VEC3 and VEC4, linear unorm8 in uv.zw', async () => {
  const f = [0, 0.3, 1, 0.5, 1, 1, 0, 1, 128 / 255, 132 / 255, 254 / 255, 0.25, 0.002, 0.998, 0.5, 0];
  const cases: { name: string; color: Color; want: number[][] }[] = [
    { name: 'float VEC4', color: { values: f, type: 'VEC4' }, want: [[0, 77, 255, 128], [255, 255, 0, 255], [128, 132, 254, 64], [1, 254, 128, 0]] },
    { name: 'float VEC3', color: { values: f.slice(0, 12), type: 'VEC3' }, want: [[0, 77, 255, 255], [128, 255, 255, 255], [0, 255, 128, 255], [132, 254, 64, 255]] },
    {
      name: 'normalised byte VEC4', color: { values: [0, 1, 2, 3, 128, 129, 254, 255, 7, 77, 177, 200, 255, 0, 255, 0], type: 'VEC4', componentType: 5121, normalized: true },
      want: [[0, 1, 2, 3], [128, 129, 254, 255], [7, 77, 177, 200], [255, 0, 255, 0]],
    },
    {
      name: 'normalised short VEC3', color: { values: [0, 65535, 32768, 257, 514, 128, 65535, 65535, 65535, 19661, 100, 65400], type: 'VEC3', componentType: 5123, normalized: true },
      want: [[0, 255, 128, 255], [1, 2, 0, 255], [255, 255, 255, 255], [77, 0, 254, 255]],
    },
  ];
  for (const c of cases) {
    const r = await packed(quads([{ color: c.color }]));
    assert.equal(r.toc.meshes[0].vertexColors, true, c.name);
    assert.equal(r.toc.meshes[0].hasUv1, false, c.name);
    assert.equal(r.mesh.vertexColors, true, c.name);
    assert.deepEqual(r.warnings, [], c.name);
    const got = colorsByPosition(r.mesh);
    // The quad's corners in file order: (0,0), (1,0), (1,1), (0,1).
    assert.deepEqual(['0,0', '1,0', '1,1', '0,1'].map((k) => got.get(k)), c.want, c.name);
    // A byte-exact source stays byte-exact: the 8-bit case is what the storage holds.
    if (c.color.componentType === 5121) assert.deepEqual([...got.values()].flat().sort((a, b) => a - b), [...c.color.values].sort((a, b) => a - b));
  }
});

test('COLOR_0 that the core spec does not allow is refused, naming the primitive', () => {
  const bad: [Color, RegExp][] = [
    [{ values: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], type: 'VEC3', componentType: 5121 }, /COLOR_0 has componentType 5121; glTF allows float or normalized unsigned byte or short/],
    [{ values: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], type: 'VEC3', componentType: 5120, normalized: true }, /COLOR_0 has componentType 5120 normalized/],
    [{ values: [0, 1, 0, 1, 0, 1, 0, 1], type: 'VEC2' }, /COLOR_0\) is VEC2, expected VEC3 or VEC4/],
  ];
  for (const [color, message] of bad) assert.throws(() => buildPack([{ file: 'c.glb', bytes: quads([{ color }]) }], { codecs: nodeCodecs }), (e: unknown) => e instanceof GlbError && message.test(e.message));
  assert.throws(() => buildPack([{ file: 'c.glb', bytes: quads([{ color: { values: [0, 0, NaN, 0, 0, 0, 0, 0, 0, 0, 0, 0], type: 'VEC3' } }]) }], { codecs: nodeCodecs }), /COLOR_0 has a non-finite value/);
  // Out of range float colours are clamped, with a warning.
  const r = buildPack([{ file: 'c.glb', bytes: quads([{ color: { values: [2, 0, 0, 0, 0, 0, 0, 0, 0, -1, 0, 0], type: 'VEC3' } }]) }], { codecs: nodeCodecs });
  assert.ok(r.warnings.some((w) => /2 COLOR_0 components lie outside \[0, 1\]; clamped/.test(w)), r.warnings.join('\n'));
});

test('a mesh without COLOR_0, and a pack written before vertex colours: no TOC field, uv.zw is the lightmap UV', async () => {
  const uv1 = [0, 0, 0.5, 0, 0.5, 0.5, 0, 0.5];
  const r = await packed(quads([{ uv1 }]));
  assert.equal(r.toc.meshes[0].vertexColors, undefined);
  assert.ok(!r.json.includes('vertexColors'));
  assert.equal(r.toc.meshes[0].hasUv1, true);
  assert.equal(r.mesh.vertexColors, undefined);
  const dv = new DataView(r.mesh.vertices.buffer, r.mesh.vertices.byteOffset, r.mesh.vertices.byteLength);
  const lightmap = new Set<string>();
  for (let v = 0; v < r.mesh.vertexCount; v++) lightmap.add([0, 1].map((c) => Math.round((dv.getUint16(v * 24 + VERTEX_OFFSET_UV + 4 + c * 2, true) / 65535) * 1000) / 1000).join(','));
  assert.deepEqual([...lightmap].sort(), ['0,0', '0,0.5', '0.5,0', '0.5,0.5']);
});

test('parts of a mesh without COLOR_0 are white; TEXCOORD_1 gives way to COLOR_0 with a warning naming the parts', async () => {
  const color: Color = { values: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0.5, 0.5, 0.5], type: 'VEC3' };
  const r = await packed(quads([{ color }, { uv1: [0, 0, 1, 0, 1, 1, 0, 1] }]));
  assert.equal(r.toc.meshes.length, 1, 'one material, one static mesh');
  assert.equal(r.toc.meshes[0].vertexColors, true);
  assert.equal(r.toc.meshes[0].hasUv1, false);
  const got = colorsByPosition(r.mesh);
  assert.deepEqual(['0,0', '1,0', '1,1', '0,1'].map((k) => got.get(k)), [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [128, 128, 128, 255]]);
  for (const k of ['2,0', '3,0', '3,1', '2,1']) assert.deepEqual(got.get(k), [255, 255, 255, 255], k);
  assert.deepEqual(r.warnings, [
    "c.glb: mesh 'c': TEXCOORD_1 of 'q1' is not kept as lightmap UV: COLOR_0 takes that slot in this mesh, which therefore cannot take a lightmap",
  ]);
  // The stats say what the colours cost in precision.
  const s = buildPack([{ file: 'c.glb', bytes: quads([{ color }]) }], { codecs: nodeCodecs }).stats.assets[0].meshes[0];
  assert.equal(s.hasColor, true);
  assert.ok(s.errors.color > 0 && s.errors.color <= 0.5 / 255 + 1e-9);
});

test('the TOC field: optional, a boolean, never together with a lightmap UV', async () => {
  const r = buildPack([{ file: 'c.glb', bytes: quads([{ color: { values: new Array(12).fill(1), type: 'VEC3' } }]) }], { codecs: nodeCodecs });
  const toc = JSON.parse(JSON.stringify(r.toc));
  const tocEnd = 1 << 30;
  const sections = toc.sections.map((s: any, i: number) => ({ ...s, offset: tocEnd + i * 1024 }));
  const check = (mutate: (m: any) => void): void => {
    const t = { ...toc, sections, meshes: toc.meshes.map((m: any) => ({ ...m })) };
    mutate(t.meshes[0]);
    validatePackToc(t, tocEnd);
  };
  assert.doesNotThrow(() => check(() => {}));
  assert.doesNotThrow(() => check((m) => { delete m.vertexColors; m.hasUv1 = true; }));
  assert.throws(() => check((m) => { m.vertexColors = 1; }), /meshes\[0\]\.vertexColors: expected a boolean/);
  assert.throws(() => check((m) => { m.hasUv1 = true; }), /vertex colours and a lightmap UV share uv\.zw/);
});

test('KHR_materials_unlit reaches the MaterialDesc: base colour only, no warning that it is shaded as PBR', async () => {
  const g = new GltfBuilder();
  const tex = (salt: number, sampler?: number): number => g.texture(g.image(fakePng(4, 4, salt), 'image/png'), sampler);
  // The ignored slots ask for other samplers: they must neither choose the unlit material's sampler nor raise a note.
  const clamp = g.sampler({ wrapS: 33071, wrapT: 33071 });
  const nearest = g.sampler({ magFilter: 9728, minFilter: 9728 });
  const material = g.material({
    name: 'flat',
    pbrMetallicRoughness: { baseColorFactor: [1, 0.5, 0, 1], baseColorTexture: { index: tex(1, clamp) }, metallicRoughnessTexture: { index: tex(2, nearest) } },
    normalTexture: { index: tex(3, nearest) }, emissiveTexture: { index: tex(4) }, emissiveFactor: [1, 1, 1],
    extensions: { KHR_materials_unlit: {} },
  });
  const lit = g.material({ name: 'lit', pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, normalTexture: { index: 2 } });
  const prim = (m: number, x: number) => ({
    attributes: {
      POSITION: g.accessor(QUAD.positions.map((v, i) => (i % 3 === 0 ? v + x : v)), 'VEC3', { minMax: true }),
      NORMAL: g.accessor(QUAD.normals, 'VEC3'),
      TEXCOORD_0: g.accessor([0, 0, 1, 0, 1, 1, 0, 1], 'VEC2'),
    },
    indices: g.accessor(QUAD.indices, 'SCALAR', { componentType: 5123 }),
    material: m,
  });
  g.json.extensionsUsed = ['KHR_materials_unlit'];
  g.scene([g.node({ mesh: g.mesh({ primitives: [prim(material, 0), prim(lit, 2)] }) })]);
  const r = buildPack([{ file: 'u.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  assert.equal(r.toc.materials[0].unlit, true);
  assert.ok(!r.warnings.some((w) => /'flat'.*sampler/.test(w)), r.warnings.join('\n'));
  const content = await (await openPack(r.bytes)).content();
  assert.ok(!content.warnings.some((w) => /unlit|material 'flat'/.test(w)), content.warnings.join('\n'));
  const [flat, other] = content.materials;
  assert.equal(flat.unlit, true);
  assert.equal(typeof flat.baseColorTexture, 'number');
  assert.equal(flat.normalTexture, undefined);
  assert.equal(flat.ormTexture, undefined);
  assert.equal(flat.emissiveTexture, undefined);
  assert.ok(flat.baseColorFactor);
  assert.deepEqual(Array.from(flat.baseColorFactor), [1, 0.5, 0, 1]);
  // Its sampler is its base colour texture's.
  assert.equal(flat.sampler?.addressModeU, 'clamp-to-edge');
  assert.equal(flat.sampler?.minFilter, 'linear');
  // A lit material is unchanged, and the unlit one's other images are not even loaded.
  assert.equal(other.unlit, undefined);
  assert.equal(typeof other.normalTexture, 'number');
  assert.equal(content.textures.length, 2);
});
