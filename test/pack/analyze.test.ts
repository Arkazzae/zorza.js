// The asset analyzer on hand-built files: a repeated image, a repeated mesh, an instanced node, a texture far denser
// than its surface and a clean control, with sizes worked out here from the fixtures' own numbers.

import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeAsset, formatAnalysis, type AssetAnalysis } from '../../src/pack/analyze.ts';
import { buildPack, PackError } from '../../src/pack/index.ts';
import { GltfBuilder, grid, simpleGlb } from './fixtures.ts';
import { box, copiesGlb } from './shared-fixture.ts';
import { rgbaPng } from './png-encode.ts';

const png = (side: number, shade: number): Uint8Array => rgbaPng(side, side, new Uint8Array(side * side * 4).fill(shade));

/** A quad `size` metres wide: 4 vertices of position (12 B), normal (12 B) and uv (8 B), 6 uint16 indices. */
const QUAD_STREAMS = 4 * (12 + 12 + 8);
const QUAD_INDICES = 6 * 2;

function quad(g: GltfBuilder, size: number, material?: number): number {
  const q = grid(1, size);
  return g.mesh({
    name: `quad${size}`,
    primitives: [{
      attributes: {
        POSITION: g.accessor(q.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(q.normals, 'VEC3'), TEXCOORD_0: g.accessor(q.uvs, 'VEC2'),
      },
      indices: g.accessor(q.indices, 'SCALAR', { componentType: 5123 }),
      ...(material === undefined ? {} : { material }),
    }],
  });
}

const textured = (g: GltfBuilder, name: string, image: Uint8Array): number =>
  g.material({ name, pbrMetallicRoughness: { baseColorTexture: { index: g.texture(g.image(image, 'image/png', name)) } } });

const run = (bytes: Uint8Array, file = 'a.glb'): Promise<AssetAnalysis> => analyzeAsset(bytes, { file });
const ids = (a: AssetAnalysis): string[] => a.findings.map((f) => f.id).sort();
const sum = (list: { bytes: number }[]): number => list.reduce((n, b) => n + b.bytes, 0);

function control(): Uint8Array {
  const g = new GltfBuilder();
  // 256 texels over 1 m.
  g.scene([g.node({ name: 'floor', mesh: quad(g, 1, textured(g, 'plain', png(256, 90))) })]);
  return g.glb();
}

test('a clean file has no finding, and its bytes add up to the file', async () => {
  const bytes = control();
  const a = await run(bytes);
  assert.deepEqual(a.findings, []);
  assert.equal(a.kind, 'glb');
  assert.equal(a.fileBytes, bytes.length);
  assert.equal(sum(a.breakdown), bytes.length);
  assert.deepEqual([a.totals.triangles, a.totals.vertices, a.totals.streamBytes, a.totals.indexBytes], [2, 4, QUAD_STREAMS, QUAD_INDICES]);
  assert.equal(a.meshes[0].indexWidth, 2);
  const geometry = { triangles: 2, vertices: 4, streamBytes: QUAD_STREAMS, indexBytes: QUAD_INDICES, indexWidth: 2 };
  assert.deepEqual(a.assets, [{ name: 'a.glb', ...geometry, textureBytes: png(256, 90).length, animationBytes: 0 }]);
  assert.deepEqual(a.materials, [{ name: 'plain', ...geometry, meshes: ['quad1'], textures: ['plain'] }]);
  assert.equal(a.breakdown.find((b) => b.name === 'mesh quad1')!.bytes, QUAD_STREAMS + QUAD_INDICES);
  // 256² RGBA8 with its full chain: (4⁹ − 1) / 3 texels of 4 bytes.
  assert.equal(a.textures[0].gpuBytes.rgba8, ((4 ** 9 - 1) / 3) * 4);
  assert.equal(a.textures[0].decodedBytes, 256 * 256 * 4);
  // BC7: one 16-byte block per 4×4, and one block for each level below 4 texels.
  assert.equal(a.textures[0].gpuBytes.bc, (64 * 64 + 32 * 32 + 16 * 16 + 8 * 8 + 4 * 4 + 2 * 2 + 1 + 1 + 1) * 16);
  assert.equal(a.totals.textureBytes, png(256, 90).length);
  assert.match(formatAnalysis(a), /no findings/);
  assert.match(formatAnalysis(a), /captured scene/);
});

test('a repeated image and a repeated mesh are found by content', async () => {
  const g = new GltfBuilder();
  const image = png(64, 10);
  const a = quad(g, 1, textured(g, 'first', image));
  const b = quad(g, 1, textured(g, 'second', image));
  g.scene([g.node({ mesh: a }), g.node({ mesh: b, translation: [3, 0, 0] })]);
  const bytes = g.glb();
  const report = await run(bytes);
  const by = (id: string) => report.findings.find((f) => f.id === id)!;
  assert.deepEqual(ids(report), ['duplicate-image', 'duplicate-material', 'duplicate-mesh']);
  assert.deepEqual(by('duplicate-image').affected, ['first', 'second']);
  assert.ok(by('duplicate-image').evidence.includes(`${image.length} bytes repeated`));
  assert.deepEqual(by('duplicate-mesh').affected, ['quad1#0', 'quad1#1']);
  assert.ok(by('duplicate-mesh').evidence.includes(`${QUAD_STREAMS + QUAD_INDICES} bytes`));
  assert.equal(report.totals.streamBytes, 2 * QUAD_STREAMS);
  assert.equal(sum(report.breakdown), bytes.length);
});

test('one mesh under several nodes is an instancing candidate', async () => {
  const g = new GltfBuilder();
  const mesh = quad(g, 1);
  g.scene([0, 1, 2, 3].map((i) => g.node({ name: `post${i}`, mesh, translation: [i * 2, 0, 0] })));
  const report = await run(g.glb());
  assert.deepEqual(ids(report), ['instancing-candidate']);
  const found = report.findings[0];
  assert.deepEqual(found.affected, ['quad1']);
  // 4 copies of 4 vertices × 24 bytes and 6 uint16 indices in the static layout.
  assert.ok(found.evidence.includes(`about ${4 * (4 * 24 + 12)} bytes for 4 copies`));
  assert.equal(report.meshes[0].placements, 4);
  assert.equal(report.totals.placedTriangles, 8);
});

test('EXT_mesh_gpu_instancing is reported with the bytes the packer makes of it', async () => {
  const g = new GltfBuilder();
  const mesh = quad(g, 1);
  const count = 5;
  const translation = g.accessor(Array.from({ length: count }, (_, i) => [i * 2, 0, 0]).flat(), 'VEC3');
  g.scene([g.node({ name: 'row', mesh, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: translation } } } })]);
  g.json.extensionsUsed = ['EXT_mesh_gpu_instancing'];
  const bytes = g.glb();
  const report = await run(bytes);
  assert.deepEqual(ids(report), ['instancing-expanded']);
  // What the packer itself says it baked.
  const packed = buildPack([{ file: 'a.glb', bytes }]).stats.assets[0].meshes[0].instanced;
  assert.ok(report.findings[0].evidence.includes(`about ${packed.bytes} bytes of vertices and indices expanded`), report.findings[0].evidence);
  assert.ok(report.findings[0].evidence.includes(`about ${4 * 24 + 12 + count * 12} bytes as instanced data`));
  assert.equal(report.breakdown.find((b) => b.category === 'instancing')!.bytes, count * 12);
  assert.equal(sum(report.breakdown), bytes.length);
});

