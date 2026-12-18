import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as vec3 from '../../src/core/math/vec3.ts';
import * as vec4 from '../../src/core/math/vec4.ts';
import * as quat from '../../src/core/math/quat.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import * as mat34 from '../../src/core/math/mat34.ts';
import * as color from '../../src/core/math/color.ts';
import * as aabb from '../../src/core/math/aabb.ts';
import * as ray from '../../src/core/math/ray.ts';
import { createRng, hash01 } from '../../src/core/math/scalar.ts';

const close = (a: number, b: number, eps = 1e-5, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} ≉ ${b}`);
const closeArr = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-5): void => {
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) close(a[i], b[i], eps, `[${i}]`);
};

function randomQuat(rng: () => number): Float32Array {
  const q = quat.set(quat.create(), rng() * 2 - 1, rng() * 2 - 1, rng() * 2 - 1, rng() * 2 - 1);
  return quat.normalize(q, q);
}

test('color conversion writes directly into engine-owned Float64 RGB records', () => {
  const out = new Float64Array([0, 0, 0, 0.75]);
  assert.equal(color.fromHex(out, 0x87ceeb), out);
  assert.deepEqual([...out], [...color.rgbaFromHex(0x87ceeb, 0.75)]);
  assert.equal(color.fromSrgb(out, 0.25, 0.5, 1), out);
  assert.equal(out[2], 1);
  assert.equal(out[3], 0.75);
});

test('hexToLinear reads #rrggbb and #rgb in either case into linear numbers, exactly srgbToLinear(byte / 255), and refuses the rest', () => {
  const out = [9, 9, 9];
  for (let byte = 0; byte < 256; byte++) {
    const h = byte.toString(16).padStart(2, '0');
    for (const text of [`#${h}0000`, `#${h.toUpperCase()}0000`]) {
      assert.ok(color.hexToLinear(out, text), text);
      assert.ok(out[0] === color.srgbToLinear(byte / 255) && out[1] === 0 && out[2] === 0, text);
    }
    assert.ok(color.hexToLinear(out, `#00${h}${h}`) && out[1] === color.srgbToLinear(byte / 255) && out[2] === out[1], h);
  }
  assert.ok(color.hexToLinear(out, '#aBc'));
  assert.deepEqual(out, [0xaa, 0xbb, 0xcc].map((b) => color.srgbToLinear(b / 255)));
  const f = new Float32Array([5, 5, 5]);
  assert.ok(color.hexToLinear(f, '#FFF') && f.every((c) => c === 1));
  for (const text of ['#12345', '#ggg', 'red', '', '#12345678', '#', '123456', ' #123456', '#12g', '#1234567']) {
    out.fill(7);
    assert.equal(color.hexToLinear(out, text), false, text);
    assert.deepEqual(out, [7, 7, 7], `${text} writes nothing`);
  }
});

test('vec3: cross, normalize, zero vector', () => {
  const x = vec3.create(1, 0, 0), y = vec3.create(0, 1, 0);
  closeArr(vec3.cross(vec3.create(), x, y), [0, 0, 1]);
  closeArr(vec3.normalize(vec3.create(), vec3.create(3, 0, 4)), [0.6, 0, 0.8]);
  closeArr(vec3.normalize(vec3.create(), vec3.create()), [0, 0, 0]);
  close(vec3.length(vec3.create(2, 3, 6)), 7);
  close(vec3.distance(vec3.create(1, 1, 1), vec3.create(1, 4, 5)), 5);
});

test('quat.fromEuler: three.js Euler orders (order ABC is qA · qB · qC), XYZ by default', () => {
  const axes: Record<string, number[]> = { X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1] };
  const angles: Record<string, number> = { X: 0.7, Y: -1.2, Z: 2.3 };
  for (const order of ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const) {
    const [a, b, c] = order.split('');
    const want = quat.mul(quat.create(), quat.mul(quat.create(), quat.fromAxisAngle(quat.create(), axes[a], angles[a]),
      quat.fromAxisAngle(quat.create(), axes[b], angles[b])), quat.fromAxisAngle(quat.create(), axes[c], angles[c]));
    closeArr(quat.fromEuler(quat.create(), angles.X, angles.Y, angles.Z, order), want, 1e-6);
  }
  closeArr(quat.fromEuler(quat.create(), 0.7, -1.2, 2.3), quat.fromEuler(quat.create(), 0.7, -1.2, 2.3, 'XYZ'), 0);
  // XYZ turns about z first: +x → +y (about z), then about x by 90°: +y → +z.
  closeArr(vec3.transformQuat(vec3.create(), [1, 0, 0], quat.fromEuler(quat.create(), Math.PI / 2, 0, Math.PI / 2)), [0, 0, 1]);
  assert.throws(() => quat.fromEuler(quat.create(), 0, 0, 0, 'XXY' as never), /order XXY is not one of/);
});

