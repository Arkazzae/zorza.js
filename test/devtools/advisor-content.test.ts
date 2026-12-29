// AdvisorHost.content: the report's notes say what a few meshes that differ in vertex colours cost in programs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { analyzeScene } from '../../src/devtools/advisor.ts';
import type { SceneContent } from '../../src/engine.ts';

const mesh = (name: string, material: number, colored: boolean) => buildMesh({
  name, material, positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2],
  ...(colored ? { colors: new Float32Array(12).fill(1) } : {}),
});

test('the advisor says how many programs exist only for a mesh without vertex colours', async () => {
  const given: SceneContent = {
    meshes: [mesh('a', 0, true), mesh('b', 1, true), mesh('bare', 0, false)],
    materials: [{ name: 'plain' }, { name: 'flat', unlit: true }, { name: 'also plain' }],
  };
  const advice = await analyzeScene({ content: given, trace: { rows: [{ frame: 40, cpuMs: {}, gpuPassMs: {}, frameMs: 1, spanMs: 1 }] } as never }, { budgetMs: 16 })
    .catch((e: Error) => e.message);
  assert.match(JSON.stringify(advice), /2 programs exist only because mesh 'bare' has no vertex colours: give such a mesh colours, or list the pairs/);
});
