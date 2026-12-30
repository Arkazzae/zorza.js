// A streamed level with statics of unequal or mirrored scale: the stream target bakes a copy of the mesh for each
// distinct pair of mesh and scale (render/scaled-statics.ts) and places it at scale 1. Expected vertices are the
// source's times the scale, worked out here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { openPack, packLevel } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { bakeScaledStatics, needsBake } from '../../src/render/scaled-statics.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { createSceneStreamTarget } from '../../src/scene/stream-scene.ts';
import { createWorldStreamer, distancePolicy } from '../../src/scene/streaming.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { until } from '../support/until.ts';

const POSITIONS = [0, 0, 0, 2, 0, 0, 0, 1, 0];
const triangle = () => buildMesh({ name: 'wall', positions: POSITIONS, indices: [0, 1, 2], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 0, 1] });

function decoded(m: ReturnType<typeof triangle>) {
  return decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
}

/** The z of the face normal of triangle 0: the side it winds toward. */
function winding(m: ReturnType<typeof triangle>): number {
  const d = decoded(m), at = new Uint16Array(m.indices.slice().buffer);
  const p = (i: number) => d.positions.subarray(at[i] * 3, at[i] * 3 + 3);
  const [a, b, c] = [p(0), p(1), p(2)];
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

test('one baked copy for each pair of mesh and scale, mirrored ones turned over; uniform statics stay', async () => {
  const mesh = triangle(), position = [5, 0, 0];
  const level = {
    meshes: [mesh],
    statics: [
      { mesh: 0, position, scale: [3, 1, 1] }, { mesh: 0, scale: [3, 1, 1] }, { mesh: 0, scale: [-1, 1, 1] },
      { mesh: 0, scale: 2 }, { mesh: 0, scale: [2, 2, 2] },
    ],
  };
  assert.equal(needsBake(level), true);
  assert.equal(needsBake({ meshes: [mesh], statics: [{ mesh: 0, scale: 2 }, { mesh: 0 }] }), false);
  const out = await bakeScaledStatics(level, 4, new AbortController().signal);
  assert.equal(out.meshes.length, 3);
  assert.deepEqual(out.statics.map((s) => [s.mesh, s.scale]), [[1, 1], [1, 1], [2, 1], [0, 2], [0, [2, 2, 2]]]);
  assert.equal(out.statics[0].position, position);
  for (const [copy, sx] of [[1, 3], [2, -1]] as const) {
    const d = decoded(out.meshes[copy]);
    for (let v = 0; v < 3; v++) {
      assert.ok(Math.abs(d.positions[v * 3] - POSITIONS[v * 3] * sx) < 1e-3, `x of vertex ${v} under ${sx}`);
      assert.ok(Math.abs(d.positions[v * 3 + 1] - POSITIONS[v * 3 + 1]) < 1e-3);
      assert.ok(Math.abs(d.normals[v * 3 + 2] - 1) < 0.01, 'the normal stays +z under a mirror in x');
    }
    assert.ok(winding(out.meshes[copy]) > 0, `copy ${copy} still faces its normal`);
  }
  // The source is as it was.
  assert.ok(winding(mesh) > 0 && Math.abs(decoded(mesh).positions[3] - 2) < 1e-3);
});

test('mirroring a Buffer view turns over only the copy, leaving the source and its header intact', async () => {
  for (const indexFormat of ['uint16', 'uint32'] as const) {
    const ArrayType = indexFormat === 'uint16' ? Uint16Array : Uint32Array;
    const bytes = Buffer.alloc(64);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i;
    const indices = bytes.subarray(32, 32 + 3 * ArrayType.BYTES_PER_ELEMENT);
    indices.set(new Uint8Array(new ArrayType([0, 1, 2]).buffer));
    const before = Buffer.from(bytes);
    const level = { meshes: [{ ...triangle(), indices, indexFormat }], statics: [{ mesh: 0, scale: [-1, 1, 1] }] };
    const out = await bakeScaledStatics(level, 4, new AbortController().signal);
    const copy = out.meshes[1].indices;
    assert.deepEqual(bytes, before);
    assert.deepEqual([...new ArrayType(copy.buffer, copy.byteOffset, 3)], [0, 2, 1]);
  }
});

test('125 stretched placements of one mesh in 5 scales make 5 copies', async () => {
  const scales = [[2, 1, 1], [1, 2, 1], [1, 1, 2], [-1, 1, 1], [-2, -2, -2]];
  const level = { meshes: [triangle()], statics: Array.from({ length: 125 }, (_, i) => ({ mesh: 0, position: [i, 0, 0], scale: scales[i % 5] })) };
  const out = await bakeScaledStatics(level, 4, new AbortController().signal);
  assert.equal(out.meshes.length, 6);
  assert.deepEqual(out.statics.map((s) => s.mesh), Array.from({ length: 125 }, (_, i) => 1 + (i % 5)));
});

test('a mesh flagged for stretching loses the flag, which an edit refuses', async () => {
  const mesh = { ...triangle(), stretch: true }, level = { meshes: [mesh], statics: [{ mesh: 0 }, { mesh: 0, scale: [1, 2, 1] }] };
  assert.equal(needsBake({ ...level, statics: [{ mesh: 0 }] }), true);
  const out = await bakeScaledStatics(level, 4, new AbortController().signal);
  assert.deepEqual(out.meshes.map((m) => 'stretch' in m), [false, false]);
  assert.deepEqual(out.statics.map((s) => s.mesh), [0, 1]);
  assert.equal(mesh.stretch, true, 'the source is as it was');
});

test('normals take the inverse transpose, tangent signs follow the mirror and the winding turns with it', async () => {
  // A tilted triangle: its normal and tangent have all three components, so a wrong matrix shows.
  const n = [1, 2, 2].map((x) => x / 3), t = [2, 1, -2].map((x) => x / 3);
  const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const u = cross(n, t);
  const mesh = buildMesh({ name: 'tilted', positions: [0, 0, 0, ...t, ...u], indices: [0, 1, 2], normals: [...n, ...n, ...n], uvs: [0, 0, 1, 0, 0, 1] });
  const before = decoded(mesh);
  const unit = (a: number[]) => a.map((x) => x / Math.hypot(...a));
  for (const s of [[3, 1, 2], [-1, 1, 1], [-1, -2, 1], [-1, -1, -1], [-2, -3, -4]]) {
    const out = await bakeScaledStatics({ meshes: [mesh], statics: [{ mesh: 0, scale: s }] }, 4, new AbortController().signal);
    const copy = out.meshes[1], d = decoded(copy), at = new Uint16Array(copy.indices.slice().buffer);
    const odd = s.filter((x) => x < 0).length % 2 === 1;
    const normal = unit(n.map((x, k) => x / s[k]));
    const tangent = unit([...before.tangents.subarray(0, 3)].map((x, k) => x * s[k]));
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(d.normals[k] - normal[k]) < 0.01, `normal ${k} under ${s}: ${d.normals[k]} for ${normal[k]}`);
      assert.ok(Math.abs(d.tangents[k] - tangent[k]) < 0.01, `tangent ${k} under ${s}`);
    }
    // The bitangent w·(n × t) is carried through the map like a direction of the surface.
    const bitangent = cross(n, [...before.tangents.subarray(0, 3)]).map((x, k) => x * before.tangents[3] * s[k]);
    const sign = Math.sign(cross(normal, tangent).reduce((sum, x, k) => sum + x * bitangent[k], 0));
    assert.equal(Math.sign(d.tangents[3]), sign, `tangent sign under ${s}`);
    assert.equal(Math.sign(d.tangents[3]), odd ? -Math.sign(before.tangents[3]) : Math.sign(before.tangents[3]));
    // The face, wound as the indices say, looks the way its normal does.
    const p = (i: number) => [...d.positions.subarray(at[i] * 3, at[i] * 3 + 3)];
    const [a, b, c] = [p(0), p(1), p(2)];
    const face = unit(cross(b.map((x, k) => x - a[k]), c.map((x, k) => x - a[k])));
    assert.ok(face.reduce((sum, x, k) => sum + x * normal[k], 0) > 0.99, `winding under ${s}`);
    assert.deepEqual([...at], odd ? [0, 2, 1] : [0, 1, 2]);
  }
});

