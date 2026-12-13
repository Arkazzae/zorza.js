import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S, ground, run, pos, upY, speed, slot, axisAngle, rng } from './helpers.ts';
import type { BodyDef } from '../../src/physics/world.ts';

/** Stored inertia [xx, yy, zz, xy, xz, yz] (tensor elements) of a body (handle). */
function inertia(w: World, b: number): number[] {
  const i = slot(w, b);
  return Array.from(w.bodies.inertia.subarray(6 * i, 6 * i + 6));
}

function localCom(w: World, b: number): number[] {
  const i = slot(w, b);
  return Array.from(w.bodies.localCom.subarray(3 * i, 3 * i + 3));
}

/** I + m·(|d|²·1 − d·dᵀ): the parallel axis theorem in tensor elements. */
function shifted(I: number[], m: number, d: number[]): number[] {
  const [dx, dy, dz] = d;
  return [
    I[0] + m * (dy * dy + dz * dz), I[1] + m * (dx * dx + dz * dz), I[2] + m * (dx * dx + dy * dy),
    I[3] - m * dx * dy, I[4] - m * dx * dz, I[5] - m * dy * dz,
  ];
}

function close(actual: number[], expected: number[], tol: number, what: string): void {
  const scale = Math.max(...expected.map(Math.abs));
  for (let k = 0; k < expected.length; k++) {
    assert.ok(Math.abs(actual[k] - expected[k]) <= tol * scale, `${what}[${k}]: ${actual[k]} expected ${expected[k]}`);
  }
}

/** Sylvester's criterion on the symmetric tensor. */
function positiveDefinite(I: number[]): boolean {
  const [a, b, c, d, e, f] = I;
  const m2 = a * b - d * d;
  const det = a * (b * c - f * f) - d * (d * c - f * e) + e * (d * f - b * e);
  return a > 0 && m2 > 0 && det > 0;
}

const SPHERE_M = 1000 * (4 / 3) * Math.PI * 0.125;
const SPHERE_I = 0.4 * 0.25 * SPHERE_M;

test('a centre-of-mass override gives the inertia about that point', () => {
  const w = new World();
  const plain = w.createBody({ shape: S.sphereShape(0.5) });
  close(inertia(w, plain), [SPHERE_I, SPHERE_I, SPHERE_I, 0, 0, 0], 1e-12, 'no override');
  assert.ok(Math.abs(SPHERE_I - 52.36) < 0.005);
  for (const dy of [-0.2, -0.4]) {
    const b = w.createBody({ shape: S.sphereShape(0.5), centerOfMass: [0, dy, 0] });
    const perp = SPHERE_I + SPHERE_M * dy * dy;
    close(inertia(w, b), [perp, SPHERE_I, perp, 0, 0, 0], 1e-12, `override y ${dy}`);
    assert.deepEqual(localCom(w, b), [0, dy, 0]);
  }
  // 0.4 below the centre: 52.36 on y, 52.36 + 523.6 · 0.16 = 136.1 across it.
  const low = inertia(w, w.createBody({ shape: S.sphereShape(0.5), centerOfMass: [0, -0.4, 0] }));
  assert.ok(Math.abs(low[0] - 136.14) < 0.01 && Math.abs(low[1] - 52.36) < 0.01, `${low}`);
  // Outside the shape the tensor still grows instead of going negative.
  const far = inertia(w, w.createBody({ shape: S.sphereShape(0.5), centerOfMass: [10, 0, 0] }));
  close(far, [SPHERE_I, SPHERE_I + 100 * SPHERE_M, SPHERE_I + 100 * SPHERE_M, 0, 0, 0], 1e-12, 'override x 10');
});

