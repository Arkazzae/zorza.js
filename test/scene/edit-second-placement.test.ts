// A mesh placed once with a scale per axis is merged with the scale baked in, so the build gives it no stretch twins.
// An edit that would make the placement instanced (a second one, or a replacement too large to merge) keeps it merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { mergeStatics, type MergeInput } from '../../src/render/static-merge.ts';
import { createMeshHit } from '../../src/scene/instance-transform.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

/** A square of side 2 facing +z, as `n` × `n` cells: (n + 1)² vertices. */
function wall(name: string, n = 1): ReturnType<typeof buildMesh> {
  const positions: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) positions.push((2 * i) / n - 1, (2 * j) / n - 1, 0);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; indices.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1); }
  return { ...buildMesh({ name, positions, indices }), pick: true };
}

const CASES = [['a scale per axis', [1, 2, 1]], ['a mirror', [-1, 1, 1]]] as const;
/** More vertices than a merged mesh may otherwise have (MERGE_MAX_VERTICES). */
const LARGE = 130;

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const [what, scale] of CASES) {
    test(`${backend}: a wall placed with ${what} takes a second placement`, async () => {
      const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
      const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
      try {
        const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high' });
        const content = { meshes: [wall('wall')], materials: [{ name: 'm' }], statics: [{ mesh: 0, scale: [...scale] as [number, number, number] }] };
        const scene = await engine.createScene(content, { editable: true });
        const camera = engine.createCamera(), hit = createMeshHit();
        lookAt(camera, 4, 0, 14, 4, 0, 0);
        let now = 0;
        const commit = async (edit: ReturnType<typeof scene.edit>): Promise<void> => {
          let done = false, error: unknown;
          // One slice: how the work is cut is not looked at here, and on a loaded machine many slices take many frames.
          edit.commit({ budgetMs: 1e9 }).then(() => { done = true; }, (e: unknown) => { done = true; error = e; });
          for (let k = 0; k < 300 && !done; k++) { await new Promise((r) => setTimeout(r, 1)); engine.frame(scene, camera, now += 16); }
          assert.equal(error, undefined);
          assert.ok(done);
          engine.frame(scene, camera, now += 16);
        };
        /** The static under a ray along −z through (x, y). */
        const at = (x: number, y = 0): number => (scene.pick(Float32Array.of(x, y, 5, 0, 0, -1), hit) ? hit.staticIndex : -1);
        const second = scene.edit();
        const index = second.addStatics([{ mesh: 0, position: [8, 0, 0] }]);
        await commit(second);
        const top = scale[1] - 0.2;
        assert.deepEqual([at(0.5, top), at(8.5)], [0, index]);
        const triangles = engine.stats.triangles;
        assert.equal(triangles, 4);
        // WebGL 2 keeps such a static instanced with twins, and replaces no mesh with twins.
        if (backend === 'webgl2') { engine.destroy(); assert.deepEqual(gl!.misuse, []); return; }
        const larger = scene.edit();
        larger.replaceMesh(0, wall('wall', LARGE));
        await commit(larger);
        assert.deepEqual([at(0.5, top), at(8.5)], [0, index]);
        assert.equal(engine.stats.triangles, 4 * LARGE * LARGE);
        engine.destroy();
        assert.deepEqual(fake!.misuse, []);
      } finally {
        fake?.restore();
      }
    });
  }
}