test('a texture far denser than its surface is reported with the size that would do', async () => {
  const g = new GltfBuilder();
  // 1024 texels over 0.1 m is 10240 texels per metre.
  g.scene([g.node({ name: 'coin', mesh: quad(g, 0.1, textured(g, 'huge', png(1024, 50))) })]);
  const report = await run(g.glb());
  assert.deepEqual(ids(report), ['oversized-texture']);
  assert.ok(report.findings[0].evidence.includes('10240 texels per metre'), report.findings[0].evidence);
  assert.ok(report.findings[0].evidence.includes('512×512 would keep'));
});

test('a larger surface using the same texture, or a node scale, clears it', async () => {
  const shared = new GltfBuilder();
  const material = textured(shared, 'huge', png(1024, 50));
  shared.scene([shared.node({ mesh: quad(shared, 0.1, material) }), shared.node({ mesh: quad(shared, 2, material) })]);
  assert.deepEqual(ids(await run(shared.glb())), []);
  const scaled = new GltfBuilder();
  scaled.scene([scaled.node({ mesh: quad(scaled, 0.1, textured(scaled, 'huge', png(1024, 50))), scale: [20, 20, 20] })]);
  assert.deepEqual(ids(await run(scaled.glb())), []);
});

test('unused data and extensions are named, and a required extension does not make the file unreadable', async () => {
  const g = new GltfBuilder();
  quad(g, 1);
  const used = quad(g, 2);
  g.material({ name: 'spare' });
  g.scene([g.node({ mesh: used })]);
  g.json.extensionsUsed = ['VENDOR_glow', 'VENDOR_need'];
  g.json.extensionsRequired = ['VENDOR_need'];
  const report = await run(g.glb());
  const messages = report.findings.map((f) => f.message);
  assert.ok(messages.includes('Zorza ignores VENDOR_glow'));
  assert.ok(messages.includes('Zorza refuses this file: it requires VENDOR_need'));
  const unused = report.findings.find((f) => f.id === 'unused-data')!;
  assert.deepEqual(unused.affected, ['quad1', 'spare']);
});

