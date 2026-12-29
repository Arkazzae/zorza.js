// Files and states the tools are handed: a broken advice file or capture is refused and not thrown later, a masked
// instance is not listed as kept, and a stopped memory inspector tracks nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adviceText, analyzeScene, createCapture, freezeCulling, inspectMemory, readAdvice, replayCapture, type ReplayHost,
} from '../../src/devtools/index.ts';
import { digestOf } from '../../src/devtools/replay.ts';
import { lookAt } from '../../src/engine.ts';
import { material, mesh } from '../render/teardown-scene.ts';
import { rig } from './rig.ts';

test('readAdvice refuses a report whose parts adviceText cannot read', async () => {
  const advice = await analyzeScene({
    trace: {
      rows: [{
        run: 1, frame: 1, view: 0, now: 0, intervalMs: 16, callerMs: 30,
        cpuMs: { update: 0, frame: 0, transforms: 0, cull: 0, sort: 0, drawList: 0, encode: 0, render: 0, total: 30, shadow: 0, cluster: 0, lifecycle: 0, particles: 0 },
        gpuMs: null, gpuBeginMs: null, gpuEndMs: null,
        gpuPassMs: { main: null, output: null, shadow: null, bloom: null, dof: null, depth: null, glass: null, ambient: null },
        arrivedOn: null, marks: [], spans: {}, skippedBefore: 0, warmup: false, drawCalls: 1, triangles: 1,
      }],
    },
  }, { budgetMs: 16 });
  assert.match(await adviceText(await readAdvice(advice)), /Original: 1 frames/);
  const broken: [string, unknown][] = [
    ['findings', [{}]], ['affected', [null]], ['candidates', [null]], ['original', {}], ['noise', {}], ['skipped', [{ id: 'a' }]],
    ['retained', [{}]], ['notes', [3]], ['status', undefined],
  ];
  for (const [key, value] of broken) {
    await assert.rejects(readAdvice({ ...advice, [key]: value }), new RegExp(`advice\\.${key} is missing or malformed`), key);
  }
});

test('a capture with a broken unreproducible or truncated entry is refused, not thrown', async () => {
  const meta = { scene: 's', sceneHash: 'h', backend: 'webgpu' as const, width: 1, height: 1 };
  const recorder = createCapture({ meta, warmupFrames: 0 });
  recorder.frame(0, [1]);
  recorder.checkpoint({ width: 1, height: 1, data: new Uint8Array(4) });
  const { digest: _, ...body } = JSON.parse(recorder.finish());
  const host = { meta } as unknown as ReplayHost;
  for (const patch of [{ unreproducible: [null] }, { unreproducible: [{ kind: 1 }] }, { truncated: [{}] }]) {
    const changed = { ...body, ...patch };
    const result = await replayCapture({ ...changed, digest: digestOf(changed) }, host);
    assert.equal(result.status, 'refused');
    assert.match(result.reasons[0], /capture\.(unreproducible|truncated)/);
  }
});

test('frozen culling rejects what the view\'s mask leaves out', () => rig('webgpu', async (r) => {
  const scene = await r.engine.createScene({
    meshes: [mesh('a', 'static', 0)], textures: [], materials: [material('flat', {})],
    statics: [{ mesh: 0, position: [1, 0, 0], visibility: 2 }],
  }, { mergeStatics: false });
  scene.add('a', { visibility: 2 });
  scene.add('a');
  lookAt(r.camera, 0, 0, 20, 0, 0, 0);
  r.engine.frame(scene, r.camera, r.now());
  const reasons = (mask?: number) => freezeCulling(scene, r.camera, mask === undefined ? {} : { mask }).items
    .map(item => `${item.type} ${item.rejection?.reason ?? 'kept'}`).sort();
  assert.deepEqual(reasons(), ['chunk kept', 'instance kept', 'instance kept']);
  assert.deepEqual(reasons(1), ['chunk masked', 'instance kept', 'instance masked']);
  assert.deepEqual(reasons(2), ['chunk kept', 'instance kept', 'instance masked']);
  // A single camera's own mask is what a frame of it draws by.
  r.camera.mask = 1;
  r.engine.frame(scene, r.camera, r.now());
  assert.deepEqual(reasons(), ['chunk masked', 'instance kept', 'instance masked']);
}));

test('a stopped memory inspector tracks no bytes and keeps the peak it saw', () => {
  const inspector = inspectMemory();
  return rig('webgpu', async () => {
    const before = inspector.snapshot();
    assert.ok(before.trackedBytes > 0);
    inspector.stop();
    const after = inspector.snapshot();
    assert.deepEqual([after.trackedBytes, after.resources.length, after.peakBytes], [0, 0, before.peakBytes]);
  });
});
