import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gpuErrorReport, webglErrors } from '../../tools/shot-errors.ts';

test('a page run counts the WebGL errors of its page, and not the one Chrome makes itself', () => {
  const page = [
    'WebGL: INVALID_VALUE: getProgramParamter: attempt to use a deleted object',
    'WebGL: INVALID_OPERATION: drawElements: no valid shader program in use',
    '[.WebGL-0x3b6c003a9800] GL_INVALID_OPERATION: glDrawElements: Feedback loop formed between Framebuffer and active Texture.',
    '[.WebGL-0x3b6c003a9800] GL_OUT_OF_MEMORY: Error in Metal backend.',
  ];
  assert.deepEqual(webglErrors([...page, 'level loaded', '[.WebGL-0x3b6c003a9800] GL Driver Message (OpenGL, Performance, GL_CLOSE_PATH_NV, High)']), page);
  // A program deleted while it compiled: Chrome 158 asks for its link status later (gles2_cmd_decoder_passthrough.cc).
  assert.deepEqual(webglErrors(['[.WebGL-0x3b6c003a9800] GL_INVALID_VALUE: glGetProgramiv: Program object expected.']), []);
});

test('the GPU errors several sources tell of are counted once, repeated ones in one list each', () => {
  assert.deepEqual(gpuErrorReport([], null, undefined, 0), { count: 0, messages: [] });
  assert.deepEqual(gpuErrorReport(['a', 'b'], 1, ['b']), { count: 2, messages: ['a', 'b'] });
  assert.deepEqual(gpuErrorReport(['a', 'a', 'a'], 2), { count: 3, messages: ['a'] });
});
