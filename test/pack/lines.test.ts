// Points and lines from glTF primitives (tools/pack/lines.ts): modes 0 to 3 kept as point sets, segment lists and
// strips with the file's own vertices, indices and ordinals; positions in model space; COLOR_0 as linear RGBA.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PackError, validatePackToc } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { packLines, type LinesDesc } from '../../src/render/lines.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { parseGlb } from '../../tools/pack/glb.ts';
import { extractLines } from '../../tools/pack/lines.ts';
import { inspectPack } from '../../tools/pack/report.ts';
import { GltfBuilder, grid, simpleGlb } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';

/** One mesh of one primitive in `mode`, with `positions`, optional indices and colours: the GLB's bytes. */
function glbBytes(mode: number, positions: number[], extra: { indices?: number[]; colors?: number[]; byteColors?: number[]; normals?: boolean } = {}): Uint8Array {
  const g = new GltfBuilder();
  const attributes: Record<string, number> = { POSITION: g.accessor(positions, 'VEC3', { minMax: true }) };
  if (extra.colors) attributes.COLOR_0 = g.accessor(extra.colors, 'VEC4');
  if (extra.byteColors) attributes.COLOR_0 = g.accessor(extra.byteColors, 'VEC3', { componentType: 5121, normalized: true });
  if (extra.normals) attributes.NORMAL = g.accessor(positions.map(() => 0), 'VEC3');
  const prim: Record<string, unknown> = { attributes, mode };
  if (extra.indices) prim.indices = g.accessor(extra.indices, 'SCALAR', { componentType: 5125 });
  g.scene([g.node({ name: 'route', mesh: g.mesh({ name: 'route', primitives: [prim] }) })]);
  return g.glb();
}

/** One mesh of one primitive in `mode`, with `positions`, optional indices and colours. */
function glb(mode: number, positions: number[], extra: Parameters<typeof glbBytes>[2] = {}): ReturnType<typeof parseGlb> {
  return parseGlb(glbBytes(mode, positions, extra), 'route.glb');
}

const SQUARE = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const collect = () => { const w: string[] = []; return { w, warn: (m: string) => w.push(m) }; };

test('each line mode keeps its own vertices and indices: points, segment lists, strips, and loops closed by their first vertex', () => {
  const { warn } = collect();
  const points = extractLines(glb(0, SQUARE), 0, 0, 'p', null, warn)!;
  assert.deepEqual([points.kind, Array.from(points.positions), points.indices, points.colors], ['points', SQUARE, null, null]);
  const segments = extractLines(glb(1, SQUARE, { indices: [0, 2, 1, 3] }), 0, 0, 's', null, warn)!;
  assert.deepEqual([segments.kind, Array.from(segments.indices!)], ['segments', [0, 2, 1, 3]]);
  const strip = extractLines(glb(3, SQUARE), 0, 0, 'k', null, warn)!;
  assert.deepEqual([strip.kind, strip.indices], ['strip', null]);
  // A loop is a strip back to its first vertex, indexed or not.
  assert.deepEqual(Array.from(extractLines(glb(2, SQUARE), 0, 0, 'l', null, warn)!.indices!), [0, 1, 2, 3, 0]);
  assert.deepEqual(Array.from(extractLines(glb(2, SQUARE, { indices: [3, 1, 2] }), 0, 0, 'l', null, warn)!.indices!), [3, 1, 2, 3]);
});

test('positions move to model space with the node; colours are linear RGBA, opaque where the file gives RGB', () => {
  const { warn } = collect();
  // A translation by (10, 0, 0) and a uniform scale of 2, column-major.
  const world = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 10, 0, 0, 1];
  const moved = extractLines(glb(0, [1, 2, 3], { colors: [0.5, 0.25, 0, 0.5] }), 0, 0, 'p', world as never, warn)!;
  assert.deepEqual(Array.from(moved.positions), [12, 4, 6]);
  assert.deepEqual(Array.from(moved.colors!), [0.5, 0.25, 0, 0.5]);
  const bytes = extractLines(glb(0, [0, 0, 0], { byteColors: [255, 51, 0] }), 0, 0, 'p', null, warn)!;
  assert.deepEqual(Array.from(bytes.colors!).map((x) => Math.round(x * 100) / 100), [1, 0.2, 0, 1]);
});

