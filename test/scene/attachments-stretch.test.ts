// Attachments under stretched and mirrored parents (ARCHITECTURE §15), against 4×4 matrices composed in double
// precision: exact where the true product is a rotation times a per-axis scale (offset rotations by multiples of 90°,
// any offset under a mirrored parent of equal axis lengths, chains and joint parents of those), the shear dropped and
// counted otherwise with the axis lengths kept; mirrors propagate; keepWorld and detach keep the child; a child of a
// stretch-capable parent must be stretch-capable; instance anchors follow the stretched surface.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  liveSlot, markDirty, prepareDynamic, setDynamicScale, spawnDynamic, type DynamicSet,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { attach, createAttachments, detach, resolveAttachments, useStretchAttachments, setOffset, type Attachments, type JointSource } from '../../src/scene/attachments.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import type { MeshArena } from '../../src/render/meshes.ts';
import { createMeshArena } from '../../src/render/meshes-webgpu.ts';
import { createForwardPipelines, featureIndex } from '../../src/render/forward-pipelines.ts';
import { FEATURE_MIRROR, FEATURE_STRETCH, type MaterialSet } from '../../src/render/materials.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createAnchors, addInstanceAnchor, projectAnchors, ANCHOR_FIELDS } from '../../src/ui/anchors.ts';
import { STRETCH_ATTACHMENTS } from '../../src/scene/attachments-stretch.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { countingDevice } from '../render/fakes.ts';

// The per-axis attachment module arrives with a scene that has a stretch store (engine.ts createScene); these tests make the set themselves.
useStretchAttachments(STRETCH_ATTACHMENTS);

type M4 = number[];
type Q = [number, number, number, number];

/** T · R(q) · S(sx, sy, sz) from the definition. */
function trs(p: ArrayLike<number>, q: ArrayLike<number>, s: ArrayLike<number>): M4 {
  const [qx, qy, qz, qw] = [q[0], q[1], q[2], q[3]];
  const xx = qx * qx, yy = qy * qy, zz = qz * qz, xy = qx * qy, xz = qx * qz, yz = qy * qz, wx = qw * qx, wy = qw * qy, wz = qw * qz;
  return [
    (1 - 2 * (yy + zz)) * s[0], 2 * (xy + wz) * s[0], 2 * (xz - wy) * s[0], 0,
    2 * (xy - wz) * s[1], (1 - 2 * (xx + zz)) * s[1], 2 * (yz + wx) * s[1], 0,
    2 * (xz + wy) * s[2], 2 * (yz - wx) * s[2], (1 - 2 * (xx + yy)) * s[2], 0,
    p[0], p[1], p[2], 1,
  ];
}
function mul(a: M4, b: M4): M4 {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
/** A slot's matrix: position, rotation, word 3 × its ratios. */
function slotMatrix(dyn: DynamicSet, h: number): M4 {
  const t = dyn.transforms, o = h * 8, r = dyn.st!.ratios;
  return trs([t[o], t[o + 1], t[o + 2]], [t[o + 4], t[o + 5], t[o + 6], t[o + 7]], [t[o + 3] * r[h * 4], t[o + 3] * r[h * 4 + 1], t[o + 3] * r[h * 4 + 2]]);
}
/** An offset of 8 or 11 numbers as a matrix. */
function offsetMatrix(f: ArrayLike<number>): M4 {
  const a = f.length >= 11 ? [f[8], f[9], f[10]] : [1, 1, 1];
  return trs([f[0], f[1], f[2]], [f[4], f[5], f[6], f[7]], [f[3] * a[0], f[3] * a[1], f[3] * a[2]]);
}
/** The double-precision world (t.world, t.worldRatios) of the row of child handle h, as a matrix. */
function rowMatrix(att: Attachments, dyn: DynamicSet, h: number): M4 {
  const row = att.rowOf[liveSlot(dyn, h)], w = att.world, b = row * 8, r = att.worldRatios, a = row * 4;
  return trs([w[b], w[b + 1], w[b + 2]], [w[b + 4], w[b + 5], w[b + 6], w[b + 7]], [w[b + 3] * r[a], w[b + 3] * r[a + 1], w[b + 3] * r[a + 2]]);
}
const diff = (a: M4, b: M4): number => Math.max(...a.map((x, i) => Math.abs(x - b[i])));
const column = (m: M4, c: number): number => Math.hypot(m[c * 4], m[c * 4 + 1], m[c * 4 + 2]);
const det3 = (m: M4): number => m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);

