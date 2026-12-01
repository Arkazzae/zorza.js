// examples/shared/mesh-gen.ts before and after its last step became buildMesh (src/asset/mesh-builder.ts).
//
// Before, finish() quantised with encodeVertices (src/render/vertex-layout.ts); now it calls buildMesh, which
// prepares and quantises with the packer's code (src/asset/vertex-streams.ts, src/asset/pack-format.ts). They
// differ only where the result was a tie:
//   - unorm16 (positions, uv0): encodeVertices multiplies by the reciprocal of the range and the pack format
//     divides by it, so a value exactly half-way between two codes can round to either;
//   - octahedral normals and tangents: the packer renormalises the float32 input (and orthonormalises tangents)
//     before encoding, and the encoders break a tie between two equally near codes differently; a direction on
//     the fold of the lower hemisphere (y = 0, z < 0: the tangents of the round shapes) has two codes for the
//     very same vector, and the sign of a y of 1e-17 picks one;
//   - skin influences: the packer orders the slots by weight, gives a slot of weight 0 joint 0, and makes the
//     weights sum to 255 by largest remainder where the old encoder took the difference from the largest, so
//     0.5 and 0.5 (127.5 each) are stored 128 and 127 instead of 127 and 128.
//
// For every shape helper this test rebuilds the old bytes with the old finish() (copied below from origin/dev
// 35b1cfe), checks that they hash to what that commit produced (BEFORE), and compares them with the new ones
// field by field: everything but the vertex bytes must be equal, and every vertex component that differs must be
// one of the differences above, no further from the input than the old one. The counts are printed as
// diagnostics.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { octDecodeSnorm16 } from '../../src/asset/pack-format.ts';
import type { MeshDesc, VertexLayoutName } from '../../src/render/content-types.ts';
import { encodeVertices } from '../../src/render/vertex-layout.ts';
import * as g from '../../examples/shared/mesh-gen.ts';
import { proceduralCharacter } from '../../examples/shared/procedural-character.ts';

/** finish() as origin/dev 35b1cfe had it. */
function oldFinish(b: g.MeshBuilder, name: string, opts: { layout?: VertexLayoutName; material?: number } = {}): MeshDesc {
  g.endSubmesh(b);
  if (b.submeshes.length === 0) b.submeshes.push({ firstIndex: 0, indexCount: b.idx.length, material: opts.material ?? 0 });
  const layout = opts.layout ?? 'static';
  const count = b.pos.length / 3;
  const enc = encodeVertices(layout, {
    count,
    positions: Float32Array.from(b.pos), normals: Float32Array.from(b.nrm), tangents: Float32Array.from(b.tan),
    uv0: Float32Array.from(b.uv0), uv1: Float32Array.from(b.uv1),
    joints: layout === 'skinned' ? Uint8Array.from(b.joints) : undefined,
    weights: layout === 'skinned' ? Float32Array.from(b.weights) : undefined,
  });
  const wide = count > 65535;
  const indices = wide ? Uint32Array.from(b.idx) : Uint16Array.from(b.idx);
  return {
    name, layout, vertexCount: count, vertices: enc.bytes,
    indices: new Uint8Array(indices.buffer), indexFormat: wide ? 'uint32' : 'uint16',
    aabbMin: enc.aabbMin, aabbMax: enc.aabbMax, uvMin: enc.uvMin, uvMax: enc.uvMax,
    submeshes: b.submeshes.map(s => ({ ...s })),
  };
}

function digest(m: MeshDesc): string {
  const h = createHash('sha256');
  h.update(JSON.stringify({
    name: m.name, layout: m.layout, vertexCount: m.vertexCount, indexFormat: m.indexFormat,
    aabbMin: Array.from(m.aabbMin), aabbMax: Array.from(m.aabbMax), uvMin: Array.from(m.uvMin), uvMax: Array.from(m.uvMax),
    boundsMin: m.boundsMin ? Array.from(m.boundsMin) : null, boundsMax: m.boundsMax ? Array.from(m.boundsMax) : null,
    vertexColors: m.vertexColors ?? false,
    submeshes: m.submeshes.map(s => [s.firstIndex, s.indexCount, s.baseVertex ?? 0, s.material]),
  }));
  h.update(m.vertices);
  h.update(m.indices);
  return h.digest('hex');
}

