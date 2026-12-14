import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UNORM16_MAX, octDecodeSnorm16 } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, fakePng, grid } from './fixtures.ts';

const DEG = 180 / Math.PI;
type V3 = [number, number, number];

interface Decoded {
  p: V3;
  n: V3;
  t: V3;
  sign: number;
  uv0: [number, number];
  uv1: [number, number];
  joints: number[];
  weights: number[];
}

function decodeAll(vertices: Uint8Array, count: number, skinned: boolean, aabbMin: ArrayLike<number>, aabbMax: ArrayLike<number>, uvMin: ArrayLike<number>, uvMax: ArrayLike<number>): Decoded[] {
  const stride = skinned ? 32 : 24;
  const dv = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength);
  const out: Decoded[] = [];
  for (let v = 0; v < count; v++) {
    const o = v * stride;
    const p = [0, 1, 2].map((c) => aabbMin[c] + (dv.getUint16(o + c * 2, true) / UNORM16_MAX) * (aabbMax[c] - aabbMin[c])) as V3;
    const n: V3 = [0, 0, 0];
    const t: V3 = [0, 0, 0];
    octDecodeSnorm16(dv.getInt16(o + 8, true), dv.getInt16(o + 10, true), n);
    octDecodeSnorm16(dv.getInt16(o + 12, true), dv.getInt16(o + 14, true), t);
    const uv0 = [0, 1].map((c) => uvMin[c] + (dv.getUint16(o + 16 + c * 2, true) / UNORM16_MAX) * (uvMax[c] - uvMin[c])) as [number, number];
    const uv1 = [0, 1].map((c) => dv.getUint16(o + 20 + c * 2, true) / UNORM16_MAX) as [number, number];
    const joints = skinned ? [0, 1, 2, 3].map((c) => dv.getUint8(o + 24 + c)) : [];
    const weights = skinned ? [0, 1, 2, 3].map((c) => dv.getUint8(o + 28 + c)) : [];
    out.push({ p, n, t, sign: dv.getUint16(o + 6, true) > 32767 ? 1 : -1, uv0, uv1, joints, weights });
  }
  return out;
}

function indicesOf(bytes: Uint8Array, count: number, format: string): number[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: count }, (_, i) => (format === 'uint16' ? dv.getUint16(i * 2, true) : dv.getUint32(i * 4, true)));
}

/** The renderer's own decoder must read exactly what ours reads. */
function assertRendererAgrees(m: MeshDesc, out: Decoded[]): void {
  const r = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  for (let v = 0; v < m.vertexCount; v++) {
    const o = out[v];
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(r.positions[v * 3 + c] - o.p[c]) < 1e-6, `position ${v}`);
      assert.ok(Math.abs(r.normals[v * 3 + c] - o.n[c]) < 1e-6, `normal ${v}`);
      assert.ok(Math.abs(r.tangents[v * 4 + c] - o.t[c]) < 1e-6, `tangent ${v}`);
    }
    assert.equal(r.tangents[v * 4 + 3], o.sign, `sign ${v}`);
    for (let c = 0; c < 2; c++) {
      assert.ok(Math.abs(r.uv0[v * 2 + c] - o.uv0[c]) < 1e-6, `uv0 ${v}`);
      assert.ok(Math.abs((r.uv1 as Float32Array)[v * 2 + c] - o.uv1[c]) < 1e-6, `uv1 ${v}`);
    }
    if (m.layout === 'skinned') {
      for (let c = 0; c < 4; c++) {
        assert.equal((r.joints as Uint8Array)[v * 4 + c], o.joints[c]);
        assert.equal(Math.round((r.weights as Float32Array)[v * 4 + c] * 255), o.weights[c]);
      }
    }
  }
}

const dist = (a: number[], b: number[]) => Math.hypot(...a.map((x, i) => x - b[i]));
const angle = (a: number[], b: number[]) => {
  const c = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b));
  return Math.acos(Math.min(1, Math.max(-1, c))) * DEG;
};