const rng = createRng(77);
function unitQuat(): Q {
  let x = rng() - 0.5, y = rng() - 0.5, z = rng() - 0.5, w = rng() - 0.5;
  const l = Math.hypot(x, y, z, w); x /= l; y /= l; z /= l; w /= l;
  return [x, y, z, w];
}
const H = Math.SQRT1_2;
function qmul(a: Q, b: Q): Q {
  return [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
}
/**
 * The 12 rotations that map axes to axes whose quaternions are exact in float32 (and exactly unit): parents' rotations
 * live in the float32 slot, and any other unit quaternion rounds to one of norm 1 ± 6e-8 there, which no 1e-9 bound survives.
 */
const EXACT: Q[] = [[0, 0, 0, 1], [1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0],
  ...[[1, 1, 1], [1, -1, 1], [1, 1, -1], [-1, 1, 1]].flatMap(([a, b, c]) => [[a / 2, b / 2, c / 2, 0.5], [-a / 2, -b / 2, -c / 2, 0.5]] as Q[])];
/** The 24 rotations that map axes to axes (offsets live in double precision). */
const RIGHT: Q[] = (() => {
  const base: Q[] = [[0, 0, 0, 1], [H, 0, 0, H], [1, 0, 0, 0], [-H, 0, 0, H], [0, H, 0, H], [0, -H, 0, H]];
  const spin: Q[] = [[0, 0, 0, 1], [0, 0, H, H], [0, 0, 1, 0], [0, 0, -H, H]];
  return base.flatMap((b) => spin.map((s) => qmul(b, s)));
})();

function box(name: string): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 4, vertices: new Uint8Array(96), indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  };
}

function setup(capacity = 64) {
  const { device } = countingDevice();
  const plain = (device as unknown as { createBuffer(d: { size: number }): object }).createBuffer;
  (device as unknown as { createBuffer: unknown }).createBuffer = (d: { size: number }) => ({ ...plain(d), getMappedRange: () => new ArrayBuffer(d.size), unmap() {} });
  const arena: MeshArena = createMeshArena(device, createMemory(), [box('a'), box('plain')], 1, undefined, [1, 0]);
  const cache = createPipelineCache({
    createShaderModule: () => ({ getCompilationInfo: () => Promise.resolve({ messages: [] }) }), createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}),
    createRenderPipelineAsync: () => Promise.resolve({}),
  } as unknown as GPUDevice);
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  for (const w of [FEATURE_STRETCH, FEATURE_STRETCH | FEATURE_MIRROR]) featureIndex(forward.features, w, 'm');
  const dyn = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, capacity, capacity, undefined, forward.features,
    { arena, listed: Uint8Array.from([1, 0]) });
  const materials = {
    alphaOf: new Uint8Array(1), doubleSidedOf: new Uint8Array(1), featuresOf: new Uint32Array(1), features2Of: new Uint32Array(1), bindGroupOf: new Uint16Array(1), bindGroups: [{}],
    uvFold: new Uint8Array(1), uv: new Float32Array([1, 1, 0, 0]), uvBakeOf: new Uint16Array(1), names: ['m'],
  } as unknown as MaterialSet;
  const att = createAttachments();
  // Mesh 0 is marked stretch: true, mesh 1 not. The slot first: a spawn that grows storage replaces dyn.handles.
  const spawn = (stretch = true): number => { const s = spawnDynamic(dyn, arena, materials, stretch ? 0 : 1); return dyn.handles[s]; };
  const slot = (h: number): number => liveSlot(dyn, h);
  /** Places an instance: position, rotation, per-axis scale. */
  const place = (h: number, p: number[], q: ArrayLike<number>, s: number[]): void => {
    const k = slot(h);
    dyn.transforms.set(p, k * 8);
    dyn.transforms.set(q, k * 8 + 4);
    setDynamicScale(dyn, k, s[0], s[1], s[2]);
  };
  const frame = (): void => { resolveAttachments(att, dyn); prepareDynamic(dyn, arena, new Float32Array(24), 0, 0, 0); };
  return { dyn, att, arena, spawn, slot, place, frame };
}

