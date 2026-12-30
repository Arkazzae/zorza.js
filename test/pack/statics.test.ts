// PackInput.statics: every mesh node a static of its own, with the flags the caller's function gives it, on shared
// meshes and one records section per model. Places and flags are worked out here from the nodes that were written.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack, openPackStream, packLevel, placeSharedModel } from '../../src/asset/pack-reader.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { STATIC_BYTES } from '../../src/asset/placements.ts';
import { createEngine } from '../../src/engine.ts';
import { buildPack, type PackInput, type PackStaticNode } from '../../src/pack/build.ts';
import { createPackWorkers } from '../../src/pack/workers.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { GltfBuilder } from './fixtures.ts';
import { EXT, box, copiesGlb } from './shared-fixture.ts';

const pack = (bytes: Uint8Array, extra: Partial<PackInput> = {}) => buildPack([{ file: 'level.glb', bytes, ...extra }], { codecs: nodeCodecs });

/** Five wall nodes and one floor, each with its zone in extras, a lamp mount without a mesh, and a wall 0 in size. */
function level(edit?: (g: GltfBuilder) => void): Uint8Array {
  const g = new GltfBuilder();
  const wall = g.mesh({ name: 'wall', primitives: [box(g, [0, 0, 0], [1, 2, 1])] });
  const floor = g.mesh({ name: 'floor', primitives: [box(g, [-8, -1, -8], [8, 0, 8])] });
  const walls = [0, 1, 2, 3, 4].map((k) => g.node({ name: `wall${k}`, mesh: wall, translation: [k * 3, 0, 0], extras: { zone: k % 2 === 0 ? 7 : 9 } }));
  const nodes = [...walls, g.node({ name: 'floor', mesh: floor }), g.node({ name: 'lamp' }), g.node({ name: 'gone', mesh: wall, scale: [0, 1, 1] })];
  g.scene(nodes);
  edit?.(g);
  return g.glb();
}

const zoneOf = (node: PackStaticNode): number => (node.extras as { zone?: number } | undefined)?.zone ?? 0;
const flags = (node: PackStaticNode) => {
  const zone = zoneOf(node);
  if (zone === 0) return undefined;
  return { group: zone, lightMask: zone === 7 ? 2 : 4, castShadows: zone === 7, visibility: zone === 7 ? 4 : 1 };
};

test('every mesh node is a static with its own flags; meshes are shared and the model has one records section', async () => {
  const asked: PackStaticNode[] = [];
  const built = pack(level(), { statics: (node) => { asked.push(node); return flags(node); } });
  // Asked once a node that shows a mesh: not the empty node, not the wall of size 0.
  assert.deepEqual(asked.map((n) => [n.name, n.index, n.instance]), [0, 1, 2, 3, 4].map((k) => [`wall${k}`, k, -1]).concat([['floor', 5, -1]]));
  assert.equal(built.toc.models.length, 1);
  assert.deepEqual(built.toc.meshes.map((m) => [m.placements !== undefined, m.placementRange]), [[true, [0, 5]], [true, [5, 1]]]);
  const records = built.toc.sections.filter((s) => s.name === 'model/level/statics');
  assert.deepEqual(records.map((s) => s.rawLength), [6 * STATIC_BYTES]);
  assert.equal(built.toc.meshes[0].placements, built.toc.meshes[1].placements);

  const opened = await openPack(built.bytes);
  const content = await opened.content();
  const statics = placeSharedModel(content, 'level', [0, 0, 0]);
  assert.equal(statics.length, 6);
  for (const s of statics) {
    const node = s.source!.node;
    if (node === 5) {
      assert.deepEqual([s.lightMask, s.castShadows, s.visibility, (s as { group?: number }).group], [undefined, undefined, undefined, undefined]);
      continue;
    }
    const seven = node % 2 === 0;
    assert.deepEqual(s.position, [node * 3, 0, 0]);
    assert.deepEqual([s.lightMask, s.castShadows, s.visibility, (s as { group?: number }).group], seven ? [2, undefined, 4, 7] : [4, false, undefined, 9]);
  }
  const stage = await packLevel(opened, [{ model: 'level', position: [100, 0, 0] }]);
  assert.deepEqual(stage.statics.map((s) => s.lightMask), statics.map((s) => s.lightMask));
  assert.deepEqual(stage.statics.map((s) => (s.position as number[])[0]), [100, 103, 106, 109, 112, 100]);
});