test('what cannot be drawn as asked is said: an odd segment list loses its last vertex, other attributes are dropped, empty sets are skipped', () => {
  const { w, warn } = collect();
  const odd = extractLines(glb(1, [...SQUARE, 5, 5, 5]), 0, 0, 'odd', null, warn)!;
  assert.deepEqual(Array.from(odd.indices!), [0, 1, 2, 3]);
  extractLines(glb(0, SQUARE, { normals: true }), 0, 0, 'n', null, warn);
  assert.equal(extractLines(glb(3, [0, 0, 0]), 0, 0, 'one', null, warn), null);
  assert.deepEqual(w, [
    "route.glb: meshes[0].primitives[0] ('odd') is a segment list of 5 vertices; the last one, which pairs with none, is dropped",
    "route.glb: meshes[0].primitives[0] ('n') attribute NORMAL is ignored (points and lines keep POSITION and COLOR_0)",
    "route.glb: meshes[0].primitives[0] ('one') draws nothing (1 vertices); skipped",
  ]);
  assert.throws(() => extractLines(glb(1, SQUARE, { indices: [0, 9] }), 0, 0, 'bad', null, warn), /route\.glb: meshes\[0\]\.primitives\[0\] \('bad'\) index 9 at 1 is out of range \(4 vertices\)/);
});

/** A route over a node moved by (10, 0, 0): waypoints, two disjoint segments, a strip and a closed loop. */
function routeGlb(): Uint8Array {
  const g = new GltfBuilder();
  const prims = [
    { attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 2, 0, 0], 'VEC3', { minMax: true }), COLOR_0: g.accessor([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1], 'VEC4') }, mode: 0 },
    { attributes: { POSITION: g.accessor(SQUARE, 'VEC3', { minMax: true }) }, indices: g.accessor([0, 1, 2, 3], 'SCALAR', { componentType: 5125 }), mode: 1 },
    { attributes: { POSITION: g.accessor([0, 0, 1, 1, 0, 1, 1, 1, 1], 'VEC3', { minMax: true }) }, mode: 3 },
    { attributes: { POSITION: g.accessor(SQUARE, 'VEC3', { minMax: true }) }, mode: 2 },
  ];
  g.scene([g.node({ name: 'route', translation: [10, 0, 0], mesh: g.mesh({ name: 'route', primitives: prims }) })]);
  return g.glb();
}

test('points, segments, a strip and a loop round-trip through a pack and draw as the same geometry made in code', async () => {
  const r = buildPack([{ file: 'route.glb', bytes: routeGlb() }], { codecs: nodeCodecs });
  // Only lines: the model has no meshes, and that is not a warning.
  assert.deepEqual(r.warnings, []);
  const toc = r.toc.models[0];
  assert.deepEqual(toc.meshes, []);
  assert.deepEqual(toc.lines?.map((l) => [l.name, l.kind, l.vertexCount, l.indexCount, l.colors >= 0]), [
    ['route#0', 'points', 3, 0, true], ['route#1', 'segments', 4, 4, false], ['route#2', 'strip', 3, 0, false], ['route#3', 'strip', 4, 5, false],
  ]);
  // The model's box at rest is its lines'.
  assert.deepEqual([toc.boundsMin, toc.boundsMax], [[10, 0, 0], [12, 1, 1]]);
  const pack = await openPack(r.bytes);
  const sets = await pack.lines('route');
  const moved = (p: number[]): number[] => p.map((v, i) => (i % 3 === 0 ? v + 10 : v));
  const inCode: LinesDesc[] = [
    { kind: 'points', positions: moved([0, 0, 0, 1, 0, 0, 2, 0, 0]), colors: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1] },
    { kind: 'segments', positions: moved(SQUARE), indices: [0, 1, 2, 3] },
    { kind: 'strip', positions: moved([0, 0, 1, 1, 0, 1, 1, 1, 1]) },
    { kind: 'strip', positions: moved(SQUARE), indices: [0, 1, 2, 3, 0] },
  ];
  sets.forEach((set, k) => {
    const a = packLines({ ...set, size: 3 }), b = packLines({ ...inCode[k], size: 3 });
    assert.equal(set.name, `route#${k}`);
    assert.deepEqual([a.pointCount, a.segmentCount], [b.pointCount, b.segmentCount], set.name);
    assert.deepEqual(Array.from(a.points.subarray(0, a.pointCount * 8)), Array.from(b.points.subarray(0, b.pointCount * 8)), set.name);
    assert.deepEqual(Array.from(a.segments.subarray(0, a.segmentCount * 16)), Array.from(b.segments.subarray(0, b.segmentCount * 16)), set.name);
  });
  // After a model with an image, whose section loads after every model's geometry: the line sets' sections move
  // ahead of it, and their TOC entries with them.
  const tile = simpleGlb({ ...grid(1), name: 'tile', image: rgbaPng(4, 4, new Uint8Array(64).fill(200)) });
  const both = await openPack(buildPack([{ file: 'tile.glb', bytes: tile }, { file: 'route.glb', bytes: routeGlb() }], { codecs: nodeCodecs }).bytes);
  assert.deepEqual(await both.lines('route'), sets);
  const report = await inspectPack(r.bytes, 'route.bin');
  assert.match(report, /  lines 'route#1': segments, 4 vertices, 4 indices, bounds \[10\.000, 0\.000, 0\.000\] – \[11\.000, 1\.000, 0\.000\]\n/);
  assert.match(report, /  lines 'route#0': points, 3 vertices, colours, /);
  assert.match(report, /verified: .*, 4 point and line sets$/);
});