/** Static fixture: a grid with TANGENT, normalised-u16 uv0 (interleaved), float uv1, uint8 indices, under a mirrored, rotated, scaled hierarchy. */
function staticFixture(): { glb: Uint8Array; world: (p: number[]) => V3; dir: (v: number[]) => V3; src: ReturnType<typeof grid>; tangents: number[]; uv1: number[]; uv0: number[] } {
  const src = grid(8, 2);
  const count = src.positions.length / 3;
  const tangents: number[] = [];
  const uv1: number[] = [];
  const uv0q: number[] = [];
  for (let i = 0; i < count; i++) {
    tangents.push(1, 0, 0, i % 2 ? -1 : 1);
    uv1.push(src.uvs[i * 2] * 0.5 + 0.25, src.uvs[i * 2 + 1] * 0.5);
    // Tiling uv0 stored as normalised u16 spanning [0, 1]; values k/65535.
    uv0q.push(Math.round(src.uvs[i * 2] * 65535), Math.round(src.uvs[i * 2 + 1] * 65535));
  }
  const g = new GltfBuilder();
  const [pos, nrm, tan, uv] = g.interleaved(count, [
    { values: src.positions, type: 'VEC3' },
    { values: src.normals, type: 'VEC3' },
    { values: tangents, type: 'VEC4' },
    { values: uv0q, type: 'VEC2', componentType: 5123, normalized: true },
  ]);
  g.json.accessors[pos].min = [-1, 0, -1];
  g.json.accessors[pos].max = [1, 0, 1];
  const uv1a = g.accessor(uv1, 'VEC2');
  const idx = g.accessor(src.indices.slice(0, 96), 'SCALAR', { componentType: 5121 }); // first 16 quads (indices < 81 fit uint8)
  const orm = g.texture(g.image(fakePng(64, 64, 1), 'image/png', 'orm'), g.sampler({ wrapS: 33071, wrapT: 33071, minFilter: 9729 }));
  const base = g.texture(g.image(fakePng(256, 128, 2), 'image/png', 'base'));
  const normalTex = g.texture(g.image(fakePng(256, 128, 3), 'image/png', 'normal'));
  const mat = g.material({
    name: 'panel',
    pbrMetallicRoughness: {
      baseColorFactor: [0.5, 0.25, 1, 1],
      baseColorTexture: { index: base, extensions: { KHR_texture_transform: { scale: [2, 2] } } },
      metallicRoughnessTexture: { index: orm },
      metallicFactor: 0.25,
      roughnessFactor: 0.75,
    },
    occlusionTexture: { index: orm, strength: 0.5 },
    normalTexture: { index: normalTex, scale: 0.8 },
    emissiveFactor: [1, 0.5, 0],
    extensions: { KHR_materials_emissive_strength: { emissiveStrength: 4 } },
    alphaMode: 'MASK',
    alphaCutoff: 0.3,
    doubleSided: true,
  });
  const mesh = g.mesh({ name: 'panel', primitives: [{ attributes: { POSITION: pos, NORMAL: nrm, TANGENT: tan, TEXCOORD_0: uv, TEXCOORD_1: uv1a }, indices: idx, material: mat }] });
  const s = Math.SQRT1_2;
  const child = g.node({ name: 'panel', mesh, rotation: [0, s, 0, s], scale: [-1, 1, 1] });
  const root = g.node({ name: 'root', children: [child], matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 1, 0, 0, 1] });
  g.json.extensionsUsed = ['KHR_texture_transform', 'KHR_materials_emissive_strength'];
  g.scene([root]);
  // world = root · R_y(90°) · S(−1, 1, 1)
  const dir = (v: number[]): V3 => {
    const x = -v[0], y = v[1], z = v[2];
    return [z, y, -x];
  };
  const world = (p: number[]): V3 => {
    const r = dir(p);
    return [2 * r[0] + 1, 2 * r[1], 2 * r[2]];
  };
  return { glb: g.glb(), world, dir, src, tangents, uv1, uv0: uv0q.map((q) => q / 65535) };
}

