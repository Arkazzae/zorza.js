// SceneEdit.replaceMesh with a mesh whose box puts a placement's centre in another 16 m cell. On WebGPU statics are
// chunked by cell (static-edits.ts): the placement goes to the chunk of its new cell, so no static is lost. A scene
// built from the content as the edit leaves it is the oracle, on both backends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MeshDesc, StaticInstanceDesc } from '../../src/scene-contract/content-types.ts';
import type { RenderScene } from '../../src/render/renderer.ts';
import { createMeshHit } from '../../src/scene/instance-transform.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

/** A floor from x = 0 to x = `w`, one metre deep. */
const floor = (name: string, w: number): MeshDesc => ({ ...buildMesh({ name, positions: [0, 0, 0, w, 0, 0, w, 0, 1, 0, 0, 1], indices: [0, 2, 1, 0, 3, 2] }), pick: true });
const SUN = { kind: 'directional' as const, direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, castShadows: true, shadow: { cascades: 2, distance: 90 } };
const PLANK: StaticInstanceDesc = { mesh: 0, position: [1, 0, 1] };
const crate = (x: number): StaticInstanceDesc => ({ mesh: 1, position: [x, 0, 2] });
const CRATES = [crate(2), crate(3), crate(4)];

/** A 1 m plank that the edit makes `WIDE` long: its centre leaves the cell at x 0..16 for the one at x 48..64. */
const WIDE = 100;
const CASES: Record<string, StaticInstanceDesc[]> = {
  'first in statics': [PLANK, ...CRATES],
  'last in statics': [...CRATES, PLANK],
  'the new cell has a chunk': [PLANK, ...CRATES, crate(50)],
  'the old chunk is left empty': [PLANK, crate(20)],
  'two placements, instanced': [PLANK, ...CRATES, { mesh: 0, position: [1, 0, 8] }],
  'one that casts no shadow': [{ ...PLANK, castShadows: false }, ...CRATES, { ...crate(50), castShadows: false }],
};

const content = (statics: StaticInstanceDesc[], width: number): SceneContent =>
  ({ meshes: [floor('plank', width), floor('crate', 0.5)], materials: [{ name: 'm' }], statics, lights: [SUN] });

/** By cell: each chunk's box, draws, triangles and shadows. */
function byCell(gpu: RenderScene): Map<string, string> {
  const w = gpu.world, out = new Map<string, string>();
  gpu.edits!.statics.chunks.cells.forEach((cell, c) => {
    if (w.chunkDraws[c] === 0) return;
    const box = [...w.chunkAabb.subarray(c * 6, c * 6 + 6)].map((v) => Math.round(v * 1000) / 1000);
    assert.equal(w.shadowBundles[c] !== null && w.shadowBundles[c]!.length > 0, w.shadowDraws[c] > 0, `shadow bundles of cell ${cell}`);
    out.set(cell, JSON.stringify({ box, draws: w.chunkDraws[c], triangles: w.chunkTriangles[c], casts: w.chunkCasts[c], shadowDraws: w.shadowDraws[c] }));
  });
  return out;
}

/** The static a ray straight down hits, and how far, at each point of a grid over the floors. */
function picks(scene: Scene): string[] {
  const hit = createMeshHit(), out: string[] = [];
  for (const z of [1.5, 2.2, 8.5]) {
    for (const x of [1.2, 2.2, 3.2, 4.2, 10, 20.2, 50.2, 90]) {
      out.push(scene.pick(Float32Array.of(x, 40, z, 0, -1, 0), hit) ? `${hit.staticIndex} at ${hit.t.toFixed(3)}` : 'nothing');
    }
  }
  return out;
}

async function run(backend: 'webgpu' | 'webgl2', merge: boolean, statics: StaticInstanceDesc[], label: string): Promise<void> {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
  try {
    const engine: Engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    const camera = engine.createCamera({ position: [30, 90, 50], target: [30, 0, 0], fovY: 1.4, near: 0.1 });
    let now = 0;
    const drawn = (scene: Scene): { picture: number; all: number } => {
      for (let k = 0; k < 2; k++) engine.frame(scene, camera, now += 16);
      return { picture: engine.stats.triangles, all: engine.stats.staticTrianglesTotal };
    };
    const options = { editable: true, mergeStatics: merge };
    const scene = await engine.createScene(content(statics, 1), options);
    drawn(scene);
    // Wide, then back: the second edit moves the placements home, into a chunk the first one may have left empty.
    for (const width of [WIDE, 1]) {
      const edit = scene.edit();
      edit.replaceMesh(0, floor('plank', width));
      let done = false;
      const commit = edit.commit().finally(() => { done = true; });
      for (let k = 0; k < 200 && !done; k++) { await new Promise((r) => setImmediate(r)); engine.frame(scene, camera, now += 16); }
      await commit;
      const where = `${label}, plank ${width} m`;
      const edited = drawn(scene), editedPicks = picks(scene);
      const fresh = await engine.createScene(content(statics, width), options);
      assert.deepEqual(edited, drawn(fresh), where);
      assert.deepEqual(editedPicks, picks(fresh), `picks: ${where}`);
      if (backend === 'webgpu') assert.deepEqual(byCell(scene.internal), byCell(fresh.internal), where);
      fresh.destroy();
    }
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual((fake ?? gl)!.misuse, []);
  } finally {
    fake?.restore();
  }
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const merge of [true, false]) {
    test(`${backend}${merge ? '' : ', mergeStatics: false'}: a replaced mesh whose box moves a placement to another cell loses no static`, async () => {
      for (const [label, statics] of Object.entries(CASES)) await run(backend, merge, statics, label);
    });
  }
}