// What an edit cannot reach through replaceMesh (the ledger refuses a secondary UV set and morph targets, and a
// replacement keeps its materials) is held by the merge itself: a baked placement passes over the count and the limit only.
test('a baked placement is instanced for every reason but the placement count and the vertex limit', () => {
  const resolved = { mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 2, 1] };
  const plan = (mesh: object, mergeable = true, baked = true): number[] => mergeStatics({
    meshes: [{ ...wall('wall'), ...mesh }], statics: [resolved, resolved] as unknown as MergeInput['statics'], mergeableMaterial: () => mergeable,
    chunkOf: () => 0, maxVertices: 1, baked: () => baked,
  }).instanced;
  assert.deepEqual(plan({}, true, false), [0, 1], 'not baked: two placements');
  assert.deepEqual(plan({}), [], 'baked: neither the count nor the limit');
  assert.deepEqual(plan({ secondaryUv: new Uint8Array(32) }), [0, 1]);
  assert.deepEqual(plan({ morph: { count: 1 } }), [0, 1]);
  assert.deepEqual(plan({ clusterLod: {} }), [0, 1]);
  assert.deepEqual(plan({}, false), [0, 1], 'a material that is not merged');
});

test('a replacement that makes a baked static instanced is refused by name, and the scene takes the next edit', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high' });
    const bent = (mutable: boolean) => buildMesh({
      name: 'wall', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2], attributes: [{ name: 'bend', size: 1, values: [0, 1, 1] }], mutable,
    });
    const scene = await engine.createScene(
      // The hook is another material's: the scene carries attributes through merging, and the wall's own gives no twins.
      { meshes: [bent(false)], materials: [{ name: 'm' }, { name: 'hooked', hook: 'tint' }], statics: [{ mesh: 0, scale: [1, 2, 1] }] },
      { editable: true, hooks: [{ name: 'tint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.attributes.bend; return o; }', attributes: { bend: 'f32' } }] },
    );
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 8, 0, 0, 0);
    let now = 0;
    const commit = async (edit: ReturnType<typeof scene.edit>): Promise<unknown> => {
      let done = false, error: unknown;
      edit.commit().then(() => { done = true; }, (e: unknown) => { done = true; error = e; });
      for (let k = 0; k < 300 && !done; k++) { await new Promise((r) => setTimeout(r, 1)); engine.frame(scene, camera, now += 16); }
      assert.ok(done);
      engine.frame(scene, camera, now += 16);
      return error;
    };
    engine.frame(scene, camera, now);
    const drawn = engine.stats.triangles, replacing = scene.edit();
    replacing.replaceMesh(0, bent(true));
    assert.match(String(await commit(replacing)), /static 0 \(mesh 'wall'\) is merged with its scale per axis .*mutable/);
    assert.equal(engine.stats.triangles, drawn);
    const next = scene.edit();
    next.addStatics([{ mesh: 0, position: [3, 0, 0] }]);
    assert.equal(await commit(next), undefined);
    assert.equal(engine.stats.triangles, 2 * drawn);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

// The hook is another material's: the scene carries attributes through merging. WebGL 2 keeps every static of an editable
// scene instanced, so there this one has twins and is not replaced, as before.
for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a merged wall with attributes and a scale per axis, in a scene with hooks, is replaced`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    try {
      const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high' });
      const bent = (bend: number) => buildMesh({
        name: 'wall', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2], attributes: [{ name: 'bend', size: 1, values: [0, bend, 1] }],
      });
      const scene = await engine.createScene(
        { meshes: [bent(1)], materials: [{ name: 'm' }, { name: 'hooked', hook: 'tint' }], statics: [{ mesh: 0, scale: [1, 2, 1] }] },
        { editable: true, hooks: [{ name: 'tint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.attributes.bend; return o; }', attributes: { bend: 'f32' } }] },
      );
      const camera = engine.createCamera();
      let now = 0, done = false, error: unknown;
      const edit = scene.edit();
      edit.replaceMesh(0, bent(0));
      edit.commit().then(() => { done = true; }, (e: unknown) => { done = true; error = e; });
      for (let k = 0; k < 300 && !done; k++) { await new Promise((r) => setTimeout(r, 1)); engine.frame(scene, camera, now += 16); }
      assert.ok(done);
      if (fake !== null) assert.equal(error, undefined);
      else assert.match((error as Error).message, /stretch twins/);
      engine.destroy();
      assert.deepEqual((fake ?? gl!).misuse, []);
    } finally {
      fake?.restore();
    }
  });
}