test('an off-axis override shifts the products of inertia by −m·dᵢ·dⱼ', () => {
  const w = new World();
  // A rotated box, so the tensor about its centroid already has products.
  const def: BodyDef = { shape: S.boxShape(0.6, 0.2, 0.1), shapeRotation: axisAngle(0.6, 0, 0.8, 0.7) };
  const ref = w.createBody(def);
  const p = [0.3, -0.2, 0.5];
  const b = w.createBody({ ...def, centerOfMass: p });
  const m = w.bodies.mass[slot(w, b)];
  assert.equal(m, w.bodies.mass[slot(w, ref)]);
  const I0 = inertia(w, ref);
  assert.ok(Math.abs(I0[3]) > 1e-3 && Math.abs(I0[4]) > 1e-3 && Math.abs(I0[5]) > 1e-3, `${I0}`);
  const I = inertia(w, b);
  close(I, shifted(I0, m, p), 1e-12, 'off-axis');
  assert.ok(Math.abs(I[3] - (I0[3] + m * 0.06)) < 1e-9 * m, `xy ${I[3]}`);
  assert.ok(Math.abs(I[4] - (I0[4] - m * 0.15)) < 1e-9 * m, `xz ${I[4]}`);
  assert.ok(Math.abs(I[5] - (I0[5] + m * 0.1)) < 1e-9 * m, `yz ${I[5]}`);
  // The inverse used by the solver matches the stored tensor.
  const s = slot(w, b), J = w.bodies.invInertia.subarray(6 * s, 6 * s + 6);
  const A = [[I[0], I[3], I[4]], [I[3], I[1], I[5]], [I[4], I[5], I[2]]];
  const Ji = [[J[0], J[3], J[4]], [J[3], J[1], J[5]], [J[4], J[5], J[2]]];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const v = A[r][0] * Ji[0][c] + A[r][1] * Ji[1][c] + A[r][2] * Ji[2][c];
    assert.ok(Math.abs(v - (r === c ? 1 : 0)) < 1e-9, `I·I⁻¹[${r}][${c}] = ${v}`);
  }
});

test('a compound whose centroid is off the origin takes the inertia about the overridden point', () => {
  const w = new World();
  const shape = S.compound([
    { shape: S.sphereShape(0.5), position: [2, 0, 0] },
    { shape: S.sphereShape(0.5), position: [2, 1, 0] },
  ]);
  const plain = w.createBody({ shape });
  assert.deepEqual(localCom(w, plain), [2, 0.5, 0]);
  for (const p of [[0, 0, 0], [1, 2, -1], [2, 0.5, 0.3]]) {
    const b = w.createBody({ shape, centerOfMass: p });
    // Each sphere moved directly to the overridden point, independent of the centroid path.
    let expected = [0, 0, 0, 0, 0, 0];
    for (const c of [[2, 0, 0], [2, 1, 0]]) {
      const d = [c[0] - p[0], c[1] - p[1], c[2] - p[2]];
      expected = shifted(expected.map((x, k) => x + (k < 3 ? SPHERE_I : 0)), SPHERE_M, d);
    }
    close(inertia(w, b), expected, 1e-12, `override ${p}`);
    assert.deepEqual(localCom(w, b), p);
    // The colliders sit where they were, measured from the new centre.
    const i = slot(w, b), C = w.colliders;
    for (let c = w.bodies.colliderHead[i], k = 0; c >= 0; c = C.next[c], k++) {
      for (let a = 0; a < 3; a++) assert.equal(C.comOffset[3 * c + a], C.localPos[3 * c + a] - p[a]);
    }
  }
});

