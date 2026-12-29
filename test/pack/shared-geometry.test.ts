// PackInput.sharedGeometry: one mesh with a placement per copy. The copies are checked against the triangles the
// expanded pack bakes and against the glTF transforms worked out here; the default stays byte for byte.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { openPack, placeModel, placeSharedModel, PackError } from '../../src/asset/pack-reader.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { turn } from '../../src/asset/place-copies.ts';
import { PLACEMENT_BYTES } from '../../src/asset/placements.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { buildPack, type PackInput } from '../../src/pack/build.ts';
import { formatStats } from '../../src/pack/report.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { deflateRaw } from '../../src/pack/deflate.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { GltfBuilder, applyPoint } from './fixtures.ts';
import { EXT, INSTANCED, PEG_A, PEG_B, box, copiesGlb, copyTrs, inWorld, HALF } from './shared-fixture.ts';

const pack = (bytes: Uint8Array, extra: Partial<PackInput> = {}) => buildPack([{ file: 'copies.glb', bytes, ...extra }], { codecs: nodeCodecs });
const contentOf = async (bytes: Uint8Array) => (await openPack(bytes)).content();

/** World triangle corners of a mesh under the given placements (identity without). */
function corners(m: MeshDesc): number[][] {
  const v = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  const dv = new DataView(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength);
  const count = m.submeshes.reduce((n, s) => n + s.indexCount, 0);
  const out: number[][] = [];
  for (const { position, rotation, scale } of m.placements ?? [{ position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }]) {
    for (let i = 0; i < count; i++) {
      const at = m.indexFormat === 'uint16' ? dv.getUint16(i * 2, true) : dv.getUint32(i * 4, true);
      const p = turn(rotation, [0, 1, 2].map((c) => v.positions[at * 3 + c] * scale[c]));
      out.push(p.map((x, c) => x + position[c]));
    }
  }
  return out;
}

test('125 copies are one mesh of 24 vertices and 125 placements, and draw the same corners as the baked pack', async () => {
  const bytes = copiesGlb();
  const shared = pack(bytes, { sharedGeometry: true }), baked = pack(bytes);
  const a = await contentOf(shared.bytes), b = await contentOf(baked.bytes);
  const cube = a.meshes.find((m) => m.placements?.length === 125)!;
  assert.deepEqual([cube.vertexCount, cube.submeshes[0].indexCount], [24, 36]);
  assert.equal(cube.stretch, true, 'unequal and mirrored copies take the stretch twins');
  assert.equal(a.meshes.find((m) => m.placements?.length === 2)!.stretch, true, 'the second peg is scaled unequally');
  assert.deepEqual(cube.placements!.map((p) => [p.node, p.instance]), Array.from({ length: 125 }, (_, k) => [INSTANCED, k]));
  const pegs = a.meshes.find((m) => m.placements?.length === 2)!;
  assert.deepEqual(pegs.placements!.map((p) => [p.node, p.instance]), [[PEG_A, -1], [PEG_B, -1]]);
  // The mesh placed once is baked as before.
  assert.equal(a.meshes.filter((m) => m.placements === undefined).length, 1);

  // Every corner the baked pack holds is at one of the shared pack's, within both quantisations (a 16-bit grid).
  const want = b.meshes.flatMap(corners), got = a.meshes.flatMap(corners);
  assert.equal(got.length, want.length);
  const key = (p: number[]) => p.map((x) => Math.round(x * 20)).join();
  const cells = new Map<string, number[][]>();
  for (const p of got) (cells.get(key(p)) ?? cells.set(key(p), []).get(key(p))!).push(p);
  for (const p of want) {
    let near = false;
    for (let x = -1; x <= 1 && !near; x++) for (let y = -1; y <= 1 && !near; y++) for (let z = -1; z <= 1 && !near; z++) {
      near = (cells.get(key([p[0] + x / 20, p[1] + y / 20, p[2] + z / 20])) ?? []).some((q) => Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < 4e-3);
    }
    assert.ok(near, `no shared corner near ${p}`);
  }
  // And independently of both: the corner (+,+,+) of each copy, worked out from the glTF transforms.
  for (let k = 0; k < 125; k++) {
    const p = inWorld([HALF, HALF, HALF], k);
    assert.ok(corners(cube).some((q) => Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < 1e-3), `copy ${k}`);
  }
  // The model's box holds every copy.
  const min = shared.toc.models[0].boundsMin, max = shared.toc.models[0].boundsMax;
  for (const p of want) for (let c = 0; c < 3; c++) assert.ok(p[c] >= min[c] - 1e-3 && p[c] <= max[c] + 1e-3);
  assert.match(formatStats(shared.stats), /shared geometry: 125 copies/);
});

