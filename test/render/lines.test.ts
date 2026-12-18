// 3D points and lines (src/render/lines.ts, line-pass.ts): descriptions expanded into the shader's records, with the
// ordinals point and line picking uses, and the WebGPU side under the fake device: the pipelines a scene compiles,
// the draws a frame encodes (opaque sets before translucent ones), and buffers that grow, and go, with their sets.
// What the shader draws was measured on a GPU (Apple M5, Chrome): widths of 0.5 to 8 output pixels cover their width
// in output pixels at render scales 1 and 0.5, round and square dots their area, a segment crossing the near plane
// only its part in front, under both projections.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EngineError } from '../../src/core/assert.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createBuffer } from '../../src/gpu/resources-webgpu.ts';
import { createLineRenderer, createLineSet, destroyLineRenderer, encodeLines, type LineTarget } from '../../src/render/line-pass.ts';
import { packLines, POINT_FLOATS, SEGMENT_FLOATS, type LinesDesc } from '../../src/render/lines.ts';
import { installFakeWebGpu } from './fakes.ts';

const records = (a: Float32Array, n: number, floats: number): number[][] => Array.from({ length: n }, (_, i) => Array.from(a.subarray(i * floats, i * floats + floats)));

test('points, segments and strips become one record per point and per segment, with picking\'s ordinals', () => {
  const positions = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1];
  const pts = packLines({ kind: 'points', positions, first: 1, count: 3, color: [1, 0.5, 0.25, 1] });
  // Point k is the k-th entry of the range.
  assert.deepEqual(records(pts.points, pts.pointCount, POINT_FLOATS), [[1, 0, 0, 1, 1, 0.5, 0.25, 1], [1, 1, 0, 1, 1, 0.5, 0.25, 1], [0, 1, 0, 1, 1, 0.5, 0.25, 1]]);
  assert.equal(pts.segmentCount, 0);
  // Segment k is the pair (2k, 2k + 1) of the range, through the indices.
  const seg = packLines({ kind: 'segments', positions, indices: [4, 0, 2, 3, 1, 2], first: 2, count: 4 });
  assert.deepEqual(records(seg.segments, seg.segmentCount, SEGMENT_FLOATS).map((r) => [r.slice(0, 3), r.slice(4, 7)]), [[[1, 1, 0], [0, 1, 0]], [[1, 0, 0], [1, 1, 0]]]);
  // A strip's segment k joins entries k and k + 1, with a round join at each inner vertex.
  const strip = packLines({ kind: 'strip', positions, count: 4, colors: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1], size: 6 });
  assert.equal(strip.segmentCount, 3);
  assert.deepEqual(records(strip.segments, 3, SEGMENT_FLOATS).map((r) => [r.slice(0, 2), r.slice(4, 6), r.slice(8, 11), r.slice(12, 15)]), [
    [[0, 0], [1, 0], [1, 0, 0], [0, 1, 0]], [[1, 0], [1, 1], [0, 1, 0], [0, 0, 1]], [[1, 1], [0, 1], [0, 0, 1], [1, 1, 1]],
  ]);
  assert.deepEqual(records(strip.points, strip.pointCount, POINT_FLOATS).map((r) => r.slice(0, 2)), [[1, 0], [1, 1]]);
  assert.equal(packLines({ kind: 'strip', positions, joins: false }).pointCount, 0);
  // The box of what is drawn; an empty or one-vertex strip draws nothing.
  assert.deepEqual([Array.from(seg.min), Array.from(seg.max)], [[0, 0, 0], [1, 1, 0]]);
  assert.deepEqual([packLines({ kind: 'strip', positions, count: 1 }).segmentCount, packLines({ kind: 'segments', positions, count: 0 }).segmentCount], [0, 0]);
});