test('a shared statics section is released for every mesh in a stream', async () => {
  const { bytes } = pack(level(), { statics: flags });
  const stream = await openPackStream(new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }));
  await stream.done;
  const index = stream.toc.meshes[0].placements!;
  assert.equal(stream.toc.meshes[1].placements, index);
  const expected = await stream.content();
  stream.release([index]);
  await assert.rejects(stream.section(index), /was released/);
  await assert.rejects(stream.mesh(0), /was released/);
  await assert.rejects(stream.mesh(1), /was released/);

  const buffer = await openPack(bytes);
  await buffer.mesh(0);
  buffer.release([index]);
  assert.deepEqual(await buffer.content(), expected);
});

test('a mesh cut into six parts by their attributes is packed and opened: the parts share the records', async () => {
  const g = new GltfBuilder(), names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const primitives = names.map((name, k) => {
    const part = box(g, [k * 2, 0, 0], [k * 2 + 1, 1, 1]) as { attributes: Record<string, number> };
    part.attributes[`_${name}`] = g.accessor(Array(24).fill(k), 'SCALAR');
    return part;
  });
  const mesh = g.mesh({ name: 'post', primitives });
  g.scene([0, 1, 2].map((k) => g.node({ name: `post${k}`, mesh, translation: [0, 0, k * 3] })));
  const built = pack(g.glb(), { statics: () => ({ group: 1 }), attributes: names });
  assert.deepEqual(built.toc.meshes.map((m) => m.placementRange), Array(6).fill([0, 3]));
  const content = await (await openPack(built.bytes)).content();
  // One static a part and placing node.
  assert.equal(placeSharedModel(content, 'level', [0, 0, 0]).length, 18);
});