test('static round trip: baked transforms, mirrored winding, tangents and UVs within quantisation bounds', async () => {
  const f = staticFixture();
  const r = buildPack([{ file: 'panel.glb', bytes: f.glb }], { codecs: nodeCodecs });
  const pack = await openPack(r.bytes);
  const content = await pack.content();
  assert.equal(content.meshes.length, 1);
  const m = content.meshes[0];
  assert.equal(m.layout, 'static');
  assert.equal(m.indexFormat, 'uint16');
  const out = decodeAll(m.vertices, m.vertexCount, false, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  assertRendererAgrees(m, out);
  const idx = indicesOf(m.indices, m.submeshes[0].indexCount, m.indexFormat);
  const ext = [0, 1, 2].map((c) => m.aabbMax[c] - m.aabbMin[c]);
  const posTol = Math.max(...ext) / UNORM16_MAX / 2 * Math.sqrt(3) + 1e-6;
  const uvTol = 1 / UNORM16_MAX / 2 + 1e-7;

  // Every referenced source vertex: find its output vertex and compare every attribute.
  const used = [...new Set(f.src.indices.slice(0, 96))];
  for (const v of used) {
    const wp = f.world(f.src.positions.slice(v * 3, v * 3 + 3));
    const match = out.filter((o) => dist(o.p, wp) <= posTol && Math.abs(o.uv0[0] - f.uv0[v * 2]) <= uvTol * 2 && Math.abs(o.uv0[1] - f.uv0[v * 2 + 1]) <= uvTol * 2);
    assert.equal(match.length, 1, `vertex ${v} found once`);
    const o = match[0];
    assert.ok(angle(o.n, f.dir(f.src.normals.slice(v * 3, v * 3 + 3))) < 0.01);
    assert.ok(angle(o.t, f.dir(f.tangents.slice(v * 4, v * 4 + 3))) < 0.01);
    // Mirroring (det < 0) flips the handedness sign.
    assert.equal(o.sign, -f.tangents[v * 4 + 3]);
    assert.ok(Math.abs(o.uv1[0] - f.uv1[v * 2]) <= uvTol && Math.abs(o.uv1[1] - f.uv1[v * 2 + 1]) <= uvTol);
  }
  // Every source triangle exists with flipped corner order, so it stays front-facing.
  for (let t = 0; t < 96; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => f.world(f.src.positions.slice(f.src.indices[t + k] * 3, f.src.indices[t + k] * 3 + 3)));
    let found = false;
    for (let u = 0; u < idx.length && !found; u += 3) {
      const [x, y, z] = [out[idx[u]].p, out[idx[u + 1]].p, out[idx[u + 2]].p];
      const rotations = [[x, y, z], [y, z, x], [z, x, y]];
      found = rotations.some(([p, q, s]) => dist(p, a) <= posTol && dist(q, c) <= posTol && dist(s, b) <= posTol);
    }
    assert.ok(found, `triangle ${t / 3}`);
  }
  // Geometric normal agrees with the vertex normal after the flip.
  for (let u = 0; u < idx.length; u += 3) {
    const [a, b, c] = [out[idx[u]].p, out[idx[u + 1]].p, out[idx[u + 2]].p];
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const gn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    assert.ok(gn[0] * out[idx[u]].n[0] + gn[1] * out[idx[u]].n[1] + gn[2] * out[idx[u]].n[2] > 0);
  }

  // Materials and textures in the renderer's terms.
  const mat = content.materials[m.submeshes[0].material];
  assert.ok(mat.emissiveFactor);
  assert.deepEqual(Array.from(mat.emissiveFactor), [4, 2, 0]); // emissive strength folded in
  assert.equal(mat.alphaMode, 'mask');
  assert.equal(mat.alphaCutoff, 0.3);
  assert.equal(mat.doubleSided, true);
  assert.equal(mat.occlusionStrength, 0.5);
  assert.equal(mat.normalScale, 0.8);
  const tex = (i: number | undefined) => content.textures[i as number];
  assert.equal(tex(mat.baseColorTexture).usage, 'baseColor');
  assert.equal(tex(mat.baseColorTexture).colorSpace, 'srgb');
  assert.equal(tex(mat.normalTexture).colorSpace, 'linear');
  assert.equal(tex(mat.ormTexture).usage, 'orm');
  assert.equal(tex(mat.ormTexture).mipmaps, false);
  assert.equal(tex(mat.ormTexture).mime, 'image/png');
  // The base colour's transform (scale 2) is folded into the instance record; the normal and ORM textures,
  // which have none, are placed back by the shader. Nothing is refused, so nothing is reported.
  assert.deepEqual(mat.uvScaleOffset, [2, 2, 0, 0]);
  assert.deepEqual(Array.from(mat.normalUv as number[]), [0.5, 0, 0, 0.5, 0, 0]);
  assert.deepEqual(Array.from(mat.ormUv as number[]), [0.5, 0, 0, 0.5, 0, 0]);
  assert.equal(mat.emissiveUv, undefined);
  assert.equal(mat.uvBaked, undefined);
  assert.ok(!content.warnings.some((w) => /transform|TEXCOORD/.test(w)), content.warnings.join('; '));
  const toc = pack.toc.materials[0];
  assert.ok(toc.ormPacked);
  assert.deepEqual([toc.occlusion?.channel, toc.roughness?.channel, toc.metallic?.channel], ['r', 'g', 'b']);
  assert.deepEqual(toc.baseColorTexture?.transform, { offset: [0, 0], rotation: 0, scale: [2, 2] });
  assert.equal(pack.toc.textures[toc.baseColorTexture?.texture as number].width, 256);
  const errs = r.stats.assets[0].meshes[0];
  assert.equal(errs.tangents.source, 81 - 0);
});

