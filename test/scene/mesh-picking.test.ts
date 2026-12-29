// Triangle picking (src/scene/mesh-picking.ts) on meshes encoded by buildMesh, as a scene holds them. The oracle
// is not the picker's own maths: a point on the box's top face, where uv0 is an affine map of the local position,
// is placed in the world through mat4.fromTRS and the per-axis scale, and a ray from outside the box aimed at it
// must come back with that point, that uv and the face's outward normal, whatever the rotation, stretch or mirror.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import * as mat4 from '../../src/core/math/mat4.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createMeshHit, createMeshPicker, pickMeshes, type MeshHit, type PickInstances } from '../../src/scene/mesh-picking.ts';
import { pickBox } from './pick-box.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { runProbe } from '../support/probe-process.ts';

/** A world point of the top face at local (x, 1, z): world = position + rotate(q, axes ⊙ local), through mat4. */
function placeLocal(local: number[], position: number[], q: number[], axes: number[]): number[] {
  const m = mat4.fromTRS(mat4.create(), position, q, 1);
  const p = [local[0] * axes[0], local[1] * axes[1], local[2] * axes[2]];
  return [0, 1, 2].map((i) => m[i] * p[0] + m[4 + i] * p[1] + m[8 + i] * p[2] + m[12 + i]);
}

/** The top face's outward normal in the world: rotate(q, (0, 1, 0) ⊘ axes), normalised, through mat4. */
function topNormal(q: number[], axes: number[]): number[] {
  const m = mat4.fromTRS(mat4.create(), [0, 0, 0], q, 1);
  const n = [0, 1 / axes[1], 0];
  const w = [0, 1, 2].map((i) => m[i] * n[0] + m[4 + i] * n[1] + m[8 + i] * n[2]);
  const l = Math.hypot(w[0], w[1], w[2]);
  return w.map((x) => x / l);
}

function randomQuat(rng: () => number): number[] {
  const q = [rng() - 0.5, rng() - 0.5, rng() - 0.5, rng() - 0.5], l = Math.hypot(...q);
  return q.map((x) => x / l);
}

/** Slots for PickInstances: slot 0 is the null slot. */
function slots(capacity: number, stretched: boolean): PickInstances & { count: number } {
  return {
    count: 1, handles: new Int32Array(capacity), mesh: new Int32Array(capacity), visible: new Uint8Array(capacity),
    transforms: new Float32Array(capacity * 8), stretch: stretched ? new Float32Array(capacity * 4) : new Float32Array(0),
  };
}

/** Writes a dynamic instance at slot: transform word 3 is the largest |axis| and the ratios carry the rest (Instance.scale). */
function put(inst: PickInstances & { count: number }, slot: number, handle: number, mesh: number, position: number[], q: number[], axes: number[]): void {
  const s = Math.max(...axes.map(Math.abs)), b = slot * 8;
  inst.handles[slot] = handle; inst.mesh[slot] = mesh; inst.visible[slot] = 1;
  inst.transforms.set([position[0], position[1], position[2], s, q[0], q[1], q[2], q[3]], b);
  if (inst.stretch.length > 0) inst.stretch.set([axes[0] / s, axes[1] / s, axes[2] / s, 0], slot * 4);
  else assert.ok(axes.every((a) => a === s), 'a scene without stretch has uniform scales');
  inst.count = Math.max(inst.count, slot + 1);
}

function ray(origin: number[], dir: number[]): Float32Array {
  const l = Math.hypot(dir[0], dir[1], dir[2]);
  return new Float32Array([origin[0], origin[1], origin[2], dir[0] / l, dir[1] / l, dir[2] / l]);
}

const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps: number, what: string): void => {
  for (let i = 0; i < b.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= eps, `${what}: ${Array.from(a)} ≉ ${Array.from(b)}`);
};

