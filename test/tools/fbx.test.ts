// `zorzajs fbx` (tools/fbx.ts, tools/fbx/) on small files written here. Every expected position is worked out by hand
// from the format's transform rules.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { importFbx, type FbxOptions } from '../../tools/fbx/convert.ts';
import { toGlb, type Converted } from '../../tools/fbx/scene.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { deflateRaw } from '../../src/pack/deflate.ts';
import { buildPack } from '../../src/pack/index.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { readGlb, validate } from '../exchange/gltf-validate.ts';
import { ascii, binaryFbx, D, I, L, P, rec, S, scene, type Rec } from './fbx-fixtures.ts';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

const near = (actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance = 1e-4, what = 'value'): void => {
  assert.equal(actual.length, expected.length, what);
  for (let i = 0; i < expected.length; i++) assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance, `${what}[${i}]: ${actual[i]} is not ${expected[i]}`);
};

/** World bounds of everything the engine's packer reads from the converted .glb. */
function packed(converted: Converted) {
  const { glb, losses } = toGlb(converted);
  validate(readGlb(glb));
  const pack = buildPack([{ file: 'a.glb', bytes: glb, authored: true }]);
  return { pack, losses, min: pack.toc.models[0].boundsMin, max: pack.toc.models[0].boundsMax };
}

/** The corners of the first mesh, decoded from the engine's layout, in index order, with their uv0. */
function corners(converted: Converted): { position: number[]; uv: number[] }[] {
  const m = converted.input.meshes![0];
  const v = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const size = m.indexFormat === 'uint32' ? 4 : 2;
  const indices = new DataView(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength);
  return Array.from({ length: m.indices.byteLength / size }, (_, i) => {
    const k = size === 4 ? indices.getUint32(i * 4, true) : indices.getUint16(i * 2, true);
    return {
      position: [0, 1, 2].map((c) => m.aabbMin[c] + v.getUint16(k * 24 + c * 2, true) / 65535 * (m.aabbMax[c] - m.aabbMin[c])),
      uv: [0, 1].map((c) => m.uvMin[c] + v.getUint16(k * 24 + 16 + c * 2, true) / 65535 * (m.uvMax[c] - m.uvMin[c])),
    };
  });
}

const elements = (losses: readonly { element: string }[]): string => losses.map((l) => l.element).join('\n');
const refused = (bytes: Uint8Array, message: RegExp, options?: FbxOptions): void => assert.throws(() => importFbx(bytes, options), message);

// By hand, in file space: a point p of the triangle is moved by the geometric transform to p + (0,0,5); the child
// turns it 90° about Z around (10,0,0): (x, y) → (10 − y, x − 10); the parent doubles it and adds (0,0,100).
// (0,0,0) → (20,−20,110); (2,0,0) → (20,−16,110); (0,1,0) → (18,−20,110). Centimetres, Z up → (x, z, −y) / 100.
const WORLD = [[0.2, 1.1, 0.2], [0.2, 1.1, 0.16], [0.18, 1.1, 0.2]];

for (const version of [7400, 7500]) {
  test(`binary FBX ${version}: pivots, geometric transform, units, axes, UVs and a Phong material`, () => {
    const converted = importFbx(binaryFbx(version, scene()));
    assert.equal(converted.version, version);
    const { pack, min, max } = packed(converted);
    near(min, [0.18, 1.1, 0.16]);
    near(max, [0.2, 1.1, 0.2]);
    const names = converted.input.nodes.map((n) => [n.name, n.parent ?? null]);
    assert.deepEqual(names, [['fbx-root', null], ['parent', 0], ['child', 1]]);
    // The geometric transform is in the vertices; UVs are flipped to a top-left origin; winding is kept.
    const c = corners(converted);
    near(c.flatMap((v) => v.position), [0, 0, 5, 2, 0, 5, 0, 1, 5]);
    near(c.flatMap((v) => v.uv), [0, 1, 1, 1, 0, 0.75]);
    const paint = pack.toc.materials.find((m) => m.name === 'paint')!;
    near(paint.baseColorFactor, [0.25, 0.125, 0.5, 0.75]);
    near([paint.roughnessFactor, paint.metallicFactor], [0.5, 0]);
  });
}

