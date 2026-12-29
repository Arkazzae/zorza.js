import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create as mat4, orthographicReverseZ, perspectiveReverseZ, type Mat4 } from '../../src/core/math/mat4.ts';
import { rayReach, sliceArc } from '../../src/screen-effects/occlusion-math.ts';
import { compositeWgsl, occlusionWgsl, traceWgsl } from '../../shaders/screen-occlusion.wgsl.ts';

/** The integral the closed form stands for: ∫ cos(θ − γ) |sin θ| dθ from the view vector to the horizon. */
function numeric(h: number, gamma: number): number {
  const steps = 4000;
  let sum = 0;
  for (let i = 0; i < steps; i++) {
    const t = (i + 0.5) * h / steps;
    sum += Math.cos(t - gamma) * Math.abs(Math.sin(t));
  }
  return sum * Math.abs(h) / steps;
}

test('the arc of a horizon is the cosine-weighted integral it stands for', () => {
  for (const gamma of [-1.2, -0.5, 0, 0.3, 1.1]) {
    // Each side reaches from the view vector to at most the tangent plane.
    for (const h of [-Math.PI / 2 + gamma, -0.7, 0, 0.4, Math.PI / 2 + gamma]) {
      assert.ok(Math.abs(sliceArc(h, gamma) - numeric(h, gamma)) < 1e-5, `h ${h}, gamma ${gamma}`);
    }
  }
});

test('an open slice facing the camera is whole, a wall up to the view vector takes half', () => {
  const right = Math.PI / 2;
  assert.ok(Math.abs(sliceArc(-right, 0) + sliceArc(right, 0) - 1) < 1e-12);
  assert.ok(Math.abs(sliceArc(-right, 0) + sliceArc(0, 0) - 0.5) < 1e-12);
});

test('the shader integrates the same expression', () => {
  const wgsl = occlusionWgsl({ multisampled: false, occlusionScale: 1, traceScale: 1, slices: 2, steps: 4, traceSteps: 0 });
  assert.match(wgsl, /return 0\.25 \* \(cos\(gamma\) \+ 2\.0 \* h \* sin\(gamma\) - cos\(2\.0 \* h - gamma\)\);/);
});

test('a reflection ray stops just short of the near plane, under perspective and orthographic projection', () => {
  const near = 2;
  const projections: Mat4[] = [perspectiveReverseZ(mat4(), 1, 1.5, near), orthographicReverseZ(mat4(), -3, 3, -2, 2, near, 20)];
  for (const m of projections) {
    // View space looks down -z: from 6 m ahead towards the camera, and one that only goes away.
    const clip = (z: number): [number, number] => [m[10] * z + m[14], m[11] * z + m[15]];
    const [z0, w0] = clip(-6);
    const reach = rayReach(z0, w0, ...clip(4));
    const end = -6 + 10 * reach;
    assert.ok(end < -near && end > -near - 0.1, `ends at ${end}`);
    assert.equal(rayReach(z0, w0, ...clip(-12)), 1);
  }
  const wgsl = traceWgsl({ multisampled: false, occlusionScale: 1, traceScale: 1, slices: 0, steps: 0, traceSteps: 16 });
  assert.match(wgsl, /reach \*= max\(room0, 0\.0\) \/ max\(room0 - room1, 1e-6\) \* 0\.99;/);
});

test('a reflection is gathered from rays of the sample\'s own surface wherever rays and samples are not one to one', () => {
  const options = (multisampled: boolean, traceScale: number) => ({ multisampled, occlusionScale: 1, traceScale, slices: 0, steps: 0, traceSteps: 16 });
  for (const mode of ['take', 'give'] as const) {
    for (const [ms, scale] of [[true, 1], [true, 2], [false, 2]] as const) {
      const text = compositeWgsl(options(ms, scale), mode, true, false);
      assert.match(text, /let found = reflectionAt\(p, (sampleIndex|0), surface\);/, `${mode}, ms ${ms}, scale ${scale}`);
    }
    // One sample traced at its own size is the pixel its ray started on.
    const own = compositeWgsl(options(false, 1), mode, true, false);
    assert.ok(own.includes('let found = textureLoad(traced, p, 0);') && !own.includes('reflectionAt'), mode);
  }
  assert.ok(!compositeWgsl(options(true, 2), 'occlusion', true, true).includes('reflectionAt'));
});