/** sha256 of each case's MeshDesc as origin/dev 35b1cfe's finish() made it. */
const BEFORE: Record<string, string> = {
  'plane': '46ebc843e5ff3a7e01e120dfa7fbf59d2f6fd82b522dc3fa19d1e04746f84b86',
  'plane lightmap': '373e528e92b5dc866a086199489f98182a9769e574d882cfe5c5f07e223c7732',
  'plane fine': 'a777bcec09b2a2c1b9fd84fde0fa920a875a54da311570aa2774596a08f1147b',
  'quad': 'b993d50e0f0ac8bea687659a119214c787237e8f22637a689fa107a09fa99168',
  'quad tiled': 'b1d59bd8d759bd421e661e156f2ef6aa58b44e751ff3ed6eaafd4f3084abe145',
  'sphere': '6fd166a31c35af52db444b1fee0f3a736f3658e20c71abc3de2fe2ad87c42cb3',
  'sphere tiled': 'a7a3c7ab7c157196951e406a54f51a965f0162ce428838ffc1ac07c2925eae68',
  'torus': '1bd2ff2b8ad6646a92e4adaacf8bddc6e725ea300f1ba5de2ce70a8eaff8e035',
  'torus tiled': '5940c2c9753243b1e751f678ac39514410a69cd99162103f30d2c2432681a9ff',
  'box': '4a7dffa818f17c43b1aa06cd734500aef98e43a103789de635fadea6ec3f1738',
  'box seg': 'cf9610fd3369e7a149cdd73f0c4760fde03788ba760dbe53bc64a16fdfbc1e80',
  'box mirrored': '8be0f9e29a6a19f181a49834ba3cb48ad5330a34afb3760ee173a63119a4fcc2',
  'box long': '349538b1d71acbdf437db27c2d4f68f60b077e06dbe70d2b3b8ad0527eb39803',
  'cylinder': '055ad8bdd9d5d01828ebc0d6bb0c972eef1cdf9c13c4c4b91497d2088769d329',
  'cylinder disc': '1d01ee7710e9810b37659bf382ed6ef6cf94c10aeb6e62bb75783c3c58f2db67',
  'cylinder rows': '909da4a3dd88e0226d82e2a15075337fca60784482997a19dd32e5ae51e2f119',
  'capsule': 'ecfb55281f8d014aa7dfee1ffbee998ddf8b41679d7a8f1aa902f8eebfac2884',
  'capsule skinned': '8ea53c78c4039f6e5000872500bc8c170ccc2d702ac97790fb8258a8ec439e1c',
  'capsule skinned 2': 'd73c88ec8c114b582608e9025ed663edfa244a76ef56814c2dedaaa957d25b66',
  'rounded panel': '8c24e894f5d38a40c6b0cba3668438d1e7b74f5502c0beac87679c6b9c4f407f',
  'submeshes': '2bb8ec47eeb5dabda34fde94ac2e8fb7fe7abe31cb2c662d34bed3b58221ff6e',
  'grid custom': '4c372e80cab3f0a875bd935758a8dc611676abd3b5cf9624524dc623f42e3e58',
  'grid skinned': 'b82881e5877141400f4cacbc329934f47e0d0aa545cedac9491c7d733e948fc5',
  'mannequin': 'ef3719e2b15c3e7e4d13e81ec29c4f50ddb0d80d4aeb61ece693c9ace7471c10',
  'sphere wide': 'a863151837999712a37008c6fabb1c4005797fd5a0f9d7b91f51292fa7d74b60',
};

type Finish = (b: g.MeshBuilder, name: string, opts?: { layout?: VertexLayoutName; material?: number }) => MeshDesc;

