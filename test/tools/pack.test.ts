// The pack command as it is run: the real entry point in a child process, on
// a GLB generated here. What the packer does with a file is tested in
// test/pack/; this checks that the command's switches reach it and that its
// exit codes and messages are what a build script relies on.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildPack } from '../../src/pack/build.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { authoredFixture } from '../pack/authored-fixture.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, grid, simpleGlb, tetra } from '../pack/fixtures.ts';
import { rgbaPng } from '../pack/png-encode.ts';
import { encodeTestKtx2 } from '../pack/ktx2-encode.ts';
import { encodeBc7 } from '../../src/pack/bc.ts';
import { mipChain } from '../../src/pack/mips.ts';

const PACK_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'pack.ts');

/** A body and a flap that a clip turns: a model with rigid node animation. */
function hatch(): Uint8Array {
  const g = new GltfBuilder();
  const m = tetra([0, 1, 2, 3]);
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(m.positions, 'VEC3'), NORMAL: g.accessor(m.normals, 'VEC3') }, indices: g.accessor(m.indices, 'SCALAR', { componentType: 5123 }) }] });
  const flap = g.node({ name: 'flap', mesh, translation: [4, 0, 0] });
  const body = g.node({ name: 'body', mesh });
  const times = g.accessor([0, 1], 'SCALAR', { minMax: true });
  const turn = g.accessor([0, 0, 0, 1, 0, 0, Math.SQRT1_2, Math.SQRT1_2], 'VEC4');
  g.animation({ name: 'open', samplers: [{ input: times, output: turn }], channels: [{ sampler: 0, target: { node: flap, path: 'rotation' } }] });
  g.scene([body, flap]);
  return g.glb();
}

/** A tetrahedron whose vertices carry an application attribute _bend. */
function bent(): Uint8Array {
  const g = new GltfBuilder();
  const m = tetra([0, 1, 2, 3]);
  const count = m.positions.length / 3;
  const attributes = { POSITION: g.accessor(m.positions, 'VEC3'), NORMAL: g.accessor(m.normals, 'VEC3'), _bend: g.accessor(Array.from({ length: count }, (_, i) => i / count), 'SCALAR') };
  g.scene([g.node({ name: 'reed', mesh: g.mesh({ primitives: [{ attributes, indices: g.accessor(m.indices, 'SCALAR', { componentType: 5123 }) }] }) })]);
  return g.glb();
}

/** A quad with an 8 × 8 PNG base colour texture. */
function tile(): Uint8Array {
  const pixels = new Uint8Array(8 * 8 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 29) & 255));
  return simpleGlb({ ...grid(1), name: 'tile', image: rgbaPng(8, 8, pixels) });
}

