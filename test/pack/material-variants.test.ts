import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, decodePackHeader, encodePackHeader, validatePackToc } from '../../src/asset/pack-format.ts';
import { openPack, openPackStream } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { fakePng, GltfBuilder } from './fixtures.ts';

const EXT = 'KHR_materials_variants';
const extensions = (material: number, ...variants: number[]) => ({ [EXT]: { mappings: [{ material, variants }] } });
function fixture(): GltfBuilder {
  const g = new GltfBuilder();
  g.json.extensionsUsed = [EXT];
  g.json.extensions = { [EXT]: { variants: [{ name: 'Night' }, { name: 'Dawn' }, { name: 'Night' }] } };
  const wood = g.material({ name: 'wood' });
  const trim = g.material({ name: 'trim' });
  const index = g.texture(g.image(fakePng(2, 2), 'image/png', 'only-on-blue'));
  const blue = g.material({ name: 'blue', pbrMetallicRoughness: { baseColorTexture: { index } } });
  const red = g.material({ name: 'red' });
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', { minMax: true }),
    TEXCOORD_0: g.accessor([0, 0, 1, 0, 0, 1], 'VEC2'),
  };
  const mesh = g.mesh({ primitives: [
    { attributes, material: wood, extensions: extensions(blue, 0, 2) },
    { attributes, material: trim },
    { attributes, material: wood, extensions: extensions(red, 0) },
  ] });
  g.scene([g.node({ name: 'door', mesh })]);
  return g;
}

const input = (g: GltfBuilder, file = 'door.glb') => ({ file, bytes: g.glb() });

test('variant bindings follow reordered parts sharing a default draw, including variant-only textures', async () => {
  const g = fixture();
  const result = buildPack([input(g)]);
  assert.deepEqual(result.warnings.filter(w => w.includes(EXT)), []);
  const pack = await openPack(result.bytes);
  const { materials, meshes, models, textures } = pack.toc;
  const variants = models[0].materialVariants!;
  assert.deepEqual(variants.names, ['Night', 'Dawn', 'Night']);
  assert.deepEqual(variants.bindings.map(b => [b.mesh, b.part]), [[0, 0], [0, 2]]);
  // The two wood parts differ under 'Night', so each has a submesh of its own.
  assert.equal(meshes[0].submeshes.length, 3);
  assert.deepEqual(meshes[0].parts.map(p => p.name), ['door#0', 'door#1', 'door#2']);
  for (const [i, binding] of variants.bindings.entries()) {
    const mesh = meshes[binding.mesh];
    const part = mesh.parts[binding.part];
    const base = mesh.submeshes[part.submesh].material;
    assert.equal(materials[base].name, 'wood');
    assert.equal(materials[binding.mappings[0].material].name, i ? 'red' : 'blue');
    assert.deepEqual(binding.mappings[0].variants, i ? [0] : [0, 2]);
  }
  assert.equal(textures.length, 1);
  assert.equal(textures[0].name, 'only-on-blue');
  assert.equal(models[0].materials.length, 4);
  assert.ok((await pack.section(textures[0].section)).length > 0);

  // The disabled extension must not change the default geometry or leave a TOC field.
  delete g.json.extensions;
  delete g.json.extensionsUsed;
  for (const p of g.json.meshes[0].primitives) delete p.extensions;
  const base = await openPack(buildPack([input(g)]).bytes);
  assert.equal('materialVariants' in base.toc.models[0], false);
  assert.equal(base.toc.textures.length, 0);
  assert.deepEqual(await pack.section(meshes[0].vertices), await base.section(base.toc.meshes[0].vertices));
  assert.deepEqual(await pack.section(meshes[0].indices), await base.section(base.toc.meshes[0].indices));
});

