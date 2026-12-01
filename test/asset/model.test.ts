// Models of placed parts (src/asset/model.ts): transforms as three.js's Object3D (Euler orders, quaternions, nested
// groups; with bench/.vendor present against three's own matrixWorld and normal matrix), normals under non-uniform
// scale, mirrors that keep the winding counter-clockwise, flat shading, materials and three's material groups,
// vertex colours, models reused as sub-assemblies, and the validation errors.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModel, type BakedMeshInput, type Model } from '../../src/asset/model.ts';
import { box, cylinder, lathe, plane, sphere, type Geometry } from '../../src/asset/primitives.ts';
import { srgbToLinear } from '../../src/core/math/color.ts';
import { loadThree } from '../../bench/geometry/three-primitives.ts';

type V3 = [number, number, number];
const vtx = (a: ArrayLike<number>, i: number): V3 => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
const near = (a: ArrayLike<number>, b: ArrayLike<number>, tol: number): boolean => a.length === b.length && Array.from(a).every((v, i) => Math.abs(v - b[i]) <= tol);
const three = await loadThree();

/** Every triangle of non-zero area counter-clockwise from the side its vertex normals face, and its signed volume. */
function orientation(m: BakedMeshInput): { clockwise: number; volume6: number } {
  let clockwise = 0, volume6 = 0;
  for (let t = 0; t < m.indices.length; t += 3) {
    const [a, b, c] = [m.indices[t], m.indices[t + 1], m.indices[t + 2]];
    const pa = vtx(m.positions, a), pb = vtx(m.positions, b), pc = vtx(m.positions, c);
    volume6 += dot(pa, cross(pb, pc));
    const fn = cross(sub(pb, pa), sub(pc, pa));
    if (len(fn) < 1e-9) continue;
    const mean: V3 = [0, 0, 0];
    for (const k of [a, b, c]) { const n = vtx(m.normals!, k); mean[0] += n[0]; mean[1] += n[1]; mean[2] += n[2]; }
    if (dot(fn, mean) <= 0) clockwise++;
  }
  return { clockwise, volume6 };
}

test('one part at the origin is its geometry, in one submesh of its material', () => {
  const g = box(1, 2, 3, 2, 1, 1);
  const m = createModel().add(g, { material: 3 }).toMeshInput('crate');
  assert.equal(m.name, 'crate');
  // Equal values (a transform by the identity turns −0 into 0).
  assert.ok(near(m.positions, g.positions, 0));
  assert.ok(near(m.normals!, g.normals, 0));
  assert.deepEqual(Array.from(m.uvs!), Array.from(g.uvs));
  assert.deepEqual(Array.from(m.indices), Array.from(g.indices));
  assert.deepEqual(m.submeshes, [{ firstIndex: 0, indexCount: g.indices.length, material: 3 }]);
  assert.equal(m.colors, undefined);
  const desc = createModel().add(g).build('crate');
  assert.equal(desc.vertexCount, 32);
  assert.equal(desc.vertexColors, undefined);
});

test('transforms: scale, then rotation (Euler XYZ by default, any order, or a quaternion), then position, then the groups above', () => {
  const p = (m: Model): V3 => vtx(m.toMeshInput('x').positions, 0);
  // A single point: a degenerate 'geometry' of one triangle with all three vertices on it.
  const dot3 = (x: number, y: number, z: number): { positions: number[] } => ({ positions: [x, y, z, x, y, z, x, y, z] });
  const pt = dot3(1, 0, 0);
  const at = (o: object): V3 => p(createModel().add(pt, o));
  const close = (a: V3, b: V3): void => assert.ok(near(a, b, 1e-12), `${a} ≠ ${b}`);
  close(at({ position: [1, 2, 3] }), [2, 2, 3]);
  close(at({ scale: [2, 3, 4], position: [0, 1, 0] }), [2, 1, 0]);
  close(at({ rotation: [0, 0, Math.PI / 2] }), [0, 1, 0]);
  close(at({ rotation: [0, Math.PI / 2, 0] }), [0, 0, -1]);
  // XYZ: z first, then y, then x (three's Euler order: the matrix Rx · Ry · Rz).
  close(at({ rotation: [Math.PI / 2, 0, Math.PI / 2] }), [0, 0, 1]);
  close(at({ rotation: [Math.PI / 2, 0, Math.PI / 2, 'ZYX'] }), [0, 1, 0]);
  const s = Math.SQRT1_2;
  close(at({ quaternion: [0, 0, s, s] }), [0, 1, 0]);
  close(at({ quaternion: [0, 0, 2, 2] }), [0, 1, 0]);
  // Scale before rotation: a 2× stretch along x, then turned to y.
  close(at({ scale: [2, 1, 1], rotation: [0, 0, Math.PI / 2] }), [0, 2, 0]);
  // Nested groups: the child's transform, then the group's.
  const m = createModel();
  m.group({ position: [10, 0, 0], rotation: [0, 0, Math.PI / 2] }).group({ scale: 3 }).add(pt, { position: [0, 1, 0] });
  close(p(m), [10 - 3, 3, 0]);
});