test('the geometry and transform bytes of 125 copies shrink, and the default pack keeps its bytes', async () => {
  const bytes = copiesGlb();
  const shared = pack(bytes, { sharedGeometry: true }), baked = pack(bytes);
  const held = (r: typeof shared, name: RegExp) => r.toc.sections.filter((s) => name.test(s.name)).reduce((n, s) => n + s.rawLength, 0);
  const geometry = (r: typeof shared) => held(r, /^mesh\/.*\/(vertices|indices|placements)$/);
  // Baked: 125 + 2 + 1 boxes of 24 vertices of 24 bytes and 36 uint16 indices. Shared: three boxes and 127 placements.
  assert.equal(geometry(baked), 128 * (24 * 24 + 36 * 2));
  assert.equal(geometry(shared), 3 * (24 * 24 + 36 * 2) + 127 * PLACEMENT_BYTES);
  assert.deepEqual(pack(bytes, { sharedGeometry: false }).bytes, baked.bytes);
  const single = copiesGlb(1, (g) => { g.json.scenes[0].nodes = [g.json.scenes[0].nodes[0]]; });
  assert.deepEqual(pack(single, { sharedGeometry: true }).bytes, pack(single).bytes, 'one copy is baked as before');
});

test('placeModel refuses a model with shared geometry and names placeSharedModel', async () => {
  const content = await contentOf(pack(copiesGlb(4), { sharedGeometry: true }).bytes);
  assert.throws(() => placeModel(content, 'copies', [0, 0, 0]), (e: unknown) => e instanceof PackError && /placeSharedModel/.test(e.message));
});

test('placeSharedModel places every copy, and refuses a scale per axis that would shear a turned one', async () => {
  const content = await contentOf(pack(copiesGlb(), { sharedGeometry: true }).bytes);
  const statics = placeSharedModel(content, 'copies', [10, 0, 0], [0, Math.SQRT1_2, 0, Math.SQRT1_2], 2);
  assert.equal(statics.length, 128);
  const k = 62, placed = statics.find((s) => s.source?.node === INSTANCED && s.source.instance === k)!;
  const centre = inWorld([0, 0, 0], k);
  // A quarter turn about +y sends +x to -z and +z to +x.
  const want = [10 + 2 * centre[2], 2 * centre[1], -2 * centre[0]];
  for (let c = 0; c < 3; c++) assert.ok(Math.abs((placed.position as number[])[c] - want[c]) < 1e-3, `${placed.position} ${want}`);
  assert.throws(() => placeSharedModel(content, 'copies', [0, 0, 0], [0, 0, 0, 1], [1, 2, 1]), (e: unknown) => e instanceof PackError && /shear/.test(e.message));
});

test('placeSharedModel places content that came from a worker, which is plain data', async () => {
  const content = await contentOf(pack(copiesGlb(), { sharedGeometry: true }).bytes);
  const place = (c: typeof content) => placeSharedModel(c, 'copies', [1, 2, 3], [0, 0, 0, 1], 2);
  // What postMessage does to it on the way to the main thread.
  assert.deepEqual(place(structuredClone(content)), place(content));
});

test('a TOC whose placements are not a placement section is refused', () => {
  const r = pack(copiesGlb(4), { sharedGeometry: true });
  const bad = (change: (m: { placements?: number; vertices: number }) => void) => {
    const toc = structuredClone(r.toc);
    change(toc.meshes.find((m) => m.placements !== undefined)!);
    assert.throws(() => validatePackToc(toc, r.toc.sections[0].offset), (e: unknown) => e instanceof PackError && /placements/.test(e.message));
  };
  bad((m) => { m.placements = r.toc.meshes[0].indices; });
  bad((m) => { m.placements = 1e6; });
});

test('authored: every node that places the mesh owns it', async () => {
  const content = await contentOf(pack(copiesGlb(), { sharedGeometry: true, authored: true }).bytes);
  const nodes = content.models.get('copies')!.authored!.nodes;
  const cube = content.meshes.findIndex((m) => m.placements?.length === 125);
  const pegs = content.meshes.findIndex((m) => m.placements?.length === 2);
  assert.deepEqual(nodes.filter((n) => n.meshes?.includes(cube)).map((n) => n.source), [INSTANCED]);
  assert.deepEqual(nodes.filter((n) => n.meshes?.includes(pegs)).map((n) => n.source), [PEG_A, PEG_B]);
});

