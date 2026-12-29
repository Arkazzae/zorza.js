// SceneOptions.materialPairs: a list makes programs only for the pairs a scene places or names, on both backends. A
// pair without one is refused at the call, by name; 'all', the default, is as it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

function mesh(name: string, material: number, skinned: boolean, colored: boolean) {
  return buildMesh({
    name, material, positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2],
    ...(colored ? { colors: new Float32Array(12).fill(1) } : {}),
    ...(skinned ? { joints: new Uint8Array(12), weights: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0] } : {}),
  });
}

/** Four kinds of meshes, each with a material of its own: 12 pairs of a mesh and a material, 4 of them placed. */
function content(): SceneContent {
  return {
    meshes: [mesh('wall', 0, false, false), mesh('rock', 1, false, true), mesh('worm', 2, true, false), mesh('man', 0, true, true)],
    materials: [{ name: 'plain' }, { name: 'flat', unlit: true }, { name: 'cut', alphaMode: 'mask' }],
    statics: [{ mesh: 0 }],
  };
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  async function open(options: SceneOptions = {}, given = content(), tier: 'low' | 'medium' = 'low', taa = false) {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier });
    const close = (): void => {
      engine.destroy();
      assert.deepEqual(fake !== null ? fake.misuse : gl!.misuse, []);
      fake?.restore();
    };
    let linked = 0;
    if (gl !== null) {
      const link = gl.gl.linkProgram.bind(gl.gl);
      gl.gl.linkProgram = (program) => { linked++; link(program); };
    }
    // Before the scene loads: its movers are asked for with it.
    if (taa) engine.post.taa = true;
    let scene: Scene;
    try {
      scene = await engine.createScene(given, { keepMergedSources: true, ...options });
    } catch (e) {
      close();
      throw e;
    }
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 8, 0, 0, 0);
    let now = 0;
    const frame = (): void => engine.frame(scene, camera, now += 16);
    const commit = async (edit: ReturnType<Scene['edit']>): Promise<void> => {
      let done = false, error: unknown;
      edit.commit({ budgetMs: 1e9 }).then(() => { done = true; }, (e: unknown) => { done = true; error = e; });
      for (let k = 0; k < 500 && !done; k++) { await new Promise((r) => setTimeout(r, 1)); frame(); }
      if (error !== undefined) throw error;
      assert.ok(done);
      frame();
    };
    frame();
    const settle = async (): Promise<void> => { for (let k = 0; k < 8; k++) { await new Promise((r) => setTimeout(r, 1)); frame(); } };
    await settle();
    return { engine, scene, frame, settle, commit, close, pipelines: (): number => engine.stats.pipelines, links: (): number => linked };
  }

  test(`${backend}: a list makes programs for the pairs the content places, and 'all' for every one`, async () => {
    const counts: number[] = [];
    for (const materialPairs of [undefined, 'all', [], [['wall', 'cut'], [1, 'plain']]] as const) {
      const t = await open({ materialPairs });
      counts.push(t.pipelines());
      t.close();
    }
    const [byDefault, all, placed, named] = counts;
    assert.equal(byDefault, all);
    assert.equal(all - placed, 12 - 4);
    assert.equal(named - placed, 2);
  });

  test(`${backend}: a pair without a program is refused at the call, by name`, async () => {
    const t = await open({ materialPairs: [['worm', 'plain']] });
    for (const name of ['wall', 'rock', 'worm', 'man']) t.scene.add(name);
    // Past the passes the first frames make pipelines for.
    await t.settle();
    const before = t.pipelines();
    assert.throws(() => t.scene.add('rock', { material: 'plain' }),
      /material 'plain' \(0\) on mesh 'rock' \(1\), static, with vertex colours: the scene has no program for it; add \['rock', 'plain'\] to materialPairs/);
    const worm = t.scene.add('worm');
    worm.material = 'plain';
    assert.throws(() => { worm.material = 'flat'; },
      /setMaterial: material 'flat' \(1\) on mesh 'worm' \(2\), skinned, without vertex colours: .*add \['worm', 'flat'\] to materialPairs/);
    t.frame();
    assert.equal(t.pipelines(), before);
    assert.equal(t.engine.stats.lateCompiles, 0);
    t.close();
  });

  test(`${backend}: a name of two, an unknown one and an index past the end are refused at createScene`, async () => {
    const twice = { ...content(), materials: [{ name: 'plain' }, { name: 'flat' }, { name: 'plain' }] };
    await assert.rejects(open({ materialPairs: [['wall', 'plain']] }, twice), /materialPairs\[0\]: the name 'plain' is that of material 0 and of material 2; give the index/);
    await assert.rejects(open({ materialPairs: [['door', 0]] }), /no mesh is named 'door'/);
    await assert.rejects(open({ materialPairs: [[0, 3]] }), /material 3 does not exist \(there are 3\)/);
    await assert.rejects(open({ materialPairs: 'placed' as unknown as 'all' }), /'all' or a list/);
  });

  test(`${backend}: a stretched mesh asks for its stretched and mirrored programs with its pairs`, async () => {
    const given = content(), [wallMesh, ...others] = given.meshes;
    const t = await open({ materialPairs: [['wall', 'flat']] }, { ...given, meshes: [{ ...wallMesh!, stretch: true }, ...others] });
    const wall = t.scene.add('wall');
    wall.material = 'flat';
    wall.scale.set(2, 1, 1);
    await t.settle();
    const before = t.pipelines();
    wall.scale.set(-1, 3, 1);
    t.frame();
    wall.material = 'plain';
    assert.throws(() => { wall.material = 'cut'; }, /on mesh 'wall' \(0\), static, without vertex colours, stretched: .*add \['wall', 'cut'\]/);
    t.frame();
    assert.equal(t.pipelines(), before);
    assert.equal(t.engine.stats.lateCompiles, 0);
    t.close();
  });

  test(`${backend}: an edit compiles what it places and names, and no other pair`, async () => {
    const t = await open({ materialPairs: [], editable: true });
    const warm = t.scene.edit();
    warm.addStatics([{ mesh: 'wall', position: [-3, 0, 0] }]);
    await t.commit(warm);
    await t.settle();
    let before = t.pipelines();
    const placed = t.scene.edit();
    placed.addStatics([{ mesh: 'rock', materials: ['cut'], position: [3, 0, 0] }]);
    placed.materialPairs([['man', 'flat']]);
    await t.commit(placed);
    assert.equal(t.pipelines() - before, 2);
    t.scene.add('rock', { material: 'cut' });
    t.scene.add('man').material = 'flat';
    assert.throws(() => t.scene.add('wall', { material: 'flat' }), /add \['wall', 'flat'\] to materialPairs/);
    t.frame();

    // A material of a new kind of program on no mesh asks for none; a mesh that uses it asks for that one.
    before = t.pipelines();
    const material = t.scene.edit();
    const [pane] = [material.addMaterials([{ name: 'pane', alphaMode: 'blend' }])].flat();
    await t.commit(material);
    assert.equal(t.pipelines(), before);
    assert.throws(() => t.scene.add('wall', { material: 'pane' }), /add \['wall', 'pane'\] to materialPairs/);
    const added = t.scene.edit();
    added.addMeshes([mesh('door', pane!, false, false)]);
    await t.commit(added);
    assert.equal(t.pipelines() - before, 1);
    // The program is of the kind of mesh, so the wall, of the door's kind, takes it too.
    t.scene.add('door');
    t.scene.add('wall', { material: 'pane' });
    t.frame();
    assert.equal(t.engine.stats.lateCompiles, 0);
    t.close();
  });

  test(`${backend}: what an edit brings casts its shadow`, async () => {
    const sun = { kind: 'directional', direction: [-0.3, -1, -0.2], intensity: 3, castShadows: true } as const;
    const t = await open({ materialPairs: [], editable: true, fog: { color: [0.5, 0.6, 0.7], density: 0.01 } }, { ...content(), lights: [sun] }, 'medium');
    const edit = t.scene.edit();
    const coat = edit.addMaterials([{ name: 'coat', clearcoat: { strength: 1 } }]);
    edit.addMeshes([mesh('crate', coat, false, true)]);
    edit.addStatics([{ mesh: 'crate', position: [-2, 0, 0], merge: false }]);
    await t.commit(edit);
    t.scene.add('crate', { position: [2, 0, 0] });
    await t.settle();
    assert.equal(t.engine.stats.lateCompiles, 0);
    t.close();
  });

  test(`${backend}: an edit's pair with a vertex hook makes its movers with it, under temporal antialiasing`, async () => {
    const bend = {
      name: 'bend', maxDisplacement: 0.1, wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }',
      glsl: 'VertexHookOut vertex(VertexHookIn v) { return VertexHookOut(v.position, v.normal, v.tangent); }',
    };
    const given = content();
    const t = await open({ materialPairs: [], editable: true, hooks: [bend] },
      { ...given, materials: [...given.materials!, { name: 'bent', hook: 'bend' }], statics: [{ mesh: 0 }, { mesh: 0, materials: [3] }] }, 'medium', true);
    await t.settle();
    const edit = t.scene.edit();
    // A skinned mesh: the hook's movers are by layout.
    edit.materialPairs([['worm', 'bent']]);
    await t.commit(edit);
    const before = t.pipelines(), linked = t.links();
    const worm = t.scene.add('worm', { materials: [3] });
    await t.settle();
    worm.position.x = 1;
    await t.settle();
    assert.equal(t.pipelines(), before);
    // The movers of temporal antialiasing are not among stats.pipelines: none links at a draw either.
    assert.equal(t.links(), linked);
    assert.equal(t.engine.stats.lateCompiles, 0);
    t.close();
  });

  // Without the check an unlit material draws wrongly with no error, and a double-sided one has no program to draw with.
  for (const [what, extra] of [['unlit', { unlit: true }], ['double-sided', { doubleSided: true }]] as const) {
    test(`${backend}: a stretch mesh is asked for its stretched program where it is spawned, ${what}`, async () => {
      const given = {
        meshes: [{ ...mesh('door', 0, false, false), stretch: true }, mesh('crate', 1, false, false)],
        materials: [{ name: 'plain' }, { name: 'other', ...extra }], statics: [],
      };
      const t = await open({ materialPairs: [] }, given);
      assert.throws(() => t.scene.add('door', { materials: [1] }), /static, without vertex colours, stretched: .*add \['door', 'other'\] to materialPairs/);
      t.frame();
      t.close();
    });
  }

  test(`${backend}: after slots are taken again a refusal gives the indices an edit takes`, async () => {
    const t = await open({ materialPairs: [], editable: true });
    const first = t.scene.edit();
    const old = first.addMeshes([mesh('old', 0, false, false)]);
    await t.commit(first);
    const second = t.scene.edit();
    second.release({ meshes: [old as number, 1], materials: [1] });
    await t.commit(second);
    const third = t.scene.edit();
    const glass = third.addMaterials([{ alphaMode: 'blend' }]) as number;
    const added = third.addMeshes([mesh('wall', glass, false, false)]) as number;
    await t.commit(third);
    assert.throws(() => t.scene.add(added, { material: 'cut' }), /material 'cut' \(2\) on mesh 'wall' \(5\), .*add \[5, 'cut'\] to materialPairs/);
    assert.throws(() => t.scene.add('worm', { material: glass }), /material 'material3' \(3\) on mesh 'worm' \(2\), .*add \['worm', 3\] to materialPairs/);
    const fourth = t.scene.edit();
    fourth.materialPairs([[added, 'cut'], ['worm', glass]]);
    await t.commit(fourth);
    t.scene.add(added, { material: 'cut' });
    t.scene.add('worm', { material: glass });
    t.frame();
    assert.equal(t.engine.stats.lateCompiles, 0);
    t.close();
  });
}

