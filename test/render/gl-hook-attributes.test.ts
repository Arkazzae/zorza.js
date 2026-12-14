// Hooks that read mesh vertex attributes on WebGL 2 (src/render/gl/scene.ts, the shared hook-streams.ts): the refusals
// of a mesh without the attributes at createScene, spawn and setMaterial, as on WebGPU (hook-attributes.test.ts), and
// the stream a packed mesh's application attribute fills, equal to the one of the same mesh built in code.
// examples/hook-render-check?backend=webgl2 holds the GPU side to twins.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { GltfBuilder } from '../pack/fixtures.ts';

const BEND: HookDesc = {
  name: 'bend', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend, 0.0), v.normal, v.tangent); }',
  maxDisplacement: 1, castShadows: true, attributes: { overlay: 'vec3f', bend: 'f32' },
};

function strip(name: string, attributes: { name: string; size: 1 | 2 | 3 | 4 }[]) {
  const values = (size: number) => Array.from({ length: 4 * size }, (_, k) => Math.floor(k / size) * 10 + (k % size));
  return buildMesh({
    name, positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], uvs: [0, 0, 1, 0, 0, 1, 1, 1], indices: [0, 1, 2, 1, 3, 2], material: 0,
    ...(attributes.length > 0 ? { attributes: attributes.map((a) => ({ ...a, values: values(a.size) })) } : {}),
  });
}

async function gl() {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  return { fake, engine };
}

test('webgl2: createScene, spawn and setMaterial refuse a mesh without the attributes, as on WebGPU', async () => {
  const { fake, engine } = await gl();
  try {
    const ground = buildMesh({ name: 'ground', positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
    const flag = { ...strip('flag', [{ name: 'extra', size: 2 }, { name: 'bend', size: 1 }, { name: 'overlay', size: 3 }]), submeshes: [{ firstIndex: 0, indexCount: 6, material: 1 }] };
    const bare = strip('bare', []);
    const content = (meshes: unknown[], statics: unknown[]): SceneContent => ({
      meshes, materials: [{ name: 'ground' }, { name: 'flag', hook: 'bend' }], statics,
      lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], castShadows: true }],
    }) as SceneContent;
    const scene = await engine.createScene(content([ground, flag, bare], [{ mesh: 1, position: [0, 0, 0] }]), { hooks: [BEND] });
    assert.throws(() => scene.spawn(2, { materials: [1] }), /spawn: material 1 \(flag\) has a hook that reads vertex attributes mesh 2 does not have/);
    const h = scene.spawn(2);
    assert.throws(() => scene.setMaterial(h, 1), /setMaterial: material 1 \(flag\) on mesh 2 submesh 0: its hook reads vertex attributes the mesh does not have/);
    assert.ok(scene.isAlive(scene.spawn(1)), 'the mesh with them spawns');
    engine.frame(scene, engine.createCamera(), 0);
    scene.destroy();
    await assert.rejects(engine.createScene(content([ground, flag, bare], [{ mesh: 2, materials: [1], position: [0, 0, 0] }]), { hooks: [BEND] }),
      /static 0: material 1 \(flag\): hook 'bend' reads vertex attribute overlay \(vec3f\), which mesh bare does not have/);
    const wrong = { ...strip('wrong', [{ name: 'bend', size: 2 }, { name: 'overlay', size: 3 }]), submeshes: [{ firstIndex: 0, indexCount: 6, material: 1 }] };
    await assert.rejects(engine.createScene(content([ground, wrong], []), { hooks: [BEND] }),
      /mesh 1 \(wrong\): material 1 \(flag\): hook 'bend' reads vertex attribute bend as f32, but mesh wrong has it with 2 values a vertex/);
  } finally {
    engine.destroy();
  }
  assert.deepEqual(fake.misuse, []);
});

/** The bytes each buffer upload of a scene with one hooked static of `mesh` carries, in order. */
async function uploads(mesh: unknown): Promise<string[]> {
  const { fake, engine } = await gl();
  try {
    fake.calls.length = 0;
    const scene = await engine.createScene({
      meshes: [mesh], materials: [{ name: 'reed', hook: 'sway' }], statics: [{ mesh: 0, position: [0, 0, 0] }],
    } as SceneContent, {
      hooks: [{
        name: 'sway', maxDisplacement: 1, attributes: { bend: 'f32' },
        wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(v.attributes.bend, 0.0, 0.0), v.normal, v.tangent); }',
      }],
    });
    engine.frame(scene, engine.createCamera(), 0);
    const out = fake.named('bufferData').concat(fake.named('bufferSubData')).map((c) => {
      const data = c.find((x) => ArrayBuffer.isView(x)) as ArrayBufferView | undefined;
      return data === undefined ? '' : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('hex');
    });
    scene.destroy();
    return out;
  } finally {
    engine.destroy();
  }
}

test('webgl2: a packed mesh\'s application attribute fills the hook\'s stream as the same mesh built in code does', async () => {
  const positions = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], normals = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs = [0, 1, 1, 1, 1, 0, 0, 0];
  const bend = [0, 0.25, 0.75, 1], indices = [0, 1, 2, 0, 2, 3];
  const g = new GltfBuilder();
  g.scene([g.node({ mesh: g.mesh({ name: 'reed', primitives: [{
    attributes: {
      POSITION: g.accessor(positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(normals, 'VEC3'), TEXCOORD_0: g.accessor(uvs, 'VEC2'),
      _bend: g.accessor(bend, 'SCALAR'),
    },
    indices: g.accessor(indices, 'SCALAR', { componentType: 5123 }),
  }] }) })]);
  const packed = (await (await openPack(buildPack([{ file: 'reed.glb', bytes: g.glb(), attributes: ['bend'] }], { codecs: nodeCodecs }).bytes)).content()).meshes[0];
  assert.deepEqual(packed.attributes?.map((a) => a.name), ['bend']);
  const built = buildMesh({ name: 'reed', positions, normals, uvs, indices, attributes: [{ name: 'bend', size: 1, values: bend }] });
  const a = await uploads(packed), b = await uploads(built);
  // The stream: the uploads that carry the four bend values as float32.
  const stream = Buffer.from(new Float32Array(bend).buffer).toString('hex');
  assert.ok(a.some((x) => x.includes(stream)), 'the packed mesh\'s stream');
  assert.ok(b.some((x) => x.includes(stream)), 'the built mesh\'s stream');
  assert.deepEqual(a.filter((x) => x.includes(stream)), b.filter((x) => x.includes(stream)), 'the same stream bytes');
});
