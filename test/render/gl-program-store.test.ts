// The programs of a WebGL 2 engine (src/render/gl/program-store.ts). Their tables by forward mode are a sparse list whose
// indices hold mode bits up to 1 << 28, so closing the store must visit the tables and not the holes between them.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGlPrograms, deleteGlPrograms } from '../../src/render/gl/program-store.ts';
import { GL_CASTERS, GL_CLUSTERS, GL_REFLECTIONS, glVariantTable, type GlVariant, type GlVariantTable } from '../../src/render/gl/programs.ts';
import { createFakeGl } from '../gpu/fake-gl.ts';

for (const lost of [false, true]) {
  test(`webgl2: closing the program store empties the tables of every mode and walks no holes${lost ? ', after a lost context too' : ''}`, () => {
    const p = createGlPrograms(createFakeGl().gl, false, true);
    const tables = [0, GL_CASTERS, GL_REFLECTIONS, GL_CLUSTERS].flatMap(mode => [glVariantTable(p, false, mode), glVariantTable(p, true, mode)]);
    for (const table of tables as GlVariantTable[]) {
      table.push({} as GlVariant);
      table.made = [table[0]];
    }
    let steps = 0;
    const step = (): void => assert.ok(++steps <= 100, 'the walk steps through the holes of the list');
    p.byMode = new Proxy(p.byMode!, {
      has: (list, key) => { step(); return Reflect.has(list, key); },
      get: (list, key, receiver) => { step(); return Reflect.get(list, key, receiver) as unknown; },
      getOwnPropertyDescriptor: (list, key) => { step(); return Reflect.getOwnPropertyDescriptor(list, key); },
    });
    deleteGlPrograms(p, lost);
    assert.deepEqual(tables.map((table: GlVariantTable) => [table.length, table.made]), tables.map(() => [0, undefined]));
  });
}