/** Every shape helper, with the options the example pages use (lightmap UV, mirrored face, skin, submeshes). */
const CASES: [string, (finish: Finish) => MeshDesc][] = [];
const shape = (name: string, fill: (b: g.MeshBuilder) => void, opts?: { layout?: VertexLayoutName; material?: number }): void => {
  CASES.push([name, (finish) => { const b = g.builder(); fill(b); return finish(b, name, opts); }]);
};
shape('plane', b => g.plane(b, 20, 20, 4, 4, 4), { material: 1 });
shape('plane lightmap', b => g.plane(b, 24, 24, 4, 4, 6, true));
shape('plane fine', b => g.plane(b, 24, 24, 8, 8, 12));
shape('quad', b => g.quad(b, 1.2, 0.8));
shape('quad tiled', b => g.quad(b, 2, 1, 3));
shape('sphere', b => g.sphere(b, 0.5, 32, 20));
shape('sphere tiled', b => g.sphere(b, 0.22, 24, 16, 2));
// 77 361 vertices: one mesh with uint32 indices, as the materials page draws it.
shape('sphere wide', b => g.sphere(b, 0.5, 320, 240), { material: 4 });
shape('torus', b => g.torus(b, 0.28, 0.09, 16, 8));
shape('torus tiled', b => g.torus(b, 0.6, 0.2, 48, 24, 2));
shape('box', b => g.box(b, 0.5, 0.5, 0.5));
shape('box seg', b => g.box(b, 0.8, 0.8, 0.8, 4, 1));
shape('box mirrored', b => g.box(b, 0.8, 0.8, 0.8, 1, 1, 0));
shape('box long', b => g.box(b, 24, 6, 0.3, 1, 6));
shape('cylinder', b => g.cylinder(b, 0.22, 0.5, 12, 1));
shape('cylinder disc', b => g.cylinder(b, 1.5, 0.02, 64, 1, 1));
shape('cylinder rows', b => g.cylinder(b, 0.7, 2, 40, 18, 1));
shape('capsule', b => g.capsule(b, 0.25, 2.4, 32, 26));
shape('capsule skinned', b => g.capsule(b, 0.16, 1.2, 20, 24, true), { layout: 'skinned', material: 2 });
shape('capsule skinned 2', b => g.capsule(b, 0.25, 1.6, 32, 26, true), { layout: 'skinned' });
shape('rounded panel', b => g.roundedPanel(b, 1.2, 0.8, 0.04, 0.1, 6, 3, 4));
shape('submeshes', b => { g.beginSubmesh(b, 2); g.box(b, 1, 1, 1, 1); g.beginSubmesh(b, 0); g.sphere(b, 0.5, 12, 8); g.endSubmesh(b); });
shape('grid custom', b => g.grid(b, 6, 5, (u, v, o) => { o.p = [u * 2 - 1, Math.sin(u * 3) * v, v]; o.n = [0, 1, 0.2]; },
  { uv: (u, v) => [1 - u, v * 3], uv1: (u, v) => [u * 0.5, v * 0.5] }));
// Four weights a vertex in no order (no page has more than two): where the two roundings disagree away from a
// tie, the packer's is the nearer one.
shape('grid skinned', b => g.sphere(b, 0.4, 12, 8, 1, { skin: p => ({ joints: [3, 1, 2, 0], weights: [0.5 + p[1], 0.3, 0.5 - p[1], 0.1] }) }), { layout: 'skinned' });
CASES.push(['mannequin', (finish) => finish(proceduralCharacter().meshBuilder({ body: 0, cloth: 1, accent: 2, eye: 3 }), 'mannequin', { layout: 'skinned' })]);

const DEG = 180 / Math.PI;

/** Angle in degrees between a unit direction decoded from an octahedral pair and the direction (x, y, z). */
function octAngle(qu: number, qv: number, x: number, y: number, z: number): number {
  const d = [0, 0, 0];
  octDecodeSnorm16(qu, qv, d);
  const c = (d[0] * x + d[1] * y + d[2] * z) / Math.hypot(x, y, z);
  return Math.acos(Math.min(1, Math.max(-1, c))) * DEG;
}

/**
 * Vertices whose component differs. Normals and tangents: `…SameVector` is another code of the bit-identical
 * vector (cannot change a picture), the others a different vector exactly as near the input. Skin: slots
 * reordered only, weights moved at a tie, weights moved nearer the exact ones.
 */
interface Differences {
  position: number; normal: number; normalSameVector: number; tangent: number; tangentSameVector: number; uv0: number;
  skinSlots: number; skinWeightTies: number; skinWeightsNearer: number;
}
const noDifferences = (): Differences => ({
  position: 0, normal: 0, normalSameVector: 0, tangent: 0, tangentSameVector: 0, uv0: 0, skinSlots: 0, skinWeightTies: 0, skinWeightsNearer: 0,
});

