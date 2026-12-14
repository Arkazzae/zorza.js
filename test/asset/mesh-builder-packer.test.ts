// buildMesh against the packer: the same arrays, written into a GLB, packed by tools/pack (buildPack) and read
// back by the pack reader (openPack), give the same vertex bytes as buildMesh gives them directly.
//
// What is compared, per fixture: the dequantisation box and uv0 range (offset and scale, exactly), the vertex
// count, and the triangles as the multiset of their three 24- or 32-byte vertex records, each triangle rotated to
// start at its smallest record (winding kept). The packer reorders triangles (vertex cache) and vertices (first
// use), so indices are not compared directly; the fixtures have no two equal vertex records and no triangle that
// collapses in the 16-bit grid, so the packer's welding and degenerate-triangle removal have nothing to do.
// Static fixtures sit on a node without a transform; the packer still bakes the identity into them (normals and
// tangents renormalised, tangent sign recomputed), which leaves the bytes as they were in these fixtures.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh, type MeshInput } from '../../src/asset/mesh-builder.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, fakePng, mulberry32 } from '../pack/fixtures.ts';

/** A bumpy sheet of separate triangles (every corner its own vertex), with every attribute a test may want. */
function sheet(n: number, seed: number) {
  const rand = mulberry32(seed);
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], tangents: number[] = [], uv1: number[] = [];
  const colors: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  const corner = (x: number, z: number): void => {
    const y = 0.3 * Math.sin(x * 2.1) * Math.cos(z * 1.7);
    positions.push(x * 1.5 - 0.4, y, z * 0.9 + 0.2);
    const nx = -0.63 * Math.cos(x * 2.1) * Math.cos(z * 1.7), nz = 0.51 * Math.sin(x * 2.1) * Math.sin(z * 1.7);
    normals.push(nx * 2, 2, nz * 2); // not unit: both sides normalise
    tangents.push(1, -nx, 0.05 * rand(), rand() < 0.2 ? -1 : 1);
    uvs.push(x * 3 + 0.25, 1 - z * 2);
    uv1.push(Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, z)));
    colors.push(rand(), rand(), rand(), rand());
    joints.push(0, 1 + Math.floor(rand() * 2), 3, 2);
    weights.push(rand() + 0.01, rand(), rand() * 0.5, rand() * 0.2);
  };
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x0 = i / n, x1 = (i + 1) / n, z0 = j / n, z1 = (j + 1) / n;
      for (const [x, z] of [[x0, z0], [x0, z1], [x1, z0], [x1, z0], [x0, z1], [x1, z1]]) {
        indices.push(indices.length);
        corner(x + (rand() - 0.5) * 1e-3, z + (rand() - 0.5) * 1e-3);
      }
    }
  }
  return { positions, normals, uvs, tangents, uv1, colors, joints, weights, indices };
}

type Sheet = ReturnType<typeof sheet>;

function glbOf(s: Sheet, opts: { tangents: boolean; colors: boolean; uv1: boolean; skinned: boolean; normalMap: boolean }): Uint8Array {
  const g = new GltfBuilder();
  const attributes: Record<string, number> = {
    POSITION: g.accessor(s.positions, 'VEC3', { minMax: true }),
    NORMAL: g.accessor(s.normals, 'VEC3'),
    TEXCOORD_0: g.accessor(s.uvs, 'VEC2'),
  };
  if (opts.tangents) attributes.TANGENT = g.accessor(s.tangents, 'VEC4');
  if (opts.colors) attributes.COLOR_0 = g.accessor(s.colors, 'VEC4');
  if (opts.uv1) attributes.TEXCOORD_1 = g.accessor(s.uv1, 'VEC2');
  if (opts.skinned) {
    attributes.JOINTS_0 = g.accessor(s.joints, 'VEC4', { componentType: 5121 });
    attributes.WEIGHTS_0 = g.accessor(s.weights, 'VEC4');
  }
  const material = g.material(opts.normalMap
    ? { pbrMetallicRoughness: {}, normalTexture: { index: g.texture(g.image(fakePng(4, 4, 3), 'image/png')) } }
    : { pbrMetallicRoughness: {} });
  const mesh = g.mesh({ name: 'sheet', primitives: [{ attributes, indices: g.accessor(s.indices, 'SCALAR', { componentType: 5123 }), material }] });
  if (!opts.skinned) {
    g.scene([g.node({ mesh, name: 'sheet' })]);
    return g.glb();
  }
  // Four joints listed parents first, so the packed skeleton keeps the skin's joint order.
  const joints = [0, 1, 2, 3].map((k) => g.node({ name: `j${k}`, translation: [k * 0.2, 0, 0] }));
  for (let k = 0; k < 3; k++) g.json.nodes[joints[k]].children = [joints[k + 1]];
  const ibm = g.accessor([0, 1, 2, 3].flatMap((k) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -k * 0.2, 0, 0, 1]), 'MAT4');
  const skin = g.skin({ joints, inverseBindMatrices: ibm });
  g.scene([joints[0], g.node({ mesh, skin, name: 'sheet' })]);
  return g.glb();
}