test('the world positions of the FBX scene follow the hand calculation', () => {
  const { input } = importFbx(binaryFbx(7400, scene()));
  const local = [[0, 0, 5], [2, 0, 5], [0, 1, 5]];
  const world = local.map((p) => {
    for (let n = input.nodes[2]; n; n = input.nodes[n.parent as number]) {
      const [x, y, z, w] = (n.rotation ?? [0, 0, 0, 1]) as number[];
      const s = (n.scale ?? [1, 1, 1]) as number[];
      const v = p.map((q, k) => q * s[k]);
      const t = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])];
      p = [v[0] + w * t[0] + y * t[2] - z * t[1], v[1] + w * t[1] + z * t[0] - x * t[2], v[2] + w * t[2] + x * t[1] - y * t[0]]
        .map((q, k) => q + ((n.position as number[] | undefined)?.[k] ?? 0));
    }
    return p;
  });
  near(world.flat(), WORLD.flat(), 1e-6);
});

test('ASCII FBX: a quad in centimetres, with its skin reported; an empty take is not animation', () => {
  const converted = importFbx(encode(ascii));
  const { min, max, losses } = packed(converted);
  near(min, [0.03, 0, 0], 1e-6);
  near(max, [0.04, 0.01, 0], 1e-6);
  assert.equal(corners(converted).length, 6);
  for (const element of ['deformers', "model 'q'.skin"]) assert.ok(losses.some((l) => l.element === element), element);
  assert.deepEqual(converted.missing, { skins: 1, bones: 0, animations: 0, blendShapes: 0, cameras: 0, lights: 0 });
  assert.ok(!losses.some((l) => l.element === 'animation'));
});

const model = (id: number, name: string, kind: string, props: Rec[] = [], more: Rec[] = []): Rec =>
  rec('Model', [L(id), S(`${name}\0\x01Model`), S(kind)], [rec('Properties70', [], props), ...more]);
const connect = (from: number, to: number): Rec => rec('C', [S('OO'), L(from), L(to)]);

test('bones, curves, blend shapes, cameras and lights are counted', () => {
  const { missing, losses } = importFbx(binaryFbx(7400, [rec('Objects', [], [
    model(1, 'bone', 'LimbNode'), model(2, 'eye', 'Camera'), model(3, 'sun', 'Light'),
    rec('Deformer', [L(4), S('b\0\x01Deformer'), S('BlendShape')]),
    rec('AnimationStack', [L(5), S('take\0\x01AnimStack'), S('')]),
    rec('AnimationCurve', [L(6), S('\0\x01AnimCurve'), S('')]),
  ])]));
  assert.deepEqual(missing, { skins: 0, bones: 1, animations: 1, blendShapes: 1, cameras: 1, lights: 1 });
  for (const element of ['animation', 'camera', 'light', 'deformers']) assert.ok(elements(losses).includes(element), element);
});

test('every authored property and record that is not read is listed, and defaults are not', () => {
  const template = (type: string, ...props: Rec[]): Rec => rec('ObjectType', [S(type)], [
    rec('PropertyTemplate', [S(type)], [rec('Properties70', [], props)]),
  ]);
  const records = scene();
  const objects = records[1].children;
  objects[2].children[0].children.push(P('PreviewDivisionLevels', 2), P('Size', 100), P('Zeroed', 0, 0, 0));
  objects[2].children.push(rec('Culling', [S('CullingOnCCW')]), rec('Smoothness', [I(2)]));
  objects[3].children[1].children.push(P('BumpFactor', 0.5));
  const texture = rec('Texture', [L(5), S('wood\0\x01Texture'), S('')], [
    rec('Properties70', [], [rec('P', [S('UVSet'), S(''), S(''), S(''), S('second')]), P('CurrentTextureBlendMode', 1)]),
    rec('Cropping', [I(0), I(1), I(0), I(0)]), rec('ModelUVScaling', [D(2), D(1)]), rec('Texture_Alpha_Source', [S('None')]),
  ]);
  objects.push(texture);
  records.push(rec('Definitions', [], [template('Model', P('Size', 100)), template('Texture', P('CurrentTextureBlendMode', 1))]));
  const list = elements(importFbx(binaryFbx(7400, records)).losses);
  for (const element of [
    'Model property PreviewDivisionLevels', 'Model record Culling', 'Model record Smoothness', 'Material property BumpFactor',
    'Texture property UVSet', 'Texture record Cropping', 'Texture record ModelUVScaling',
  ]) assert.ok(list.includes(element), `${element} in\n${list}`);
  // A template's value, a zero without a template and a property that is read are not losses.
  for (const element of ['Size', 'Zeroed', 'CurrentTextureBlendMode', 'Texture_Alpha_Source', 'DiffuseColor', 'Lcl Translation']) {
    assert.ok(!list.includes(element), `${element} in\n${list}`);
  }
});