test('one node split by attributes retains its mappings, also after a preceding model', () => {
  const g = fixture(), parts = g.json.meshes[0].primitives;
  parts[2].attributes = { ...parts[2].attributes, _bend: g.accessor([0, 0, 1], 'SCALAR') };
  const { toc } = buildPack([input(fixture(), 'first.glb'), { ...input(g), attributes: ['bend'], authored: true }]);
  const model = toc.models[1], variants = model.materialVariants!;
  assert.equal(model.meshes.length, 2);
  assert.deepEqual(model.authored!.nodes[0].meshes, model.meshes);
  assert.deepEqual(variants.bindings.map(b => b.mesh), model.meshes);
  for (const binding of variants.bindings) {
    const part = toc.meshes[binding.mesh].parts[binding.part];
    const material = toc.materials[binding.mappings[0].material];
    assert.equal(material.model, 1);
    assert.equal(material.name, part.name === 'door#0' ? 'blue' : 'red');
  }
});

test('a uint16 chunk boundary restarts part indices without losing the bindings', () => {
  const g = fixture();
  const points: number[] = [];
  for (let i = 0; i < 11000; i++) {
    const x = i % 110 * 2, y = Math.floor(i / 110) * 2;
    points.push(x, y, 0, x + 1, y, 0, x, y + 1, 0);
  }
  const attributes = { POSITION: g.accessor(points, 'VEC3', { minMax: true }) };
  g.json.meshes[0].primitives = [
    { attributes, material: 0, extensions: extensions(3, 0) },
    { attributes, material: 0, extensions: extensions(1, 1) },
  ];
  const { toc } = buildPack([input(g)]);
  const variants = toc.models[0].materialVariants!;
  assert.equal(toc.meshes.length, 2);
  assert.deepEqual(variants.bindings.map(b => [b.mesh, b.part, b.mappings[0].variants]), [[0, 0, [0]], [1, 0, [1]]]);
  assert.ok(toc.meshes.every(m => m.indexFormat === 'uint16'));
});

test('points and lines retain their own fallback materials and mappings', async () => {
  const g = fixture(), primitives = g.json.meshes[0].primitives;
  primitives[0].mode = 0;
  primitives[2].mode = 3;
  delete primitives[2].material;
  const { toc } = await openPack(buildPack([input(g)]).bytes);
  const variants = toc.models[0].materialVariants!;
  assert.deepEqual(variants.bindings, []);
  assert.deepEqual(variants.lines!.map(b => b.line), [0, 1]);
  assert.equal(toc.materials[variants.lines![0].material].name, 'wood');
  assert.ok(toc.materials[variants.lines![1].material]);
  assert.deepEqual(variants.lines!.map(b => toc.materials[b.mappings[0].material].name), ['blue', 'red']);
});

test('required variants pack, and invalid mappings never fall back silently', () => {
  const check = (edit: (json: any, primitive: any, mapping: any) => void, message: RegExp = /KHR_materials_variants/) => {
    const g = fixture(), p = g.json.meshes[0].primitives[0];
    edit(g.json, p, p.extensions[EXT].mappings[0]);
    assert.throws(() => buildPack([input(g)]), (error: unknown) => error instanceof GlbError && message.test(error.message));
  };
  const required = fixture();
  required.json.extensionsRequired = [EXT];
  assert.ok(buildPack([input(required)]).toc.models[0].materialVariants);
  check(j => delete j.extensions);
  check(j => j.extensions[EXT].variants = []);
  check(j => j.extensions[EXT].variants[0].name = 1);
  check((_, p) => p.extensions[EXT].mappings = []);
  check((_, p) => p.extensions[EXT].mappings.push({ material: 1, variants: [2] }), /repeats variant/);
  check((_, __, m) => m.variants = [1, 1], /repeats variant/);
  check((_, __, m) => m.variants = []);
  for (const bad of [null, '0', -1, 1.5, 50]) {
    check((_, p) => p.material = bad);
    check((_, __, m) => m.material = bad);
    check((_, __, m) => m.variants = [bad]);
  }
});