describe('tools/pack.ts', () => {
  let dir = '';
  const glb = hatch();
  const textured = tile();
  const reed = bent();
  // Node's compile cache, in this test's own folder, for the CLI processes: each one loads the same packer, and the
  // second on reads it compiled. The tests check exit codes, output and bytes, nothing a cache could change.
  const run = (...args: string[]) => spawnSync(process.execPath, [PACK_SCRIPT, ...args], {
    encoding: 'utf8', cwd: dir, env: { ...process.env, NODE_COMPILE_CACHE: join(dir, 'compile-cache') },
  });
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zorza-pack-'));
    await writeFile(join(dir, 'hatch.glb'), glb);
    await writeFile(join(dir, 'tile.glb'), textured);
    await writeFile(join(dir, 'reed.glb'), reed);
    await writeFile(join(dir, 'door.glb'), authoredFixture().glb());
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('packs a model, reports it with --stats, and --inspect verifies the file', async () => {
    const r = run('hatch.glb', '--out', 'out/hatch.bin', '--stats');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.match(r.stdout, /hatch  \(hatch\.glb\)  materials 1  joints 2  clips 1/);
    assert.match(r.stdout, /node animation: the skeleton is made from the animated nodes: 1 animated nodes/);
    assert.match(r.stdout, /wrote out\/hatch\.bin: \d+ bytes \([\d.]+ (B|KiB)\), 1 model\(s\)/);
    // The command writes what the packer builds for the file's base name: nothing of its own, no path.
    const expected = buildPack([{ file: 'hatch.glb', bytes: glb }], { codecs: nodeCodecs });
    assert.equal(Buffer.compare(await readFile(join(dir, 'out/hatch.bin')), Buffer.from(expected.bytes)), 0);

    const inspect = run('--inspect', 'out/hatch.bin');
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.match(inspect.stdout, /mesh 0 'hatch': skinned, /);
    assert.match(inspect.stdout, /verified: \d+ sections \(lengths, CRC-32, decoded sizes\), 1 index buffers, 1 skeletons, 1 clips/);
  });

  test('--no-node-animation packs the same model at rest, as static geometry, and says so', async () => {
    const r = run('hatch.glb', '--out', 'still.bin', '--no-node-animation', '--stats');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^warning: hatch\.glb: node animation is switched off: 1 animated nodes \('flap'\) are packed at rest, as static geometry$/m);
    assert.match(r.stdout, /hatch  \(hatch\.glb\)  materials 1  joints 0  clips 0/);
    assert.match(r.stdout, /mesh 'hatch'  static /);
    const expected = buildPack([{ file: 'hatch.glb', bytes: glb }], { nodeAnimation: false, codecs: nodeCodecs });
    assert.equal(Buffer.compare(await readFile(join(dir, 'still.bin')), Buffer.from(expected.bytes)), 0);
    assert.notEqual(Buffer.compare(Buffer.from(expected.bytes), Buffer.from(buildPack([{ file: 'hatch.glb', bytes: glb }], { codecs: nodeCodecs }).bytes)), 0);
  });

  test('a file that cannot be packed exits 1 with the file named; a wrong command line exits 2 with the usage', async () => {
    await writeFile(join(dir, 'broken.glb'), glb.subarray(0, glb.length - 16));
    const broken = run('broken.glb', '--out', 'broken.bin');
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /^error: broken\.glb: GLB header says \d+ bytes but the file has \d+ \(truncated\)$/m);
    await assert.rejects(readFile(join(dir, 'broken.bin')), /ENOENT/);

    const unknown = run('hatch.glb', '--out', 'x.bin', '--no-such-switch');
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /pack: unknown option --no-such-switch\nusage:\n/);
    assert.match(unknown.stderr, /--no-node-animation/);
    assert.equal(run('hatch.glb').status, 2, 'no --out');
  });

  test('--node selects nodes of the input before it, by name or #index, in order; a wrong selection is refused', async () => {
    const r = run('hatch.glb', '--node', 'body', '--node', '#0', '--out', 'selected.bin', '--stats');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /selected nodes: 0 'body', 1 'flap'/);
    const expected = buildPack([{ file: 'hatch.glb', bytes: glb, nodes: ['body', 0] }], { codecs: nodeCodecs });
    assert.equal(Buffer.compare(await readFile(join(dir, 'selected.bin')), Buffer.from(expected.bytes)), 0);
    assert.deepEqual(expected.toc.models[0].nodes?.map((n) => n.name), ['body', 'flap']);

    const early = run('--node', 'body', 'hatch.glb', '--out', 'x.bin');
    assert.equal(early.status, 2);
    assert.match(early.stderr, /pack: --node body comes before any input; put it after the \.glb it selects in\nusage:\n/);
    assert.equal(run('hatch.glb', '--node').status, 2, '--node without a value');
    const missing = run('hatch.glb', '--node', 'lid', '--out', 'x.bin');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^error: hatch\.glb: node selection: no node is named 'lid'$/m);
  });

  test('scene selection, authored data and keys belong to one input at a time', async () => {
    for (const [index, tag, type] of [[0, 'stock', 'orthographic'], [1, 'entrance', 'perspective']] as const) {
      const path = `door${index}.bin`;
      const p = run('door.glb', '--scene', String(index), '--authored', '--extra', 'tag', 'reed.glb', '--out', path);
      assert.equal(p.status, 0, p.stderr);
      const { toc } = await openPack(await readFile(join(dir, path)));
      const source = toc.models.find((m) => m.name === 'door')!.authored!;
      assert.equal(source.source, index);
      assert.deepEqual(source.extras, { tag });
      assert.equal(source.cameras[0].type, type);
      assert.equal(toc.models.find((m) => m.name === 'reed')!.authored, undefined);
    }
    for (const args of [['--authored'], ['door.glb', '--scene', '-1'], ['door.glb', '--scene', '0', '--scene', '1'], ['door.glb', '--extra']]) {
      assert.equal(run(...args, '--out', 'invalid.bin').status, 2);
    }
  });

  test('--attribute keeps a vertex attribute of the input before it; a misplaced or unknown one is refused', async () => {
    const r = run('reed.glb', '--attribute', 'bend', '--out', 'reed.bin');
    assert.equal(r.status, 0, r.stderr);
    const expected = buildPack([{ file: 'reed.glb', bytes: reed, attributes: ['bend'] }], { codecs: nodeCodecs });
    assert.equal(Buffer.compare(await readFile(join(dir, 'reed.bin')), Buffer.from(expected.bytes)), 0);
    assert.deepEqual(expected.toc.meshes[0].attributes?.map((a) => a.name), ['bend']);
    // The glTF name works too.
    assert.equal(run('reed.glb', '--attribute', '_bend', '--out', 'reed2.bin').status, 0);
    assert.equal(Buffer.compare(await readFile(join(dir, 'reed2.bin')), Buffer.from(expected.bytes)), 0);
    // Without it the attribute is ignored, and the warning says how to keep it.
    const plain = run('reed.glb', '--out', 'plain.bin');
    assert.match(plain.stderr, /attribute _bend is ignored \(keep it with --attribute bend\)/);
    const early = run('--attribute', 'bend', 'reed.glb', '--out', 'x.bin');
    assert.equal(early.status, 2);
    assert.match(early.stderr, /pack: --attribute bend comes before any input; put it after the \.glb whose attribute it keeps\nusage:\n/);
    assert.equal(run('reed.glb', '--attribute').status, 2, '--attribute without a value');
    const missing = run('reed.glb', '--attribute', 'twist', '--out', 'x.bin');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^error: reed\.glb: attribute 'twist' is selected, but no primitive has a _twist attribute$/m);
  });

  test('--impostor bakes the input before it; a malformed or misplaced one is refused', async () => {
    const r = run('hatch.glb', '--impostor', '4x16:hemisphere', '--out', 'impostor.bin');
    assert.equal(r.status, 0, r.stderr);
    const expected = buildPack([{ file: 'hatch.glb', bytes: glb, impostor: { grid: 4, tile: 16, kind: 'hemisphere' } }], { codecs: nodeCodecs });
    assert.equal(Buffer.compare(await readFile(join(dir, 'impostor.bin')), Buffer.from(expected.bytes)), 0);
    assert.equal(expected.toc.models[0].impostor?.kind, 'hemisphere');
    const bad = run('hatch.glb', '--impostor', '4', '--out', 'x.bin');
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--impostor needs <grid>x<tile>\[:hemisphere\], such as 8x64, got 4/);
    const early = run('--impostor', '4x16', 'hatch.glb', '--out', 'x.bin');
    assert.equal(early.status, 2);
    assert.match(early.stderr, /--impostor 4x16 comes before any input; put it after the \.glb it bakes/);
  });

  test('--compress bc stores block-compressed variants beside the images; --no-image-fallback leaves out what they replace', async () => {
    const r = run('tile.glb', '--out', 'tile.bin', '--compress', 'bc', '--stats');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /texture variants \(block-compressed, with their mip levels\):\n  'tile\/image0'  bc7-rgba-unorm-srgb 112 B\n/);
    const input = [{ file: 'tile.glb', bytes: textured }];
    const expected = buildPack(input, { compress: ['bc'], codecs: nodeCodecs });
    assert.equal(Buffer.compare(await readFile(join(dir, 'tile.bin')), Buffer.from(expected.bytes)), 0);
    assert.equal(expected.toc.textures[0].variants?.length, 1);

    const lean = run('tile.glb', '--out', 'lean.bin', '--compress', 'bc', '--no-image-fallback');
    assert.equal(lean.status, 0, lean.stderr);
    const leanExpected = buildPack(input, { compress: ['bc'], imageFallback: false, codecs: nodeCodecs });
    assert.equal(Buffer.compare(await readFile(join(dir, 'lean.bin')), Buffer.from(leanExpected.bytes)), 0);
    assert.equal(leanExpected.toc.textures[0].section, -1);
    const inspect = run('--inspect', 'lean.bin');
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.match(inspect.stdout, /texture 0 'image0': image\/png 8×8, srgb, used as baseColor, no image\n  variant bc7-rgba-unorm-srgb 8×8, 4 levels, 112 B/);

    for (const [args, message] of [
      [['--no-image-fallback'], /pack: --no-image-fallback needs --compress or --texture-variant: without variants every texture keeps its image\nusage:\n/],
      [['--compress', 'pvrtc'], /pack: --compress must be bc, astc or etc2, got pvrtc\nusage:\n/],
      [['--compress'], /usage:\n/],
      [['--compress', 'astc', '--astc-block', '7x7'], /pack: --astc-block must be an ASTC footprint \(4x4, 5x4, .* or 12x12\), got 7x7\nusage:\n/],
      [['--compress', 'astc', '--astc-block'], /pack: --astc-block must be an ASTC footprint .*, got undefined\nusage:\n/],
    ] as const) {
      const bad = run('tile.glb', '--out', 'x.bin', ...args);
      assert.equal(bad.status, 2, args.join(' '));
      assert.match(bad.stderr, message);
    }
    await assert.rejects(readFile(join(dir, 'x.bin')), /ENOENT/);
  });

  test('--compress astc and etc2 store ASTC in the footprint --astc-block gives and ETC2, each by its own --compress', async () => {
    const r = run('tile.glb', '--out', 'phones.bin', '--compress', 'astc', '--compress', 'etc2', '--astc-block', '8x8', '--stats');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /'tile\/image0'  astc-8x8-unorm-srgb 64 B, etc2-rgb8unorm-srgb 56 B\n/);
    const expected = buildPack([{ file: 'tile.glb', bytes: textured }], { compress: ['astc', 'etc2'], astcBlock: [8, 8], codecs: nodeCodecs });
    assert.equal(Buffer.compare(await readFile(join(dir, 'phones.bin')), Buffer.from(expected.bytes)), 0);
    assert.deepEqual(expected.toc.textures[0].variants?.map((v) => v.format), ['astc-8x8-unorm-srgb', 'etc2-rgb8unorm-srgb']);
  });

  test('--texture-variant gives an image of the input before it a pre-encoded variant, by name or #index', async () => {
    const levels = mipChain(new Uint8Array(8 * 8 * 4).fill(90), 8, 8, true).map((l) => encodeBc7(l.rgba, l.width, l.height));
    const ktx2 = encodeTestKtx2({ vkFormat: 146, width: 8, height: 8, levels });
    await writeFile(join(dir, 'tile.ktx2'), ktx2);
    const r = run('tile.glb', '--texture-variant', '#0=tile.ktx2', '--no-image-fallback', '--out', 'given.bin', '--stats');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /'tile\/image0'  bc7-rgba-unorm-srgb 112 B \(given\)  \(image left out\)\n/);
    const expected = buildPack([{ file: 'tile.glb', bytes: textured, textureVariants: [{ image: 0, file: 'tile.ktx2', bytes: ktx2 }] }], { imageFallback: false, codecs: nodeCodecs });
    assert.equal(Buffer.compare(await readFile(join(dir, 'given.bin')), Buffer.from(expected.bytes)), 0);
    assert.equal(run('tile.glb', '--texture-variant', 'image0=tile.ktx2', '--out', 'named.bin').status, 0);

    const missing = run('tile.glb', '--texture-variant', 'leaf=tile.ktx2', '--out', 'x.bin');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^error: tile\.glb: texture variant tile\.ktx2: no image is named 'leaf'$/m);
    for (const [args, message] of [
      [['tile.glb', '--texture-variant', 'tile.ktx2'], /pack: --texture-variant needs <image>=<file\.ktx2>, got tile\.ktx2\nusage:\n/],
      [['--texture-variant', 'image0=tile.ktx2', 'tile.glb'], /pack: --texture-variant image0=tile\.ktx2 comes before any input; put it after the \.glb whose image it is\n/],
    ] as const) {
      const bad = run(...args, '--out', 'x.bin');
      assert.equal(bad.status, 2, args.join(' '));
      assert.match(bad.stderr, message);
    }
    await assert.rejects(readFile(join(dir, 'x.bin')), /ENOENT/);
  });

  test('--budget-bytes and --budget-steps replace the budget of every input; a value that is not a whole number is a usage error', async () => {
    const tight = run('hatch.glb', '--budget-bytes', '1', '--out', 'tight.bin');
    assert.equal(tight.status, 1, tight.stderr);
    assert.match(tight.stderr, /^error: hatch\.glb: .* needs \d+ bytes, bringing the file's total to \d+, over its budget of 1 bytes \(PackBuildOptions\.budget\.bytes\)\n$/);
    const steps = run('hatch.glb', '--budget-steps', '1', '--out', 'steps.bin');
    assert.equal(steps.status, 1, steps.stderr);
    assert.match(steps.stderr, /over its budget of 1 steps \(PackBuildOptions\.budget\.steps\)/);
    const wide = run('hatch.glb', '--budget-bytes', String(2 ** 40), '--budget-steps', String(2 ** 40), '--out', 'wide.bin');
    assert.equal(wide.status, 0, wide.stderr);
    assert.deepEqual(await readFile(join(dir, 'wide.bin')), Buffer.from(buildPack([{ file: 'hatch.glb', bytes: glb }], { codecs: nodeCodecs }).bytes));
    for (const v of ['-1', '1.5', 'many', '']) {
      const bad = run('hatch.glb', '--budget-bytes', v, '--out', 'x.bin');
      assert.equal(bad.status, 2, v);
      assert.match(bad.stderr, new RegExp(`pack: --budget-bytes needs a whole number, got ${v.replace('.', '\\.')}\nusage:\n`));
    }
  });
});