test('unknown object kinds and geometry records are listed', () => {
  const records = scene();
  records[1].children[0].children.push(rec('LayerElementHole', [I(0)]));
  records[1].children.push(rec('SelectionNode', [L(9), S('x\0\x01SelectionNode'), S('')]));
  const list = elements(importFbx(binaryFbx(7400, records)).losses);
  assert.ok(list.includes("geometry 'tri'.LayerElementHole") && list.includes('SelectionNode'), list);
});

test('two Rrs models in a row take each parent\'s own scaling out, not its adjusted one', () => {
  const scaled = (id: number, scale: number, inherit: number): Rec =>
    model(id, `m${id}`, 'Null', [P('Lcl Translation', 5, 0, 0), P('Lcl Scaling', scale, scale, scale), P('InheritType', inherit)]);
  const { input } = importFbx(binaryFbx(7400, [
    rec('Objects', [], [scaled(1, 2, 1), scaled(2, 3, 2), scaled(3, 1, 2), scaled(4, 1, 2)]),
    rec('Connections', [], [connect(2, 1), connect(3, 2), connect(4, 3)]),
  ]));
  // World scales 2, 3, 1, 1: each child leaves out its parent's `Lcl Scaling`. The file is in centimetres.
  const local = input.nodes.filter((n) => n.name?.startsWith('m')).map((n) => (n.scale as number[])[0]);
  near(local, [2, 3 / 2, 1 / 3, 1], 1e-9);
});

test('a refused version names the exporter setting to change', () => {
  refused(binaryFbx(6100, scene()), /version 6100 is not supported.*FBX version.*FBX 2014\/2015 or newer/);
  refused(encode('; FBX 6.1.0\nFBXHeaderExtension: {\n FBXVersion: 6100\n}\n'), /version 6100.*File Format, Version/);
  refused(encode('; FBX 7.4.0\na: 1\n'), /does not state its FBX version/);
});

test('malformed FBX is refused with a message', () => {
  const good = binaryFbx(7400, scene());
  refused(encode('not a model'), /not an FBX file/);
  refused(good.subarray(0, good.length >> 1), /truncated|outside its parent/);
  refused(encode(ascii.slice(0, ascii.length - 90)), /truncated|closing|expected/);
  refused(encode(ascii.replace('*12', '*99999999999')), /says 99999999999 values/);
  refused(encode(`; FBX 7.4.0\n${'a: {'.repeat(100)}`), /deeper than 64/);
  refused(encode('; FBX 7.4.0\na: 1,,,,,,2\n'), /two commas/);
  refused(encode('; FBX 7.4.0\na: *1 *2 *3\n'), /two array lengths/);
  // An array that claims 2^32 − 1 doubles, and one that inflates past what it claims.
  const huge = binaryFbx(7400, [rec('Objects', [], [rec('Vertices', [{ type: 'd', value: [1, 2, 3] }])])]);
  const at = Buffer.from(huge).indexOf('Vertices') + 'Vertices'.length + 1;
  const view = new DataView(huge.buffer);
  view.setUint32(at, 0xffffffff, true);
  refused(huge, /more than limits\.bytes/);
  view.setUint32(at, 1, true);
  refused(huge, /more than its 8 bytes/);
  const cycle = scene();
  cycle[2].children[0] = connect(2, 3);
  refused(binaryFbx(7400, cycle), /parent cycle/);
  refused(binaryFbx(7400, [rec('Objects')]), /no objects/);
  refused(good, /limits\.vertices/, { limits: { vertices: 2 } });
  // A text file may not hold more values than an eighth of the byte limit.
  const dense = encode(`; FBX 7.4.0\na: ${'0,'.repeat(2000)}0\n`);
  refused(dense, /more than \d+ values/, { limits: { bytes: dense.length } });
});

