import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGlb, readNodes } from '../../src/pack/glb.ts';
import { resolveSelection } from '../../src/pack/select.ts';
import { GltfBuilder } from './fixtures.ts';

test('named selection reads each scene node once and index selection skips names', () => {
  const g = new GltfBuilder();
  g.scene(Array.from({ length: 4096 }, (_, index) => g.node({ name: 'node' + index })));
  const glb = parseGlb(g.glb(), 'names.glb'), nodes = readNodes(glb);
  let reads = 0;
  for (const node of glb.json.nodes) {
    const name = node.name;
    Object.defineProperty(node, 'name', { get() { reads++; return name; } });
  }
  const indices = Array.from({ length: 128 }, (_, i) => 4095 - 16 * i);
  assert.deepEqual(resolveSelection(glb, nodes, indices), indices);
  assert.equal(reads, 0);
  assert.deepEqual(resolveSelection(glb, nodes, indices.map(i => 'node' + i)), indices);
  assert.equal(reads, nodes.order.length);
});