/** Compares the old and the new mesh of one case; fails on any difference not described in the header. */
function compare(name: string, b: g.MeshBuilder, before: MeshDesc, after: MeshDesc): Differences {
  assert.equal(after.name, before.name);
  assert.equal(after.layout, before.layout);
  assert.equal(after.vertexCount, before.vertexCount);
  assert.equal(after.indexFormat, before.indexFormat);
  assert.deepEqual(after.indices, before.indices, `${name}: indices`);
  assert.deepEqual(after.submeshes.map(s => ({ ...s })), before.submeshes.map(s => ({ ...s })), `${name}: submeshes`);
  for (const k of ['aabbMin', 'aabbMax', 'uvMin', 'uvMax'] as const) assert.deepEqual(Array.from(after[k]), Array.from(before[k]), `${name}: ${k}`);
  assert.equal(after.vertexColors ?? false, false);
  assert.equal(after.boundsMin, undefined);

  const stride = before.layout === 'skinned' ? 32 : 24;
  const o16 = (m: MeshDesc) => new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const dOld = o16(before), dNew = o16(after);
  const pos = Float32Array.from(b.pos), uv = Float32Array.from(b.uv0), nrm = Float32Array.from(b.nrm), tan = Float32Array.from(b.tan);
  const diff = noDifferences();
  /** An unorm16 component that differs must sit on an exact tie between the two codes. */
  const tie = (what: string, v: number, oldQ: number, newQ: number, value: number, lo: number, hi: number): void => {
    assert.equal(Math.abs(oldQ - newQ), 1, `${name} vertex ${v} ${what}: codes ${oldQ} and ${newQ}`);
    const exact = ((value - lo) / (hi - lo)) * 65535;
    assert.ok(Math.abs(exact - Math.min(oldQ, newQ) - 0.5) < 1e-6, `${name} vertex ${v} ${what}: ${exact} is not a tie between ${oldQ} and ${newQ}`);
  };
  /**
   * An octahedral pair that differs must be exactly as near the input direction as the old one (to 1e-9°): a
   * neighbouring code at a tie, or, for a direction on the fold of the lower hemisphere (y = 0, z < 0, as the
   * tangents of the round shapes are), the other code of the same vector, which the sign of a y of 1e-17 picks.
   */
  const oct = (what: string, v: number, at: number, x: number, y: number, z: number): boolean => {
    const ou = dOld.getInt16(v * stride + at, true), ov = dOld.getInt16(v * stride + at + 2, true);
    const nu = dNew.getInt16(v * stride + at, true), nv = dNew.getInt16(v * stride + at + 2, true);
    const ea = octAngle(ou, ov, x, y, z), eb = octAngle(nu, nv, x, y, z);
    assert.ok(Math.abs(ea - eb) < 1e-9, `${name} vertex ${v} ${what}: (${ou}, ${ov}) is ${ea}° from the input, (${nu}, ${nv}) ${eb}°`);
    const a = [0, 0, 0], b = [0, 0, 0];
    octDecodeSnorm16(ou, ov, a);
    octDecodeSnorm16(nu, nv, b);
    return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
  };
  for (let v = 0; v < before.vertexCount; v++) {
    const o = v * stride;
    for (let c = 0; c < 3; c++) {
      const a = dOld.getUint16(o + c * 2, true), n = dNew.getUint16(o + c * 2, true);
      if (a !== n) { tie(`position ${'xyz'[c]}`, v, a, n, pos[v * 3 + c], before.aabbMin[c], before.aabbMax[c]); diff.position++; }
    }
    assert.equal(dNew.getUint16(o + 6, true), dOld.getUint16(o + 6, true), `${name} vertex ${v}: bitangent sign`);
    if (dOld.getUint32(o + 8, true) !== dNew.getUint32(o + 8, true)) {
      if (oct('normal', v, 8, nrm[v * 3], nrm[v * 3 + 1], nrm[v * 3 + 2])) diff.normalSameVector++; else diff.normal++;
    }
    if (dOld.getUint32(o + 12, true) !== dNew.getUint32(o + 12, true)) {
      if (oct('tangent', v, 12, tan[v * 4], tan[v * 4 + 1], tan[v * 4 + 2])) diff.tangentSameVector++; else diff.tangent++;
    }
    for (let c = 0; c < 2; c++) {
      const a = dOld.getUint16(o + 16 + c * 2, true), n = dNew.getUint16(o + 16 + c * 2, true);
      if (a !== n) { tie(`uv0 ${'uv'[c]}`, v, a, n, uv[v * 2 + c], before.uvMin[c], before.uvMax[c]); diff.uv0++; }
    }
    assert.equal(dNew.getUint32(o + 20, true), dOld.getUint32(o + 20, true), `${name} vertex ${v}: lightmap UV`);
    if (stride === 32) {
      // The same joints, in any slot order (a slot of weight 0 may name any joint). Weights may move by one 255th:
      // the old encoder rounded every weight and took what made the sum 255 from the largest, the packer's
      // largest-remainder rounding gives it to the largest fractions. Both sum to 255; the new weights are never
      // further from the exact ones (largest error per vertex), and equally far at a tie (0.5 and 0.5 is 127.5
      // each, stored 127 and 128 in either order).
      const influences = (d: DataView): Map<number, number> => {
        const m = new Map<number, number>();
        let sum = 0;
        for (let k = 0; k < 4; k++) {
          const w = d.getUint8(o + 28 + k);
          sum += w;
          if (w > 0) m.set(d.getUint8(o + 24 + k), (m.get(d.getUint8(o + 24 + k)) ?? 0) + w);
        }
        assert.equal(sum, 255, `${name} vertex ${v}: weights sum to ${sum}`);
        return m;
      };
      const was = influences(dOld), now = influences(dNew);
      assert.deepEqual([...now.keys()].sort(), [...was.keys()].sort(), `${name} vertex ${v}: skin joints`);
      let weightsMoved = false;
      let total = 0;
      for (let k = 0; k < 4; k++) total += Math.fround(b.weights[v * 4 + k]);
      let errOld = 0, errNew = 0;
      for (const [j, w] of was) {
        const n = now.get(j) as number;
        let mine = 0;
        for (let k = 0; k < 4; k++) if (b.joints[v * 4 + k] === j) mine += Math.fround(b.weights[v * 4 + k]);
        const exact = (mine / total) * 255;
        errOld = Math.max(errOld, Math.abs(w - exact));
        errNew = Math.max(errNew, Math.abs(n - exact));
        if (n === w) continue;
        assert.equal(Math.abs(n - w), 1, `${name} vertex ${v}: joint ${j} weight ${w} became ${n}`);
        weightsMoved = true;
      }
      assert.ok(errNew <= errOld + 1e-9, `${name} vertex ${v}: weights ${errNew} from exact, before ${errOld}`);
      if (weightsMoved && errNew < errOld - 1e-9) diff.skinWeightsNearer++;
      else if (weightsMoved) diff.skinWeightTies++;
      else if (dOld.getUint32(o + 24, true) !== dNew.getUint32(o + 24, true) || dOld.getUint32(o + 28, true) !== dNew.getUint32(o + 28, true)) diff.skinSlots++;
    }
  }
  return diff;
}