test('a chain of models deeper than 256 is refused, whichever end comes first', () => {
  const chain = (parentFirst: boolean): Uint8Array => {
    const ids = Array.from({ length: 300 }, (_, i) => i + 1);
    if (!parentFirst) ids.reverse();
    return binaryFbx(7400, [
      rec('Objects', [], ids.map((id) => model(id, `m${id}`, 'Null'))),
      rec('Connections', [], ids.filter((id) => id > 1).map((id) => connect(id, id - 1))),
    ]);
  };
  refused(chain(true), /deeper than 256/);
  refused(chain(false), /deeper than 256/);
});

test('models that repeat one geometry are bounded by work, also when the mesh comes out empty', () => {
  const corners = 3000;
  // Every face has two corners, so no vertex or triangle is ever counted; each model asks for its own copy.
  const geometry = rec('Geometry', [L(1), S('lines\0\x01Geometry'), S('Mesh')], [
    rec('Vertices', [{ type: 'd', value: [0, 0, 0, 1, 0, 0] }]),
    rec('PolygonVertexIndex', [{ type: 'i', value: Array.from({ length: corners }, (_, i) => (i % 2 ? -2 : 0)) }]),
  ]);
  const ids = Array.from({ length: 40 }, (_, i) => i + 10);
  const file = binaryFbx(7400, [
    rec('Objects', [], [geometry, ...ids.map((id) => model(id, `m${id}`, 'Mesh', [P('GeometricTranslation', id, 0, 0)]))]),
    rec('Connections', [], ids.map((id) => connect(1, id))),
  ]);
  refused(file, /repeat too much geometry/, { limits: { vertices: 2000, triangles: 2000 } });
  assert.equal(importFbx(file).input.meshes!.length, 0);
});

test('an object kind named like a property of JavaScript objects is an unknown kind', () => {
  const records = scene();
  records[1].children.push(rec('constructor', [L(20), S('x\0\x01constructor'), S('')], [rec('Properties70', [], [P('a', 1)])]));
  records[1].children.push(rec('__proto__', [L(21), S('y\0\x01y'), S('')]));
  assert.ok(elements(importFbx(binaryFbx(7400, records)).losses).includes('constructor'));
});

test('a polygon that cuts cleanly is not reported', () => {
  assert.ok(!elements(importFbx(binaryFbx(7400, scene())).losses).includes('.faces'));
});

test('a mesh whose UVs span many tiles is reported with the precision that is left', () => {
  const records = scene();
  records[1].children[0].children[2].children[2] = rec('UV', [{ type: 'd', value: [0, 0, 100, 0, 0, 0.25] }]);
  const loss = importFbx(binaryFbx(7400, records)).losses.find((l) => l.element === "geometry 'tri'.uvs")!;
  assert.match(loss.detail, /span 100 tiles.*1\/655 of a tile/);
});

test('a long name is cut before it reaches the result', () => {
  const name = 'n'.repeat(100_000);
  const { input } = importFbx(binaryFbx(7400, [rec('Objects', [], [model(1, name, 'Null')])]));
  assert.equal(input.nodes.at(-1)!.name!.length, 128);
});

// ---------------------------------------------------------------------------
// Textures

const PNG = encodeRgbaPng(2, 2, new Uint8Array(16).fill(255), deflateRaw);

/** The test scene with its material's colour taken from the texture file `path`. */
function textured(path: string, textures = 1): Uint8Array {
  const records = scene();
  const ids = Array.from({ length: textures }, (_, i) => 100 + i);
  records[1].children.push(...ids.map((id) => rec('Texture', [L(id), S(`t${id}\0\x01Texture`), S('')], [rec('RelativeFilename', [S(path)])])));
  records[2].children.push(...ids.map((id) => rec('C', [S('OP'), L(id), L(4), S('DiffuseColor')])));
  return binaryFbx(7400, records);
}

