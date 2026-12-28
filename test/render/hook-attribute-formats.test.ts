// Compact vertex attributes (src/core/attribute-format.ts): the encodings (expected bytes worked out here from the
// format definitions), what a hook may declare, the streams' bytes and sharing, and the packer's round trip with its
// loader checks. examples/attribute-format-check holds the GPU side.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { validatePackToc } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { attributeValues, compactAttributes } from '../../src/asset/vertex-attributes.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { buildPack } from '../../src/pack/build.ts';
import { buildHookStreams } from '../../src/render/hook-streams.ts';
import { checkHookDesc, engineModuleNames, type HookDef, type HookDesc } from '../../src/render/hooks.ts';
import { buildMeshArena } from '../../src/render/meshes.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const QUAD = { positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] };
/** 4 vertices of 3 values in [0, 1]; 0.5 is 127.5 steps, which rounds to 128. */
const BOUNCE = [0, 0.5, 1, 0.25, 0.75, 0.125, 1, 1, 0, 0.2, 0.4, 0.6];
const BYTES = [0, 128, 255, 0, 64, 191, 32, 0, 255, 255, 0, 0, 51, 102, 153, 0];
const wall = () => buildMesh({ name: 'wall', ...QUAD, attributes: [{ name: 'bounce', size: 3, values: BOUNCE }, { name: 'wind', size: 2, values: [1, -2, 0.5, 0, 65504, 3, 0, 1] }] });

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const hook = (name: string, attributes: HookDesc['attributes']): HookDesc => ({
  name, attributes, wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.attributes.bounce; return o; }',
});
const defOf = (d: HookDesc, id = 1): HookDef => ({ id, ...checkHookDesc(d, NAMES) });

test('compactAttributes stores bytes and binary16; the values read back within a step', () => {
  const mesh = compactAttributes(wall(), { bounce: 'unorm8x4', wind: 'float16x2' });
  const [bounce, wind] = mesh.attributes!;
  assert.deepEqual([...bounce.data], BYTES);
  // binary16: 1 = 3c00, -2 = c000, 0.5 = 3800, 65504 = 7bff, 3 = 4200.
  assert.deepEqual([...new Uint16Array(wind.data.buffer)], [0x3c00, 0xc000, 0x3800, 0, 0x7bff, 0x4200, 0, 0x3c00]);
  assert.equal(bounce.data.byteLength, 4 * 4);
  attributeValues(mesh, 'bounce')!.forEach((v, i) => assert.ok(Math.abs(v - BOUNCE[i]) <= 0.5 / 255 + 1e-6, `value ${i}`));
  assert.deepEqual([...attributeValues(mesh, 'wind')!], [1, -2, 0.5, 0, 65504, 3, 0, 1]);
  assert.equal(compactAttributes(wall(), { bounce: 'float16x4' }).attributes![0].data.byteLength, 4 * 8);
  assert.throws(() => compactAttributes(wall(), { wind: 'unorm8x4' }), /mesh wall: attribute wind: value -2 at vertex 0 is outside what unorm8x4 holds \(0 to 1\)/);
  assert.throws(() => compactAttributes(wall(), { bounce: 'float16x2' }), /attribute bounce has 3 values a vertex, more than the 2 of float16x2/);
  assert.throws(() => compactAttributes(wall(), { bounce: 'rgb10' as never }), /has format "rgb10", not 'float32'/);
  assert.throws(() => compactAttributes(wall(), { glow: 'unorm8x4' }), /attribute glow is not in the mesh/);
  assert.throws(() => compactAttributes(mesh, { bounce: 'unorm8x4' }), /stored as unorm8x4 already/);
});

test('a hook declares a format an attribute; the stride counts whole 4-byte words', () => {
  const def = defOf(hook('h', { bounce: { type: 'vec3f', format: 'unorm8x4' }, wind: { type: 'vec2f', format: 'float16x2' }, more: { type: 'f32', format: 'float16x4' }, plain: 'vec3f' }));
  assert.deepEqual(def.attributes.map((a) => [a.format, a.offset, a.size, a.glType, a.unorm]), [
    ['unorm8x4', 0, 4, 0x1401, true], ['float16x2', 1, 2, 0x140b, false], ['float16x4', 2, 4, 0x140b, false], ['float32x3', 4, 3, 0x1406, false],
  ]);
  assert.equal(def.attributeStride, 4 + 4 + 8 + 12);
  assert.throws(() => defOf(hook('h', { bounce: { type: 'vec3f', format: 'float16x2' } })), /hook h: attribute bounce has 3 values a vertex, more than the 2 of float16x2/);
  assert.throws(() => defOf(hook('h', { bounce: { type: 'vec3f', format: 'snorm8x4' as never } })), /hook h: attribute bounce has format "snorm8x4"/);
});

