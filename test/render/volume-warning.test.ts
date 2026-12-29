// The development warning for a blended static inside a volume without volumeFade.
import test from 'node:test';
import assert from 'node:assert/strict';
import { warnUnfadedBlends } from '../../src/render/volume-warning.ts';
import type { SceneContent } from '../../src/scene-contract/content-types.ts';

// A box of half size 2 around (10, 0, 0): world-to-box scales by 0.5 and moves by -5.
const boxes = [{ name: 'fog', worldToBox: [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, -5, 0, 0, 1] }];
const mesh = { aabbMin: [3, -1, -1], aabbMax: [5, 1, 1], submeshes: [{ material: 0 }] };
const warnings = (material: object, placement: object): string[] => {
  const out: string[] = [], warn = console.warn;
  console.warn = (message: string) => { out.push(message); };
  try {
    const content = { meshes: [mesh], materials: [material], statics: [{ mesh: 0, ...placement }, { mesh: 0, ...placement }] };
    warnUnfadedBlends(content as unknown as SceneContent, boxes);
  } finally { console.warn = warn; }
  return out;
};
// The mesh centre (4, 0, 0) is turned a quarter about y and scaled by 2: it lands 8 m along -z of the position.
const inside = { position: [10, 0, 8], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2], scale: 2 };

test('a blended static inside a volume without volumeFade is warned about once', () => {
  const out = warnings({ name: 'pane', alphaMode: 'blend' }, inside);
  assert.equal(out.length, 1);
  assert.match(out[0], /static 0 lies inside volume fog .* material pane has no volumeFade/);
  assert.equal(warnings({ alphaMode: 'additive' }, { position: [6, 0, 0] }).length, 1);
});

test('no warning outside the box, with volumeFade, opaque, glass or a custom shader', () => {
  assert.deepEqual(warnings({ alphaMode: 'blend' }, { position: [10, 0, 0] }), []);
  for (const material of [{ alphaMode: 'blend', volumeFade: true }, {}, { alphaMode: 'blend', glass: { transmission: 1 } }, { alphaMode: 'blend', shader: {} }]) {
    assert.deepEqual(warnings(material, inside), []);
  }
});
