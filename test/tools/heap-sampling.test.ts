import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeHeapSamples, type HeapProfileNode } from '../../tools/bench/heap-sampling.ts';

function node(functionName: string, url: string, selfSize: number, children: HeapProfileNode[] = []): HeapProfileNode {
  return { callFrame: { functionName, url, lineNumber: 5, columnNumber: 2 }, selfSize, children };
}

test('heap attribution retains native allocations under engine calls and separates the positive control', () => {
  const view = node('createView', '', 56);
  const render = node('render', 'http://localhost:9000/src/2d/webgpu.js', 24, [view]);
  const control = node('zorzaAllocationSamplingControl', '', 12, [node('Uint8Array', '', 512)]);
  const fixture = node('paint', 'http://localhost:9000/examples/2d-bloom-check/main.js', 8, [render, control]);
  const result = summarizeHeapSamples(node('(root)', '', 0, [fixture]));
  assert.equal(result.engineBytes, 80);
  assert.equal(result.controlBytes, 524);
  assert.equal(result.otherBytes, 8);
  assert.equal(result.engineStacks[0].bytes, 56);
  assert.match(result.engineStacks[0].stack.join('\n'), /render \/src\/2d\/webgpu.js:6:3\ncreateView/);
});