test('the streams hold the declared format from either storage, at its size, and hooks reading the same share one', () => {
  const meshes = [wall(), compactAttributes(wall(), { bounce: 'unorm8x4' })];
  const arena = buildMeshArena(meshes, 1).tables;
  const small = defOf(hook('small', { bounce: { type: 'vec3f', format: 'unorm8x4' } }), 1);
  const wide = defOf(hook('wide', { bounce: 'vec3f' }), 2);
  const same = defOf(hook('same', { bounce: { type: 'vec3f', format: 'unorm8x4' } }), 3);
  const { data } = buildHookStreams(meshes, arena, [small, wide, same]);
  assert.equal(data.get(1)![0]!.byteLength, 8 * 4);
  assert.equal(data.get(2)![0]!.byteLength, 8 * 12);
  assert.equal(data.get(3), data.get(1), 'one stream for the two');
  // float32 and stored bytes give the same stream bytes.
  assert.deepEqual([...data.get(1)![0]!], [...BYTES, ...BYTES]);
  const floats = new Float32Array(data.get(2)![0]!.buffer);
  floats.forEach((v, i) => assert.ok(Math.abs(v - BOUNCE[i % 12]) <= 0.5 / 255 + 1e-6, `value ${i}`));
  const short = { ...meshes[1], attributes: [{ ...meshes[1].attributes![0], data: new Uint8Array(3) }] };
  assert.throws(() => buildHookStreams([short], buildMeshArena([short], 1).tables, [small]).data.get(1)![0]!.byteLength.toFixed());
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a scene's streams take 4 bytes a vertex for unorm8x4 and are bound in that format`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const engine = await createEngine(gpu !== null ? gpu.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
    try {
      const sizes: [string, number][] = [];
      if (gpu !== null) {
        const dev = gpu.device() as unknown as { createBuffer(d: GPUBufferDescriptor): unknown };
        const create = dev.createBuffer.bind(dev);
        dev.createBuffer = (d) => { if (/stream/.test(String(d.label))) sizes.push([String(d.label), d.size]); return create(d); };
      }
      const content: SceneContent = {
        textures: [], meshes: [wall()], materials: [{ name: 'a', hook: 'one' }, { name: 'b', hook: 'two' }],
        statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 0, materials: [1], position: [1, 0, 0] }], lights: [],
      };
      const attributes = { bounce: { type: 'vec3f', format: 'unorm8x4' } } as const;
      const scene = await engine.createScene(content, { hooks: [hook('one', attributes), hook('two', attributes)] });
      engine.frame(scene, engine.createCamera(), 0);
      if (gpu !== null) assert.deepEqual(sizes, [['hook one stream static', 16]]);
      else assert.ok(gl!.named('vertexAttribPointer').some((c) => c[1] === 6 && c[2] === 4 && c[3] === 0x1401 && c[4] === true && c[5] === 4));
      scene.destroy();
    } finally {
      engine.destroy();
      gpu?.restore();
    }
  });
}

test('the packer keeps a named format, and normalized bytes as unorm8x4; the loader refuses a damaged one', async () => {
  const g = new GltfBuilder();
  const attributes = {
    POSITION: g.accessor(QUAD.positions, 'VEC3', { minMax: true }),
    _bounce: g.accessor(BOUNCE, 'VEC3'),
    _wet: g.accessor([0, 51, 102, 255], 'SCALAR', { componentType: 5121, normalized: true }),
  };
  const prim = { attributes, material: g.material({ name: 'm' }), indices: g.accessor(QUAD.indices, 'SCALAR', { componentType: 5125 }) };
  g.scene([g.node({ name: 'n', mesh: g.mesh({ name: 'mesh', primitives: [prim] }) })]);
  const bytes = g.glb();
  const build = (names: string[]) => buildPack([{ file: 'a.glb', bytes, attributes: names }], { codecs: nodeCodecs });

  const r = await build(['bounce:unorm8x4', 'wet']);
  const toc = r.toc.meshes[0];
  assert.deepEqual(toc.attributes!.map((a) => [a.name, a.size, a.format, r.toc.sections[a.section].rawLength]), [['bounce', 3, 'unorm8x4', 16], ['wet', 1, 'unorm8x4', 16]]);
  const loaded = await (await openPack(r.bytes)).mesh(0);
  assert.deepEqual(loaded.attributes!.map((a) => a.format), ['unorm8x4', 'unorm8x4']);
  // The packer may reorder vertices: the sets of values are those given.
  const sorted = (a: ArrayLike<number>) => Array.from(a, (v) => Math.round(v * 255)).sort((x, y) => x - y);
  assert.deepEqual(sorted(attributeValues(loaded, 'bounce')!), sorted(BOUNCE));
  assert.deepEqual(sorted(attributeValues(loaded, 'wet')!), [0, 51, 102, 255]);

  // Without a format, float32 values stay float32 and the pack says nothing of it.
  const plain = (await build(['bounce'])).toc.meshes[0].attributes![0];
  assert.ok(!('format' in plain));
  assert.equal((await build(['wet:float32'])).toc.meshes[0].attributes![0].format, undefined);
  await assert.rejects(async () => build(['bounce:float16x2']), /attribute 'bounce' has 3 values a vertex, more than the 2 of float16x2/);
  await assert.rejects(async () => build(['bounce:rgb']), /has format "rgb"/);

  const damaged = (change: (a: { format?: string }) => void) => {
    const copy = structuredClone(r.toc);
    change(copy.meshes[0].attributes![0] as { format?: string });
    return () => validatePackToc(copy, 64);
  };
  assert.throws(damaged((a) => { a.format = 'unorm10'; }), /meshes\[0\]\.attributes\[0\]\.format.*'bounce' has format "unorm10".*newer engine/);
  assert.throws(damaged((a) => { a.format = 'float16x4'; }), /meshes\[0\]\.attributes\[0\]\.section.*holds 16 bytes, expected 4 × 8/);
  assert.throws(damaged((a) => { delete a.format; }), /holds 16 bytes, expected 4 × 12/);
});