test('lines on an instanced node are baked per instance; packs without lines keep no lines entry', () => {
  const g = new GltfBuilder();
  const translations = g.accessor([0, 0, 0, 5, 0, 0], 'VEC3');
  const mesh = g.mesh({ name: 'post', primitives: [{ attributes: { POSITION: g.accessor([0, 0, 0, 0, 2, 0], 'VEC3', { minMax: true }) }, mode: 1 }] });
  g.json.extensionsUsed = ['EXT_mesh_gpu_instancing'];
  g.scene([g.node({ name: 'posts', mesh, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: translations } } } })]);
  const r = buildPack([{ file: 'posts.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  assert.deepEqual(r.toc.models[0].lines?.map((l) => [l.name, l.boundsMin[0]]), [['posts[0]', 0], ['posts[1]', 5]]);
  const plain = buildPack([{ file: 'tri.glb', bytes: glbBytes(4, [0, 0, 0, 1, 0, 0, 0, 1, 0]) }], { codecs: nodeCodecs });
  assert.ok(!('lines' in plain.toc.models[0]));
});

test('a TOC whose lines do not add up is refused', () => {
  const r = buildPack([{ file: 'route.glb', bytes: routeGlb() }], { codecs: nodeCodecs });
  const tocEnd = r.toc.sections[0].offset;
  assert.doesNotThrow(() => validatePackToc(JSON.parse(JSON.stringify(r.toc)), tocEnd));
  const refused = (change: (l: any, toc: any) => void, message: RegExp, which = 1): void => {
    const toc = JSON.parse(JSON.stringify(r.toc));
    change(toc.models[0].lines[which], toc);
    assert.throws(() => validatePackToc(toc, tocEnd), (e: Error) => e instanceof PackError && message.test(e.message), message.source);
  };
  refused((l) => (l.vertexCount = 5), /models\[0\]\.lines\[1\]\.positions: holds 48 bytes; 5 vertices of x, y, z take 60$/);
  refused((l) => (l.indexCount = 3), /models\[0\]\.lines\[1\]\.indices: holds 16 bytes for 3 uint32 indices$/);
  refused((l) => (l.kind = 'curve'), /models\[0\]\.lines\[1\]\.kind/);
  refused((l, toc) => (l.positions = toc.models[0].lines[1].indices), /lines\[1\]\.positions: section \d+ is 'indices', expected 'vertices'$/);
  refused((l) => { l.indices = -1; }, /lines\[1\]\.indexCount: is not 0 for a set without indices$/);
  refused((l) => (l.colors = l.positions), /lines\[0\]\.colors: holds 36 bytes; 3 colours of r, g, b, a take 48$/, 0);
  refused((l) => { l.kind = 'segments'; }, /lines\[2\]: is a segment list of 3 entries, not pairs$/, 2);
  const empty = JSON.parse(JSON.stringify(r.toc));
  empty.models[0].lines = [];
  assert.throws(() => validatePackToc(empty, tocEnd), /models\[0\]\.lines: is empty/);
});