test('variants and animations are attributed', async () => {
  const g = new GltfBuilder();
  const red = g.material({ name: 'red' }), blue = g.material({ name: 'blue', pbrMetallicRoughness: { baseColorFactor: [0, 0, 1, 1] } });
  const mesh = quad(g, 1, red);
  g.json.meshes[mesh].primitives[0].extensions = { KHR_materials_variants: { mappings: [{ material: blue, variants: [0] }] } };
  g.json.extensions = { KHR_materials_variants: { variants: [{ name: 'night' }] } };
  g.json.extensionsUsed = ['KHR_materials_variants'];
  const node = g.node({ mesh });
  g.scene([node]);
  g.animation({
    name: 'slide', samplers: [{ input: g.accessor([0, 1], 'SCALAR'), output: g.accessor([0, 0, 0, 1, 0, 0], 'VEC3') }],
    channels: [{ sampler: 0, target: { node, path: 'translation' } }],
  });
  const report = await run(g.glb());
  assert.deepEqual(report.variants, [{
    name: 'night', primitives: 1, triangles: 2, vertices: 4, streamBytes: QUAD_STREAMS, indexBytes: QUAD_INDICES, indexWidth: 2, materials: ['blue'],
  }]);
  assert.deepEqual(report.animations, [{ name: 'slide', bytes: 2 * 4 + 6 * 4, channels: 1 }]);
  assert.deepEqual(ids(report), []);
});

test('glTF JSON with side files counts every byte it reads', async () => {
  const g = new GltfBuilder();
  g.scene([g.node({ mesh: quad(g, 1) })]);
  const glb = g.glb();
  const view = new DataView(glb.buffer);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength)));
  const bin = glb.slice(28 + jsonLength);
  json.buffers = [{ uri: 'mesh.bin', byteLength: bin.length }];
  const text = new TextEncoder().encode(JSON.stringify(json));
  const report = await analyzeAsset(text, { file: 'a.gltf', resolve: () => bin });
  assert.equal(report.kind, 'gltf');
  assert.equal(report.fileBytes, text.length + bin.length);
  assert.equal(sum(report.breakdown), text.length + bin.length);
  assert.equal(report.totals.streamBytes, QUAD_STREAMS);
  json.buffers = [{ uri: `data:application/octet-stream;base64,${Buffer.from(bin).toString('base64')}`, byteLength: bin.length }];
  const inline = new TextEncoder().encode(JSON.stringify(json));
  const self = await analyzeAsset(inline, { file: 'b.gltf' });
  assert.equal(self.fileBytes, inline.length);
  assert.equal(sum(self.breakdown), inline.length);
});

test('a pack is read by content, with its bytes adding up and the same findings', async () => {
  const g = new GltfBuilder();
  const image = png(1024, 50);
  g.scene([
    g.node({ mesh: quad(g, 0.1, textured(g, 'huge', image)) }),
    g.node({ mesh: quad(g, 0.1, textured(g, 'again', image)), translation: [1, 0, 0] }),
  ]);
  const pack = buildPack([{ file: 'a.glb', bytes: g.glb() }]);
  const report = await run(pack.bytes, 'whatever.dat');
  assert.equal(report.kind, 'pack');
  assert.equal(report.fileBytes, pack.bytes.length);
  assert.equal(sum(report.breakdown), pack.bytes.length);
  assert.equal(report.totals.triangles, 4);
  assert.equal(report.totals.textureBytes, image.length);
  assert.ok(ids(report).includes('duplicate-material'));
  assert.ok(ids(report).includes('oversized-texture'), JSON.stringify(report.findings));
  const clean = await run(buildPack([{ file: 'c.glb', bytes: control() }]).bytes);
  assert.deepEqual(clean.findings, []);
  // The pack's static layout: 24 bytes a vertex, and the material's share is the whole quad.
  const geometry = { triangles: 2, vertices: 4, streamBytes: 4 * 24, indexBytes: 12, indexWidth: 2 };
  assert.deepEqual(clean.assets, [{ name: 'c', ...geometry, textureBytes: png(256, 90).length, animationBytes: 0 }]);
  assert.deepEqual(clean.materials, [{ name: 'plain', ...geometry, meshes: ['c'], textures: ['plain'] }]);
  // A flat grid compresses to a fraction of what it decodes to.
  const flat = buildPack([{ file: 'g.glb', bytes: simpleGlb(grid(128)) }]).bytes;
  await assert.rejects(analyzeAsset(flat, { maxBytes: flat.length }), /sections decode to/);
});