async function packed(glb: Uint8Array): Promise<{ mesh: MeshDesc; scale: number[]; uvScale: number[] }> {
  const r = buildPack([{ file: 'sheet.glb', bytes: glb }], { codecs: nodeCodecs });
  const pack = await openPack(r.bytes);
  assert.equal(pack.toc.meshes.length, 1);
  const t = pack.toc.meshes[0];
  return { mesh: await pack.mesh(0), scale: t.positionScale, uvScale: t.uv0Scale };
}

/** Each triangle as its three vertex records, rotated to start at the smallest; the list sorted. */
function triangles(m: MeshDesc): string[] {
  const stride = m.layout === 'skinned' ? 32 : 24;
  const idx = m.indexFormat === 'uint16'
    ? new Uint16Array(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength / 2)
    : new Uint32Array(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength / 4);
  const rec = (v: number): string => Buffer.from(m.vertices.subarray(v * stride, v * stride + stride)).toString('hex');
  const out: string[] = [];
  for (const s of m.submeshes) {
    for (let k = s.firstIndex; k < s.firstIndex + s.indexCount; k += 3) {
      const r = [rec(idx[k]), rec(idx[k + 1]), rec(idx[k + 2])];
      const first = r.indexOf([...r].sort()[0]);
      out.push([r[first], r[(first + 1) % 3], r[(first + 2) % 3]].join(' '));
    }
  }
  return out.sort();
}

function inputOf(s: Sheet, opts: { tangents: boolean; colors: boolean; uv1: boolean; skinned: boolean }): MeshInput {
  return {
    name: 'sheet', positions: s.positions, normals: s.normals, uvs: s.uvs, indices: s.indices,
    ...(opts.tangents ? { tangents: s.tangents } : {}),
    ...(opts.colors ? { colors: s.colors } : {}),
    ...(opts.uv1 ? { lightmapUvs: s.uv1 } : {}),
    ...(opts.skinned ? { joints: s.joints, weights: s.weights } : {}),
  };
}

const FIXTURES: [string, { tangents: boolean; colors: boolean; uv1: boolean; skinned: boolean; normalMap: boolean }][] = [
  ['static, source tangents, vertex colours', { tangents: true, colors: true, uv1: false, skinned: false, normalMap: false }],
  ['static, source tangents, lightmap UV', { tangents: true, colors: false, uv1: true, skinned: false, normalMap: false }],
  ['static, generated tangents (normal-mapped)', { tangents: false, colors: false, uv1: false, skinned: false, normalMap: true }],
  ['skinned, source tangents, four influences', { tangents: true, colors: false, uv1: false, skinned: true, normalMap: false }],
  ['skinned, generated tangents (normal-mapped)', { tangents: false, colors: true, uv1: false, skinned: true, normalMap: true }],
];

for (const [name, opts] of FIXTURES) {
  test(`buildMesh and the packer give the same vertex bytes: ${name}`, async () => {
    const s = sheet(12, name.length);
    const fromPack = await packed(glbOf(s, opts));
    const built = buildMesh(inputOf(s, opts));
    assert.equal(built.layout, fromPack.mesh.layout);
    assert.equal(built.vertexCount, fromPack.mesh.vertexCount);
    assert.equal(built.vertexColors ?? false, fromPack.mesh.vertexColors ?? false);
    assert.deepEqual(Array.from(built.aabbMin), Array.from(fromPack.mesh.aabbMin));
    assert.deepEqual([0, 1, 2].map((k) => built.aabbMax[k] - built.aabbMin[k]), fromPack.scale);
    assert.deepEqual(Array.from(built.uvMin), Array.from(fromPack.mesh.uvMin));
    assert.deepEqual([0, 1].map((k) => built.uvMax[k] - built.uvMin[k]), fromPack.uvScale);
    assert.deepEqual(triangles(built), triangles(fromPack.mesh));
  });
}