/** Angle in degrees between two rotations (either sign of a quaternion is the same rotation). */
function poseDegrees(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return 2 * Math.acos(Math.min(1, dot)) * 180 / Math.PI;
}

test('quat.toEuler: the pair of fromEuler in all six orders, at gimbal lock too, order required', () => {
  const ORDERS = ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const;
  const rng = createRng(7), q = new Float64Array(4), back = new Float64Array(4), e = [0, 0, 0];
  let worst = 0;
  for (const order of ORDERS) {
    for (let i = 0; i < 200; i++) {
      // The middle angle of the order inside (−π/2, π/2), the others over the whole turn: the angles come back as given.
      const angles = [rng() * 2 * Math.PI - Math.PI, rng() * 2 * Math.PI - Math.PI, rng() * 2 * Math.PI - Math.PI];
      const middle = order.charCodeAt(1) - 88;
      angles[middle] = (rng() * 2 - 1) * (Math.PI / 2 - 1e-3);
      quat.fromEuler(q, angles[0], angles[1], angles[2], order);
      assert.ok(quat.toEuler(e, q, order) === e);
      for (let k = 0; k < 3; k++) close(e[k], angles[k], 1e-6, `${order} angle ${k}`);
    }
    // Gimbal lock: the middle angle ±90°; the last of the order reads 0, and the rotation is the same.
    for (const sign of [1, -1]) {
      const angles = [0.4, -0.9, 1.3];
      angles[order.charCodeAt(1) - 88] = sign * Math.PI / 2;
      quat.fromEuler(q, angles[0], angles[1], angles[2], order);
      quat.toEuler(e, q, order);
      assert.equal(e[order.charCodeAt(2) - 88], 0, `${order} at ${sign * 90}°: the last angle is 0`);
      quat.fromEuler(back, e[0], e[1], e[2], order);
      worst = Math.max(worst, poseDegrees(q, back));
    }
  }
  assert.ok(worst < 0.001, `pose at gimbal lock differs by ${worst}°`);
  // Fields as an instance's quaternion has them, and a quaternion that is not of unit length.
  quat.fromEuler(q, 0, 120 * Math.PI / 180, 0, 'YXZ');
  const f = { x: 2 * q[0], y: 2 * q[1], z: 2 * q[2], w: 2 * q[3] };
  quat.toEuler(e, f, 'YXZ');
  closeArr(e, [0, 120 * Math.PI / 180, 0], 1e-6);
  // The same heading read in another order is other numbers: why the order is required.
  quat.toEuler(e, q, 'XYZ');
  closeArr([Math.abs(e[0]), e[1], Math.abs(e[2])], [Math.PI, 60 * Math.PI / 180, Math.PI], 1e-6);
  assert.throws(() => quat.toEuler(e, q, undefined as never), (err: unknown) => err instanceof Error && /order undefined is not one of .*required/.test(err.message));
  assert.throws(() => quat.toEuler(e, q, 'xyz' as never), /order xyz is not one of/);
});

test('quat.toEuler: a heading from −180° to 180° and back in steps of 10° reads back, YXZ', () => {
  const q = new Float64Array(4), e = [0, 0, 0];
  const steps = [...Array.from({ length: 37 }, (_, i) => -180 + 10 * i), ...Array.from({ length: 37 }, (_, i) => 180 - 10 * i)];
  for (const deg of steps) {
    // With a pitch and a roll beside it, as a car on a slope.
    quat.fromEuler(q, 0.2, deg * Math.PI / 180, -0.1, 'YXZ');
    quat.toEuler(e, q, 'YXZ');
    const want = deg === 180 ? -Math.PI : deg * Math.PI / 180;
    close(Math.abs(e[1] - want) > Math.PI ? e[1] - Math.sign(e[1] - want) * 2 * Math.PI : e[1], want, 1e-6, `heading ${deg}°`);
    close(e[0], 0.2, 1e-6); close(e[2], -0.1, 1e-6);
  }
});