test('a swap given up while the copies are baked makes nothing', async () => {
  const stop = new AbortController();
  stop.abort();
  const level = { meshes: [triangle()], statics: [{ mesh: 0, scale: [3, 1, 1] }] };
  await assert.rejects(bakeScaledStatics(level, 0, stop.signal));
});

function walls(options: object): Uint8Array {
  const g = new GltfBuilder();
  const material = g.material({ name: 'wall' });
  const attributes = {
    POSITION: g.accessor([-1, -1, 0, 1, -1, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TEXCOORD_0: g.accessor([0, 1, 1, 1, 0, 0], 'VEC2'),
  };
  const mesh = g.mesh({ primitives: [{ attributes, material, indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }) }] });
  g.scene([g.node({ mesh, translation: [-4, 0, 0] }), g.node({ mesh, scale: [-1, 1, 1] }), g.node({ mesh, translation: [4, 0, 0], scale: [3, 1, 1] })]);
  return buildPack([{ file: 'level.glb', bytes: g.glb(), ...options }], { codecs: nodeCodecs }).bytes;
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a packed level with a stretched and a mirrored node streams in, is picked, and goes again`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = fake !== null ? null : createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 32, maxCombinedTextureImageUnits: 64 });
    const errors: string[] = [];
    const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: (m) => void errors.push(m) });
    try {
      const ground = buildMesh({ name: 'ground', positions: [-1, -5, -1, 1, -5, -1, 1, -5, 1], indices: [0, 1, 2] });
      const scene = await engine.createScene({ meshes: [{ ...ground, pick: true }], statics: [{ mesh: 0 }], materials: [{ name: 'ground' }] }, { editable: true, maxInstances: 64 });
      const camera = engine.createCamera(), target = createSceneStreamTarget(scene), failures: string[] = [];
      const bytes = walls({ statics: () => ({ lightMask: 1 }) });
      const streamer = createWorldStreamer({
        regions: [{ name: 'r', min: [-6, -2, -2], max: [6, 2, 2], levels: 1 }], policy: distancePolicy([100]), target,
        source: { async load() {
          const level = await packLevel(await openPack(bytes), [{ model: 'level', position: [0, 0, 0] }]);
          return { ...level, meshes: level.meshes.map((m) => ({ ...m, pick: true })) };
        }, uploadBytes: (c) => target.uploadBytes(c) },
        onError: (_region, _level, e) => void failures.push(String(e)),
      });
      let now = 0;
      const run = (done: () => boolean): Promise<boolean> => until(done, () => {
        streamer.update(camera, 48, 1 / 20);
        engine.frame(scene, camera, now += 16);
      });
      await run(() => streamer.drawn(0) === 0);
      assert.deepEqual([streamer.drawn(0), failures], [0, []]);
      const placed = target.placement(0)!;
      // The source mesh, a copy for the mirrored wall and one for the long one.
      assert.equal(placed.meshes.length, 3);
      assert.equal(placed.staticCount, 3);
      // x 6.5 is inside the wall three times as long (4 ± 3) and outside the unscaled one; its node is the third.
      const hit = createMeshHit();
      assert.equal(scene.pick([6.1, -0.9, 5, 0, 0, -1], hit), true);
      assert.equal(hit.staticIndex >= placed.firstStatic && hit.staticIndex < placed.firstStatic + 3, true);
      assert.equal(hit.sourceNode, 2);
      camera.position.set([0, 0, 1000]);
      await run(() => streamer.drawn(0) < 0);
      assert.equal(streamer.drawn(0), -1);
      assert.deepEqual(target.retained, { meshes: [], textures: [], materials: [] });
      assert.equal(scene.pick([6.1, -0.9, 5, 0, 0, -1], hit), false);
      assert.deepEqual(errors, []);
      streamer.destroy();
    } finally {
      engine.destroy();
      fake?.restore();
    }
  });
}
