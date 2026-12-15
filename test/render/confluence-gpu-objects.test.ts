import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GpuObjects } from '../../examples/confluence-check/gpu-objects.ts';
import { createFakeGl } from '../gpu/fake-gl.ts';

test('GPU object census exposes program and framebuffer leaks that have no byte count', () => {
  const { gl, live } = createFakeGl();
  const objects = new GpuObjects();
  objects.watchGl(gl);
  try {
    const program = gl.createProgram()!, framebuffer = gl.createFramebuffer()!;
    const texture = gl.createTexture()!;
    gl.deleteTexture(texture);
    const afterScene = objects.snapshot();
    assert.deepEqual(afterScene.Texture, { created: 1, deleted: 1, live: 0 });
    assert.equal(afterScene.Program.live, 1);
    assert.equal(afterScene.Framebuffer.live, 1);
    assert.equal(live.size, 2);
    gl.deleteProgram(program);
    assert.deepEqual(objects.snapshot().Program, { created: 1, deleted: 1, live: 0 });
    assert.equal(objects.snapshot().Framebuffer.live, 1);
    gl.deleteFramebuffer(framebuffer);
    assert.deepEqual(objects.snapshot().Framebuffer, { created: 1, deleted: 1, live: 0 });
    assert.equal(live.size, 0);
  } finally { objects.restore(); }
});