function skinnedFixture(): Uint8Array {
  const g = new GltfBuilder();
  const positions = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
  const normals = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const uvs = [0, 1, 1, 1, 1, 0, 0, 0];
  // Skin slot 0 = child joint (node 1), slot 1 = root joint (node 0): child listed first.
  const joints0 = [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0];
  const weights0 = [0.5, 0.3, 0.1, 0.05, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0];
  const joints1 = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const weights1 = [0.05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const attributes = {
    POSITION: g.accessor(positions, 'VEC3', { minMax: true }),
    NORMAL: g.accessor(normals, 'VEC3'),
    TEXCOORD_0: g.accessor(uvs, 'VEC2'),
    JOINTS_0: g.accessor(joints0, 'VEC4', { componentType: 5123 }),
    WEIGHTS_0: g.accessor(weights0, 'VEC4'),
    JOINTS_1: g.accessor(joints1, 'VEC4', { componentType: 5121 }),
    WEIGHTS_1: g.accessor(weights1, 'VEC4'),
  };
  const ibm = [
    ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1.5, 0, 1], // child (slot 0)
    ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1], // root (slot 1)
  ];
  const ibmAcc = g.accessor(ibm, 'MAT4');
  const t0 = g.accessor([0, 1], 'SCALAR', { minMax: true });
  const t1 = g.accessor([0, 0.5, 2], 'SCALAR', { minMax: true });
  const rot = g.accessor([0, 0, 0, 1, 0, 0.7071068, 0, 0.7071068], 'VEC4');
  const tr = g.accessor([0, 0, 0, 0, 0.5, 0], 'VEC3');
  const sc = g.accessor([0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 2, 2, 2, 0, 0, 0, 0, 0, 0, 3, 3, 3, 0, 0, 0], 'VEC3');
  const w = g.accessor([0, 1], 'SCALAR');
  const indices = g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 });
  const mesh = g.mesh({ name: 'body', primitives: [{ attributes, indices }], weights: [0] });
  // Nodes: 0 root joint, 1 child joint, 2 armature (non-joint parent of the root), 3 skinned mesh node.
  g.node({ name: 'Root', children: [1], translation: [0, 0.5, 0] });
  g.node({ name: 'Child', translation: [0, 0.5, 0] });
  g.node({ name: 'Armature', children: [0], translation: [0, 1, 0] });
  g.node({ name: 'Body', mesh, skin: 0 });
  g.skin({ name: 'rig', joints: [1, 0], inverseBindMatrices: ibmAcc });
  g.animation({
    name: 'Wave',
    samplers: [
      { input: t0, output: rot, interpolation: 'LINEAR' },
      { input: t0, output: tr, interpolation: 'STEP' },
      { input: t1, output: sc, interpolation: 'CUBICSPLINE' },
      { input: t0, output: w },
    ],
    channels: [
      { sampler: 0, target: { node: 1, path: 'rotation' } },
      { sampler: 1, target: { node: 0, path: 'translation' } },
      { sampler: 2, target: { node: 1, path: 'scale' } },
      { sampler: 3, target: { node: 3, path: 'weights' } },
    ],
  });
  g.scene([2, 3]);
  return g.glb();
}

