// The pool ranges of a scene edit's meshes come back at release.meshes, those of a build mesh an edit had to upload
// (merged everywhere at the build, then placed again) too: the pools hold no more after many meshes than after one.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent } from '../../src/engine.ts';
import { poolBytes } from '../../src/render/arena-pages.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import type { SceneEdit } from '../../src/scene/edits.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

beforeEach(holdEditTimer);

const MESHES = 200;

/** A strip of 600 vertices (12 KB), so that 200 of them are far more than one page. */
function strip(name: string): MeshDesc {
  const n = 600, positions = new Float32Array(n * 3), indices: number[] = [];
  for (let i = 0; i < n; i++) positions.set([(i >> 1) / 300, i & 1, 0], i * 3);
  for (let i = 0; i < n - 2; i++) indices.push(i, i + 1, i + 2);
  return buildMesh({ name, positions, indices });
}

/** The bytes held and in use in all pools, and how many pages are open. */
function pools(scene: Scene): { held: number; used: number; pages: number } {
  const edits = scene.internal.edits!;
  const out = { held: 0, used: 0, pages: 0 };
  for (const pool of [...edits.vertexPools, ...edits.indexPools]) {
    const { held, used } = poolBytes(pool);
    out.held += held;
    out.used += used;
    out.pages += pool.pages.filter((p) => p !== null).length;
  }
  return out;
}

async function open(content: SceneContent) {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 }), camera = engine.createCamera();
  const scene = await engine.createScene(content, { editable: true });
  let time = 0;
  const commit = async (fill: (e: SceneEdit) => void): Promise<void> => {
    const edit = scene.edit();
    fill(edit);
    const done = edit.commit({ budgetMs: 1e9 });
    for (let k = 0; k < 400 && edit.state !== 'ready' && edit.state !== 'failed' && edit.state !== 'published'; k++) await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, time += 16);
    await done;
  };
  engine.frame(scene, camera, time += 16);
  return { scene, commit, close: () => { engine.destroy(); fake.restore(); } };
}

/** Where mesh `k` stands, in a chunk of its own, so that editing it records no other mesh's chunk again. */
const at = (k: number): number[] => [(k % 20) * 64, Math.floor(k / 20) * 64, 0];

/** `MESHES` build meshes, each placed once in a group of its own, so merged; mesh `k` is in group `k + 1`. */
const built = (): SceneContent => ({
  meshes: Array.from({ length: MESHES }, (_, k) => strip(`piece${k}`)), materials: [{ name: 'm' }],
  statics: Array.from({ length: MESHES }, (_, k) => ({ mesh: k, position: at(k), group: k + 1 })),
} as unknown as SceneContent);

for (const replaced of [false, true]) {
  test(`webgpu: releasing a build mesh an edit uploaded${replaced ? ' and then replaced' : ''} gives its bytes back`, async () => {
    const { scene, commit, close } = await open(built());
    try {
      const start = pools(scene);
      for (let k = 0; k < MESHES; k++) {
        await commit((e) => e.addStatics([{ mesh: k, position: [at(k)[0] + 3, at(k)[1], 0], group: 1000 + k } as never]));
        assert.equal(scene.internal.arena.uploaded[k], 1, 'the second placement uploads the mesh');
        if (replaced) await commit((e) => e.replaceMesh(k, strip(`piece${k}`)));
        await commit((e) => { e.removeStatics(k + 1); e.removeStatics(1000 + k); e.release({ meshes: [k] }); });
        const now = pools(scene);
        assert.equal(now.used, start.used, `bytes in use after mesh ${k}`);
        assert.ok(now.pages <= start.pages, `pages after mesh ${k}: ${now.pages}, ${now.held} bytes`);
      }
    } finally {
      close();
    }
  });
}

test('webgpu: meshes added, placed twice and released for ever keep the pools the same size', async () => {
  const { scene, commit, close } = await open({ meshes: [strip('tile')], materials: [{ name: 'm' }], statics: [{ mesh: 0 }] });
  try {
    // Taken after the first sector: the chunk of the build's tile is not touched, so nothing else moves into the pools.
    let start = pools(scene);
    for (let k = 0; k < MESHES; k++) {
      let mesh = -1;
      await commit((e) => { mesh = e.addMeshes([strip(`sector${k}`)]); e.addStatics([{ mesh, position: [64, 0, 0], group: 1 } as never]); });
      await commit((e) => e.addStatics([{ mesh, position: [67, 0, 0], group: 1 } as never]));
      await commit((e) => { e.removeStatics(1); e.release({ meshes: [mesh] }); });
      if (k === 0) start = pools(scene);
      assert.equal(pools(scene).used, start.used, `bytes in use after mesh ${k}`);
      assert.ok(pools(scene).pages <= start.pages, `pages after mesh ${k}: ${pools(scene).pages}`);
    }
  } finally {
    close();
  }
});