test('transforms equal three.js Object3D matrices (position, Euler orders, quaternion, scale, nested groups)', { skip: three === null ? 'bench/.vendor is absent (sh bench/fetch-vendors.sh)' : false }, () => {
  const T = three!;
  const g = box(1, 2, 3, 2, 1, 1);
  const cases: { group: object; part: object; set(group: any, mesh: any): void }[] = [
    {
      group: { position: [1, 2, 3], rotation: [0.3, -0.7, 1.1], scale: [1.5, 0.5, 2] },
      part: { position: [-0.5, 0.25, 2], rotation: [1.2, 0.4, -0.9, 'YXZ'], scale: 0.8 },
      set(group, mesh) {
        group.position.set(1, 2, 3); group.rotation.set(0.3, -0.7, 1.1); group.scale.set(1.5, 0.5, 2);
        mesh.position.set(-0.5, 0.25, 2); mesh.rotation.set(1.2, 0.4, -0.9, 'YXZ'); mesh.scale.setScalar(0.8);
      },
    },
    {
      group: { rotation: [0.1, 0.2, 0.3, 'ZXY'], scale: [-1, 1, 1] },
      part: { quaternion: [0.1, 0.7, -0.2, 0.6], scale: [2, -0.5, 1.5], position: [0, 1, 0] },
      set(group, mesh) {
        group.rotation.set(0.1, 0.2, 0.3, 'ZXY'); group.scale.set(-1, 1, 1);
        mesh.quaternion.set(0.1, 0.7, -0.2, 0.6).normalize(); mesh.scale.set(2, -0.5, 1.5); mesh.position.set(0, 1, 0);
      },
    },
  ];
  for (const order of ['XYZ', 'YZX', 'XZY', 'ZYX']) {
    cases.push({
      group: {}, part: { rotation: [0.9, -1.3, 0.4, order], scale: [1, 2, 3] },
      set(_group, mesh) { mesh.rotation.set(0.9, -1.3, 0.4, order); mesh.scale.set(1, 2, 3); },
    });
  }
  for (const c of cases) {
    const ours = createModel();
    ours.group(c.group).add(g, c.part);
    const out = ours.toMeshInput('x');
    const root = new T.Group(), group = new T.Group(), mesh = new T.Mesh(new T.BoxGeometry(1, 2, 3, 2, 1, 1));
    root.add(group); group.add(mesh);
    c.set(group, mesh);
    root.updateMatrixWorld(true);
    const pos = mesh.geometry.getAttribute('position'), nrm = mesh.geometry.getAttribute('normal');
    const normalMatrix = new T.Matrix3().getNormalMatrix(mesh.matrixWorld);
    const v = new T.Vector3();
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      assert.ok(near(vtx(out.positions, i), [v.x, v.y, v.z], 1e-5), `${JSON.stringify(c.part)}: position ${i}`);
      v.fromBufferAttribute(nrm, i).applyMatrix3(normalMatrix).normalize();
      assert.ok(near(vtx(out.normals!, i), [v.x, v.y, v.z], 1e-5), `${JSON.stringify(c.part)}: normal ${i}`);
    }
    // three keeps the triangles and draws a mirrored mesh with clockwise front faces; here a mirror reverses them.
    const mirrored = mesh.matrixWorld.determinant() < 0;
    const idx = mesh.geometry.index.array as Uint16Array;
    for (let t = 0; t < idx.length; t += 3) {
      const want = mirrored ? [idx[t], idx[t + 2], idx[t + 1]] : [idx[t], idx[t + 1], idx[t + 2]];
      assert.deepEqual(Array.from(out.indices.slice(t, t + 3)), want);
    }
  }
});