test('skinned round trip: parents-first joints, remapped influences, inverse binds, rest pose and clips', async () => {
  const r = buildPack([{ file: 'rig.glb', bytes: skinnedFixture() }], { codecs: nodeCodecs });
  assert.ok(r.warnings.some((w) => /reordered parents-first/.test(w)));
  assert.ok(r.warnings.some((w) => /animates the morph weights of 1 nodes whose meshes have no morph targets; skipped/.test(w)));
  const pack = await openPack(r.bytes);
  const toc = pack.toc;
  assert.equal(toc.skeletons.length, 1);
  const sk = await pack.skeleton(0);
  assert.deepEqual(sk.names, ['Root', 'Child']);
  assert.deepEqual([...sk.parents], [-1, 0]);
  assert.deepEqual([...sk.inverseBind.subarray(12, 16)], [0, -1, 0, 1]); // root first now
  assert.deepEqual([...sk.inverseBind.subarray(28, 32)], [0, -1.5, 0, 1]);
  assert.deepEqual([...sk.rootMatrix.subarray(12, 16)], [0, 1, 0, 1]); // armature translation
  assert.deepEqual([...sk.restTranslation], [0, 0.5, 0, 0, 0.5, 0]);
  assert.deepEqual([...sk.restRotation], [0, 0, 0, 1, 0, 0, 0, 1]);

  const m = await pack.mesh(0);
  assert.equal(m.layout, 'skinned');
  const out = decodeAll(m.vertices, m.vertexCount, true, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  assertRendererAgrees(m, out);
  for (const o of out) assert.equal(o.weights.reduce((a, b) => a + b, 0), 255);
  // Vertex 0 had five influences: child .5, root .3+.05 (merged), child .1+.05 … glTF slots → packed joints.
  const v0 = out.find((o) => dist(o.p, [0, 0, 0]) < 1e-4) as Decoded;
  const byJoint = new Map<number, number>();
  v0.joints.forEach((j, k) => v0.weights[k] > 0 && byJoint.set(j, (byJoint.get(j) ?? 0) + v0.weights[k]));
  // child (packed 1) = .5 + .1 + .05 (slot 0 three times) = .65; root (packed 0) = .3 + .05 = .35
  assert.ok(Math.abs((byJoint.get(1) ?? 0) - 0.65 * 255) <= 1);
  assert.ok(Math.abs((byJoint.get(0) ?? 0) - 0.35 * 255) <= 1);
  const v1 = out.find((o) => dist(o.p, [1, 0, 0]) < 1e-4) as Decoded;
  assert.deepEqual([v1.joints[0], v1.weights[0]], [1, 255]); // slot 0 = child = packed 1

  const clip = await pack.clip(0);
  assert.equal(clip.name, 'Wave');
  assert.equal(clip.duration, 2);
  assert.equal(clip.channelJoint.length, 3);
  assert.equal(clip.trackKeyCount.length, 2, 'shared inputs stay shared');
  // Sorted by joint then path: root translation (step), child rotation (linear), child scale (cubic).
  assert.deepEqual([...clip.channelJoint], [0, 1, 1]);
  assert.deepEqual([...clip.channelPath], [0, 1, 2]);
  assert.deepEqual([...clip.channelInterpolation], [0, 1, 2]);
  const values = (k: number, n: number) => [...clip.data.subarray(clip.channelFirstValue[k], clip.channelFirstValue[k] + n)];
  assert.deepEqual(values(0, 6), [0, 0, 0, 0, 0.5, 0]);
  assert.deepEqual(values(1, 8), [0, 0, 0, 1, 0, Math.fround(0.7071068), 0, Math.fround(0.7071068)]);
  assert.equal(clip.trackKeyCount[clip.channelTrack[2]], 3);
  assert.deepEqual(values(2, 27).slice(3, 6), [1, 1, 1]);
  const times = clip.data.subarray(clip.trackFirstTime[clip.channelTrack[2]], clip.trackFirstTime[clip.channelTrack[2]] + 3);
  assert.deepEqual([...times], [0, 0.5, 2]);
  assert.deepEqual(toc.models[0].clips, [0]);
  assert.equal(toc.models[0].skeleton, 0);
});

test('packing is deterministic: same inputs give byte-identical packs', () => {
  const inputs = () => [
    { file: 'panel.glb', bytes: staticFixture().glb },
    { file: 'rig.glb', bytes: skinnedFixture() },
  ];
  const a = buildPack(inputs(), { codecs: nodeCodecs });
  const b = buildPack(inputs(), { codecs: nodeCodecs });
  assert.equal(Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)), 0);
  assert.equal(a.toc.models[0].source, 'panel.glb');
  const input = buildPack(inputs(), { order: 'input', codecs: nodeCodecs });
  assert.notEqual(Buffer.compare(Buffer.from(a.bytes), Buffer.from(input.bytes)), 0);
  assert.equal(Buffer.compare(Buffer.from(input.bytes), Buffer.from(buildPack(inputs(), { order: 'input', codecs: nodeCodecs }).bytes)), 0);
});