test('an overridden inertia stays positive definite for random shapes, points and masses', () => {
  const r = rng(0xc0ffee);
  const between = (a: number, b: number): number => a + (b - a) * r();
  const unitQuat = (): number[] => {
    const q = [between(-1, 1), between(-1, 1), between(-1, 1), between(-1, 1)];
    const n = Math.hypot(...q) || 1;
    return q.map(x => x / n);
  };
  const piece = (): S.Shape => {
    switch (Math.floor(r() * 4)) {
      case 0: return S.sphereShape(between(0.05, 1));
      case 1: return S.boxShape(between(0.05, 2), between(0.05, 2), between(0.05, 2));
      case 2: return S.capsuleShape(between(0.05, 0.5), between(0.1, 2));
      default: return S.cylinderShape(between(0.05, 1), between(0.05, 2));
    }
  };
  const w = new World({ gravity: [0, 0, 0] });
  for (let n = 0; n < 300; n++) {
    const children = Array.from({ length: 1 + Math.floor(r() * 3) }, () => ({
      shape: piece(), position: [between(-3, 3), between(-3, 3), between(-3, 3)], rotation: unitQuat(), density: between(10, 5000),
    }));
    const def: BodyDef = { shape: S.compound(children), position: [n * 20, 0, 0] };
    if (r() < 0.5) def.mass = between(0.1, 1000);
    const ref = w.createBody(def);
    // Points inside, near and far outside the shapes.
    const reach = [1, 5, 50][n % 3];
    const p = [between(-reach, reach), between(-reach, reach), between(-reach, reach)];
    const b = w.createBody({ ...def, centerOfMass: p });
    const I = inertia(w, b);
    assert.ok(positiveDefinite(I), `case ${n}: ${I}`);
    const c0 = localCom(w, ref), m = w.bodies.mass[slot(w, b)];
    close(I, shifted(inertia(w, ref), m, [p[0] - c0[0], p[1] - c0[1], p[2] - c0[2]]), 1e-9, `case ${n}`);
    const J = w.bodies.invInertia.subarray(6 * slot(w, b), 6 * slot(w, b) + 6);
    assert.ok(J[0] > 0 && J[1] > 0 && J[2] > 0, `case ${n}: inverse ${Array.from(J)}`);
  }
});

test('mass override and the zero-volume fallback stay consistent with an overridden centre', () => {
  const w = new World();
  // A mass override scales the inertia about the overridden point with the mass.
  const scaled = w.createBody({ shape: S.sphereShape(0.5), centerOfMass: [0, -0.4, 0], mass: 10 });
  const k = 10 / SPHERE_M;
  close(inertia(w, scaled), [k * (SPHERE_I + SPHERE_M * 0.16), k * SPHERE_I, k * (SPHERE_I + SPHERE_M * 0.16), 0, 0, 0], 1e-12, 'mass 10');
  assert.equal(w.bodies.mass[slot(w, scaled)], 10);
  // No volume: unit mass with unit-sphere inertia centred on the override.
  const empty = w.createBody({ centerOfMass: [1, 2, 3] });
  assert.deepEqual(inertia(w, empty), [0.4, 0.4, 0.4, 0, 0, 0]);
  assert.deepEqual(localCom(w, empty), [1, 2, 3]);
});

test('a ball weighted low rocks with bounded speed and settles upright', () => {
  for (const com of [[0, -0.2, 0], [0, -0.4, 0]]) {
    // Without rolling resistance nothing takes the energy out, so it rocks on; with it, it comes to rest.
    for (const rollingResistance of [0, 0.02]) {
      const what = `centre ${com}, rolling resistance ${rollingResistance}`;
      const w = new World({ enableSleep: false });
      ground(w);
      const b = w.createBody({
        shape: S.sphereShape(0.5), position: [0, 0.5, 0], rotation: axisAngle(0, 0, 1, 1), centerOfMass: com,
        angularVelocity: [0, 0, 0.5], friction: 0.8, rollingResistance,
      });
      const s = slot(w, b), v = w.bodies.vel;
      let maxV = 0, maxW = 0;
      run(w, 1200, () => {
        maxV = Math.max(maxV, Math.hypot(v[6 * s], v[6 * s + 1], v[6 * s + 2]));
        maxW = Math.max(maxW, Math.hypot(v[6 * s + 3], v[6 * s + 4], v[6 * s + 5]));
      });
      // Released 1 rad off upright, the weight swings it at a few rad/s, not hundreds of m/s.
      assert.ok(Number.isFinite(maxV + maxW) && maxV < 2 && maxW < 5, `${what}: max |v| ${maxV}, max |ω| ${maxW}`);
      const p = pos(w, b);
      assert.ok(Math.hypot(p[0], p[2]) < 3 && Math.abs(p[1] - 0.5) < 0.05, `${what}: ended at ${p}`);
      if (rollingResistance > 0) {
        assert.ok(speed(w, b) < 1e-6, `${what}: speed ${speed(w, b)}`);
        assert.ok(upY(w, b) > 0.99, `${what}: upY ${upY(w, b)}`);
      }
    }
  }
});