test('non-uniform scale: normals through the inverse transpose stay perpendicular to the surface', () => {
  // A unit sphere scaled (2, 1, 0.5): the ellipsoid x²/4 + y² + 4z² = 1, whose normal is along (x/4, y, 4z).
  const m = createModel().add(sphere(1, 24, 12), { scale: [2, 1, 0.5], position: [1, 0, 0] }).toMeshInput('egg');
  for (let i = 0; i < m.positions.length / 3; i++) {
    const p = vtx(m.positions, i);
    const want: V3 = [(p[0] - 1) / 4, p[1], 4 * p[2]];
    const l = len(want);
    assert.ok(near(vtx(m.normals!, i), [want[0] / l, want[1] / l, want[2] / l], 1e-6), `vertex ${i}`);
  }
  assert.equal(orientation(m).clockwise, 0);
});

test('mirrors: an odd number of negative scales reverses the triangles, so they stay counter-clockwise from outside', () => {
  for (const scale of [[-1, 1, 1], [1, -2, 1], [-1, -1, -1], [-1, -1, 1]] as V3[]) {
    const m = createModel().add(box(1, 1, 1, 2, 2, 2), { scale, rotation: [0.3, 0.2, 0.1] }).toMeshInput('mirrored');
    const o = orientation(m);
    assert.equal(o.clockwise, 0, `${scale}`);
    assert.ok(o.volume6 > 0, `${scale}: outward faces enclose a positive volume`);
  }
  // A group that mirrors a group that mirrors: no net mirror.
  const twice = createModel();
  twice.group({ scale: [-1, 1, 1] }).group({ scale: [1, 1, -1] }).add(cylinder(0.5, 0.5, 1, 12));
  const t = twice.toMeshInput('twice');
  assert.equal(orientation(t).clockwise, 0);
  assert.deepEqual(Array.from(t.indices.slice(0, 3)), Array.from(cylinder(0.5, 0.5, 1, 12).indices.slice(0, 3)));
  // The +x face of a box mirrored in x faces −x.
  const b = box(1, 1, 1);
  const m = createModel().add(b, { scale: [-1, 1, 1] }).toMeshInput('m');
  assert.ok(near(vtx(m.normals!, 0), [-1, 0, 0], 0));
  assert.equal(m.positions[0], -0.5);
});

test('flat shading: three vertices per triangle with its face normal; zero-area triangles left out', () => {
  const s = sphere(1, 12, 6);
  const tris = s.indices.length / 3;
  const m = createModel().add(s, { position: [0, 2, 0], scale: [1, 2, 1] }).toMeshInput('facets', { flat: true });
  assert.equal(m.positions.length / 3, tris * 3);
  assert.equal(m.indices.length, tris * 3);
  for (let t = 0; t < tris; t++) {
    const pa = vtx(m.positions, t * 3), pb = vtx(m.positions, t * 3 + 1), pc = vtx(m.positions, t * 3 + 2);
    const f = cross(sub(pb, pa), sub(pc, pa));
    const l = len(f);
    for (let k = 0; k < 3; k++) assert.ok(near(vtx(m.normals!, t * 3 + k), [f[0] / l, f[1] / l, f[2] / l], 1e-6));
    assert.deepEqual(Array.from(m.indices.slice(t * 3, t * 3 + 3)), [t * 3, t * 3 + 1, t * 3 + 2]);
  }
  // uvs follow their vertices.
  assert.deepEqual([m.uvs![0], m.uvs![1]], [s.uvs[s.indices[0] * 2], s.uvs[s.indices[0] * 2 + 1]]);
  // The default lathe has its first and last points on the axis: two triangles of zero area per segment.
  const l = lathe();
  const lf = createModel().add(l).toMeshInput('l', { flat: true });
  assert.equal(lf.indices.length, l.indices.length - 2 * 12 * 3);
  // flat on a part overrides the build's; mirrored flat parts stay counter-clockwise.
  const mixed = createModel().add(box(), { flat: false }).add(sphere(0.5, 8, 4), { position: [2, 0, 0], flat: true, scale: [-1, 1, 1] });
  const mi = mixed.toMeshInput('mixed', { flat: true });
  assert.equal(mi.positions.length / 3, 24 + (sphere(0.5, 8, 4).indices.length));
  assert.equal(orientation(mi).clockwise, 0);
  // Without normals in the geometry: smooth area-weighted ones, computed after the transform.
  const quad = { positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] };
  const q = createModel().add(quad, { rotation: [-Math.PI / 2, 0, 0] }).toMeshInput('q');
  for (let i = 0; i < 4; i++) assert.ok(near(vtx(q.normals!, i), [0, 1, 0], 1e-12));
  assert.deepEqual(Array.from(q.uvs!), [0, 0, 0, 0, 0, 0, 0, 0]);
});

