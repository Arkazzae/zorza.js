import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { namedObjects } from '../../src/scene/named.ts';

test('named objects cache by index and iterate duplicates once each', () => {
  let count = 0;
  const items = namedObjects(['red', 'fog', 'fog', undefined], i => ({ i, serial: ++count }), 'volume');
  assert.equal(count, 0);
  assert.equal(items.red, items[0]);
  assert.equal(count, 1);
  assert.throws(() => items.fog, /index/);
  assert.throws(() => items.reed, /red/);
  assert.deepEqual(Object.values(items).map(v => v.i).sort(), [0, 1, 2, 3]);
  assert.deepEqual([...items].map(v => v.i), [0, 1, 2, 3]);
  assert.equal(count, 4);
});

import { resolveContent } from '../../src/scene/named.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

test('records override mesh names and resolve static and submesh references without changing inputs', () => {
  const mesh = { name: 'old', submeshes: [{ material: 0 }] } as unknown as MeshDesc;
  const input = { meshes: { wall: { ...mesh, material: 'red' } }, materials: { blue: {}, red: {} },
    statics: [{ mesh: 'wall', materials: ['blue'] }] };
  const out = resolveContent(input);
  assert.equal(out.meshes[0].name, 'wall');
  assert.equal(out.meshes[0].submeshes[0].material, 1);
  assert.deepEqual(out.statics, [{ mesh: 0, materials: [0] }]);
  assert.equal(resolveContent(out), out);
  assert.equal(mesh.submeshes[0].material, 0);
  assert.throws(() => resolveContent({ ...input, statics: [{ mesh: 'wal' }] }), /wall/);
});