test('a pack that keeps a mesh once counts its copies and holds nothing unused', async () => {
  const glb = copiesGlb(200);
  const shared = await run(buildPack([{ file: 'level.glb', bytes: glb, sharedGeometry: true }]).bytes, 'shared.bin');
  assert.deepEqual(shared.findings, []);
  assert.equal(sum(shared.breakdown), shared.fileBytes);
  const stored = sum(shared.breakdown.filter((b) => b.category === 'instancing'));
  assert.ok(stored > 0 && stored <= 48 * 300, `${stored} bytes of placements`);
  assert.equal(shared.totals.placedTriangles, (await run(glb)).totals.placedTriangles);
  assert.ok(!shared.notes.some((n) => n.startsWith('A pack has its placements baked')));

  const g = new GltfBuilder(), wall = g.mesh({ name: 'wall', primitives: [box(g, [0, 0, 0], [1, 2, 1])] });
  g.scene([0, 1, 2, 3, 4].map((k) => g.node({ name: `wall${k}`, mesh: wall, translation: [k * 3, 0, 0] })));
  const statics = await run(buildPack([{ file: 'level.glb', bytes: g.glb(), statics: () => ({ group: 1 }) }]).bytes, 'statics.bin');
  assert.deepEqual(statics.findings, []);
  assert.deepEqual(statics.meshes.map((m) => m.placements), [5]);
});

test('texel density of a mesh kept once is that of its largest copy', async () => {
  // A crate of `size` units under nodes of `scale`: 1 m wide has 1,024 texels a metre, 0.1 m wide 10,240 (limit 8,192).
  for (const [size, scale, found] of [[0.1, 10, false], [10, 0.01, true]] as const) {
    const g = new GltfBuilder(), material = textured(g, 'crate', png(1024, 200));
    const mesh = g.mesh({ name: 'crate', primitives: [{ ...box(g, [0, 0, 0], [size, size, size]), material }] });
    g.scene([0, 1, 2, 3].map((k) => g.node({ name: `crate${k}`, mesh, translation: [k * 3, 0, 0], scale: [scale, scale, scale] })));
    const bytes = g.glb();
    for (const [name, a] of [
      ['glb', await run(bytes)], ['baked', await run(buildPack([{ file: 'a.glb', bytes }]).bytes, 'a.bin')],
      ['shared', await run(buildPack([{ file: 'a.glb', bytes, sharedGeometry: true }]).bytes, 'a.bin')],
    ] as const) assert.equal(ids(a).includes('oversized-texture'), found, `${name}, ${size} units at scale ${scale}`);
  }
});

test('a clear coat\'s normal map is estimated as a normal map', async () => {
  const etc2 = async (material: (g: GltfBuilder, texture: { index: number }) => number): Promise<unknown> => {
    const g = new GltfBuilder();
    // The analyzer reads a PNG's header only: colour type 2 has no alpha, and without alpha a normal map takes more.
    const opaque = png(64, 200);
    opaque[25] = 2;
    const m = material(g, { index: g.texture(g.image(opaque, 'image/png', 'bumps')) });
    g.json.extensionsUsed = ['KHR_materials_clearcoat'];
    g.scene([g.node({ mesh: g.mesh({ primitives: [{ ...box(g, [0, 0, 0], [1, 1, 1]), material: m }] }) })]);
    return (await run(g.glb())).textures[0].gpuBytes;
  };
  assert.deepEqual(
    await etc2((g, t) => g.material({ name: 'm', extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatNormalTexture: t } } })),
    await etc2((g, t) => g.material({ name: 'm', normalTexture: t })),
  );
});

