// Memory scopes (src/gpu/resources.ts): adoptScope moves a child scope's objects into its parent, as a scene edit's
// prepared objects join the scene's scope when the edit publishes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adoptScope, createMemory, release, releaseScope } from '../../src/gpu/resources.ts';
import { createBuffer } from '../../src/gpu/resources-webgpu.ts';
import { countingDevice } from '../render/fakes.ts';

test('adoptScope: the parent frees the adopted objects one by one or all together; the child is left empty and closed', () => {
  const { device, counts } = countingDevice();
  (globalThis as { GPUBufferUsage?: unknown }).GPUBufferUsage ??= { VERTEX: 32, COPY_DST: 8 };
  const root = createMemory(), scene = createMemory(root), edit = createMemory(scene);
  createBuffer(device, scene, 'kept', 64, 0);
  const a = createBuffer(device, edit, 'a', 128, 0);
  createBuffer(device, edit, 'b', 256, 0);
  assert.deepEqual([edit.bufferBytes, scene.bufferBytes, root.bufferBytes], [384, 448, 448]);
  adoptScope(scene, edit);
  // The bytes counted in the parent already: nothing moves in its counters or above.
  assert.deepEqual([edit.bufferBytes, scene.bufferBytes, root.bufferBytes], [0, 448, 448]);
  assert.equal(edit.owned.size, 0);
  assert.throws(() => createBuffer(device, edit, 'late', 4, 0), /destroyed/);
  release(scene, a);
  assert.deepEqual([scene.bufferBytes, root.bufferBytes, counts.destroyed], [320, 320, 1]);
  releaseScope(scene);
  assert.deepEqual([scene.bufferBytes, root.bufferBytes, counts.destroyed], [0, 0, 3]);
});

test('adoptScope refuses a scope that is not its child, or one already released', () => {
  const root = createMemory(), scene = createMemory(root), other = createMemory(root);
  assert.throws(() => adoptScope(scene, other), /not a child of that scope/);
  const edit = createMemory(scene);
  releaseScope(edit);
  assert.throws(() => adoptScope(scene, edit), /was released/);
});