test('quat: axis-angle rotation, composition, conjugate', () => {
  const q = quat.fromAxisAngle(quat.create(), [0, 0, 1], Math.PI / 2);
  closeArr(vec3.transformQuat(vec3.create(), [1, 0, 0], q), [0, 1, 0]);
  const a = quat.fromAxisAngle(quat.create(), [0, 1, 0], 0.3);
  const b = quat.fromAxisAngle(quat.create(), [1, 0, 0], 0.7);
  const ab = quat.mul(quat.create(), a, b);
  const v = vec3.create(0.2, -0.5, 0.9);
  const viaAb = vec3.transformQuat(vec3.create(), v, ab);
  const viaSteps = vec3.transformQuat(vec3.create(), vec3.transformQuat(vec3.create(), v, b), a);
  closeArr(viaAb, viaSteps);
  const back = vec3.transformQuat(vec3.create(), viaAb, quat.conjugate(quat.create(), ab));
  closeArr(back, v);
  // rotateY equals multiplying by an axis-angle quaternion
  closeArr(quat.rotateY(quat.create(), b, 0.4), quat.mul(quat.create(), b, quat.fromAxisAngle(quat.create(), [0, 1, 0], 0.4)));
});

test('quat: slerp endpoints, midpoint, shortest path', () => {
  const a = quat.create();
  const b = quat.fromAxisAngle(quat.create(), [0, 1, 0], 1.2);
  closeArr(quat.slerp(quat.create(), a, b, 0), a);
  closeArr(quat.slerp(quat.create(), a, b, 1), b);
  closeArr(quat.slerp(quat.create(), a, b, 0.5), quat.fromAxisAngle(quat.create(), [0, 1, 0], 0.6));
  const negB = quat.set(quat.create(), -b[0], -b[1], -b[2], -b[3]);
  const m = quat.slerp(quat.create(), a, negB, 0.5);
  close(Math.abs(quat.dot(m, quat.fromAxisAngle(quat.create(), [0, 1, 0], 0.6))), 1);
  // nearly identical inputs take the normalised-lerp branch and stay unit length
  close(quat.length(quat.slerp(quat.create(), a, quat.fromAxisAngle(quat.create(), [1, 0, 0], 1e-5), 0.5)), 1);
});

test('mat4: mul, invert, transpose, singular', () => {
  const rng = createRng(7);
  for (let k = 0; k < 20; k++) {
    const m = mat4.fromTRS(mat4.create(), [rng() * 10 - 5, rng() * 10 - 5, rng() * 10 - 5], randomQuat(rng), 0.2 + rng() * 3);
    const inv = mat4.create();
    assert.ok(mat4.invert(inv, m));
    closeArr(mat4.mul(mat4.create(), m, inv), mat4.create(), 1e-4);
    closeArr(mat4.transpose(mat4.create(), mat4.transpose(mat4.create(), m)), m);
  }
  const singular = new Float32Array(16);
  const out = mat4.create();
  assert.equal(mat4.invert(out, singular), false);
  // An exact row dependency with no zero row or column.
  const dependent = Float32Array.of(3, -2, 1, 1, 5, 1, 4, 6, 1, 3, 5, 4, 4, -1, 2, 3);
  assert.equal(mat4.invert(out, dependent), false);
  closeArr(out, mat4.create());
  // in-place transpose
  const t = mat4.fromTranslation(mat4.create(), [1, 2, 3]);
  mat4.transpose(t, t);
  closeArr([t[3], t[7], t[11]], [1, 2, 3]);
});

test('mat4: fromTRS matches quaternion rotation of points', () => {
  const rng = createRng(11);
  const q = randomQuat(rng);
  const m = mat4.fromTRS(mat4.create(), [1, 2, 3], q, 2);
  const p = vec3.create(0.3, -0.7, 0.5);
  const expected = vec3.add(vec3.create(), vec3.scale(vec3.create(), vec3.transformQuat(vec3.create(), p, q), 2), [1, 2, 3]);
  closeArr(vec3.transformMat4(vec3.create(), p, m), expected);
});

