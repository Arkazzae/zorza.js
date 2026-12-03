import assert from 'node:assert/strict';
import { test } from 'node:test';
import { solidOf, support } from '../../bench/physics/overlap.ts';
import { classifyBodyLoss, wallExitHeight } from '../../bench/physics/retention.ts';
import { initialOverlaps } from '../../bench/physics/runner.ts';
import { buildPhysicsScene } from '../../bench/physics/scenes.ts';

const bin = buildPhysicsScene('bin');
const container = bin.container!;
const wall = container.wall!;
const box = { kind: 'box', hx: 0.25, hy: 0.25, hz: 0.25 } as const;
const bodyAt = (x: number, y: number, z = 0) => solidOf(box, [x, y, z, 0, 0, 0, 1]);

test('bin boxes fit inside the chute and start without overlap at every layer', () => {
  for (const seed of [1, 2, 17]) {
    const scene = buildPhysicsScene('bin', seed);
    assert.equal(scene.bodies.filter(b => b.dynamic).length, 1000);
    assert.equal(initialOverlaps(scene).maxDepth, 0);
    for (const b of scene.bodies) {
      assert.equal(b.shape.kind, 'box');
      assert.equal(b.shape.sharp, true);
      if (!b.dynamic) continue;
      const body = solidOf(b.shape, [...b.p, ...b.q]);
      for (const [nx, nz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        assert.ok(support(body, nx, 0, nz) < wall.innerHalf, `seed ${seed}: box overhangs the chute`);
      }
    }
  }
});

test('an outward crossing is interpolated at the inner face and reset on re-entry', () => {
  const high = wallExitHeight(3.75, NaN, [3.65, 4.4, 0], [3.85, 3.8, 0]);
  assert.ok(Math.abs(high - 4.1) < 1e-12);
  assert.equal(wallExitHeight(3.75, high, [3.85, 3.8, 0], [4.1, 3.7, 0]), high);
  const inside = wallExitHeight(3.75, high, [4.1, 3.7, 0], [3.65, 3.6, 0]);
  assert.ok(Number.isNaN(inside));
  const low = wallExitHeight(3.75, inside, [3.65, 3.6, 0], [3.85, 3.2, 0]);
  assert.ok(Math.abs(low - 3.4) < 1e-12);
  assert.equal(classifyBodyLoss(bodyAt(4.6, 0.25), container, high), 'overWall');
  assert.equal(classifyBodyLoss(bodyAt(4.6, 0.25), container, low), 'throughWall');
});

test('retention counts only a box fully beyond an outer face, floor edge, or floor plane', () => {
  assert.equal(classifyBodyLoss(bodyAt(4.35, 4.25), container, 4.3), null);
  assert.equal(classifyBodyLoss(bodyAt(-4.6, 0.25), container, 4.3), 'overWall');
  assert.equal(classifyBodyLoss(bodyAt(10.1, 0.25), container, 4.3), 'overWall');
  assert.equal(classifyBodyLoss(bodyAt(10.3, 0.25), container, 4.3), 'fellOff');
  assert.equal(classifyBodyLoss(bodyAt(0, -0.1), container, NaN), 'sunkIntoFloor');
  assert.equal(classifyBodyLoss(bodyAt(0, -0.3), container, NaN), 'throughFloor');
});