test('the TOC rejects foreign mesh and material indices, unknown parts and repeated bindings', () => {
  const { toc } = buildPack([input(fixture(), 'a.glb'), input(fixture(), 'b.glb')]);
  const check = (edit: (data: any, first: any) => void) => {
    const bad = structuredClone(toc), data = bad.models[0].materialVariants!;
    edit(data, data.bindings[0]);
    assert.throws(() => validatePackToc(bad, toc.sections[0].offset), /materialVariants/);
  };
  check(d => d.names = []);
  check(d => d.names[1] = 2);
  check((_, b) => b.mesh = toc.models[1].meshes[0]);
  check((_, b) => b.part = 100);
  check((_, b) => b.mappings[0].material = toc.models[1].materials[0]);
  check((_, b) => b.mappings[0].variants = [2, 2]);
  check((_, b) => b.mappings[0].variants = [3]);
  check((d, b) => d.bindings.push(b));
  check((d, b) => d.lines = [{ line: 0, material: 0, mappings: b.mappings }]);
});

test('buffer and stream readers reject a corrupt mapping before exposing a pack without authored data', async () => {
  const { bytes } = buildPack([input(fixture())]);
  const header = decodePackHeader(bytes), start = header.tocOffset, end = start + header.tocLength;
  const text = new TextDecoder().decode(bytes.subarray(start, end));
  const changed = text.replace('"variants":[0,2]', '"variants":[0,7]');
  assert.notEqual(changed, text);
  bytes.set(new TextEncoder().encode(changed), start);
  bytes.set(encodePackHeader({ ...header, tocCrc32: crc32(bytes, start, end) }));
  await assert.rejects(openPack(bytes), /materialVariants.*variants/);
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
  await assert.rejects(openPackStream(stream), /materialVariants.*variants/);
});

test('instanced glass alternatives use the scale of each placement and share equal copies', () => {
  const g = fixture();
  const glass = g.material({ name: 'glass', extensions: {
    KHR_materials_transmission: { transmissionFactor: 0.9 },
    KHR_materials_volume: { thicknessFactor: 0.3 },
  } });
  g.json.extensionsUsed.push('EXT_mesh_gpu_instancing', 'KHR_materials_transmission', 'KHR_materials_volume');
  const SCALE = g.accessor([1, 1, 1, 2, 3, 4, 1, 1, 1], 'VEC3');
  g.json.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: { SCALE } } };
  const primitives = g.json.meshes[0].primitives;
  primitives.length = 1;
  primitives[0].extensions = extensions(glass, 1);
  const { toc } = buildPack([input(g)]);
  const bindings = toc.models[0].materialVariants!.bindings;
  assert.deepEqual(bindings.map(b => b.part), [0, 1, 2]);
  // Copies with the same alternative are drawn together, so parts are not in instance order.
  const byInstance = bindings.map(b => [toc.meshes[b.mesh].parts[b.part].instance!, b.mappings[0].material]).sort((a, b) => a[0] - b[0]);
  const ids = byInstance.map(([, material]) => material);
  assert.equal(ids[0], ids[2]);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(toc.materials[ids[0]].glass!.thicknessScale, undefined);
  assert.deepEqual(toc.materials[ids[1]].glass!.thicknessScale, [2, 3, 4]);
});

test('collapsed triangles do not shift subsequent mappings or borrow their defaults', () => {
  const g = fixture();
  const primitives = g.json.meshes[0].primitives;
  // The fixture shares the attribute object. Collapse just the first primitive.
  const POSITION = g.accessor(Array(9).fill(0), 'VEC3', { minMax: true });
  primitives[0].attributes = { ...primitives[0].attributes, POSITION };
  delete primitives[2].material;
  const { toc } = buildPack([input(g)]);
  assert.equal(toc.meshes[0].parts.length, 2);
  assert.equal(toc.models[0].materialVariants!.bindings.length, 1);
  const [binding] = toc.models[0].materialVariants!.bindings;
  const mesh = toc.meshes[binding.mesh];
  assert.equal(mesh.parts[binding.part].name, 'door#2');
  assert.equal(toc.materials[binding.mappings[0].material].name, 'red');
  assert.equal(toc.materials[mesh.submeshes[mesh.parts[binding.part].submesh].material].name, 'default');
});