test('unreadable and hostile input is refused with a PackError naming the file', async () => {
  const bytes = control();
  const refused = (input: Uint8Array, pattern: RegExp, options = {}) =>
    assert.rejects(analyzeAsset(input, { file: 'bad.glb', ...options }), (e: Error) => e instanceof PackError && pattern.test(e.message));
  await refused(new TextEncoder().encode('hello'), /bad\.glb: not a GLB/);
  await refused(bytes.slice(0, 40), /truncated|past the end/);
  await refused(bytes, /more than the limit of 100/, { maxBytes: 100 });
  const g = new GltfBuilder();
  const mesh = quad(g, 1);
  g.scene([g.node({ mesh })]);
  g.json.accessors[0].count = 1e9;
  await refused(g.glb(), /invalid count/);
  g.json.accessors[0].count = 4000;
  await refused(g.glb(), /does not fit|needs/);
  const cycle = new GltfBuilder();
  cycle.node({ children: [1] });
  cycle.node({ children: [0] });
  cycle.scene([0]);
  assert.equal((await run(cycle.glb())).totals.triangles, 0);
  const matrix = new GltfBuilder();
  matrix.scene([matrix.node({ mesh: quad(matrix, 1), matrix: [1, 2] })]);
  await refused(matrix.glb(), /finite numbers/);
});

test('names from the file cannot reach the terminal as control characters', async () => {
  const g = new GltfBuilder();
  const mesh = quad(g, 1);
  g.json.meshes[mesh].name = 'a\u001b[2Jb';
  g.scene([g.node({ mesh })]);
  assert.ok(!formatAnalysis(await run(g.glb())).includes('\u001b'));
});

/** The control file as glTF JSON, its one buffer and its image moved to side files, and `edit` applied. */
function sideFiles(edit: (json: any, image: Uint8Array) => void): { json: Uint8Array; files: Map<string, Uint8Array> } {
  const glb = control(), view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength), jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength)));
  const bin = glb.slice(28 + jsonLength);
  const held = json.bufferViews[json.images[0].bufferView];
  const image = bin.slice(held.byteOffset ?? 0, (held.byteOffset ?? 0) + held.byteLength);
  json.buffers[0].uri = 'mesh.bin';
  delete json.images[0].bufferView;
  json.images[0].uri = 'albedo.png';
  edit(json, image);
  return { json: new TextEncoder().encode(JSON.stringify(json)), files: new Map([['mesh.bin', bin], ['albedo.png', image]]) };
}

const analyzeSide = ({ json, files }: ReturnType<typeof sideFiles>) =>
  analyzeAsset(json, { file: 'a.gltf', resolve: (uri) => files.get(uri)! });
const onDisk = ({ json, files }: ReturnType<typeof sideFiles>): number => json.length + [...files.values()].reduce((n, f) => n + f.length, 0);

test('two images naming one side file count it once', async () => {
  const input = sideFiles((json) => {
    json.images.push({ ...json.images[0], name: 'again' });
    json.textures.push({ source: 1 });
    json.materials.push({ name: 'other', pbrMetallicRoughness: { baseColorTexture: { index: json.textures.length - 1 } }, doubleSided: true });
  });
  const a = await analyzeSide(input);
  assert.equal(a.fileBytes, onDisk(input));
  assert.equal(sum(a.breakdown), a.fileBytes);
  assert.ok(a.breakdown.every(b => b.bytes >= 0));
  const image = input.files.get('albedo.png')!.length;
  assert.deepEqual(a.breakdown.filter(b => b.category === 'texture').map(b => b.bytes), [image]);
  assert.equal(a.assets[0].textureBytes, image);
  // Nothing is repeated on disk, so nothing says that bytes are.
  assert.ok(!ids(a).includes('duplicate-image'));
});

test('two buffers naming one side file count it once', async () => {
  const single = sideFiles(() => {});
  const input = sideFiles((json) => {
    json.buffers.push({ ...json.buffers[0] });
    // The index view reads the second buffer, the rest the first: together they are the one file.
    const indices = json.meshes[0].primitives[0].indices;
    json.bufferViews[json.accessors[indices].bufferView].buffer = 1;
    // And a view of the second buffer over bytes a view of the first reads.
    json.bufferViews.push({ ...json.bufferViews[json.accessors[json.meshes[0].primitives[0].attributes.POSITION].bufferView], buffer: 1 });
  });
  const a = await analyzeSide(input), b = await analyzeSide(single);
  assert.equal(a.fileBytes, onDisk(input));
  assert.equal(sum(a.breakdown), a.fileBytes);
  const content = (r: AssetAnalysis) => r.breakdown.filter(x => x.category !== 'metadata').map(x => [x.name, x.bytes]);
  assert.deepEqual(content(a), content(b));
});
