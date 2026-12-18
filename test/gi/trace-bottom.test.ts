// Bottom trees of the tracing core: the records hold exactly the f32 triangle the test reads, every box holds its
// triangles with the padding to spare, the words are read through the Uint32 view only, and no input can push a leaf
// below MAX_DEPTH or a leaf past MAX_LEAF triangles.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBottomTree, type BottomTree } from '../../src/gi/trace/bottom.ts';
import {
  DOUBLE_SIDED, MAX_DEPTH, MAX_LEAF, NODE_COUNT, NODE_FIRST, NODE_WORDS, TRIANGLE_FLAGS, TRIANGLE_INDEX, TRIANGLE_MESH,
  TRIANGLE_WORDS,
} from '../../src/gi/trace/layout.ts';
import { random, torusProxy } from '../../bench/gi/trace/fixtures.ts';

/** Checks every structural rule of a tree and returns its leaf depths' maximum. */
function checkTree(tree: BottomTree, label: string): number {
  const { nodes, nodeWords: words, triangles } = tree;
  assert.equal(nodes.buffer, words.buffer, `${label}: one buffer for node floats and words`);
  assert.equal(nodes.length, tree.nodeCount * NODE_WORDS);
  const seen = new Uint8Array(tree.triangleCount);
  const depthOf = new Int32Array(tree.nodeCount).fill(-1);
  depthOf[0] = 0;
  let deepest = 0;
  for (let node = 0; node < tree.nodeCount; node++) {
    const o = node * NODE_WORDS, first = words[o + NODE_FIRST], count = words[o + NODE_COUNT];
    assert.ok(depthOf[node] >= 0, `${label}: node ${node} is reached from the root`);
    assert.ok(first < 0x7f800000 && count < 0x7f800000);
    for (let k = 0; k < 3; k++) {
      assert.ok(nodes[o + k] <= nodes[o + 4 + k], `${label}: node ${node} box is ordered`);
      for (const value of [nodes[o + k], nodes[o + 4 + k]]) assert.ok(value === 0 || Math.abs(value) >= 2 ** -126, 'no subnormal');
    }
    if (count === 0) {
      assert.ok(first > node && first + 1 < tree.nodeCount, `${label}: children follow their parent`);
      for (const child of [first, first + 1]) {
        depthOf[child] = depthOf[node] + 1;
        for (let k = 0; k < 3; k++) {
          assert.ok(nodes[child * NODE_WORDS + k] >= nodes[o + k] && nodes[child * NODE_WORDS + 4 + k] <= nodes[o + 4 + k],
            `${label}: child ${child} lies inside node ${node}`);
        }
      }
      continue;
    }
    assert.ok(count >= 1 && count <= MAX_LEAF, `${label}: leaf of ${count} triangles`);
    deepest = Math.max(deepest, depthOf[node]);
    for (let record = first; record < first + count; record++) {
      assert.equal(seen[record], 0, `${label}: record ${record} in one leaf`);
      seen[record] = 1;
      const t = record * TRIANGLE_WORDS;
      for (let k = 0; k < 3; k++) {
        const v0 = triangles[t + k], corners = [v0, v0 + triangles[t + 4 + k], v0 + triangles[t + 8 + k]];
        for (const corner of corners) {
          assert.ok(nodes[o + k] <= corner - tree.pad && nodes[o + 4 + k] >= corner + tree.pad, `${label}: record ${record} inside its padded leaf`);
        }
      }
    }
  }
  assert.ok(seen.every(value => value === 1), `${label}: every record in a leaf`);
  assert.equal(deepest, tree.depth);
  return deepest;
}

test('records hold the f32 vertex and edges, the source index and the flags, and drop faces without area', () => {
  const positions = [0.1, 0.2, 0.3, 1.7, 0.2, 0.3, 0.1, 2.9, 0.3, 5, 5, 5, 6, 6, 6];
  // Triangle 1 repeats a vertex, triangle 2 is collinear in f32: neither has area.
  const indices = [0, 1, 2, 0, 0, 1, 3, 4, 4, 2, 1, 0];
  const tree = buildBottomTree(positions, indices, { doubleSided: true });
  assert.equal(tree.sourceTriangles, 4);
  assert.equal(tree.triangleCount, 2);
  const f = Math.fround, words = tree.triangleWords;
  assert.equal(words.buffer, tree.triangles.buffer);
  const bySource = new Map<number, number>();
  for (let r = 0; r < tree.triangleCount; r++) bySource.set(words[r * TRIANGLE_WORDS + TRIANGLE_INDEX], r);
  assert.deepEqual([...bySource.keys()].sort(), [0, 3]);
  for (const [source, record] of bySource) {
    const [a, b, c] = indices.slice(source * 3, source * 3 + 3), t = record * TRIANGLE_WORDS;
    for (let k = 0; k < 3; k++) {
      assert.equal(tree.triangles[t + k], f(positions[a * 3 + k]));
      assert.equal(tree.triangles[t + 4 + k], f(f(positions[b * 3 + k]) - f(positions[a * 3 + k])));
      assert.equal(tree.triangles[t + 8 + k], f(f(positions[c * 3 + k]) - f(positions[a * 3 + k])));
    }
    assert.equal(words[t + TRIANGLE_MESH], 0);
    assert.equal(words[t + TRIANGLE_FLAGS], DOUBLE_SIDED);
  }
  checkTree(tree, 'small');
  assert.equal(buildBottomTree(positions, [0, 1, 2]).triangleWords[TRIANGLE_FLAGS], 0);
});