test('sections are written in loading priority: geometry, small images and clips, then large images by size', () => {
  const big = (salt: number, size: number) => {
    const b = new Uint8Array(size);
    b.set(fakePng(1024, 1024, salt));
    return b;
  };
  const make = (name: string, image: Uint8Array) => {
    const g = new GltfBuilder();
    const src = grid(2);
    const tex = g.texture(g.image(image, 'image/png', name));
    const mat = g.material({ pbrMetallicRoughness: { baseColorTexture: { index: tex } } });
    const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(src.positions, 'VEC3'), NORMAL: g.accessor(src.normals, 'VEC3'), TEXCOORD_0: g.accessor(src.uvs, 'VEC2') }, indices: g.accessor(src.indices, 'SCALAR', { componentType: 5123 }), material: mat }] });
    g.scene([g.node({ mesh, name })]);
    return { file: `${name}.glb`, bytes: g.glb() };
  };
  const r = buildPack([make('a', big(1, 600_000)), make('b', fakePng(16, 16, 2)), make('c', big(3, 300_000))], { codecs: nodeCodecs });
  const kinds = r.toc.sections.map((s) => s.name);
  assert.deepEqual(kinds, [
    'mesh/a/vertices', 'mesh/a/indices', 'mesh/b/vertices', 'mesh/b/indices', 'mesh/c/vertices', 'mesh/c/indices',
    'image/b/b', 'image/c/c', 'image/a/a',
  ]);
  for (let i = 1; i < r.toc.sections.length; i++) assert.ok(r.toc.sections[i].offset > r.toc.sections[i - 1].offset);
  assert.equal(r.toc.sections[6].codec, 'raw', 'encoded images are never recompressed');
});

test('identical images are stored once and tagged with every usage', async () => {
  const shared = fakePng(32, 32, 42);
  const make = (name: string, slot: 'base' | 'normal') => {
    const g = new GltfBuilder();
    const src = grid(1);
    const tex = g.texture(g.image(shared, 'image/png', `${name}-img`));
    const mat = g.material(slot === 'base' ? { pbrMetallicRoughness: { baseColorTexture: { index: tex } } } : { normalTexture: { index: tex } });
    const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(src.positions, 'VEC3'), NORMAL: g.accessor(src.normals, 'VEC3'), TEXCOORD_0: g.accessor(src.uvs, 'VEC2') }, indices: g.accessor(src.indices, 'SCALAR', { componentType: 5123 }), material: mat }] });
    g.scene([g.node({ mesh, name })]);
    return { file: `${name}.glb`, bytes: g.glb() };
  };
  const r = buildPack([make('one', 'base'), make('two', 'normal')], { codecs: nodeCodecs });
  assert.equal(r.toc.textures.length, 1);
  assert.deepEqual(r.toc.textures[0].usages, ['baseColor', 'normal']);
  assert.equal(r.toc.textures[0].colorSpace, 'both');
  const content = await (await openPack(r.bytes)).content();
  // One image, two GPU textures: an sRGB one for base colour and a linear one for normals.
  assert.equal(content.textures.length, 2);
  assert.deepEqual(content.textures.map((t) => t.colorSpace).sort(), ['linear', 'srgb']);
  assert.equal(content.textures[0].bytes?.buffer, content.textures[1].bytes?.buffer);
  assert.deepEqual(content.materials.map(m => m.metallicFactor), [1, 1], 'packed glTF keeps its metallic default');
});

