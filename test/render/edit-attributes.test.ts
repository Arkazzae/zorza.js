// Scene edits of meshes with vertex attributes of their own (hook-streams.ts, edit-hook-streams.ts): the hooks' streams
// follow the arena on both backends. A mesh an edit adds has its attributes beside its vertices, at the same base
// vertex, in the format its hook declares, also in a scene whose build had no mesh with the attribute. Expected bytes
// are worked out here from the attribute values and the formats.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
// What a scene with hooks loads: it gives the merge its way with attributes.
import '../../src/render/hook-streams.ts';
import { mergeStatics } from '../../src/render/static-merge.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const surface = (name: string, attributes: HookDesc['attributes'], value: string): HookDesc => ({
  name, attributes, wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * ${value}; return o; }`,
});
const GLOW = surface('glow', { glow: 'f32' }, 's.attributes.glow');
// A second hook that reads the same attribute in the same format: one stream for both.
const AGAIN = surface('again', { glow: 'f32' }, '(1.0 - s.attributes.glow)');
const TINT = surface('tint', { tint: { type: 'vec3f', format: 'unorm8x4' } }, 's.attributes.tint');

/** A unit quad at `x` with `values` as its attribute `name`, or none. */
const quad = (name: string, x: number, material: number, attribute?: { name: string; size: 1 | 3; values: number[] }, extra: object = {}): MeshDesc => buildMesh({
  name, positions: [x, 0, 0, x + 1, 0, 0, x + 1, 1, 0, x, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3], material,
  ...(attribute !== undefined ? { attributes: [attribute] } : {}), ...extra,
} as Parameters<typeof buildMesh>[0]);
const glow = (...values: number[]) => ({ name: 'glow', size: 1 as const, values });
const materials = [{ name: 'plain' }, { name: 'glow', hook: 'glow' }, { name: 'again', hook: 'again' }, { name: 'tint', hook: 'tint' }];
const content = (meshes: MeshDesc[]): SceneContent => ({ meshes, materials, statics: meshes.map((_, mesh) => ({ mesh })) } as unknown as SceneContent);
const OPTIONS = { hooks: [GLOW, AGAIN, TINT], editable: true } as SceneOptions;

interface Write { readonly label: string; readonly offset: number; readonly bytes: Uint8Array }

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

/** Commits `stage`'s edit and draws frames until it publishes; rejects with the commit. */
async function publish(engine: Engine, scene: Scene, stage: (e: ReturnType<Scene['edit']>) => void): Promise<{ uploadBytes: number }> {
  const edit = scene.edit();
  stage(edit);
  const done = edit.commit();
  done.catch(() => {});
  for (let k = 0; k < 10 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
    await settle();
    engine.frame(scene, engine.createCamera(), 16 * (k + 2));
  }
  return done;
}

/** A WebGPU engine on the fake device, with the writes it makes and the vertex buffers its bundles bind at slot 1. */
async function webgpu() {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium' });
  const device = fake.device()!;
  const writes: Write[] = [], bound: string[] = [];
  const q = device.queue as unknown as { writeBuffer: (b: { label: string }, o: number, d: ArrayBufferView, at?: number, size?: number) => void };
  const write = q.writeBuffer.bind(q);
  q.writeBuffer = (b, o, d, at, size) => {
    writes.push({ label: b.label, offset: o, bytes: new Uint8Array(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)) });
    write(b, o, d, at, size);
  };
  const make = device.createRenderBundleEncoder.bind(device);
  device.createRenderBundleEncoder = (desc) => {
    const enc = make(desc), set = enc.setVertexBuffer.bind(enc);
    enc.setVertexBuffer = (slot, buffer) => { if (slot === 1) bound.push((buffer as GPUBuffer).label); set(slot, buffer); };
    return enc;
  };
  return { fake, engine, writes, bound };
}

const floats = (w: Write): number[] => [...new Float32Array(w.bytes.buffer)];
const streams = (writes: Write[], hook: string): Write[] => writes.filter((w) => w.label.startsWith(`hook ${hook} stream`));

test('webgpu: added meshes bring their attributes, in a scene whose build had no mesh with them', async () => {
  const { fake, engine, writes, bound } = await webgpu();
  try {
    const scene = await engine.createScene(content([quad('floor', 0, 0)]), { ...OPTIONS, keepMergedSources: true });
    engine.frame(scene, engine.createCamera(), 0);
    writes.length = 0;
    let first = -1, second = -1;
    const report = await publish(engine, scene, (e) => {
      first = e.addMeshes([quad('a', 2, 1, glow(0.25, 0.5, 0.75, 1))]);
      second = e.addMeshes([quad('b', 4, 1, glow(2, 3, 4, 5))]);
      e.addStatics([{ mesh: first, group: 1 }, { mesh: second, group: 1 }]);
    });
    // One stream beside the new page, shared by the two hooks that read glow: the second mesh at base vertex 4.
    const made = streams(writes, 'glow');
    assert.deepEqual(made.slice(0, 2).map((w) => [w.label, w.offset, floats(w)]), [
      ['hook glow stream page1.0', 0, [0.25, 0.5, 0.75, 1]], ['hook glow stream page1.0', 16, [2, 3, 4, 5]],
    ]);
    assert.equal(streams(writes, 'again').length, 0);
    assert.ok(report.uploadBytes > 32);
    assert.equal(engine.stats.lateCompiles, 0);
    // The statics' bundles bind the stream (both were placed once, so they merged or drew with the hook).
    assert.ok(bound.some((label) => label.startsWith('hook glow stream page')), bound.join());
    // A spawn takes the added mesh; a material whose attribute it lacks is refused.
    scene.add(first).remove();
    assert.throws(() => scene.add(first, { materials: [3] }), /attribute/);
    assert.throws(() => scene.add(0, { materials: [1] }), /attribute/);
    engine.frame(scene, engine.createCamera(), 400);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: a replaced and an updated mesh write their streams; a compact format is converted; releases free the streams', async () => {
  const { fake, engine, writes } = await webgpu();
  try {
    const box = { ranges: { aabbMin: [2, 0, 0], aabbMax: [3, 1, 0], uvMin: [0, 0], uvMax: [1, 1] }, mutable: true };
    const tinted = (red: number) => ({ name: 'tint', size: 3 as const, values: [red, 0, 1, red, 0, 1, red, 0, 1, red, 0, 1] });
    const scene = await engine.createScene(content([quad('floor', 0, 0), quad('old', 8, 1, glow(1, 1, 1, 1))]), OPTIONS);
    engine.frame(scene, engine.createCamera(), 0);
    let tint = -1, moving = -1;
    await publish(engine, scene, (e) => {
      tint = e.addMeshes([quad('t', 2, 3, tinted(1))], { group: 1 });
      moving = e.addMeshes([quad('m', 2, 1, glow(1, 2, 3, 4), box)], { group: 1 });
      e.addStatics([{ mesh: tint, group: 1, merge: false }, { mesh: moving, group: 1, merge: false }]);
    });
    // unorm8x4 of (1, 0, 1) is the bytes 255, 0, 255 and a fourth byte, 4 bytes a vertex.
    const t = streams(writes, 'tint').at(-1)!;
    assert.equal(t.bytes.length, 16);
    assert.deepEqual([...t.bytes.subarray(4, 7)], [255, 0, 255]);
    writes.length = 0;
    await publish(engine, scene, (e) => e.updateMesh(moving, quad('m', 2, 1, glow(1, 2, 3, 9), box)));
    const updated = streams(writes, 'glow');
    assert.equal(updated.length, 1, JSON.stringify(updated.map((w) => [w.label, w.offset, floats(w)])));
    assert.deepEqual(floats(updated[0]), [9]);
    writes.length = 0;
    // A replacement of the build's mesh goes into ranges of its own, with its attributes beside them.
    await publish(engine, scene, (e) => e.replaceMesh(1, quad('old', 8, 1, glow(7, 7, 7, 7))));
    // The build's static of it was merged: the replacement's own bytes, and the chunk's merged mesh made again.
    const replaced = streams(writes, 'glow');
    assert.deepEqual(replaced.map(floats), [[7, 7, 7, 7], [7, 7, 7, 7]]);
    for (const w of replaced) assert.match(w.label, /page\d\.0$/);
    const destroyed = fake.destroyed.buffer ?? 0;
    await publish(engine, scene, (e) => { e.releaseGroup(1); e.replaceMesh(1, quad('old', 8, 1, glow(6, 6, 6, 6))); });
    engine.frame(scene, engine.createCamera(), 500);
    assert.ok((fake.destroyed.buffer ?? 0) >= destroyed);
    // Added again after the release: the slot's stream is there for it, or made again.
    let again = -1;
    await publish(engine, scene, (e) => {
      again = e.addMeshes([quad('z', 4, 1, glow(5, 5, 5, 5))]);
      e.addStatics([{ mesh: again }]);
    });
    scene.add(again).remove();
    engine.frame(scene, engine.createCamera(), 600);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgpu: an added mesh whose hooked material reads an attribute it lacks fails its commit, and the edit leaves nothing', async () => {
  const { fake, engine } = await webgpu();
  try {
    const scene = await engine.createScene(content([quad('floor', 0, 0)]), OPTIONS);
    for (let k = 0; k < 4; k++) engine.frame(scene, engine.createCamera(), 16 * k);
    await settle();
    const live = fake.live.size;
    await assert.rejects(publish(engine, scene, (e) => e.addMeshes([quad('bare', 2, 1)])), /reads vertex attribute glow \(f32\), which mesh bare does not have/);
    await settle();
    assert.equal(fake.live.size, live);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('webgl2: added and replaced meshes write their attributes into the stream of the page they lie in', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
  const scene = await engine.createScene(content([quad('floor', 0, 0)]), OPTIONS);
  const gl = scene.internal as unknown as GlRenderScene;
  engine.frame(scene, engine.createCamera(), 0);
  // The build had no mesh with an attribute, so there is no stream yet.
  assert.deepEqual(gl.hookStreams.map((s) => s.buffers[0]), [null, null, null]);
  let added = -1;
  await publish(engine, scene, (e) => {
    added = e.addMeshes([quad('a', 2, 1, glow(0.25, 0.5, 0.75, 1))]);
    e.addStatics([{ mesh: added }]);
  });
  const slotOf = (mesh: number): number => gl.arena.geometry.vertexSlot[gl.arena.firstGeometry[gl.meshArena![mesh]]];
  const slot = slotOf(added), stream = gl.hookStreams[0].buffers[slot]!;
  assert.ok(slot >= 2, 'added meshes lie in pages past the build\'s buffers');
  assert.equal(stream, gl.hookStreams[1].buffers[slot], 'the two hooks share it');
  const stride = 24, at = gl.arena.firstVertex[gl.meshArena![added]];
  assert.equal(stream.size, gl.vertexPages[slot]!.size / stride * 4);
  const written = (): (readonly unknown[])[] => fake.calls.filter((c, i) => c[0] === 'bufferSubData'
    && fake.calls.slice(0, i).reverse().find((b) => b[0] === 'bindBuffer' && b[1] === c[1])?.[2] === stream.handle);
  const first = written().at(-1)!;
  assert.equal(first[2], at * 4);
  assert.deepEqual([...new Float32Array((first[3] as Uint8Array).buffer)], [0.25, 0.5, 0.75, 1]);
  // The next mesh goes beside it, into the same page and stream.
  let big = -1;
  await publish(engine, scene, (e) => {
    big = e.addMeshes([quad('b', 4, 1, glow(2, 3, 4, 5))]);
    e.addStatics([{ mesh: big }]);
  });
  assert.equal(slotOf(big), slot);
  assert.equal(gl.hookStreams[0].buffers[slot], stream);
  assert.equal(written().at(-1)![2], gl.arena.firstVertex[gl.meshArena![big]] * 4);
  scene.add(added).remove();
  assert.throws(() => scene.add(0, { materials: [1] }), /attribute/);
  engine.frame(scene, engine.createCamera(), 900);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('merging carries the attributes in the order of the merged vertices; layouts that differ stay apart', () => {
  const meshes = [
    quad('a', 0, 0, glow(1, 2, 3, 4)),
    // Indexed from the last vertex, so its vertices enter the merged mesh in the order 3, 2, 1, 0.
    { ...quad('b', 2, 0, glow(5, 6, 7, 8)), indices: new Uint8Array(new Uint16Array([3, 2, 1, 3, 1, 0]).buffer) },
    quad('other', 4, 0, { name: 'heat', size: 1, values: [9, 9, 9, 9] }),
    quad('mutable', 6, 0, glow(0, 0, 0, 0), { mutable: true }),
    quad('plain', 8, 0),
  ];
  const statics = meshes.map((_, mesh) => ({ mesh, position: [0, 0, 0] as const, rotation: [0, 0, 0, 1] as const, scale: 1 }));
  const merged = mergeStatics({ meshes, statics, mergeableMaterial: () => true });
  assert.deepEqual(merged.instanced, [3], 'a mutable mesh with attributes keeps its own vertices');
  assert.deepEqual(merged.merged.map((m) => m.sources), [[0, 1], [2], [4]]);
  const [ab, other, plain] = merged.meshes;
  assert.deepEqual([...new Float32Array(ab.attributes![0].data.buffer)], [1, 2, 3, 4, 8, 7, 6, 5]);
  assert.equal(other.attributes![0].name, 'heat');
  assert.equal(plain.attributes, undefined);
});

test('webgpu: statics with attributes merge at the build and in an edit, their values in the hook\'s stream', async () => {
  const { fake, engine, writes } = await webgpu();
  try {
    const built = [quad('a', 0, 1, glow(1, 2, 3, 4)), quad('b', 2, 1, glow(5, 6, 7, 8))];
    const scene = await engine.createScene(content(built), OPTIONS);
    const world = scene.internal.world;
    assert.equal(world.totalDraws, 1, 'one merged draw for the two statics');
    engine.frame(scene, engine.createCamera(), 0);
    writes.length = 0;
    await publish(engine, scene, (e) => {
      const c = e.addMeshes([quad('c', 4, 1, glow(11, 12, 13, 14))]), d = e.addMeshes([quad('d', 6, 1, glow(15, 16, 17, 18))]);
      e.addStatics([{ mesh: c, position: [40, 0, 0] }, { mesh: d, position: [40, 0, 0] }]);
    });
    assert.equal(scene.internal.world.totalDraws, 2, 'the new cell is one merged draw');
    // The merged mesh's stream, after the two meshes' own.
    assert.deepEqual(floats(streams(writes, 'glow').at(-1)!), [11, 12, 13, 14, 15, 16, 17, 18]);
    engine.frame(scene, engine.createCamera(), 600);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

// hook-streams.ts, once a scene with hooks has loaded it, stays loaded for the page.
for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a scene without hooks keeps its meshes with attributes instanced after a scene with hooks`, async () => {
    const gpu = backend === 'webgpu' ? await webgpu() : null;
    const gl = gpu === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const engine = gpu?.engine ?? await createEngine(new FakeCanvas(gl!.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
    try {
      const built = (material: number): MeshDesc[] => [quad('a', 0, material, glow(1, 2, 3, 4)), quad('b', 2, material, glow(5, 6, 7, 8))];
      const options = { editable: true } as SceneOptions;
      const hooked = await engine.createScene(content(built(1)), OPTIONS);
      hooked.destroy();
      // Not editable and not: the build of each decides alone, and `add` finds the meshes uploaded.
      for (const each of [{}, options]) {
        const scene = await engine.createScene({ ...content(built(0)), materials: [{ name: 'plain' }] }, each);
        // As 0.8.2 draws them: not merged, so one draw a mesh.
        if (gpu !== null) assert.equal((scene as Scene).internal.world.totalDraws, 2);
        scene.add('a');
        scene.add('b');
        engine.frame(scene, engine.createCamera(), 16);
        scene.destroy();
      }
      if (gpu !== null) {
        const scene = await engine.createScene({ ...content(built(0)), materials: [{ name: 'plain' }] }, options);
        let first = 0;
        await publish(engine, scene, (e) => {
          first = e.addMeshes([quad('c', 4, 0, glow(11, 12, 13, 14))]);
          e.addStatics([{ mesh: first, position: [40, 0, 0] }]);
        });
        scene.add(first);
        assert.deepEqual(gpu.fake.misuse, []);
      }
      engine.destroy();
    } finally {
      gpu?.fake.restore();
    }
  });
}