/** Aims a ray from outside at local top-face point (x, z) of the given placement; checks the hit against the oracle. */
function aimAtTop(
  pick: (r: Float32Array, hit: MeshHit) => boolean, rng: () => number, position: number[], q: number[], axes: number[], what: string,
): MeshHit {
  const x = rng() * 1.8 - 0.9, z = rng() * 1.8 - 0.9;
  const w = placeLocal([x, 1, z], position, q, axes), n = topNormal(q, axes);
  // From the outward side of the face, tilted up to about 50° off its normal.
  const tilt = [rng() - 0.5, rng() - 0.5, rng() - 0.5];
  const dir = [-n[0] + tilt[0], -n[1] + tilt[1], -n[2] + tilt[2]];
  const dl = Math.hypot(...dir), d = dir.map((v) => v / dl);
  const r = ray([w[0] - d[0] * 7, w[1] - d[1] * 7, w[2] - d[2] * 7], d);
  const hit = createMeshHit();
  assert.ok(pick(r, hit), `${what}: no hit`);
  const scale = Math.max(...axes.map(Math.abs));
  close(hit.point, w, 2e-4 * scale + 1e-4, `${what} point`);
  close(hit.uv, [(x + 1) / 2, (z + 1) / 2], 2e-4, `${what} uv`);
  close(hit.normal, n, 1e-4, `${what} normal`);
  assert.ok(Math.abs(hit.t - 7) < 2e-4 * scale + 1e-4, `${what}: t ${hit.t}`);
  return hit;
}

test('mesh picking: rotated, stretched and mirrored dynamic instances return the point, uv0 and outward normal aimed at', () => {
  const mesh = pickBox();
  const picker = createMeshPicker({ meshes: [mesh] }, { meshes: ['box'] });
  const rng = createRng(5);
  const axesSets = [[1, 1, 1], [2, 2, 2], [2, 0.5, 1.5], [-1.5, 1, 1], [1, -2, 0.7], [-1, -1, 1], [-1.2, -0.8, -2]];
  for (const axes of axesSets) {
    for (let k = 0; k < 40; k++) {
      const inst = slots(8, true);
      const position = [rng() * 20 - 10, rng() * 5, rng() * 20 - 10], q = randomQuat(rng);
      put(inst, 3, (7 << 12) | 3, 0, position, q, axes);
      const hit = aimAtTop((r, h) => pickMeshes(picker, r, inst, h), rng, position, q, axes, `axes ${axes}`);
      assert.equal(picker.handle, (7 << 12) | 3);
      assert.equal(hit.staticIndex, -1);
      assert.equal(hit.mesh, 0);
      assert.equal(hit.submesh, 1, 'the top face is submesh 1');
      assert.ok(hit.triangle >= 0 && hit.triangle < 32);
    }
  }
});

test('mesh picking: static placements with per-axis and mirrored scales, and nearest-wins against dynamic instances', () => {
  const box = pickBox(), other = pickBox('other');
  const statics = [
    { mesh: 1, position: [0, 0, 0] }, // a mesh that does not take part
    { mesh: 0, position: [4, 0, 1], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2], scale: [1.5, -0.5, 2] },
    { mesh: 0, position: [-4, 2, 0], scale: -1 },
  ];
  const picker = createMeshPicker({ meshes: [box, other], statics }, { meshes: [0] });
  assert.equal(picker.staticCount, 2);
  const rng = createRng(9);
  const inst = slots(4, false);
  for (const [j, s] of [[1, statics[1]], [2, statics[2]]] as const) {
    const axes = typeof s.scale === 'number' ? [s.scale, s.scale, s.scale] : s.scale!;
    for (let k = 0; k < 30; k++) {
      const hit = aimAtTop((r, h) => pickMeshes(picker, r, inst, h), rng, s.position, s.rotation ?? [0, 0, 0, 1], axes, `static ${j}`);
      assert.equal(picker.handle, 0);
      assert.equal(hit.staticIndex, j, 'the index in SceneContent.statics');
    }
  }
  // A dynamic box (y 5 … 7) above static 2 (y 1 … 3, mirrored: its top face is the lower one, at y = 1): the nearer wins.
  put(inst, 1, 0x1001, 0, [-4, 6, 0], [0, 0, 0, 1], [1, 1, 1]);
  const hit = createMeshHit();
  assert.ok(pickMeshes(picker, ray([-4, 20, 0.3], [0, -1, 0]), inst, hit));
  assert.equal(picker.handle, 0x1001);
  close(hit.point, [-4, 7, 0.3], 1e-4, 'the dynamic top');
  assert.ok(pickMeshes(picker, ray([-4, -20, 0.3], [0, 1, 0]), inst, hit));
  assert.equal(hit.staticIndex, 2, 'from below, the static is nearer');
  close(hit.point, [-4, 1, 0.3], 1e-4, 'the static bottom (its mirrored top)');
  // Hidden, freed and other-mesh slots are not hit; a recycled slot answers with its new handle.
  inst.visible[1] = 0;
  assert.ok(pickMeshes(picker, ray([-4, 20, 0.3], [0, -1, 0]), inst, hit));
  assert.equal(hit.staticIndex, 2);
  inst.visible[1] = 1; inst.handles[1] = 0;
  assert.ok(pickMeshes(picker, ray([-4, 20, 0.3], [0, -1, 0]), inst, hit));
  assert.equal(hit.staticIndex, 2);
  put(inst, 1, 0x2001, 1, [-4, 6, 0], [0, 0, 0, 1], [1, 1, 1]);
  assert.ok(pickMeshes(picker, ray([-4, 20, 0.3], [0, -1, 0]), inst, hit));
  assert.equal(hit.staticIndex, 2, 'a mesh not taking part is not hit');
  put(inst, 1, 0x3001, 0, [-4, 6, 0], [0, 0, 0, 1], [1, 1, 1]);
  assert.ok(pickMeshes(picker, ray([-4, 20, 0.3], [0, -1, 0]), inst, hit));
  assert.equal(picker.handle, 0x3001);
  // From inside: the face ahead, hit from behind, not the one behind the origin; the normal is still the outward one.
  assert.ok(pickMeshes(picker, ray([-4, 6.2, 0.3], [0, 1, 0]), inst, hit));
  close(hit.point, [-4, 7, 0.3], 1e-4, 'from inside');
  assert.ok(Math.abs(hit.t - 0.8) < 1e-4, `t ${hit.t}`);
  close(hit.normal, [0, 1, 0], 1e-6, 'outward normal from inside');
  // Behind the origin, and a miss, report nothing and reset the hit.
  assert.equal(pickMeshes(picker, ray([-4, 20, 0.3], [0, 1, 0]), inst, hit), false);
  assert.equal(hit.t, Infinity);
  assert.equal(hit.mesh, -1);
  assert.equal(pickMeshes(picker, ray([30, 20, 0], [0, -1, 0]), inst, hit), false);
});