test('a packed set reuses its arrays when it fits and grows them when it does not', () => {
  const out = packLines({ kind: 'segments', positions: [0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3] });
  const before = out.segments;
  packLines({ kind: 'segments', positions: [5, 5, 5, 6, 6, 6] }, out);
  assert.equal(out.segments, before, 'reused');
  assert.equal(out.segmentCount, 1);
  packLines({ kind: 'strip', positions: Array.from({ length: 30 }, (_, i) => i) }, out);
  assert.notEqual(out.segments, before, 'grown');
  assert.equal(out.segmentCount, 9);
});

test('a description that does not add up is refused, naming what is wrong, and leaves the set as it was', () => {
  const refused = (d: Partial<LinesDesc>, message: RegExp): void =>
    assert.throws(() => packLines({ kind: 'points', positions: [0, 0, 0, 1, 1, 1], ...d } as LinesDesc, undefined, 'route'), (e: Error) => e instanceof EngineError && message.test(e.message), message.source);
  refused({ kind: 'lines' as never }, /^route: kind must be 'points', 'segments' or 'strip', not lines$/);
  refused({ positions: [0, 0] }, /positions must hold x, y, z per vertex/);
  refused({ positions: [0, 0, NaN] }, /positions\[2\] is NaN/);
  refused({ indices: [0, 2] }, /indices\[1\] is 2, not a vertex \(there are 2\)/);
  refused({ first: 1, count: 2 }, /the range 1 \+ 2 is not within the 2 vertices/);
  refused({ kind: 'segments', positions: [0, 0, 0, 1, 1, 1, 2, 2, 2] }, /a segment list takes its vertices in pairs; the range holds 3/);
  refused({ colors: [1, 1, 1, 1] }, /colors must hold r, g, b, a per vertex \(8 numbers\), not 4/);
  refused({ color: [1, 1, -1, 1] }, /color\[2\] is -1/);
  refused({ size: 0 }, /size 0 is not a positive number of output pixels/);
});

async function lineTarget(fog: LineTarget['fog'] = 'none') {
  const fake = installFakeWebGpu();
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter!.requestDevice();
  const mem = createMemory();
  const frameLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: 3, buffer: { type: 'uniform' } }] });
  const frameGroup = device.createBindGroup({ layout: frameLayout, entries: [{ binding: 0, resource: { buffer: createBuffer(device, mem, 'frame', 256, GPUBufferUsage.UNIFORM) } }] });
  const cache = createPipelineCache(device);
  const target: LineTarget = { device, cache, mem, frameLayout, frameGroup, colorFormat: 'rgba16float', sampleCount: 4, fog };
  return { fake, device, mem, cache, target };
}

/** A pass that records what it is asked to do. */
function recorder() {
  const calls: string[] = [];
  const pass = {
    setPipeline: (p: { label: string }) => calls.push(`pipeline ${p.label}`),
    setBindGroup: (i: number, g: { label?: string }) => calls.push(`group ${i} ${g.label ?? ''}`),
    setVertexBuffer: (_: number, b: { label: string }) => calls.push(`vertices ${b.label}`),
    draw: (v: number, n: number) => calls.push(`draw ${v} × ${n}`),
  };
  return { calls, pass: pass as unknown as GPURenderPassEncoder };
}

test('a scene compiles the line pipelines at load: three shapes, opaque and translucent, with and without its fog', async () => {
  for (const [fog, count, suffix] of [['none', 6, ''], ['linear', 12, ''], ['display', 12, '.srgb']] as const) {
    const t = await lineTarget(fog);
    try {
      const lr = await createLineRenderer(t.target);
      assert.equal(lr.pipelines.size, count, fog);
      assert.ok(lr.pipelineNames.includes(`lines.segment.rgba16float.x4${suffix}`), lr.pipelineNames.join(' '));
      assert.ok(lr.pipelineNames.every((n) => n.endsWith(`.rgba16float.x4${suffix}`)));
      assert.equal(t.cache.lateCreations, 0);
    } finally {
      t.fake.restore();
    }
  }
});