test('mat4: lookAt is right-handed, camera looks down −Z', () => {
  const v = mat4.lookAt(mat4.create(), [3, 2, 5], [3, 2, 0], [0, 1, 0]);
  closeArr(vec3.transformMat4(vec3.create(), [3, 2, 5], v), [0, 0, 0]);
  closeArr(vec3.transformMat4(vec3.create(), [3, 2, 0], v), [0, 0, -5]);
  closeArr(vec3.transformMat4(vec3.create(), [4, 2, 5], v), [1, 0, 0]); // +X world is camera right
  closeArr(vec3.transformMat4(vec3.create(), [3, 3, 5], v), [0, 1, 0]);
  // degenerate up (looking straight down) still yields an orthonormal basis
  const d = mat4.lookAt(mat4.create(), [0, 5, 0], [0, 0, 0], [0, 1, 0]);
  closeArr(vec3.transformMat4(vec3.create(), [0, 0, 0], d), [0, 0, -5]);
  assert.ok(d.every(Number.isFinite));
});

test('mat4: perspectiveReverseZ maps near to 1 and infinity to 0', () => {
  const near = 0.1, fov = Math.PI / 3, aspect = 16 / 9;
  const p = mat4.perspectiveReverseZ(mat4.create(), fov, aspect, near);
  const clip = vec4.create();
  const depthAt = (z: number): number => { vec4.transformMat4(clip, [0, 0, z, 1], p); return clip[2] / clip[3]; };
  close(depthAt(-near), 1, 1e-6);
  close(depthAt(-near * 2), 0.5, 1e-6);
  assert.ok(depthAt(-1e6) > 0 && depthAt(-1e6) < 1e-6);
  let prev = 2;
  for (const z of [-0.1, -0.5, -1, -10, -100, -1000]) { const d = depthAt(z); assert.ok(d < prev && d > 0); prev = d; }
  // a point on the top edge of the vertical field of view lands at ndc y = 1
  const y = Math.tan(fov / 2) * 5;
  vec4.transformMat4(clip, [0, y, -5, 1], p);
  close(clip[1] / clip[3], 1, 1e-5);
  vec4.transformMat4(clip, [y * aspect, 0, -5, 1], p);
  close(clip[0] / clip[3], 1, 1e-5);
});

test('mat4: orthographicReverseZ maps the box to NDC, near to 1 and far to 0 linearly, with w = 1', () => {
  const p = mat4.orthographicReverseZ(mat4.create(), -3, 5, -1, 2, 0.5, 40.5);
  const clip = vec4.create();
  const ndc = (x: number, y: number, z: number): number[] => { vec4.transformMat4(clip, [x, y, z, 1], p); return [clip[0], clip[1], clip[2], clip[3]]; };
  for (const [x, y, z, e] of [[-3, -1, -0.5, [-1, -1, 1]], [5, 2, -40.5, [1, 1, 0]], [1, 0.5, -20.5, [0, 0, 0.5]], [5, -1, -10.5, [1, -1, 0.75]]]) {
    const c = ndc(x as number, y as number, z as number);
    close(c[3], 1, 0);
    for (let i = 0; i < 3; i++) close(c[i], (e as number[])[i], 1e-6);
  }
});

test('mat4: frustum planes accept inside points and reject outside ones', () => {
  const view = mat4.lookAt(mat4.create(), [0, 0, 0], [0, 0, -1], [0, 1, 0]);
  const proj = mat4.perspectiveReverseZ(mat4.create(), Math.PI / 2, 1, 0.1);
  const vp = mat4.mul(mat4.create(), proj, view);
  const planes = mat4.frustumPlanes(new Float32Array(24), vp);
  const inside = (x: number, y: number, z: number, r = 0): boolean => {
    for (let i = 0; i < 6; i++) if (planes[i * 4] * x + planes[i * 4 + 1] * y + planes[i * 4 + 2] * z + planes[i * 4 + 3] < -r) return false;
    return true;
  };
  assert.ok(inside(0, 0, -5));
  assert.ok(inside(0, 0, -1e5)); // infinite far plane
  assert.ok(!inside(0, 0, 5)); // behind
  assert.ok(!inside(-10, 0, -5)); // left of a 90° frustum
  assert.ok(!inside(0, 10, -5));
  assert.ok(inside(-5.5, 0, -5, 1)); // sphere straddling the left plane
  assert.ok(!inside(0, 0, -0.05)); // in front of the near plane
});