test('named offset scale takes signed axis lengths and composes like a packed offset', () => {
  const { dyn, att, spawn, slot, frame } = setup();
  const parent = spawn(), named = spawn(), packed = spawn();
  attach(att, dyn, named, parent, { offset: { position: [1, 0, 2], scale: [2, -4, 1] } });
  attach(att, dyn, packed, parent, { offset: [1, 0, 2, 4, 0, 0, 0, 1, 0.5, -1, 0.25] });
  frame();
  assert.deepEqual(slotMatrix(dyn, slot(named)), slotMatrix(dyn, slot(packed)));
  assert.equal(dyn.st!.mirrored[slot(named)], 1);
  setOffset(att, dyn, named, { scale: [0, 0, 0] });
  frame();
  assert.equal(dyn.transforms[slot(named) * 8 + 3], 0);
});

test('offsets by multiples of 90° under stretched and mirrored parents are exact (1e-9 against 4×4 matrices), and so is every offset under a mirror of equal axes', () => {
  const { dyn, att, spawn, slot, place, frame } = setup(256);
  let worst = 0, mirrorsChecked = 0;
  const parentScales = [[3, 1, 0.5], [-2, 1, 1], [2, -0.5, -1], [-1, -1, -1.5], [0.25, 4, -2]];
  for (const s of parentScales) {
    for (const [k, q] of RIGHT.entries()) {
      const parent = spawn(), child = spawn();
      place(parent, [Math.round(rng() * 10), 1, -2], EXACT[k % EXACT.length], s);
      // Offset factors per axis, a mirrored one among them.
      const offset = [0.5, -1, 2, 1.5, ...q, 1, rng() < 0.5 ? -2 : 2, 0.5];
      attach(att, dyn, child, parent, { offset });
      frame();
      const want = mul(slotMatrix(dyn, slot(parent)), offsetMatrix(offset));
      worst = Math.max(worst, diff(rowMatrix(att, dyn, child), want));
      // The child's slot holds that world in float32, and its mirror state is the product's.
      assert.ok(diff(slotMatrix(dyn, slot(child)), want) < 1e-5);
      assert.equal(dyn.st!.mirrored[slot(child)], det3(want) < 0 ? 1 : 0);
      mirrorsChecked += det3(want) < 0 ? 1 : 0;
    }
  }
  // A mirror whose axes are equal in length: any offset rotation is exact.
  for (let i = 0; i < 40; i++) {
    const parent = spawn(), child = spawn();
    place(parent, [1, 2, 3], EXACT[i % EXACT.length], [1.5 * (i % 2 ? -1 : 1), -1.5, 1.5]);
    const offset = [rng(), rng(), rng(), 0.5 + rng(), ...unitQuat()];
    attach(att, dyn, child, parent, { offset });
    frame();
    worst = Math.max(worst, diff(rowMatrix(att, dyn, child), mul(slotMatrix(dyn, slot(parent)), offsetMatrix(offset))));
  }
  assert.ok(mirrorsChecked > 40, `${mirrorsChecked} mirrored children`);
  assert.ok(worst < 1e-9, `largest difference ${worst}`);
  assert.equal(att.sheared, 0);
  // Any parent rotation (rounded to float32 in its slot, as the uniform attachments are tested): within 1e-5.
  let loose = 0;
  for (const [k, q] of RIGHT.entries()) {
    const parent = spawn(), child = spawn();
    place(parent, [1, -2, 0.5], unitQuat(), parentScales[k % parentScales.length]);
    const offset = [0.5, -1, 2, 1.5, ...q, 1, -2, 0.5];
    attach(att, dyn, child, parent, { offset });
    frame();
    loose = Math.max(loose, diff(rowMatrix(att, dyn, child), mul(slotMatrix(dyn, slot(parent)), offsetMatrix(offset))));
  }
  assert.ok(loose < 1e-5, `any parent rotation: ${loose}`);
});