test('a frame draws the opaque sets, then the translucent ones, each a 4-vertex strip per record', async () => {
  const t = await lineTarget();
  try {
    const lr = await createLineRenderer(t.target);
    const route = createLineSet(lr, { kind: 'strip', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], size: 3 }, { label: 'route' });
    const glass = createLineSet(lr, { kind: 'segments', positions: [0, 0, 0, 0, 1, 0], color: [1, 1, 1, 0.5] }, { label: 'glass' });
    const waypoints = createLineSet(lr, { kind: 'points', positions: [0, 0, 0, 2, 0, 0], size: 8, round: false }, { label: 'waypoints' });
    const { calls, pass } = recorder();
    assert.equal(encodeLines(lr, pass), 4);
    assert.deepEqual(calls, [
      'group 0 ',
      'group 1 route.set', 'pipeline lines.segment.rgba16float.x4', 'vertices route.segments', 'draw 4 × 2',
      'pipeline lines.round.rgba16float.x4', 'vertices route.points', 'draw 4 × 1',
      'group 1 waypoints.set', 'pipeline lines.square.rgba16float.x4', 'vertices waypoints.points', 'draw 4 × 2',
      'group 1 glass.set', 'pipeline lines.segment.blend.rgba16float.x4', 'vertices glass.segments', 'draw 4 × 1',
    ]);
    // Hidden, or destroyed: not drawn. Destroying frees its buffers.
    waypoints.visible = false;
    const live = t.fake.live.size;
    assert.ok(glass.alive);
    glass.remove();
    assert.ok(!glass.alive);
    glass.remove();
    assert.equal(t.fake.live.size, live - 2, 'the segment and block buffers');
    const again = recorder();
    assert.equal(encodeLines(lr, again.pass), 2);
    assert.throws(() => glass.update({ kind: 'points', positions: [0, 0, 0] }), /glass\.update: the set was destroyed/);
    destroyLineRenderer(lr);
    assert.equal(encodeLines(lr, recorder().pass), 0);
    assert.deepEqual(t.fake.misuse, []);
  } finally {
    t.fake.restore();
  }
});

test('an update replaces a set\'s records, growing its buffers only when they no longer fit; setWorld writes the matrix', async () => {
  const t = await lineTarget('linear');
  try {
    const lr = await createLineRenderer(t.target);
    const trail = createLineSet(lr, { kind: 'points', positions: Array.from({ length: 30 }, (_, i) => i) }, { label: 'trail', fog: false });
    const created = t.fake.created.buffer ?? 0;
    trail.update({ kind: 'points', positions: Array.from({ length: 15 }, (_, i) => i), color: [1, 1, 1, 0.5] });
    assert.equal(t.fake.created.buffer ?? 0, created, 'fewer points: the same buffer');
    assert.equal(trail.pointCount, 5);
    trail.update({ kind: 'points', positions: Array.from({ length: 300 }, (_, i) => i) });
    assert.equal((t.fake.created.buffer ?? 0) - created, 1, 'more points: one new buffer');
    const { calls, pass } = recorder();
    encodeLines(lr, pass);
    // fog: false keeps it out of the scene's fog; alpha back to 1, it is opaque again.
    assert.ok(calls.includes('pipeline lines.round.rgba16float.x4'), calls.join('\n'));
    trail.setWorld([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1]);
    // What picking reads, live: the world matrix set, the last description, a version bumped per update.
    assert.deepEqual([trail.world[12], trail.version, trail.desc.positions.length, trail.pickable], [5, 2, 300, false]);
    const other = createLineSet(lr, { kind: 'points', positions: [0, 0, 0] }, { pickable: true });
    assert.deepEqual([other.handle > trail.handle, other.pickable, lr.sets.length], [true, true, 2]);
    assert.throws(() => trail.setWorld([1, 0, 0]), /trail: world must be a 4 × 4 matrix of 16 numbers/);
    assert.deepEqual(t.fake.misuse, []);
  } finally {
    t.fake.restore();
  }
});
