// The SSR pass's resources and frames on a recording fake device: two pipelines at init (trace, and the composite in
// the scene's format) and nothing else; the trace target at the trace resolution and the output at full size, freed
// on release; the quality controls checked, a new trace resolution asking for a resize; the trace and the composite
// drawn over the render rectangle at their resolutions; bind groups made again only when an input view changes.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { recordingDevice } from './post-fakes.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { encodeSsrPass, initSsrPass, releaseSsrPass, resizeSsrPass, setSsrQuality, SSR_TRACE_FORMAT, type SsrInputs } from '../../examples/support/ssr/ssr.ts';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

test('the pass allocates nothing until asked, then the trace at its resolution and the output, and frees them', async () => {
  const r = recordingDevice(), mem = createMemory();
  const pass = await initSsrPass(createPipelineCache(r.device), mem, 'rg11b10ufloat');
  assert.deepEqual(r.counts(), { pipelines: 2, modules: 1 });
  assert.equal(r.textures.length, 0);
  resizeSsrPass(r.device, mem, pass, 641, 361);
  assert.deepEqual(r.textures.map((t) => [t.label, t.format, t.size.join('×')]), [['ssr trace', SSR_TRACE_FORMAT, '321×181'], ['ssr output', 'rg11b10ufloat', '641×361']]);
  assert.equal(resizeSsrPass(r.device, mem, pass, 641, 361), false);
  // Full-resolution tracing needs a new trace target.
  assert.equal(setSsrQuality(pass, { resolution: 1 }), true);
  assert.equal(resizeSsrPass(r.device, mem, pass, 641, 361), true);
  assert.deepEqual(r.textures.slice(-2).map((t) => t.size.join('×')), ['641×361', '641×361']);
  assert.equal(setSsrQuality(pass, { steps: 48, maxDistance: 30 }), false, 'steps and length need no resize');
  releaseSsrPass(mem, pass);
  assert.ok(r.textures.every((t) => t.destroyed));
  assert.equal(mem.targetBytes, 0);
});

test('quality controls are checked', async () => {
  const r = recordingDevice(), mem = createMemory();
  const pass = await initSsrPass(createPipelineCache(r.device), mem, 'rgba16float');
  assert.throws(() => setSsrQuality(pass, { steps: 0 }), /steps 0 is not a whole number from 1 to 256/);
  assert.throws(() => setSsrQuality(pass, { maxDistance: -1 }), /maxDistance -1 is not a positive length/);
  assert.throws(() => setSsrQuality(pass, { thickness: 0 }), /thickness 0 is not a positive share/);
  assert.throws(() => setSsrQuality(pass, { resolution: 0.25 as never }), /resolution 0.25 is not 1 or 0.5/);
  await assert.rejects(initSsrPass(createPipelineCache(r.device), mem, 'rgba16float', { steps: 1000 }), /steps 1000/);
});

test('a frame traces and composites over the render rectangle, writing the quality and matrices to the uniform', async () => {
  const r = recordingDevice(), mem = createMemory();
  const pass = await initSsrPass(createPipelineCache(r.device), mem, 'rgba16float', { steps: 40, maxDistance: 15, thickness: 0.2 });
  const views = Object.fromEntries(['scene', 'depth', 'surface', 'envSpecular', 'opaque'].map((k) => [k, { v: k }])) as unknown as Pick<SsrInputs, 'scene' | 'depth' | 'surface' | 'envSpecular' | 'opaque'>;
  const inputs = (over: Partial<SsrInputs> = {}): SsrInputs => ({ ...views, renderWidth: 600, renderHeight: 300, proj: IDENTITY, invProj: IDENTITY, ...over });
  assert.throws(() => encodeSsrPass(pass, r.encoder, inputs()), /nothing allocated; call resizeSsrPass first/);
  resizeSsrPass(r.device, mem, pass, 640, 360);
  const out = encodeSsrPass(pass, r.encoder, inputs());
  assert.equal(out, pass.outputView);
  assert.deepEqual(r.passes.map((p) => [p.label, p.scissor]), [['ssr trace', [0, 0, 300, 150]], ['ssr composite', [0, 0, 600, 300]]]);
  // rect, allocated size, quality, the trace target's size, then the trace rectangle the shaders clamp samples to.
  assert.deepEqual([...r.writes[0].subarray(32, 44)], [600, 300, 640, 360, 40, 15, Math.fround(0.2), 0.5, 320, 180, 300, 150]);
  const groups = r.groups.length;
  encodeSsrPass(pass, r.encoder, inputs());
  assert.equal(r.groups.length, groups, 'the same views: the same bind groups');
  encodeSsrPass(pass, r.encoder, inputs({ opaque: { v: 'other' } as unknown as GPUTextureView }));
  assert.equal(r.groups.length, groups + 2, 'a new opaque capture: both groups again');
  // The composite reads the trace target, never the output it writes.
  const composite = r.groups.at(-1)!;
  assert.equal(composite.entries.find((e) => e.binding === 7)!.resource, pass.traceView);
  assert.ok(!composite.entries.some((e) => e.resource === pass.outputView));
});