test('mesh picking: the triangle and submesh name the index range in MeshDesc.indices, with baseVertex and uint32 indices at an odd offset', () => {
  const box = pickBox();
  const u16 = new Uint16Array(box.indices.buffer, box.indices.byteOffset, box.indices.byteLength / 2);
  const top = box.submeshes[1], base = 20; // the top grid's first vertex
  // The same mesh with its top face's indices lowered by baseVertex, as uint32 at an odd byte offset.
  const wide = new Uint32Array(u16.length);
  for (let i = 0; i < u16.length; i++) wide[i] = i >= top.firstIndex ? u16[i] - base : u16[i];
  const odd = new Uint8Array(wide.byteLength + 1).subarray(1);
  odd.set(new Uint8Array(wide.buffer));
  const shifted: MeshDesc = {
    ...box, indices: odd, indexFormat: 'uint32',
    submeshes: [box.submeshes[0], { ...top, baseVertex: base }],
  };
  const inst = slots(4, false);
  put(inst, 1, 0x101, 0, [0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
  const p = decodeVertices('static', box.vertices, box.vertexCount, box.aabbMin, box.aabbMax, box.uvMin, box.uvMax).positions;
  for (const m of [box, shifted]) {
    const picker = createMeshPicker({ meshes: [m] }, { meshes: [0] });
    const rng = createRng(3);
    for (let k = 0; k < 50; k++) {
      const x = rng() * 1.9 - 0.95, z = rng() * 1.9 - 0.95;
      const hit = createMeshHit();
      assert.ok(pickMeshes(picker, ray([x, 5, z], [0, -1, 0]), inst, hit));
      assert.equal(hit.submesh, 1);
      // The triangle's three indices, read from the original mesh, hold the point.
      const i0 = u16[top.firstIndex + 3 * hit.triangle], i1 = u16[top.firstIndex + 3 * hit.triangle + 1], i2 = u16[top.firstIndex + 3 * hit.triangle + 2];
      const xs = [i0, i1, i2].map((i) => p[i * 3]), zs = [i0, i1, i2].map((i) => p[i * 3 + 2]);
      assert.ok(x >= Math.min(...xs) - 1e-6 && x <= Math.max(...xs) + 1e-6 && z >= Math.min(...zs) - 1e-6 && z <= Math.max(...zs) + 1e-6, `triangle ${hit.triangle}`);
      close(hit.uv, [(x + 1) / 2, (z + 1) / 2], 2e-4, 'uv');
    }
  }
});

test('mesh picking: options are checked, and only the meshes that take part are copied', () => {
  const box = pickBox(), other = pickBox('other');
  assert.throws(() => createMeshPicker({ meshes: [box] }, { meshes: ['crate'] }), /no mesh named "crate"/);
  assert.throws(() => createMeshPicker({ meshes: [box] }, { meshes: [1] }), /mesh 1 out of range/);
  assert.throws(() => createMeshPicker({ meshes: [box] }, { meshes: [0.5] }), /out of range/);
  assert.throws(() => createMeshPicker({ meshes: [box] }, null as never), /expected \{ meshes/);
  assert.throws(() => createMeshPicker({ meshes: [{ ...box, layout: 'skinned' }] }, { meshes: [0] }), /vertex bytes, expected \d+ × 32/);
  assert.throws(() => createMeshPicker({ meshes: [{ ...box, morph: {} }] }, { meshes: [0] }), /morph targets/);
  const bad = new Uint16Array(box.indices.buffer.slice(box.indices.byteOffset, box.indices.byteOffset + box.indices.byteLength));
  bad[4] = box.vertexCount;
  assert.throws(() => createMeshPicker({ meshes: [{ ...box, indices: new Uint8Array(bad.buffer) }] }, { meshes: [0] }), /≥ vertexCount/);
  // One mesh of two, listed twice: one copy, and its bytes counted once.
  const one = createMeshPicker({ meshes: [box, other] }, { meshes: ['box', 0] });
  assert.ok(one.meshes[0] !== null && one.meshes[1] === null);
  const both = createMeshPicker({ meshes: [box, other] }, { meshes: ['box', 'other'] });
  const pm = one.meshes[0]!;
  const [tree] = pm.trees;
  const copy = 6 * box.vertexCount + 4 * box.vertexCount + 2 * (box.indices.byteLength / 2) + 4 * 3 + 64
    + pm.submeshFirst.byteLength + 4 * pm.submeshFirst.length + pm.sources.byteLength + tree.nodes.byteLength + tree.links.byteLength + tree.order.byteLength;
  // 42 triangles: 6 leaves (five of 8, one of 2) and 5 inner nodes, 32 B each, and 4 B per triangle of order.
  assert.equal(tree.nodes.byteLength + tree.links.byteLength + tree.order.byteLength, 11 * 32 + 42 * 4);
  assert.equal(one.bytes, copy);
  assert.equal(both.bytes, 2 * copy);
  assert.equal(createMeshPicker({ meshes: [box] }, { meshes: [] }).bytes, 0);
});

/** Every triangle of every placement in the world (mat4 and the renderer's decoder), and the nearest along a ray. */
function bruteForce(
  meshes: MeshDesc[], placements: { mesh: number; position: number[]; q: number[]; axes: number[]; id: number }[],
): (r: Float32Array) => { t: number; id: number; tri: number } {
  const world: { tri: Float64Array; id: number; count: number }[] = placements.map((p) => {
    const m = meshes[p.mesh];
    const d = decodeVertices('static', m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
    const idx = new Uint16Array(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength / 2);
    const mat = mat4.fromTRS(mat4.create(), p.position, p.q, 1);
    const tri = new Float64Array(idx.length * 3);
    for (let i = 0; i < idx.length; i++) {
      const v = idx[i], x = d.positions[v * 3] * p.axes[0], y = d.positions[v * 3 + 1] * p.axes[1], z = d.positions[v * 3 + 2] * p.axes[2];
      for (let k = 0; k < 3; k++) tri[i * 3 + k] = mat[k] * x + mat[4 + k] * y + mat[8 + k] * z + mat[12 + k];
    }
    return { tri, id: p.id, count: idx.length / 3 };
  });
  return (r) => {
    let bt = Infinity, bid = -1, btri = -1;
    const dx = r[3], dy = r[4], dz = r[5];
    for (const w of world) {
      const v = w.tri;
      for (let t = 0; t < w.count; t++) {
        const o = t * 9, ax = v[o], ay = v[o + 1], az = v[o + 2];
        const e1x = v[o + 3] - ax, e1y = v[o + 4] - ay, e1z = v[o + 5] - az, e2x = v[o + 6] - ax, e2y = v[o + 7] - ay, e2z = v[o + 8] - az;
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-14) continue;
        const sx = r[0] - ax, sy = r[1] - ay, sz = r[2] - az;
        const a = (sx * px + sy * py + sz * pz) / det;
        if (a < 0 || a > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const b = (dx * qx + dy * qy + dz * qz) / det;
        if (b < 0 || a + b > 1) continue;
        const d = (e2x * qx + e2y * qy + e2z * qz) / det;
        if (d >= 0 && d < bt) { bt = d; bid = w.id; btri = t; }
      }
    }
    return { t: bt, id: bid, tri: btri };
  };
}

test('mesh picking: the BVH finds what testing every triangle in the world finds, on random rays', () => {
  const rng = createRng(17);
  // A bumpy 24 × 24 terrain and a soup of 600 random, overlapping triangles of all sizes.
  const terrain: number[] = [], tIdx: number[] = [];
  for (let j = 0; j <= 24; j++) for (let i = 0; i <= 24; i++) terrain.push(i - 12, Math.sin(i * 0.7) * Math.cos(j * 0.5) * 2, j - 12);
  for (let j = 0; j < 24; j++) for (let i = 0; i < 24; i++) { const a = j * 25 + i; tIdx.push(a, a + 25, a + 1, a + 1, a + 25, a + 26); }
  const soup: number[] = [], sIdx: number[] = [];
  for (let t = 0; t < 600; t++) {
    const c = [rng() * 16 - 8, rng() * 16 - 8, rng() * 16 - 8], size = rng() < 0.1 ? 6 : 0.3 + rng();
    for (let v = 0; v < 3; v++) { soup.push(c[0] + (rng() - 0.5) * size, c[1] + (rng() - 0.5) * size, c[2] + (rng() - 0.5) * size); sIdx.push(t * 3 + v); }
  }
  const meshes = [buildMesh({ name: 'terrain', positions: terrain, indices: tIdx }), buildMesh({ name: 'soup', positions: soup, indices: sIdx })];
  const placements = [
    { mesh: 0, position: [0, -4, 0], q: [0, 0, 0, 1], axes: [1, 1, 1], id: 1 },
    { mesh: 1, position: [3, 2, -1], q: randomQuat(rng), axes: [1.5, -0.75, 1], id: 2 },
    { mesh: 1, position: [-6, 5, 4], q: randomQuat(rng), axes: [-0.5, 1, 2], id: 3 },
    { mesh: 0, position: [0, 9, 0], q: randomQuat(rng), axes: [0.6, -1.2, 0.9], id: 4 },
  ];
  const picker = createMeshPicker({ meshes }, { meshes: [0, 1] });
  assert.ok(picker.meshes[1]!.trees[0].nodes.length / 6 > 100, 'a deep tree');
  const inst = slots(8, true);
  for (const [k, p] of placements.entries()) put(inst, k + 1, p.id, p.mesh, p.position, p.q, p.axes);
  const oracle = bruteForce(meshes, placements);
  const hit = createMeshHit();
  let hits = 0;
  for (let k = 0; k < 3000; k++) {
    const o = [rng() * 50 - 25, rng() * 50 - 25, rng() * 50 - 25];
    const target = [rng() * 24 - 12, rng() * 20 - 8, rng() * 24 - 12];
    // Every tenth ray runs along a world axis.
    const dir = k % 10 === 0 ? [0, 0, 0].map((_, i) => (i === k % 3 ? (rng() < 0.5 ? -1 : 1) : 0)) : [target[0] - o[0], target[1] - o[1], target[2] - o[2]];
    const r = ray(o, dir);
    const want = oracle(r), got = pickMeshes(picker, r, inst, hit);
    assert.equal(got, want.t < Infinity, `ray ${k}: hit ${got}, oracle ${want.t}`);
    if (!got) continue;
    hits++;
    assert.ok(Math.abs(hit.t - want.t) <= 1e-4 * (1 + want.t), `ray ${k}: t ${hit.t} vs ${want.t}`);
    // The same instance, unless two surfaces lie within the tolerance of each other there.
    if (Math.abs(hit.t - want.t) < 1e-7) assert.equal(picker.handle, want.id, `ray ${k}: instance`);
  }
  assert.ok(hits > 1000, `only ${hits} hits`);
});

test('mesh picking allocates nothing per pick', async () => {
  const script = fileURLToPath(new URL('./mesh-picking-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = await runProbe([...flags, script]);
  assert.equal(run.status, 0, run.stderr || run.signal || 'mesh picking allocation probe failed');
});

test('mesh picking ignores the rounded draw slot of a static placement', () => {
  const position = [0, -2.1, 0];
  const picker = createMeshPicker({ meshes: [pickBox()], statics: [{ mesh: 0, position }] }, { meshes: [0] });
  const inst = { ...slots(2, false), staticSlot: new Uint8Array([0, 1]) };
  put(inst, 1, 42, 0, position, [0, 0, 0, 1], [1, 1, 1]);
  const hit = createMeshHit();
  assert.ok(pickMeshes(picker, ray([0, 5, 0.3], [0, -1, 0]), inst, hit));
  assert.equal(hit.staticIndex, 0);
  assert.equal(picker.handle, 0);
});