test('groups over 65 535 vertices split into uint16 meshes; a single huge part falls back to uint32', async () => {
  const g = new GltfBuilder();
  const src = grid(199); // 40 000 vertices per part
  const accessors = () => ({
    POSITION: g.accessor(src.positions, 'VEC3'),
    NORMAL: g.accessor(src.normals, 'VEC3'),
    TEXCOORD_0: g.accessor(src.uvs, 'VEC2'),
  });
  const ind = g.accessor(src.indices, 'SCALAR', { componentType: 5125 });
  const m1 = g.mesh({ primitives: [{ attributes: accessors(), indices: ind }] });
  const a = g.node({ name: 'a', mesh: m1 });
  const b = g.node({ name: 'b', mesh: m1, translation: [0, 1, 0] });
  g.scene([a, b]);
  const r = buildPack([{ file: 'two.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  assert.deepEqual(r.toc.meshes.map((m) => [m.name, m.vertexCount, m.indexFormat]), [['two/0', 40000, 'uint16'], ['two/1', 40000, 'uint16']]);
  // Both chunks share one quantisation box, so the seam between them is exact.
  assert.deepEqual(r.toc.meshes[0].positionOffset, r.toc.meshes[1].positionOffset);
  assert.deepEqual(r.toc.meshes[0].positionScale, r.toc.meshes[1].positionScale);
  const pack = await openPack(r.bytes);
  await pack.mesh(1); // index range check

  const big = grid(260); // 68 121 vertices in one part
  const huge = buildPack([{ file: 'huge.glb', bytes: (() => {
    const h = new GltfBuilder();
    const mesh = h.mesh({ primitives: [{ attributes: { POSITION: h.accessor(big.positions, 'VEC3'), NORMAL: h.accessor(big.normals, 'VEC3') }, indices: h.accessor(big.indices, 'SCALAR', { componentType: 5125 }) }] });
    h.scene([h.node({ mesh })]);
    return h.glb();
  })() }], { codecs: nodeCodecs });
  assert.equal(huge.toc.meshes.length, 1);
  assert.equal(huge.toc.meshes[0].indexFormat, 'uint32');
  assert.ok(huge.warnings.some((w) => /needs uint32 indices/.test(w)));
});

test('topologies: strips and fans become front-facing lists; missing NORMAL gives flat normals', async () => {
  const g = new GltfBuilder();
  // A planar quad facing +Z as a strip (0 1 2 3 zig-zag), a fan, and a non-indexed list without normals.
  const quad = [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0];
  const up = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const strip = { attributes: { POSITION: g.accessor(quad, 'VEC3'), NORMAL: g.accessor(up, 'VEC3') }, indices: g.accessor([0, 1, 2, 3], 'SCALAR', { componentType: 5121 }), mode: 5 };
  const fanPos = [0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1, -1, 0.5, 1];
  const fan = { attributes: { POSITION: g.accessor(fanPos, 'VEC3'), NORMAL: g.accessor([...up, 0, 0, 1], 'VEC3') }, mode: 6 };
  // Tent: two faces meeting at a ridge, so flat normals differ per face.
  const tent = [0, 0, 2, 1, 0, 2, 0.5, 1, 1.5, 1, 0, 2, 1, 0, 1, 0.5, 1, 1.5];
  const flat = { attributes: { POSITION: g.accessor(tent, 'VEC3') } };
  const pts = { attributes: { POSITION: g.accessor([0, 0, 0], 'VEC3') }, mode: 0 };
  const mesh = g.mesh({ primitives: [strip, fan, flat, pts] });
  g.scene([g.node({ mesh, name: 'topo' })]);
  const r = buildPack([{ file: 'topo.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  // The points are a set of their own (TocModel.lines), not part of the mesh.
  assert.deepEqual(r.toc.models[0].lines?.map((l) => [l.name, l.kind, l.vertexCount]), [['topo#3', 'points', 1]]);
  const s = r.stats.assets[0].meshes[0];
  assert.equal(s.srcTriangles, 2 + 3 + 2);
  assert.equal(s.flatNormalParts, 1);
  const pack = await openPack(r.bytes);
  const m = await pack.mesh(0);
  const out = decodeAll(m.vertices, m.vertexCount, false, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  const idx = indicesOf(m.indices, m.submeshes[0].indexCount, m.indexFormat);
  assert.equal(idx.length / 3, 7);
  for (let u = 0; u < idx.length; u += 3) {
    const [a, b, c] = [out[idx[u]], out[idx[u + 1]], out[idx[u + 2]]];
    const e1 = [b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2]], e2 = [c.p[0] - a.p[0], c.p[1] - a.p[1], c.p[2] - a.p[2]];
    const gn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    for (const v of [a, b, c]) {
      assert.ok(gn[0] * v.n[0] + gn[1] * v.n[1] + gn[2] * v.n[2] > 0, `triangle ${u / 3} faces its normals`);
      if (pack.toc.meshes[0].parts.find((p) => p.name === 'topo#2' && u >= p.firstIndex && u < p.firstIndex + p.indexCount)) {
        assert.ok(angle(v.n, gn) < 0.01, 'flat normal equals the face normal');
      }
    }
  }
  assert.deepEqual(pack.toc.meshes[0].parts.map((p) => [p.name, p.indexCount]), [['topo#0', 6], ['topo#1', 9], ['topo#2', 6]]);
});
