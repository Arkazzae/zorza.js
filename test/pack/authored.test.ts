import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageChannel, Worker } from 'node:worker_threads';
import { crc32, decodePackHeader, encodePackHeader, validatePackToc } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack, type PackInput } from '../../src/pack/build.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { loadGlb } from '../../src/pack/load-glb.ts';
import { createPackWorkers, type PackWorkerPort } from '../../src/pack/workers.ts';
import { authoredFixture } from './authored-fixture.ts';
import { GltfBuilder } from './fixtures.ts';

const file = 'door.glb';
function input(g = authoredFixture(), options: Partial<PackInput> = {}): PackInput {
  return { file, bytes: g.glb(), authored: true, extras: ['tag'], ...options };
}

test('default static bake reports losses without putting metadata in the pack', () => {
  const g = authoredFixture();
  const original = buildPack([{ file, bytes: g.glb() }]);
  const warnings = original.warnings.join('\n');
  for (const what of ['cameras[0]', 'cameras[1]', 'scenes[0]', 'KHR_lights_punctual', 'KHR_node_visibility']) {
    assert.ok(original.warnings.some(w => w.startsWith(file) && w.includes(what)), warnings);
  }
  assert.match(warnings, /cameras\[0\] \(enable authored/);
  assert.match(warnings, /cameras\[1\] \(no instance in scenes\[1\]/);
  assert.equal(original.toc.models[0].authored, undefined);
  assert.equal(original.toc.models[0].nodes, undefined);
  assert.equal(original.toc.meshes.length, 1);
  assert.equal(original.toc.meshes[0].indexCount, 6);
  g.json.cameras[0].perspective.yfov = 1.1;
  g.json.extensions.KHR_lights_punctual.lights[0].intensity = 0;
  g.json.nodes[2].extensions.KHR_node_visibility.visible = true;
  g.json.nodes[3].extras.tag = 'ignored';
  assert.deepEqual(buildPack([{ file, bytes: g.glb(), authored: false, scene: 1 }]).bytes, original.bytes);
  assert.deepEqual(buildPack([{ file, bytes: g.glb(), scene: 0 }]).toc.models[0].boundsMin, [40, 0, 0]);
});

test('the second scene is the default, with local transforms, repeated instances and a hidden parent', async () => {
  const result = buildPack([input()]);
  const pack = await openPack(result.bytes);
  assert.equal(pack.header.version, 1);
  const model = pack.toc.models[0], scene = model.authored!;
  assert.equal(model.nodes, undefined);
  assert.equal(model.skeleton, -1);
  assert.equal(scene.name, 'Door');
  assert.equal(scene.source, 1);
  assert.deepEqual(scene.extras, { tag: 'entrance' });
  assert.deepEqual(scene.nodes.map(n => [n.source, n.parent, n.visible]), [
    [3, -1, true], [0, 3, true], [2, 3, false], [1, 2, true], [4, -1, true], [5, -1, true], [8, -1, true],
  ]);
  assert.deepEqual(scene.nodes[0].extras, { tag: 'entry-door' });
  const panels = scene.nodes.filter(n => n.name === 'Panel');
  assert.deepEqual(panels.map(n => n.local[12]), [1, 4]);
  assert.deepEqual(panels.map(n => pack.toc.meshes[n.meshes![0]].boundsMin[0]), [3, 6]);
  assert.deepEqual(scene.nodes.filter(n => n.camera !== undefined).map(n => [n.source, n.camera]), [[4, 0], [8, 0]]);
  assert.deepEqual(scene.cameras, [{ source: 0, name: 'Entrance', type: 'perspective', perspective: { yfov: 0.7, znear: 0.3, zfar: 40 } }]);
  assert.deepEqual(scene.lights, [{ source: 0, name: 'Bulb', type: 'point', color: [1, 1, 1], intensity: 12, range: 6 }]);
  assert.equal(scene.nodes[5].light, 0);
  assert.match(result.warnings.join('\n'), /omits cameras\[1\].*scenes\[1\]/);
  assert.doesNotMatch(result.warnings.join('\n'), /cameras\[0\]|ignores extension/);
});

test('scene selection precedes naming, joint selection and baking. Source ids differ from camera and light slots', () => {
  const g = authoredFixture();
  g.json.scenes[0].extras.name = 'Back room';
  const result = buildPack([input(g, { scene: 0 })]);
  const model = result.toc.models[0], scene = model.authored!;
  assert.equal(model.name, 'Back room');
  assert.deepEqual(model.boundsMin, [40, 0, 0]);
  assert.equal(scene.source, 0);
  assert.equal(scene.name, 'Store');
  assert.deepEqual(scene.extras, { tag: 'stock' });
  assert.deepEqual(scene.nodes.map(n => n.source), [6, 7, 9]);
  assert.equal(scene.nodes[1].camera, 0);
  assert.equal(scene.nodes[2].light, 0);
  assert.deepEqual(scene.cameras, [{ source: 1, ...g.json.cameras[1] }]);
  assert.deepEqual(scene.lights, [{ source: 1, intensity: 1, ...g.json.extensions.KHR_lights_punctual.lights[1] }]);
  assert.match(result.warnings.join('\n'), /omits cameras\[0\].*scenes\[0\]/);
  assert.throws(() => buildPack([input(g, { scene: 0, nodes: ['Hinge'] })]), /not in the packed scene/);
  const selected = buildPack([input(g, { nodes: ['Hinge', 0] })]).toc.models[0];
  assert.deepEqual(selected.nodes!.map(n => n.source), [3, 0]);
  assert.equal(selected.authored!.nodes.length, 7);
  assert.notEqual(selected.skeleton, -1);
});

test('absent scenes select all roots. An explicit index always requires a real scene', () => {
  const g = authoredFixture();
  delete g.json.scene;
  assert.equal(buildPack([input(g)]).toc.models[0].authored!.source, 0);
  delete g.json.scenes;
  const all = buildPack([input(g)]).toc.models[0].authored!;
  assert.equal(all.source, -1);
  assert.equal(all.nodes.length, 10);
  assert.equal(all.cameras.length, 2);
  assert.throws(() => buildPack([input(g, { scene: 0 })]), /scene 0 does not exist/);
  g.json.scene = 0;
  assert.throws(() => buildPack([{ file, bytes: g.glb() }]), /scene 0 does not exist/);
  for (const scene of [-1, 1.1, 2, Infinity, '0', null]) {
    assert.throws(() => buildPack([input(undefined, { scene: scene as number })]), /door.glb: scene/);
  }
});

test('allowlisted extras keep only scalar own properties. Omitted values never enter the TOC', () => {
  const g = authoredFixture();
  g.json.nodes[3].extras = { num: 0, flag: false, value: null, list: [1], obj: { secret: true } };
  const extras = ['num', 'value', 'flag', 'list', 'obj', 'toString'];
  const scene = buildPack([input(g, { extras })]).toc.models[0].authored!;
  assert.deepEqual(scene.nodes[0].extras, { num: 0, flag: false, value: null });
  assert.equal(scene.extras, undefined);
  assert.equal(buildPack([input(g, { extras: undefined })]).toc.models[0].authored!.nodes[0].extras, undefined);
  for (const invalid of ['constructor', 'prototype', '__proto__', '', 1]) {
    assert.throws(() => buildPack([input(g, { extras: [invalid as string] })]), /extras\[0\]/);
  }
  assert.throws(() => buildPack([input(g, { authored: false })]), /extras requires authored/);
  assert.throws(() => buildPack([input(g, { authored: 1 as unknown as boolean })]), /authored must be a boolean/);
});

test('required extensions are accepted only in the mode supporting their data', () => {
  const g = authoredFixture();
  for (const extension of g.json.extensionsUsed) {
    g.json.extensionsRequired = [extension];
    assert.throws(() => buildPack([{ file, bytes: g.glb() }]), new RegExp('requires extension ' + extension));
    assert.doesNotThrow(() => buildPack([input(g)]));
  }
  g.json.extensionsUsed.push('EXT_unimplemented_fixture');
  assert.match(buildPack([input(g)]).warnings.join('\n'), /door.glb: ignores extension EXT_unimplemented_fixture/);
  g.json.extensionsRequired = ['EXT_unimplemented_fixture'];
  assert.throws(() => buildPack([input(g)]), /requires extension EXT_unimplemented_fixture/);
});

test('required extensions cannot hide in malformed lists. Unknown optional names stay warnings on both paths', () => {
  const g = authoredFixture();
  for (const key of ['extensionsRequired', 'extensionsUsed']) {
    for (const invalid of ['VENDOR_missing', null, [['KHR_lights_punctual']], [{ toString: null }], [false], ['']]) {
      const bad = authoredFixture();
      bad.json[key] = invalid;
      assert.throws(() => buildPack([input(bad)]), new RegExp(key));
    }
  }
  g.json.extensionsUsed.push('EXT_fixture', 'EXT_fixture');
  for (const candidate of [input(g), { file, bytes: g.glb() }]) {
    const result = buildPack([candidate]);
    assert.deepEqual(result.warnings.filter(w => w.includes('EXT_fixture')), ['door.glb: ignores extension EXT_fixture']);
  }
  g.json.extensionsRequired = ['KHR_node_visibility', 'KHR_lights_punctual', 'EXT_fixture'];
  assert.throws(() => buildPack([input(g)]), /requires extension EXT_fixture/);
  delete g.json.extensionsUsed;
  assert.throws(() => buildPack([input(g)]), /requires extension EXT_fixture/);
});

test('an optional malformed light table remains ignorable on the static path', () => {
  const g = authoredFixture();
  const plain = buildPack([{ file, bytes: g.glb() }]);
  g.json.extensions.KHR_lights_punctual = { lights: { 0: { type: 'point' } } };
  assert.deepEqual(buildPack([{ file, bytes: g.glb() }]).bytes, plain.bytes);
  assert.throws(() => buildPack([input(g)]), /KHR_lights_punctual.lights/);
});

test('unbounded perspective and light, orthographic near zero and glTF defaults survive opening', async () => {
  const g = authoredFixture();
  delete g.json.cameras[0].perspective.zfar;
  g.json.cameras[0].perspective.aspectRatio = 1.6;
  g.json.cameras[1].orthographic.znear = 0;
  g.json.extensions.KHR_lights_punctual.lights[0] = { type: 'directional', intensity: 0 };
  g.json.extensions.KHR_lights_punctual.lights[1].spot = {};
  g.json.nodes[2].extensions.KHR_node_visibility = {};
  const pack = await openPack(buildPack([input(g), input(g, { file: 'store.glb', scene: 0 })]).bytes);
  const [door, store] = pack.toc.models.map(m => m.authored!);
  assert.deepEqual(door.cameras[0], { source: 0, ...g.json.cameras[0] });
  assert.equal(door.nodes[2].visible, true);
  assert.deepEqual(door.lights[0], { source: 0, name: '', type: 'directional', intensity: 0, color: [1, 1, 1] });
  assert.deepEqual(store.cameras[0], { source: 1, ...g.json.cameras[1] });
  assert.deepEqual(store.lights[0].spot, { innerConeAngle: 0, outerConeAngle: Math.PI / 4 });
});

test('missing definitions and malformed projections, lights and visibility are rejected in the selected scene', () => {
  for (const mutate of [
    (g: GltfBuilder) => g.json.nodes[4].camera = 2,
    (g: GltfBuilder) => g.json.nodes[5].extensions.KHR_lights_punctual.light = -1,
    (g: GltfBuilder) => g.json.nodes[2].extensions.KHR_node_visibility.visible = 1,
    (g: GltfBuilder) => g.json.cameras[0].perspective.yfov = Math.PI,
    (g: GltfBuilder) => g.json.cameras[0].perspective.zfar = 0.3,
    (g: GltfBuilder) => g.json.extensions.KHR_lights_punctual.lights[0].color = [0, 1, 2],
    (g: GltfBuilder) => g.json.extensions.KHR_lights_punctual.lights[0].range = 0,
    (g: GltfBuilder) => g.json.extensions.KHR_lights_punctual.lights[0].intensity = -1,
  ]) {
    const g = authoredFixture();
    mutate(g);
    assert.throws(() => buildPack([input(g)]), (e: unknown) => e instanceof GlbError && e.message.startsWith(file));
  }
});

test('reader checks references and ownership, including cross-model claims', () => {
  const { toc } = buildPack([input(), input(undefined, { file: 'store.glb', scene: 0 })]);
  const check = (mutate: (s: any, t: any) => void, message: RegExp): void => {
    const bad = structuredClone(toc);
    mutate(bad.models[0].authored, bad);
    assert.throws(() => validatePackToc(bad, toc.sections[0].offset), message);
  };
  check(s => s.source = -2, /authored.source/);
  check(s => s.nodes[0].parent = 0, /parent/);
  check(s => s.nodes[0].parent = 3, /parent/);
  check(s => s.nodes[1].source = 3, /duplicate node/);
  check(s => s.nodes[1].local[15] = 0, /affine/);
  check(s => s.nodes[1].local[0] = NaN, /finite/);
  check(s => s.nodes[4].local[12] = 1e100, /float32/);
  check(s => s.nodes[0].local[0] = s.nodes[1].local[0] = 1e22, /float32/);
  check(s => s.nodes[2].visible = 0, /visible/);
  check(s => s.nodes[2].extras = { nest: {} }, /extras/);
  check(s => s.extras = JSON.parse('{"__proto__":1}'), /extras/);
  check(s => s.nodes[5].light = -1, /light/);
  check(s => s.nodes[6].camera = 1, /camera/);
  check(s => s.cameras.push(s.cameras[0]), /duplicate definition/);
  check(s => s.cameras[0].perspective.aspectRatio = 0, /aspectRatio/);
  check(s => s.cameras[0].perspective.znear = 0, /znear/);
  check(s => s.lights[0].type = 'spot', /spot/);
  check(s => s.lights[0].type = 'directional', /range/);
  check(s => s.lights[0].range = 1e-100, /float32/);
  check(s => s.lights[0].intensity = 1e100, /float32/);
  check(s => delete s.nodes[5].light, /unreferenced light/);
  check(s => delete s.nodes[1].meshes, /needs an owner/);
  check(s => s.nodes[3].meshes = [0], /repeated/);
  check(s => s.nodes[3].meshes = [2], /another model/);
  check((s, t) => t.meshes[s.nodes[1].meshes[0]].model = 1, /another model/);
  check((_, t) => t.models[1].authored.cameras[0].orthographic.xmag = 0, /xmag/);
  check((_, t) => t.models[1].authored.lights[0].spot.innerConeAngle = 0.5, /cone/i);
});

test('openPack refuses a cyclic graph even with valid header and TOC checksums', async () => {
  const { bytes } = buildPack([input()]);
  const header = decodePackHeader(bytes), start = header.tocOffset, end = start + header.tocLength;
  const text = new TextDecoder().decode(bytes.subarray(start, end));
  const changed = text.replace('"parent":3', '"parent":0');
  assert.notEqual(changed, text);
  bytes.set(new TextEncoder().encode(changed), start);
  bytes.set(encodePackHeader({ ...header, tocCrc32: crc32(bytes, start, end) }));
  await assert.rejects(openPack(bytes), /authored.*parent/);
});

test('loadGlb snapshots the selection and forwards it to the caller thread or a pack worker', async t => {
  const { port1, port2 } = new MessageChannel();
  const thread = new Worker(new URL('./pack-worker-node.ts', import.meta.url), {
    workerData: { port: port2, mode: 'honest' }, transferList: [port2],
  });
  const pool = createPackWorkers([port1 as unknown as PackWorkerPort]);
  t.after(async () => { pool.dispose(); port1.close(); await thread.terminate(); });
  const bytes = authoredFixture().glb();
  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.from(bytes)));
  for (const scene of [0, 1]) {
    const expected = buildPack([input(undefined, { scene })]);
    const reference = await openPack(expected.bytes);
    for (const worker of [false, pool] as const) {
      const options = { worker, authored: true, scene, extras: ['tag'] };
      const loaded = loadGlb('models/door.glb', options);
      options.scene = 1 - scene;
      options.extras[0] = 'internal';
      options.authored = false;
      const result = await loaded;
      assert.deepEqual(result.pack.toc, reference.toc);
      assert.deepEqual(result.warnings, expected.warnings);
    }
  }
});