test('many texture objects that name one image give one image', () => {
  let calls = 0;
  const image = new Uint8Array(PNG);
  const converted = importFbx(textured('a.png', 50), { resolve: () => { calls++; return image; } });
  assert.equal(calls, 1);
  assert.equal(converted.input.textures!.length, 1);
});

// ---------------------------------------------------------------------------
// The command

const folder = mkdtempSync(join(tmpdir(), 'zorza-fbx-'));
after(() => rmSync(folder, { recursive: true, force: true }));

const CLI = resolve(import.meta.dirname, '../../tools/cli.ts');
const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, 'fbx', ...args], { encoding: 'utf8' });
const file = (name: string, bytes: Uint8Array | string): string => {
  const path = join(folder, name);
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
  return path;
};

test('the command writes a .glb beside the input, never over a file without --force', () => {
  const input = file('a/tri.fbx', binaryFbx(7400, scene()));
  const output = join(folder, 'a/tri.glb');
  const first = cli(input);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^converted .*tri\.glb/);
  assert.match(first.stdout, /3 nodes, 1 meshes, 1 triangles, 1 materials, 0 textures/);
  validate(readGlb(readFileSync(output)));
  writeFileSync(output, 'mine');
  const again = cli(input);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /exists; --force/);
  assert.equal(readFileSync(output, 'utf8'), 'mine');
  assert.equal(cli(input, '--force').status, 0);
  validate(readGlb(readFileSync(output)));
  // Never over the input, whatever it is told.
  const own = cli(input, '--out', input, '--force');
  assert.equal(own.status, 1);
  assert.match(own.stderr, /output is the input/);
  // A link at the output's name is a file that exists.
  symlinkSync(join(folder, 'a/nowhere'), join(folder, 'a/link.glb'));
  assert.equal(cli(input, '--out', join(folder, 'a/link.glb')).status, 1);
  assert.ok(!existsSync(join(folder, 'a/nowhere')));
});

test('the converted .glb packs with `zorzajs pack` and the pack opens', async () => {
  const input = file('p/tri.fbx', binaryFbx(7400, scene()));
  assert.equal(cli(input).status, 0);
  execFileSync(process.execPath, [CLI, 'pack', join(folder, 'p/tri.glb'), '--out', join(folder, 'p/tri.bin')], { stdio: 'pipe' });
  const pack = await openPack(new Uint8Array(readFileSync(join(folder, 'p/tri.bin'))));
  assert.equal(pack.toc.models.length, 1);
});

test('what a static model cannot hold is the first line, and --strict writes nothing', () => {
  const input = file('b/quad.fbx', ascii);
  const result = cli(input);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.split('\n')[0], /^STATIC MODEL ONLY: the file has skins \(1\), and none of them is converted\.$/);
  rmSync(join(folder, 'b/quad.glb'));
  const strict = cli(input, '--strict');
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /skins \(1\)/);
  assert.ok(!existsSync(join(folder, 'b/quad.glb')));
});

test('--json prints the report', () => {
  const input = file('c/quad.fbx', ascii);
  const result = cli(input, '--json', '--out', join(folder, 'c/out.glb'));
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as { schema: string; missing: { skins: number }; counts: { triangles: number }; losses: { element: string }[] };
  assert.equal(report.schema, 'zorza-fbx-report');
  assert.equal(report.missing.skins, 1);
  assert.equal(report.counts.triangles, 2);
  assert.ok(report.losses.some((l) => l.element === 'deformers'));
});

test('exit codes: 1 for a file it cannot convert, 2 for wrong usage', () => {
  assert.equal(cli(file('d/old.fbx', binaryFbx(6100, scene()))).status, 1);
  assert.equal(cli(join(folder, 'd/none.fbx')).status, 1);
  assert.equal(cli(folder).status, 1);
  const small = cli(file('d/big.fbx', binaryFbx(7400, scene())), '--max-bytes', '100');
  assert.equal(small.status, 1);
  assert.match(small.stderr, /more than the limit of 100/);
  for (const args of [[], ['--nope'], ['a.fbx', 'b.fbx'], ['a.fbx', '--out'], ['a.fbx', '--max-bytes', '0'], ['a.fbx', '--textures', '--json']]) {
    assert.equal(cli(...args).status, 2, args.join(' '));
  }
  assert.equal(cli('--help').status, 0);
});