test('other offsets keep the position exactly and every axis length; only the shear is dropped, and counted', () => {
  const { dyn, att, spawn, slot, place, frame } = setup(64);
  const parent = spawn();
  place(parent, [0, 0, 0], EXACT[5], [3, 1, -0.75]);
  const children: [number, number[]][] = [];
  for (let i = 0; i < 20; i++) {
    const child = spawn(), offset = [rng() - 0.5, rng(), rng() - 0.5, 0.5 + rng(), ...unitQuat()];
    attach(att, dyn, child, parent, { offset });
    children.push([child, offset]);
  }
  frame();
  assert.equal(att.sheared, 20);
  for (const [child, offset] of children) {
    const want = mul(slotMatrix(dyn, slot(parent)), offsetMatrix(offset)), got = rowMatrix(att, dyn, child);
    for (let k = 12; k < 15; k++) assert.ok(Math.abs(got[k] - want[k]) < 1e-9, 'position');
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(column(got, c) - column(want, c)) < 1e-9, `axis ${c} length`);
    assert.equal(Math.sign(det3(got)), Math.sign(det3(want)), 'mirrored as the product is');
  }
  // A frame in which nothing moved visits nothing; moving the parent resolves every row again.
  frame();
  assert.equal(att.visited, 0);
  place(parent, [1, 0, 0], unitQuat(), [3, 1, -0.75]);
  frame();
  assert.equal(att.resolved, 20);
});

test('chains and joint parents: compose exactly where every level is a rotation by multiples of 90°', () => {
  const { dyn, att, spawn, slot, place, frame } = setup(64);
  const root = spawn(), a = spawn(), b = spawn();
  place(root, [2, 0, 1], EXACT[7], [2, -1, 0.5]);
  const oa = [1, 0, 0, 2, ...RIGHT[5], 1, 1, -3], ob = [0, 1, 0.5, 0.5, ...RIGHT[17], 2, 1, 1];
  attach(att, dyn, a, root, { offset: oa });
  attach(att, dyn, b, a, { offset: ob });
  frame();
  const wantA = mul(slotMatrix(dyn, slot(root)), offsetMatrix(oa)), wantB = mul(wantA, offsetMatrix(ob));
  assert.ok(diff(rowMatrix(att, dyn, b), wantB) < 1e-9, `chain ${diff(rowMatrix(att, dyn, b), wantB)}`);
  // A joint parent: the joint's model matrix a rotation by 90° times a uniform scale, plus a translation.
  const model = new Float64Array(24);
  const jm = trs([0.5, 1.5, 0], RIGHT[9], [1.25, 1.25, 1.25]);
  const rows = [0, 1, 2].flatMap((r) => [jm[r], jm[4 + r], jm[8 + r], jm[12 + r]]);
  model.set(rows, 12);
  const source: JointSource = { model, version: 1, owner: { version: 1 }, skeleton: { jointCount: 2 } };
  const held = spawn(), oh = [0.1, 0.2, 0.3, 1, ...RIGHT[3], -1, 1, 1];
  attach(att, dyn, held, root, { joint: { source, index: 1 }, offset: oh });
  frame();
  const want = mul(mul(slotMatrix(dyn, slot(root)), jm), offsetMatrix(oh));
  assert.ok(diff(rowMatrix(att, dyn, held), want) < 1e-9, `joint ${diff(rowMatrix(att, dyn, held), want)}`);
  // keepWorld on a joint parent: the joint is taken out of the inverted offset; the child stays where it is.
  const kept = spawn();
  place(kept, [1, 2, -1], qmul(EXACT[7], RIGHT[11]), [0.5, 2, -1]);
  frame();
  const before = slotMatrix(dyn, slot(kept));
  attach(att, dyn, kept, root, { joint: { source, index: 1 }, keepWorld: true });
  frame();
  assert.ok(diff(slotMatrix(dyn, slot(kept)), before) < 1e-5, `joint keepWorld ${diff(slotMatrix(dyn, slot(kept)), before)}`);
});