test('the old finish() is reproduced: its bytes hash to what origin/dev made', () => {
  for (const [name, make] of CASES) assert.equal(digest(make(oldFinish)), BEFORE[name], name);
});

test('mesh-gen shapes through buildMesh: the same meshes, apart from codes at exact ties and the order of skin slots', (t) => {
  const total = noDifferences();
  let identical = 0, vertices = 0;
  for (const [name, make] of CASES) {
    const before = make(oldFinish), after = make(g.finish);
    // The arrays the two meshes were made from, for the tie and angle checks.
    let arrays: g.MeshBuilder | null = null;
    make((b, n, opts) => { arrays = b; return oldFinish(b, n, opts); });
    const d = compare(name, arrays as unknown as g.MeshBuilder, before, after);
    vertices += before.vertexCount;
    if (digest(after) === BEFORE[name]) identical++;
    const changed = Object.entries(d).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`);
    t.diagnostic(`${name}: ${before.vertexCount} vertices, ${changed.length ? changed.join(', ') : 'identical'}`);
    for (const k of Object.keys(total) as (keyof Differences)[]) total[k] += d[k];
  }
  t.diagnostic(`${identical} of ${CASES.length} meshes byte-identical; over ${vertices} vertices: ${JSON.stringify(total)}`);
});
