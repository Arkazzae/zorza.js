import assert from 'node:assert/strict';
import test from 'node:test';
import { screenStack, stack } from '../../examples/screen-stack-check/effects.ts';
import { planeToTarget, projectPlane, type Plane } from '../../examples/screen-stack-check/plane.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { rayFromCss } from '../../src/input/picking.ts';
import { checkScreenHookDesc, composeScreenHook, SCREEN_ENGINE_NAMES } from '../../src/render/screen-hooks.ts';
import { composeGlScreenHook } from '../../src/render/gl/screen-hooks.ts';
import { outputFragmentGlsl } from '../../shaders/gl/output.glsl.ts';
import outputWgsl from '../../shaders/output.wgsl.ts';

const names = new Set(SCREEN_ENGINE_NAMES);

test('one screen hook preserves order within stages, scopes local names and packs both gains independently', () => {
  const d = checkScreenHookDesc(stack.screen, names);
  assert.deepEqual(d.params.map(p => [p.name, p.offset]), [['solo', 0], [stack.param('flash', 'gain'), 1],
    [stack.param('shift', 'pixels'), 4], [stack.param('exposure', 'gain'), 6]]);
  assert.equal(d.blocks, 2);
  assert.equal(stack.solo('band'), 3);
  assert.match(d.wgsl, /fn distort[\s\S]+effect1\(c, result\)[\s\S]+effect4\(c, result\)/);
  assert.match(d.wgsl, /fn grade[\s\S]+effect0\(c, result\)[\s\S]+effect3\(c, result\)/);
  assert.equal(composeScreenHook(outputWgsl, d).split('@fragment').length, 2);
  assert.equal(composeGlScreenHook(outputFragmentGlsl(false, false), d).split('void main(').length, 2);
  assert.throws(() => stack.param('exposure', 'pixels'), /exposure.pixels/);
  assert.throws(() => stack.solo('oops'), /unknown/);
});

test('reject duplicate effect IDs, missing local parameters and a block over four vec4s', () => {
  const fx = { id: 'flash', stage: 'grade', params: { tint: 'vec4f' }, body: () => 'return value;' } as const;
  assert.throws(() => screenStack('duplicate', [fx, fx]), /duplicate/);
  assert.throws(() => screenStack('typo', [{ ...fx, body: field => field('unknown') }]), /flash.unknown/);
  const full = screenStack('full', [1, 2, 3, 4].map(i => ({ ...fx, id: fx.id + i })));
  assert.throws(() => checkScreenHookDesc(full.screen, names), /at most 16 floats/);
});

const plane: Plane = { corner: [-1, 1, 0.1], across: [2, 0, -0.5], down: [0.2, -2, 0.25] };
const size = { width: 800, height: 512 }, rect = { x: 41, y: 58, width: 657, height: 290 };

for (const projection of ['perspective', 'orthographic'] as const) {
  test(projection + ' portal UV projects centre and corners onto the correct world ray throughout an oblique approach', () => {
    const cam = createCamera({ projection, height: 3, far: 30, safeArea: { x: 12, y: 23, width: 370, height: 206 } });
    const view = { x: 21, y: 34, width: 428, height: 240 }, cols = new Float32Array(12), ray = new Float32Array(6);
    for (let frame = 0; frame <= 48; frame++) {
      const t = frame / 48;
      lookAt(cam, 1.8 - t, -0.7 + t, 8 - t * 6.8, 0, 0, 0);
      updateCamera(cam, view.width, view.height);
      planeToTarget(cols, cam, plane, size, rect);
      for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]]) {
        const p = projectPlane(cols, u, v);
        assert.ok(p && p.depth > 0 && p.depth < 1);
        const x = view.x + (p.u * size.width - rect.x) * view.width / rect.width;
        const y = view.y + (p.v * size.height - rect.y) * view.height / rect.height;
        rayFromCss(ray, x - view.x, y - view.y, view.width, view.height, cam.invViewProj);
        const z = plane.corner[2] + u * plane.across[2] + v * plane.down[2], tRay = (z - ray[2]) / ray[5];
        for (let k = 0; k < 2; k++) {
          const expected = plane.corner[k] + u * plane.across[k] + v * plane.down[k];
          assert.ok(Math.abs(expected - (ray[k] + ray[k + 3] * tRay)) < 0.0001, [frame, u, v, k].join(','));
        }
      }
    }
  });
}

test('clip W, near and far depth and the destination rectangle are checked before using marker UVs', () => {
  const cam = createCamera({ position: [0, 0, 1], target: [0, 0, 0], near: 0.1, far: 10 });
  const cols = new Float32Array(12);
  for (const z of [1, 1.1, 0.95, -10]) {
    cam.projection = z === -10 ? 'orthographic' : 'perspective';
    updateCamera(cam, 1);
    planeToTarget(cols, cam, { ...plane, corner: [0, 0, z] }, size, rect);
    assert.equal(projectPlane(cols, 0, 0), null);
  }
  assert.throws(() => planeToTarget(cols, cam, plane, size, { ...rect, x: 164 }), /rectangle/);
});

// Proposed occlusion tap semantics only. There is no depth sampler in a screen hook today.
test('a reverse-Z marker compares against the active viewport texel and preserves transparent coverage', () => {
  const size = { width: 3840, height: 1608 }, rect = { x: 0, y: 0, ...size };
  const rendered = { width: 1920, height: 804 };
  const cam = createCamera({ position: [0, 0, 4], target: [0, 0, 0], near: 0.1 });
  updateCamera(cam, size.width, size.height);
  const cols = new Float32Array(12);
  planeToTarget(cols, cam, { ...plane, corner: [0, 0, 0] }, size, rect);
  const p = projectPlane(cols, 0, 0)!;
  const x = Math.floor(p.u * rendered.width), y = Math.floor(p.v * rendered.height);
  assert.deepEqual([x, y], [960, 402]);
  assert.ok(Math.abs(p.depth - 0.1 / 4) < 1e-7);
  const near = 0.1 / 2, far = 0.1 / 6;
  const visibility = (samples: number[], alpha: number) => Math.max(...samples) > p.depth ? 0 : alpha;
  assert.equal(visibility([far], 1), 1);
  assert.equal(visibility([far, near, far, far], 1), 0);
  assert.equal(visibility([0], 0), 0);
  assert.equal(visibility([0, far, 0, far], 0.5), 0.5);
});