test('materials: one submesh per material in ascending order; a material array follows the geometry groups', () => {
  const m = createModel()
    .add(box(), { material: 2 })
    .add(sphere(0.5, 8, 4), { material: 0, position: [2, 0, 0] })
    .add(box(), { material: 2, position: [-2, 0, 0] })
    .toMeshInput('set');
  assert.deepEqual(m.submeshes!.map(s => [s.material, s.indexCount]), [[0, sphere(0.5, 8, 4).indices.length], [2, 72]]);
  assert.equal(m.submeshes![1].firstIndex, m.submeshes![0].indexCount);
  // three's Mesh(box, [m0 … m5]): one material per face.
  const dice = createModel().add(box(), { material: [5, 4, 3, 2, 1, 0] }).toMeshInput('dice');
  assert.deepEqual(dice.submeshes!.map(s => [s.material, s.indexCount]), [[0, 6], [1, 6], [2, 6], [3, 6], [4, 6], [5, 6]]);
  // The −z face (group 5) is material 0: its triangles come first.
  const b = box();
  assert.deepEqual(Array.from(dice.indices.slice(0, 6)), Array.from(b.indices.slice(30, 36)));
  // A cylinder's side and caps.
  const can = createModel().add(cylinder(1, 1, 2, 8), { material: [1, 7, 7] }).toMeshInput('can');
  assert.deepEqual(can.submeshes!.map(s => s.material), [1, 7]);
  // Triangles in no group are left out, as three leaves them undrawn.
  const g: Geometry = { ...box(), groups: [{ start: 0, count: 12, materialIndex: 0 }] };
  assert.equal(createModel().add(g, { material: [4] }).toMeshInput('part').indices.length, 12);
  assert.ok(createModel().add(box(), { material: 3 }).build('b').submeshes.every(s => s.material === 3));
});

test('vertex colours: sRGB hex and strings, linear arrays, multiplied with the geometry\'s; on when any part has one', () => {
  const m = createModel()
    .add(box(), { color: 0xff8000 })
    .add(box(), { color: '#08f', position: [2, 0, 0] })
    .add(box(), { color: [0.25, 0.5, 1, 0.5], position: [4, 0, 0] })
    .add(box(), { position: [6, 0, 0] })
    .toMeshInput('colours');
  const c = m.colors!;
  assert.equal(c.length, 4 * 24 * 4);
  assert.ok(near(c.slice(0, 4), [1, srgbToLinear(128 / 255), 0, 1], 1e-7));
  assert.ok(near(c.slice(96, 100), [0, srgbToLinear(0x88 / 255), 1, 1], 1e-7));
  assert.ok(near(c.slice(192, 196), [0.25, 0.5, 1, 0.5], 1e-7));
  assert.ok(near(c.slice(288, 292), [1, 1, 1, 1], 0));
  // Geometry colours (3 or 4 per vertex, floats or bytes) times the part's.
  const tri = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], colors: new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255]) };
  const t = createModel().add(tri, { color: [0.5, 0.5, 0.5] }).toMeshInput('tri');
  assert.ok(near(t.colors!, [0.5, 0, 0, 1, 0, 0.5, 0, 1, 0, 0, 0.5, 1], 1e-7));
  // Off: no part has a colour, or colors: false.
  assert.equal(createModel().add(box()).toMeshInput('plain').colors, undefined);
  assert.equal(createModel().add(box(), { color: 0xffffff }).toMeshInput('off', { colors: false }).colors, undefined);
  assert.equal(createModel().add(box()).toMeshInput('on', { colors: true }).colors!.length, 96);
  assert.equal(createModel().add(box(), { color: 0x123456 }).build('b').vertexColors, true);
});