test('mat34: writeTRS / writeTRSFrom / mul agree with mat4', () => {
  const rng = createRng(3);
  const q = randomQuat(rng);
  const m4 = mat4.fromTRS(mat4.create(), [1, -2, 3], q, 1.5);
  const a = new Float32Array(12);
  mat34.writeTRS(a, 0, 1, -2, 3, q[0], q[1], q[2], q[3], 1.5);
  closeArr(a, mat34.fromMat4(mat34.create(), m4));
  const b = new Float32Array(24);
  mat34.writeTRSFrom(b, 12, new Float32Array([9, 1, -2, 3]), 1, new Float32Array([0, ...q]), 1, new Float32Array([0, 0, 1.5]), 2);
  closeArr(b.subarray(12), a);
  const q2 = randomQuat(rng);
  const n4 = mat4.fromTRS(mat4.create(), [0.5, 0, -1], q2, 0.7);
  const ab = mat34.mul(mat34.create(), a, mat34.fromMat4(mat34.create(), n4));
  closeArr(ab, mat34.fromMat4(mat34.create(), mat4.mul(mat4.create(), m4, n4)), 1e-5);
  closeArr(mat34.toMat4(new Float32Array(16), a), m4);
  close(mat34.uniformScale(a), 1.5);
});

test('aabb: transform contains transformed corners; ray hits', () => {
  const box = aabb.set(aabb.create(), -1, -2, -3, 1, 2, 3);
  const m = mat34.create();
  const q = quat.fromAxisAngle(quat.create(), vec3.normalize(vec3.create(), [1, 1, 0]), 0.8);
  mat34.writeTRS(m, 0, 5, 0, 0, q[0], q[1], q[2], q[3], 2);
  const out = aabb.transformMat34(aabb.create(), box, m);
  const p = vec3.create();
  for (let i = 0; i < 8; i++) {
    mat34.transformPoint(p, m, [i & 1 ? 1 : -1, i & 2 ? 2 : -2, i & 4 ? 3 : -3]);
    assert.ok(aabb.containsPoint(out, p[0], p[1], p[2]));
  }
  assert.ok(aabb.isEmpty(aabb.create()));
  const r = ray.set(ray.create(), -10, 0, 0, 1, 0, 0);
  close(ray.intersectAabb(r, box), 9);
  close(ray.intersectSphere(r, 0, 0, 0, 2), 8);
  close(ray.intersectPlane(r, 1, 0, 0, -4), 14);
  assert.equal(ray.intersectAabb(ray.set(ray.create(), -10, 5, 0, 1, 0, 0), box), -1);
  close(ray.intersectAabb(ray.set(ray.create(), 0, 0, 0, 1, 0, 0), box), 0); // inside
});

test('ray: fromNdc through the centre follows the camera forward axis', () => {
  const view = mat4.lookAt(mat4.create(), [1, 2, 3], [1, 2, -7], [0, 1, 0]);
  const proj = mat4.perspectiveReverseZ(mat4.create(), 1, 1.5, 0.1);
  const inv = mat4.create();
  mat4.invert(inv, mat4.mul(mat4.create(), proj, view));
  const r = ray.fromNdc(ray.create(), inv, 0, 0);
  closeArr([r[3], r[4], r[5]], [0, 0, -1], 1e-4);
  closeArr([r[0], r[1], r[2]], [1, 2, 2.9], 1e-3);
});

test('scalar: deterministic hash and rng', () => {
  for (let i = 0; i < 1000; i++) { const h = hash01(i); assert.ok(h >= 0 && h < 1); }
  assert.equal(hash01(42), hash01(42));
  const a = createRng(5), b = createRng(5);
  for (let i = 0; i < 10; i++) assert.equal(a(), b());
});