test('keepWorld and detach keep the child where it is; a child of a stretch-capable parent must be one too', () => {
  const { dyn, att, spawn, slot, place, frame } = setup(64);
  const parent = spawn(), child = spawn(), plain = spawn(false);
  place(parent, [1, 2, 3], unitQuat(), [2, -0.5, 1]);
  // The child turned by 90° against its parent (so its world is a per-axis TRS below it), stretched and mirrored itself.
  const pq = Array.from(dyn.transforms.subarray(slot(parent) * 8 + 4, slot(parent) * 8 + 8)) as Q;
  place(child, [4, -1, 0], qmul(pq, RIGHT[7]), [0.5, -3, 1]);
  frame();
  const before = slotMatrix(dyn, slot(child));
  attach(att, dyn, child, parent, { keepWorld: true });
  frame();
  assert.ok(diff(slotMatrix(dyn, slot(child)), before) < 1e-5, `keepWorld ${diff(slotMatrix(dyn, slot(child)), before)}`);
  // The parent moves and rescales; detach keeps the child's world and its ratios.
  place(parent, [0, 0, 0], unitQuat(), [1, 1, -2]);
  frame();
  const held = slotMatrix(dyn, slot(child)), mirrored = dyn.st!.mirrored[slot(child)];
  detach(att, dyn, child);
  frame();
  assert.ok(diff(slotMatrix(dyn, slot(child)), held) < 1e-6);
  assert.equal(dyn.st!.mirrored[slot(child)], mirrored);
  // A plain child under a stretch-capable parent, and per-axis factors on a plain child, fail naming the meshes.
  assert.throws(() => attach(att, dyn, plain, parent, {}), /the parent's mesh 0 has stretch: true, so the child's mesh 1 needs it too/);
  const plainParent = spawn(false);
  assert.throws(() => attach(att, dyn, plain, plainParent, { offset: [0, 0, 0, 1, 0, 0, 0, 1, 1, 2, 1] }), /need the child's mesh 1 marked stretch: true/);
  attach(att, dyn, plain, plainParent, { offset: [0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1] });
  assert.throws(() => setOffset(att, dyn, plain, [0, 0, 0, 1, 0, 0, 0, 1, 2, 1, 1]), /marked stretch: true/);
  // A stretch child under a plain parent: the parent's ratios are 1.
  const sc = spawn();
  attach(att, dyn, sc, plainParent, { offset: [0, 1, 0, 2, 0, 0, 0, 1, 1, 0.5, -1] });
  frame();
  assert.deepEqual(Array.from(dyn.st!.ratios.subarray(slot(sc) * 4, slot(sc) * 4 + 3)), [1, 0.5, -1]);
  assert.equal(dyn.st!.mirrored[slot(sc)], 1);
});

test('instance anchors follow the stretched surface: p + s · rotate(q, ratios ⊙ offset)', () => {
  const { dyn, spawn, slot, place } = setup(8);
  const h = spawn();
  const q = unitQuat();
  place(h, [1, 2, -3], q, [2, -0.5, 1]);
  const anchors = createAnchors();
  const a = addInstanceAnchor(anchors, h, 0.4, 1, -0.2);
  const camera = { viewProj: mat4.create(), view: mat4.create(), near: 0.1 };
  mat4.lookAt(camera.view, [0, 3, 10], [0, 0, 0], [0, 1, 0]);
  mat4.mul(camera.viewProj, mat4.perspectiveReverseZ(mat4.create(), 1, 1, 0.1), camera.view);
  projectAnchors(anchors, camera, dyn, 100, 100);
  const m = slotMatrix(dyn, slot(h));
  const x = [0, 1, 2].map((r) => m[r] * 0.4 + m[4 + r] * 1 + m[8 + r] * -0.2 + m[12 + r]);
  const depth = -(camera.view[2] * x[0] + camera.view[6] * x[1] + camera.view[10] * x[2] + camera.view[14]);
  const o = (a & 0xffff) * ANCHOR_FIELDS;
  assert.ok(Math.abs(anchors.out[o + 2] - depth) < 1e-5, `depth ${anchors.out[o + 2]} against ${depth}`);
  // Without a stretch region the loop is the one it always was: dyn.st is what chooses it.
  assert.ok(dyn.st !== null);
  void markDirty;
});

test('keepWorld reads the current ratios of an unresolved stretched parent', () => {
  const { dyn, att, spawn, slot, place, frame } = setup();
  const root = spawn(), parent = spawn(), child = spawn();
  place(root, [2, 3, 4], [0, 0, 0, 1], [-2, 1, 0.5]);
  place(child, [1, 2, 3], [0, 0, 0, 1], [1, 2, 1]);
  const before = slotMatrix(dyn, slot(child));
  attach(att, dyn, parent, root, undefined);
  attach(att, dyn, child, parent, { keepWorld: true });
  frame();
  assert.ok(diff(slotMatrix(dyn, slot(child)), before) < 1e-5);
});