test('a model added as a part: every placement bakes it again; a model cannot contain itself', () => {
  const wheel = createModel().add(cylinder(0.3, 0.3, 0.1, 12), { rotation: [Math.PI / 2, 0, 0], material: 1 });
  const cart = createModel().add(box(2, 0.4, 1), { position: [0, 0.5, 0] });
  for (const x of [-0.7, 0.7]) for (const z of [-0.5, 0.5]) cart.add(wheel, { position: [x, 0.3, z] });
  const m = cart.toMeshInput('cart');
  const wheelVerts = cylinder(0.3, 0.3, 0.1, 12).positions.length / 3;
  assert.equal(m.positions.length / 3, 24 + 4 * wheelVerts);
  assert.deepEqual(m.submeshes!.map(s => s.material), [0, 1]);
  assert.equal(orientation(m).clockwise, 0);
  assert.throws(() => wheel.add(cart), /model would contain itself/);
  assert.throws(() => cart.add(cart), /model would contain itself/);
  const g = cart.group();
  assert.throws(() => g.add(cart), /model would contain itself/);
  assert.throws(() => cart.add(wheel, { material: 2 }), /material is for a geometry/);
});

test('invalid input fails with an EngineError naming the part', () => {
  const fails = (f: () => unknown, re: RegExp): void => { assert.throws(f, (e: Error) => e.name === 'EngineError' && re.test(e.message), re.source); };
  const m = createModel();
  fails(() => m.add(box(), { scale: [1, 0, 1] }), /^model\.add \(part 0\): scale\[1\] is 0/);
  fails(() => m.add(box(), { rotation: [0, 0, 0], quaternion: [0, 0, 0, 1] }), /give rotation or quaternion, not both/);
  fails(() => m.add(box(), { rotation: [0, 0, 0, 1] }), /rotation\[3\] is 1, not an Euler order/);
  fails(() => m.add(box(), { quaternion: [0, 0, 0, 0] }), /quaternion has zero length/);
  fails(() => m.add(box(), { position: [0, NaN, 0] }), /position\[1\] is NaN/);
  fails(() => m.add(box(), { material: -1 }), /material is -1/);
  fails(() => m.add(sphere(), { material: [0, 1] }), /material is an array, but the geometry has no groups/);
  fails(() => m.add(box(), { material: [0, 1] }), /groups\[2\]\.materialIndex is 2, and material has 2 entries/);
  fails(() => m.add(box(), { color: 0x1000000 }), /color is 16777216, not a 0xRRGGBB number/);
  fails(() => m.add(box(), { color: 'red' }), /color is 'red', not '#rrggbb' or '#rgb'/);
  fails(() => m.add(box(), { color: [1, 2, 0] }), /color\[1\] is 2, outside \[0, 1\]/);
  fails(() => m.add({ positions: [0, 0, 0, 1, 0, 0] }), /without indices the vertices are taken three to a triangle, and there are 2/);
  fails(() => m.add({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 3] }), /indices\[2\] is 3/);
  fails(() => m.add({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 0, 0, 0, 1] }), /normals of vertex 1 has zero length/);
  fails(() => m.add({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], colors: [1, 1, 1] }), /colors has 3 numbers, expected 9 or 12/);
  fails(() => m.add({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], colors: [1, 1, 2, 1, 1, 1, 1, 1, 1] }), /colors\[2\] is 2, outside \[0, 1\]/);
  fails(() => createModel().toMeshInput('empty'), /mesh 'empty' has no triangles/);
  fails(() => createModel().add(box()).toMeshInput(''), /the mesh needs a name/);
  fails(() => createModel().add(box()).build('b', { flat: 1 as never }), /flat is 1, not a boolean/);
  // Parts deep in the tree are named by their path of child indices.
  const deep = createModel();
  const g = deep.group().group();
  const pts = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] };
  g.add(pts);
  (pts.positions as number[])[0] = NaN;   // the arrays are read when the model is built
  fails(() => deep.build('deep'), /^buildMesh: mesh 'deep'/);
});

test('build: the mesh through buildMesh, wideIndices passed on', () => {
  // 151² = 22 801 vertices smooth, 150² · 2 · 3 = 135 000 flat.
  const big = createModel().add(plane(1, 1, 150, 150), { rotation: [-Math.PI / 2, 0, 0] });
  assert.throws(() => big.build('floor', { flat: true }), /buildMesh: mesh 'floor' has 135000 vertices/);
  const wide = big.build('floor', { flat: true, wideIndices: true });
  assert.equal(wide.indexFormat, 'uint32');
  assert.equal(wide.vertexCount, 150 * 150 * 2 * 3);
  const desc = big.build('floor');
  assert.equal(desc.indexFormat, 'uint16');
  assert.ok(near(desc.aabbMin, [-0.5, 0, -0.5], 1e-6));
});
