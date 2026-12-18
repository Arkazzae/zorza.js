import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World } from './helpers.ts';
import { CharacterController } from '../../src/physics/character.ts';
import { heightfield, triangleMesh } from '../../src/physics/mesh-builder.ts';

function terrain(field: boolean, slope: number) {
  const heights = new Float64Array(9 * 9), vertices: number[] = [], indices: number[] = [];
  for (let k = 0; k < 9; k++) for (let i = 0; i < 9; i++) {
    const a = k * 9 + i;
    heights[a] = slope * (i - 4);
    vertices.push(i, heights[a], k);
    if (i < 8 && k < 8) indices.push(a, a + 9, a + 10, a, a + 10, a + 1);
  }
  const shape = field ? heightfield(9, 9, heights, 1, 1) : triangleMesh(vertices, indices);
  const w = new World({ maxBodies: 8 });
  w.createBody({ type: 'static', shape, position: [-4, 0, -4] });
  return w;
}

for (const field of [false, true]) {
  const surface = field ? 'heightfield' : 'mesh';
  test(`a character lands on a ${surface}, crosses seams and slides along a mesh wall`, () => {
    const w = terrain(field, 0);
    const wall = triangleMesh([1, 0, -4, 1, 0, 4, 1, 4, 4, 1, 4, -4], [0, 1, 2, 0, 2, 3]);
    w.createBody({ type: 'kinematic', shape: wall });
    const hero = new CharacterController(w, { position: [-3, 5, -2], radius: 0.3, halfHeight: 0.6 });
    hero.move(0, -10, 0, 0);
    assert.ok(hero.grounded && hero.groundNormal.y > 0.999);
    for (let i = 0; i < 60; i++) {
      hero.move(0.1, -0.02, 0.05, 1 / 60);
      w.fixedStep();
      assert.ok(hero.grounded);
      assert.ok(Math.abs(hero.position.y - 0.91) < 0.002);
    }
    assert.ok(Math.abs(hero.position.x - 0.69) < 0.02);
    assert.ok(Math.abs(hero.position.z - 1) < 0.02);
  });

  test(`a character climbs gentle ${surface} slopes and stops at steep ones`, () => {
    for (const slope of [0.25, 1.5]) {
      const w = terrain(field, slope);
      const hero = new CharacterController(w, { position: [0, 4, 0.2], radius: 0.3, halfHeight: 0.6, stepHeight: 0 });
      hero.move(0, -6, 0, 0);
      assert.equal(hero.grounded, slope < 1);
      const x = hero.position.x, y = hero.position.y;
      for (let i = 0; i < 20; i++) hero.move(0.1, 0, 0, 0);
      if (slope < 1) {
        assert.ok(hero.position.x - x > 1.8);
        assert.ok(Math.abs(hero.position.y - y - slope * (hero.position.x - x)) < 0.02);
      } else assert.ok(hero.position.x - x < 0.03);
    }
  });
}
