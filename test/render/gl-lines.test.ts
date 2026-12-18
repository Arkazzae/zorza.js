// 3D points and lines on WebGL 2 (src/render/gl/lines.ts, shaders/gl/lines.glsl.ts) under the fake context: three
// programs linked at start with their blocks bound, per set a vertex array of instanced records, and a frame that
// draws opaque sets (depth written) before translucent ones, premultiplied, leaving blending off and depth writes on.
// On a GPU (Apple M5, Chrome) the GLSL draws what the WGSL draws: the same widths at render scales 1 and 0.5, the
// same dots and the same near-plane clipping.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '../../src/gpu/resources.ts';
import { createGlLineRenderer } from '../../src/render/gl/line-draw.ts';
import { createGlLineSet, destroyGlLineRenderer, encodeGlLines, LINE_SET_BINDING } from '../../src/render/gl/lines.ts';
import { FRAME_BINDING } from '../../src/render/gl/programs.ts';
import { createFakeGl } from '../gpu/fake-gl.ts';

function start() {
  const fake = createFakeGl();
  const owner = { gl: fake.gl, lost: false };
  const mem = createMemory();
  const lr = createGlLineRenderer(owner, mem);
  return { fake, owner, mem, lr };
}

test('the three line programs link at start, the frame and set blocks bound at their bindings', () => {
  const { fake, lr } = start();
  assert.equal(fake.created.program ?? fake.named('createProgram').length, 3);
  const bindings = fake.named('uniformBlockBinding').map((c) => c[3]);
  assert.deepEqual(bindings, [FRAME_BINDING, LINE_SET_BINDING, FRAME_BINDING, LINE_SET_BINDING, FRAME_BINDING, LINE_SET_BINDING]);
  destroyGlLineRenderer(lr);
  assert.deepEqual(fake.misuse, []);
});

test('a frame draws opaque sets, then translucent ones, a 4-vertex instanced strip per record', () => {
  const { fake, lr } = start();
  const route = createGlLineSet(lr, { kind: 'strip', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], size: 3 });
  const glass = createGlLineSet(lr, { kind: 'segments', positions: [0, 0, 0, 0, 1, 0], color: [1, 1, 1, 0.5] });
  createGlLineSet(lr, { kind: 'points', positions: [0, 0, 0, 2, 0, 0], round: false });
  // Records are instance attributes: two vec4s a point, four a segment, divisor 1.
  const pointers = fake.named('vertexAttribPointer').map((c) => [c[1], c[5], c[6]]);
  // The strip's joins first (its points), then its segments.
  assert.deepEqual(pointers.slice(0, 6), [[0, 32, 0], [1, 32, 16], [0, 64, 0], [1, 64, 16], [2, 64, 32], [3, 64, 48]]);
  assert.ok(fake.named('vertexAttribDivisor').every((c) => c[2] === 1));
  fake.calls.length = 0;
  assert.equal(encodeGlLines(lr), 4);
  const draws = fake.calls.filter((c) => c[0] === 'drawArraysInstanced' || c[0] === 'depthMask').map((c) => (c[0] === 'depthMask' ? `depth ${c[1]}` : `draw ${c[2]} ${c[3]} × ${c[4]}`));
  assert.deepEqual(draws, ['depth true', 'draw 0 4 × 2', 'draw 0 4 × 1', 'draw 0 4 × 2', 'depth false', 'draw 0 4 × 1', 'depth true']);
  assert.deepEqual(fake.named('blendFunc').map((c) => [c[1], c[2]]), [[fake.gl.ONE, fake.gl.ONE_MINUS_SRC_ALPHA]]);
  assert.deepEqual(fake.named('disable').map((c) => c[1]), [fake.gl.BLEND]);
  // Hidden or destroyed: not drawn; the GL objects go with the set.
  assert.ok(glass.alive);
  glass.remove();
  assert.ok(!glass.alive);
  glass.remove();
  route.visible = false;
  fake.calls.length = 0;
  assert.equal(encodeGlLines(lr), 1);
  assert.equal(route.version, 0);
  route.update({ kind: 'points', positions: [0, 0, 0] });
  assert.deepEqual([route.version, route.pointCount, route.segmentCount], [1, 1, 0]);
  destroyGlLineRenderer(lr);
  assert.equal(lr.sets.length, 0);
  assert.deepEqual(fake.misuse, []);
});

test('a set grows its buffer when its records no longer fit, and writes its world matrix in place', () => {
  const { fake, lr } = start();
  const trail = createGlLineSet(lr, { kind: 'points', positions: Array.from({ length: 30 }, (_, i) => i) }, { pickable: true });
  const buffers = fake.named('createBuffer').length;
  trail.update({ kind: 'points', positions: Array.from({ length: 15 }, (_, i) => i) });
  assert.equal(fake.named('createBuffer').length, buffers, 'fewer points: the same buffer');
  trail.update({ kind: 'points', positions: Array.from({ length: 300 }, (_, i) => i) });
  assert.equal(fake.named('createBuffer').length, buffers + 1, 'more points: one new buffer');
  trail.setWorld([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1]);
  assert.deepEqual([trail.world[12], trail.pickable, trail.desc.positions.length], [5, true, 300]);
  assert.throws(() => trail.setWorld([0]), /world must be a 4 × 4 matrix/);
  assert.deepEqual(fake.misuse, []);
});
