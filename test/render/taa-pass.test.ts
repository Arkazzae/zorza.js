// The TAA pass's resources and frames on a recording fake device: one pipeline at init and nothing else; two history
// textures at the allocated size, counted as targets and freed on release; the output alternates between them; the
// first frame, a resize, a change of render rectangle and a reset start afresh; only the render rectangle is drawn;
// bind groups are made again only when an input view changes; and the jitter and reprojection reach the uniform.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { recordingDevice } from './post-fakes.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { encodeTaaPass, initTaaPass, releaseTaaPass, resizeTaaPass, TAA_HISTORY_FORMAT, type TaaInputs } from '../../src/render/taa.ts';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

test('the pass allocates nothing until asked, then two history targets, and frees them', async () => {
  const r = recordingDevice(), mem = createMemory();
  const pass = await initTaaPass(createPipelineCache(r.device), createMemory());
  assert.deepEqual(r.counts(), { pipelines: 1, modules: 1 });
  assert.equal(r.textures.length, 0, 'no texture before resize');
  assert.equal(resizeTaaPass(r.device, mem, pass, 640, 360), true);
  assert.deepEqual(r.textures.map((t) => [t.format, t.size.join('×')]), [[TAA_HISTORY_FORMAT, '640×360'], [TAA_HISTORY_FORMAT, '640×360']]);
  assert.equal(mem.targetBytes, 2 * 640 * 360 * 8);
  assert.equal(resizeTaaPass(r.device, mem, pass, 640, 360), false, 'same size: nothing to do');
  releaseTaaPass(mem, pass);
  assert.ok(r.textures.every((t) => t.destroyed));
  assert.equal(mem.targetBytes, 0);
  await assert.rejects(initTaaPass(createPipelineCache(r.device), createMemory(), { alpha: 0 }), /alpha 0 is not in \(0, 1\]/);
});

test('frames alternate between the two textures, start afresh when they must, and draw only the render rectangle', async () => {
  const r = recordingDevice(), mem = createMemory();
  const pass = await initTaaPass(createPipelineCache(r.device), createMemory());
  assert.throws(() => encodeTaaPass(pass, r.encoder, {} as TaaInputs), /no history; call resizeTaaPass first/);
  resizeTaaPass(r.device, mem, pass, 640, 360);
  const views = { color: { v: 'color' }, depth: { v: 'depth' }, velocity: { v: 'velocity' } } as unknown as Pick<TaaInputs, 'color' | 'depth' | 'velocity'>;
  const reproject = IDENTITY.slice();
  reproject[12] = 0.25;
  const frame = (over: Partial<TaaInputs> = {}): GPUTextureView => encodeTaaPass(pass, r.encoder, { ...views, renderWidth: 600, renderHeight: 300, reproject, reset: false, ...over });
  const a = frame(), b = frame(), c = frame();
  assert.notEqual(a, b);
  assert.equal(a, c, 'the textures swap every frame');
  assert.deepEqual(r.passes.map((p) => p.scissor), [[0, 0, 600, 300], [0, 0, 600, 300], [0, 0, 600, 300]]);
  assert.ok(r.passes.every((p) => p.draws === 1));
  // Uniform: rect, prev rect, alpha, fresh flag, reprojection.
  const fresh = (i: number): number => r.writes[i][7];
  assert.deepEqual([fresh(0), fresh(1), fresh(2)], [1, 0, 0], 'the first frame starts afresh');
  assert.deepEqual([...r.writes[1].subarray(0, 6)], [600, 300, 640, 360, 600, 300]);
  assert.equal(r.writes[1][20], 0.25, 'the reprojection matrix reaches the uniform');
  frame({ renderWidth: 500 });
  assert.equal(fresh(3), 1, 'a new render rectangle starts afresh');
  frame({ renderWidth: 500, reset: true });
  assert.equal(fresh(4), 1, 'a reset starts afresh');
  frame({ renderWidth: 500 });
  assert.equal(fresh(5), 0);
  resizeTaaPass(r.device, mem, pass, 800, 450);
  frame({ renderWidth: 500 });
  assert.equal(fresh(6), 1, 'a resize starts afresh');
  // Bind groups: one per written texture until an input view changes.
  const before = r.groups.length;
  frame({ renderWidth: 500 });
  frame({ renderWidth: 500 });
  assert.equal(r.groups.length, before + 1, 'the second texture\'s group, once; then both are reused');
  frame({ renderWidth: 500, depth: { v: 'other depth' } as unknown as GPUTextureView });
  assert.equal(r.groups.length, before + 2);
  // History is the other texture: the group writing texture w reads texture 1 − w.
  for (const g of r.groups.slice(-2)) {
    const w = Number(g.label.slice(-1));
    assert.equal(g.entries.find((e) => e.binding === 4)!.resource, pass.views[1 - w]);
  }
});
