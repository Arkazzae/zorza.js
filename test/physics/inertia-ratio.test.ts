import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S, rng } from './helpers.ts';

// Unit mass sphere. Moving the centre by d along u leaves the axial moment I = 2r²/5
// unchanged and raises both transverse moments to I + d². An angular impulse Iu
// should therefore produce unit angular speed along u at every offset.
test('axial impulse error as the ratio of principal moments grows', t => {
  t.mock.method(console, 'warn', () => {});
  const w = new World({ maxBodies: 8 });
  for (let exponent = 6; exponent <= 16; exponent++) {
    const ratio = 10 ** exponent, scale = Number.EPSILON * ratio;
    const random = rng(19), errors: number[] = [];
    let reversed = 0;
    for (let i = 0; i < 128; i++) {
      const z = 2 * random() - 1, angle = 2 * Math.PI * random(), radial = Math.sqrt(1 - z * z);
      const x = radial * Math.cos(angle), y = radial * Math.sin(angle);
      for (const radius of [0.1, 1, 10]) {
        const moment = 0.4 * radius * radius, d = Math.sqrt(moment * (ratio - 1));
        const body = w.createBody({ mass: 1, shape: S.sphereShape(radius), centerOfMass: [d * x, d * y, d * z] });
        body.applyAngularImpulse(moment * x, moment * y, moment * z);
        const v = body.angularVelocity, axial = x * v.x + y * v.y + z * v.z;
        if (axial <= 0) reversed++;
        errors.push(Math.abs(axial - 1));
        body.remove();
      }
    }
    errors.sort((a, b) => a - b);
    const median = errors[errors.length >> 1], p95 = errors[Math.floor(0.95 * errors.length)];
    t.diagnostic(JSON.stringify({ ratio, median, p95, scaled: p95 / scale, worst: errors.at(-1), reversed }));
    assert.ok(errors.every(Number.isFinite));
    assert.ok(p95 <= scale, `ratio ${ratio}: p95 ${p95} exceeds ${scale}`);
    if (ratio <= 1e12) assert.equal(reversed, 0);
  }
});

test('the development warning follows the moments even away from the coordinate axes', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const w = new World({ maxBodies: 8 });
  for (const distance of [6e5, 7e5]) {
    const d = distance / Math.sqrt(3);
    w.createBody({ shape: S.sphereShape(1), centerOfMass: [d, d, d] });
    assert.equal(warn.mock.callCount(), distance < 7e5 ? 0 : 1);
  }
  w.createBody({ shape: S.boxShape(1, 1, 2e6) });
  assert.equal(warn.mock.callCount(), 2);
});