test('a tree survives structured cloning with its shared buffers, as a worker posts it', () => {
  const { meshes } = torusProxy(16, 16);
  const tree = buildBottomTree(meshes[0].positions, meshes[0].indices);
  const copy = structuredClone(tree, { transfer: [tree.nodes.buffer, tree.triangles.buffer] });
  assert.equal(copy.nodes.buffer, copy.nodeWords.buffer);
  assert.equal(copy.triangles.buffer, copy.triangleWords.buffer);
  checkTree(copy, 'cloned');
});

test('no input drives a leaf below MAX_DEPTH or past MAX_LEAF triangles', () => {
  const soup = (count: number, place: (i: number, next: () => number) => number[]): BottomTree => {
    const next = random(count), positions: number[] = [], indices: number[] = [];
    for (let i = 0; i < count; i++) {
      positions.push(...place(i, next));
      indices.push(i * 3, i * 3 + 1, i * 3 + 2);
    }
    return buildBottomTree(positions, indices);
  };
  const cases: [string, BottomTree][] = [
    // Each triangle 1.2 times farther out than the last: SAH peels one off per level.
    ['geometric', soup(400, i => { const x = 1.2 ** i; return [x, 0, 0, x + 1e-3 * x, 0, 0, x, 1e-3 * x, 0]; })],
    // Every centroid in one point: no plane separates them.
    ['coincident', soup(20_000, () => [0, 0, 0, 1, 0, 0, 0, 1, 0])],
    // Nested triangles about one centroid, each twice the last.
    ['nested', soup(120, i => { const s = 2 ** (i - 60); return [-s, -s, 0, 2 * s, -s, 0, -s, 2 * s, 0]; })],
    ['random', soup(100_000, (_, next) => {
      const x = next() * 100, y = next() * 100, z = next() * 100;
      return [x, y, z, x + next(), y + next(), z, x, y + next(), z + next()];
    })],
  ];
  for (const [label, tree] of cases) {
    const depth = checkTree(tree, label);
    assert.ok(depth <= MAX_DEPTH, `${label}: depth ${depth}`);
  }
  // The geometric chain would need one level per triangle without the bound.
  assert.equal(cases[0][1].depth, MAX_DEPTH);
});

test('the 32,768-triangle proxy builds a valid tree', () => {
  const { meshes } = torusProxy();
  const tree = buildBottomTree(meshes[0].positions, meshes[0].indices);
  assert.equal(tree.triangleCount, 32_768);
  const depth = checkTree(tree, 'torus');
  assert.ok(depth <= MAX_DEPTH);
  // SAH cost over the root's area, a node visit and a triangle test costing 1 each. 32 bins at every node give
  // 40.224; about two triangles per bin below 64 triangles give 40.228. Four bins everywhere give 41.211, and two
  // bins below 64 triangles give 40.797.
  const { nodes, nodeWords: words } = tree;
  const area = (o: number) => {
    const x = nodes[o + 4] - nodes[o], y = nodes[o + 5] - nodes[o + 1], z = nodes[o + 6] - nodes[o + 2];
    return 2 * (x * y + y * z + z * x);
  };
  let cost = 0;
  for (let node = 0; node < tree.nodeCount; node++) cost += area(node * NODE_WORDS) * Math.max(1, words[node * NODE_WORDS + NODE_COUNT]);
  assert.ok(cost / area(0) < 40.3, `SAH cost ${cost / area(0)}`);
});

test('a proxy at the 262,144-triangle bound of the producer builds a valid tree', () => {
  // The builder's work stack and depth bound do not depend on the count; this checks them at the largest input.
  const { meshes } = torusProxy(256, 512);
  const tree = buildBottomTree(meshes[0].positions, meshes[0].indices);
  assert.equal(tree.triangleCount, 262_144);
  const depth = checkTree(tree, 'torus 262,144');
  assert.ok(depth <= MAX_DEPTH);
});

test('invalid meshes are refused before anything is built', () => {
  assert.throws(() => buildBottomTree([0, 0, 0, 1, 0], [0, 1, 2]), /xyz positions and whole triangles/);
  assert.throws(() => buildBottomTree([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1]), /xyz positions and whole triangles/);
  assert.throws(() => buildBottomTree([0, 0, 0, 1, 0, 0, 0, NaN, 0], [0, 1, 2]), /finite and below 2\^126/);
  assert.throws(() => buildBottomTree([0, 0, 0, 1, 0, 0, 0, 1e38, 0], [0, 1, 2]), /finite and below 2\^126/);
  assert.throws(() => buildBottomTree([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 3]), /outside the vertex array/);
  assert.throws(() => buildBottomTree([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 1.5]), /outside the vertex array/);
  assert.throws(() => buildBottomTree([0, 0, 0, 1, 0, 0, 2, 0, 0], [0, 1, 2]), /no triangle with area/);
});