test('a group that came out of a pack is removed from a scene as one', async () => {
  const fake = installFakeWebGpu();
  try {
    const content = await (await openPack(pack(level(), { statics: flags }).bytes)).content();
    const statics = placeSharedModel(content, 'level', [0, 0, 0]);
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const { meshes, materials, textures } = content;
    const scene = await engine.createScene({ meshes, materials, textures, statics }, { editable: true });
    const camera = engine.createCamera({ position: [6, 8, 20], target: [6, 0, 0] });
    engine.frame(scene, camera, 16);
    // Six boxes of 12 triangles; zone 9 is walls 1 and 3.
    const triangles = (): number => scene.internal.world.chunkTriangles.reduce((n, t, c) => n + (scene.internal.world.chunkDraws[c] ? t : 0), 0);
    assert.equal(triangles(), 72);
    const edit = scene.edit();
    edit.removeStatics(9);
    const done = edit.commit();
    for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, 32);
    assert.equal((await done).removedStatics, 2);
    assert.equal(triangles(), 48);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('instances are statics of their own and keep their instance index; a sheared node is baked for itself', async () => {
  const built = pack(copiesGlb(3), { statics: (node) => ({ group: node.instance + 2 }) });
  const content = await (await openPack(built.bytes)).content();
  const statics = placeSharedModel(content, 'level', [0, 0, 0]) as { source?: { node: number; instance: number }; group?: number }[];
  assert.deepEqual(statics.map((s) => [s.source!.instance, s.group]).sort(), [[-1, 1], [-1, 1], [-1, 1], [0, 2], [1, 3], [2, 4]]);

  // A turned child under a parent scaled unequally: no instance holds it, so it keeps a mesh of its own at the origin.
  const sheared = level((g) => {
    const wall = (g.json.nodes as any[])[0];
    wall.rotation = [0, 0, Math.sin(0.4), Math.cos(0.4)];
    const parent = g.node({ name: 'stretch', scale: [3, 1, 1], children: [0] });
    (g.json.scenes as any[])[0].nodes = [parent, 1, 2, 3, 4, 5];
  });
  const out = pack(sheared, { statics: flags });
  const whole = await (await openPack(out.bytes)).content();
  const placed = placeSharedModel(whole, 'level', [0, 0, 0]);
  assert.equal(placed.length, 6);
  const own = placed.find((s) => s.source!.node === 0)!;
  assert.deepEqual([own.position, own.scale, own.lightMask], [[0, 0, 0], 1, 2]);
  // Its vertices are baked in model space: the far corner (1, 2, 1) turned by 0.8 rad about z, then x times 3.
  const mesh = whole.meshes[own.mesh];
  const x = 3 * (Math.cos(0.8) * 1), x2 = 3 * (-Math.sin(0.8) * 2);
  assert.ok(Math.abs(mesh.aabbMax[0] - x) < 1e-3 && Math.abs(mesh.aabbMin[0] - x2) < 1e-3, `${mesh.aabbMin[0]}..${mesh.aabbMax[0]}`);
});

test('what statics cannot take is refused with the file and the node', async () => {
  const bad: [unknown, RegExp][] = [
    [() => ({ lightmask: 1 }), /level\.glb: statics of node 'wall0': unknown key 'lightmask'/],
    [() => ({ visibility: 0 }), /node 'wall0': visibility 0 is not a non-zero 32-bit integer/],
    [() => ({ lightMask: 2 ** 32 }), /lightMask 4294967296 is not 32 bits/],
    [() => ({ group: -1 }), /group -1 is not an integer from 0/],
    [() => ({ castShadows: 1 }), /castShadows must be a boolean/],
    [() => 3, /returned neither an object nor nothing/],
    [true, /statics must be a function/],
  ];
  for (const [statics, message] of bad) assert.throws(() => pack(level(), { statics: statics as PackInput['statics'] }), message);
  assert.throws(() => pack(level(), { statics: flags, authored: true }), /statics: authored keeps the node hierarchy/);
  assert.throws(() => pack(level(), { statics: flags, impostor: { grid: 8, tile: 64 } }), /statics and impostor do not go together/);
  assert.throws(() => pack(level(), { statics: flags, nodes: ['lamp'] }), /statics: the model has animated or selected nodes/);
  // Instanced copies that are sheared cannot be baked once.
  const g = new GltfBuilder();
  const mesh = g.mesh({ primitives: [box(g, [0, 0, 0], [1, 1, 1])] });
  const attributes = { TRANSLATION: g.accessor([0, 0, 0, 2, 0, 0], 'VEC3'), ROTATION: g.accessor([0, 0, 0.6, 0.8, 0, 0, 0.6, 0.8], 'VEC4') };
  g.json.extensionsUsed = [EXT];
  g.scene([g.node({ scale: [3, 1, 1], children: [g.node({ name: 'row', mesh, extensions: { [EXT]: { attributes } } })] })]);
  assert.throws(() => pack(g.glb(), { statics: flags }), /node 'row' has EXT_mesh_gpu_instancing copies of a mesh that cannot be shared/);
  const port = { postMessage: () => assert.fail('a refused build sends nothing'), addEventListener: () => {}, removeEventListener: () => {} };
  const workers = createPackWorkers([port], { onWorkerError: () => {} });
  await assert.rejects(workers.build([{ file: 'level.glb', bytes: level(), statics: flags }]), /statics is a function, which stays with buildPack/);
  workers.dispose();
});

test('a statics section that is damaged or a range outside it is refused', async () => {
  const built = pack(level(), { statics: flags });
  const toc = (): any => structuredClone(built.toc);
  const refused = (edit: (t: any) => void, message: RegExp): void => {
    const t = toc();
    edit(t);
    assert.throws(() => validatePackToc(t, 0), message);
  };
  refused((t) => { t.meshes[0].placementRange = [0, 7]; }, /placementRange: is not \[first, count\] within the section's 6 records/);
  refused((t) => { t.meshes[0].placementRange = [-1, 2]; }, /placementRange/);
  refused((t) => { delete t.meshes[0].placements; }, /placementRange: needs placements/);
});

test('without the option the pack has the bytes it had', () => {
  const plain = pack(level()), shared = pack(level(), { sharedGeometry: true });
  assert.deepEqual(pack(level(), { statics: undefined }).bytes, plain.bytes);
  assert.ok(shared.toc.meshes.every((m) => m.placementRange === undefined));
  assert.ok(!plain.toc.sections.some((s) => s.name.endsWith('/statics')));
});
