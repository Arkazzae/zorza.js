// Imported content through the real createScene, on the fake WebGPU device of the render tests.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '../../src/engine.ts';
import { importObj, importStl } from '../../src/exchange/index.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

test('createScene takes an OBJ with two materials and a mesh of more than 65 535 vertices', async () => {
  const obj = await importObj('mtllib m\no tri\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl a\nf 1 2 3\nusemtl b\nf 3 2 1\n', {
    resolve: () => 'newmtl a\nKd 1 0 0\nnewmtl b\nd 0.5\nNi 1\n',
  });
  const facet = 'facet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\n';
  const big = await importStl(`solid big\n${facet.repeat(22000)}endsolid\n`);
  assert.equal(big.meshes[0].vertexCount, 66000);
  assert.equal(big.meshes[0].indexFormat, 'uint32');
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    for (const content of [obj, big]) {
      const scene = await engine.createScene({
        meshes: content.meshes, materials: content.materials, textures: content.textures,
        statics: content.meshes.map((_, mesh) => ({ mesh })),
      });
      scene.add(content.meshes[0].name);
      scene.destroy();
    }
    engine.destroy();
  } finally {
    fake.restore();
  }
});
