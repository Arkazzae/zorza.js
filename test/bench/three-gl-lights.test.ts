import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeLightTiles } from '../../bench/adapters/three-gl-lights.ts';
import { buildLights500, frameArrays } from '../../bench/shared/scenes.ts';

test('WebGL light tiles include every moving light that can reach a fragment', () => {
  const scene = buildLights500(), arrays = frameArrays(scene), tiles = makeLightTiles(scene.lights);
  const width = 16, columns = width * width;
  for (const frame of [0, 60, 180, 420]) {
    scene.update(frame, arrays);
    tiles.update(arrays.lightPositions);
    for (let cell = 0; cell < columns; cell++) {
      const x = (cell % width - width / 2) * 8 + 4, z = (Math.floor(cell / width) - width / 2) * 8 + 4;
      const present = new Set<number>();
      for (let slot = 1; slot <= tiles.cells[cell]; slot++) present.add(tiles.cells[slot * columns + cell]);
      assert.equal(present.size, tiles.cells[cell]);
      for (const [i, light] of scene.lights.entries()) {
        const dx = Math.max(0, Math.abs(arrays.lightPositions[3 * i] - x) - 4);
        const dz = Math.max(0, Math.abs(arrays.lightPositions[3 * i + 2] - z) - 4);
        if (dx * dx + dz * dz < light.range * light.range) assert.ok(present.has(i), `missing light ${i} in cell ${cell} at frame ${frame}`);
      }
    }
  }
});