test('textures are read from the folder of the file and below, or from --textures, and nowhere else', () => {
  file('e/secret.png', PNG);
  file('e/elsewhere/wood.png', PNG);
  file('e/model/sub/inner.png', PNG);
  const count = (path: string, ...args: string[]): { textures: number; losses: string } => {
    const input = file('e/model/t.fbx', textured(path));
    const result = cli(input, '--force', '--json', ...args);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout) as { counts: { textures: number }; losses: { element: string; detail: string }[] };
    return { textures: report.counts.textures, losses: report.losses.map((l) => `${l.element}: ${l.detail}`).join('\n') };
  };
  assert.equal(count('sub/inner.png').textures, 1);
  // A path of the exporter's machine: the bare name is looked for in the folder.
  assert.equal(count('C:\\art\\sub\\inner.png').textures, 0);
  file('e/model/near.png', PNG);
  assert.equal(count('C:\\art\\near.png').textures, 1);
  for (const path of ['../secret.png', join(folder, 'e/secret.png'), 'sub/../../secret.png']) {
    const { textures, losses } = count(path);
    assert.equal(textures, 0, path);
    assert.match(losses, /image file is not available/);
  }
  symlinkSync(join(folder, 'e/secret.png'), join(folder, 'e/model/link.png'));
  const linked = count('link.png');
  assert.equal(linked.textures, 0);
  assert.match(linked.losses, /outside the texture folder/);
  assert.equal(count('..\\textures\\wood.png', '--textures', join(folder, 'e/elsewhere')).textures, 1);
  // --textures takes the place of the file's folder.
  assert.equal(count('near.png', '--textures', join(folder, 'e/elsewhere')).textures, 0);
});

test('names from the file cannot write control characters to the terminal', () => {
  const input = file('f/esc.fbx', binaryFbx(7400, [rec('Objects', [], [model(1, 'a\x1b]0;x\x07b', 'Camera', [P('Odd\x1b[2J', 1)])])]));
  const result = cli(input);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /[\x1b\x07]/);
});

test('Show hides a node, and rotation order and pre-rotation count only under RotationActive', () => {
  const template = rec('Definitions', [], [rec('ObjectType', [S('Model')], [
    rec('PropertyTemplate', [S('FbxNode')], [rec('Properties70', [], [P('Show', 1), P('Visibility', 1), P('RotationActive', 0)])]),
  ])]);
  const node = (...props: Rec[]) => importFbx(binaryFbx(7400, [rec('Objects', [], [model(1, 'n', 'Null', props)]), template])).input.nodes.at(-1)!;
  assert.equal(node(P('Show', 0)).visible, false);
  assert.equal(node(P('Visibility', 0)).visible, false);
  assert.equal(node().visible, undefined);
  // 90 degrees about X, and Lcl Rotation (90, 90, 0): XYZ is the order without the flag, whatever RotationOrder says.
  const turned = [P('PreRotation', 90, 0, 0), P('PostRotation', 0, 0, 90)];
  const h = Math.SQRT1_2;
  near(node(...turned).rotation as number[], [0, 0, 0, 1]);
  near(node(P('RotationActive', 0), ...turned).rotation as number[], [0, 0, 0, 1]);
  near(node(P('RotationActive', 1), P('PreRotation', 90, 0, 0)).rotation as number[], [h, 0, 0, h]);
  const order = [P('RotationOrder', 5), P('Lcl Rotation', 90, 0, 90)];
  near(node(...order).rotation as number[], node(P('Lcl Rotation', 90, 0, 90)).rotation as number[]);
  // ZYX turns about Z first: not the XYZ rotation.
  const active = node(P('RotationActive', 1), ...order).rotation as number[];
  assert.ok(Math.abs(active[1] - (node(...order).rotation as number[])[1]) > 0.5, String(active));
});
