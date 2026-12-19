import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { vectorFixture } from '../../bench/render2d/vector-paths/fixture.ts';
import { updatePathMesh } from '../../src/2d/path-mesh.ts';

test('reuse skips uploads and edits alternate only the curve', () => {
  const f = vectorFixture(), original = f.items[3];
  assert.equal(f.items.length,4);
  let renders = 0, uploads = 0;
  const mesh = {positions:new Float32Array(4096), colors:new Float32Array(8192), indices:new Uint32Array(6144),
    indexCount:0, changed() { uploads++; }};
  const draw = (edit: boolean) => f.draw(edit, data => updatePathMesh(mesh,data), () => renders++);
  draw(false);
  assert.equal(uploads,0);
  draw(true);
  assert.notDeepEqual(mesh.positions.slice(0,original.positions.length),original.positions);
  draw(true);
  assert.deepEqual(mesh.positions.slice(0,original.positions.length),original.positions);
  assert.equal(mesh.indexCount,original.indices.length);
  assert.equal(uploads,6);
  assert.equal(renders,3);
  assert.throws(() => updatePathMesh(mesh,{...original,indices:new Uint32Array(6147)}));
  assert.equal(mesh.indexCount,original.indices.length);
  updatePathMesh(mesh,{...original,indices:new Uint32Array()});
  assert.equal(mesh.indexCount,0);
  assert.equal(uploads,6);
});
