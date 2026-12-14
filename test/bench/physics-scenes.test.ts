import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPhysicsScene, type PScene } from '../../bench/physics/scenes.ts';

/** FNV-1a of the scene as built: bodies, joints, checks, and the rays of steps 0 and 7. */
function digest(scene: PScene): string {
  const rays: number[] = [];
  if (scene.rays) {
    const o = new Float64Array(6);
    for (const s of [0, 7]) for (let i = 0; i < scene.rays.count; i++) { scene.rays.ray(s, i, o); rays.push(...o); }
  }
  const text = JSON.stringify({ ...scene, rays: rays.length ? rays : null });
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

// Recorded at 75dea9ac. A cross-engine comparison is only comparable over time while these stay.
const ELEVEN: Record<string, [string, string, string]> = {
  pile1000: ['d8593cfd', '056fee70', 'db543de2'],
  rest2000: ['c7b5c1c7', 'c7b5c1c7', 'c7b5c1c7'],
  cylinders200: ['e24c8335', '8b8bf415', 'e0c26793'],
  pour: ['13222885', 'f360a47d', '41b6a750'],
  bin: ['495c54dd', '4ba50ba6', '1fc14128'],
  cylinderstack20: ['07c53e83', '07c53e83', '07c53e83'],
  boxstack10: ['ee868df2', 'ee868df2', 'ee868df2'],
  disc: ['73ec5d67', '73ec5d67', '73ec5d67'],
  'disc-ccd': ['c2e3ba77', 'c2e3ba77', 'c2e3ba77'],
  rays1000: ['01ce952e', '01ce952e', '01ce952e'],
  chain20: ['2e63b5ab', '2e63b5ab', '2e63b5ab'],
};

test('the eleven original physics scenes are built exactly as recorded, at seeds 1, 2 and 5', () => {
  for (const [name, expected] of Object.entries(ELEVEN)) {
    assert.deepEqual([1, 2, 5].map(seed => digest(buildPhysicsScene(name, seed))), expected, name);
  }
});