test('copies an instance cannot hold are baked with a warning, and bad options are refused', async () => {
  // A turned child of an unequally scaled parent is sheared.
  const sheared = copiesGlb(125, (g) => { g.json.nodes[g.json.scenes[0].nodes[0]].scale = [1, 3, 1]; });
  const r = pack(sheared, { sharedGeometry: true });
  assert.match(r.warnings.join('\n'), /sheared/);
  assert.ok((await contentOf(r.bytes)).meshes.every((m) => (m.placements?.length ?? 0) !== 125));
  const skin = pack(copiesGlb(4, (g) => { g.json.materials[0].extensions = { KHR_materials_volume: { thicknessFactor: 1 } }; g.json.extensionsUsed.push('KHR_materials_volume'); }), { sharedGeometry: true });
  assert.match(skin.warnings.join('\n'), /volume material/);
  const morph = copiesGlb(4, (g: GltfBuilder) => {
    const prim = g.json.meshes[0].primitives[0];
    prim.targets = [{ POSITION: g.accessor(new Array(72).fill(0.1), 'VEC3') }];
  });
  assert.match(pack(morph, { sharedGeometry: true }).warnings.join('\n'), /morph targets/);
  assert.throws(() => pack(copiesGlb(4), { sharedGeometry: true, impostor: { grid: 2, tile: 16 } }), /impostor/);
  assert.throws(() => pack(copiesGlb(4), { sharedGeometry: 'yes' as unknown as boolean }), /sharedGeometry must be a boolean/);
});

test('a zero-scaled copy is left out and the others keep their indices', async () => {
  const g = new GltfBuilder();
  const mesh = g.mesh({ primitives: [box(g, [0, 0, 0], [1, 1, 1])] });
  g.json.extensionsUsed = [EXT];
  g.scene([g.node({ mesh, extensions: { [EXT]: { attributes: {
    TRANSLATION: g.accessor([0, 0, 0, 3, 0, 0, 6, 0, 0], 'VEC3'), SCALE: g.accessor([1, 1, 1, 0, 1, 1, 1, 1, 1], 'VEC3'),
  } } } })]);
  const content = await contentOf(pack(g.glb(), { sharedGeometry: true }).bytes);
  assert.deepEqual(content.meshes[0].placements!.map((p) => p.instance), [0, 2]);
});

test('a damaged placement section is refused', async () => {
  // A deflate that never gains stores every section raw, so a byte can be changed in place.
  const r = buildPack([{ file: 'copies.glb', bytes: copiesGlb(4), sharedGeometry: true }], { codecs: { ...nodeCodecs, deflateRaw: (d) => new Uint8Array(d.length + 1) } });
  const at = r.toc.sections.find((s) => /placements/.test(s.name))!;
  const bytes = r.bytes.slice();
  assert.equal(at.codec, 'raw');
  new DataView(bytes.buffer).setFloat32(at.offset + 28, 0, true); // the first copy's x scale
  const opened = await openPack(bytes, { verify: false });
  await assert.rejects(opened.content(), (e: unknown) => e instanceof PackError && /placement 0/.test(e.message));
});

const SIMPLE = new URL('../../bench/.models/SimpleInstancing/SimpleInstancing.glb', import.meta.url);

test('SimpleInstancing: one box and 125 placements instead of 3,000 vertices', { skip: !existsSync(SIMPLE) && 'bench/fetch-models.sh' }, async () => {
  const bytes = new Uint8Array(readFileSync(SIMPLE));
  const shared = pack(bytes, { sharedGeometry: true }), content = await contentOf(shared.bytes);
  assert.equal(content.meshes.length, 1);
  assert.deepEqual([content.meshes[0].placements!.length, content.meshes[0].vertexCount], [125, 24]);
  assert.equal(content.meshes[0].placements![62].instance, 62);
});

test('two inputs, the first with an image: the second model still finds its placements after the sections are ordered', async () => {
  const textured = copiesGlb(3, (g) => {
    const png = encodeRgbaPng(2, 2, new Uint8Array(16).fill(200), deflateRaw);
    (g.json.materials as any[])[0].pbrMetallicRoughness.baseColorTexture = { index: g.texture(g.image(png, 'image/png')) };
  });
  // Sorting puts the second model's geometry ahead of the first one's image.
  const built = buildPack(['a.glb', 'b.glb'].map((file, i) => ({ file, bytes: i === 0 ? textured : copiesGlb(5), sharedGeometry: true })), { codecs: nodeCodecs });
  const content = await contentOf(built.bytes);
  const counts = content.meshes.flatMap((m) => (m.placements ? [m.placements.length] : []));
  assert.deepEqual(counts, [3, 2, 5, 2]);
  for (const mesh of built.toc.meshes) {
    if (mesh.placements !== undefined) assert.match(built.toc.sections[mesh.placements].name, new RegExp(`^mesh/${mesh.name}/placements$`));
  }
});
