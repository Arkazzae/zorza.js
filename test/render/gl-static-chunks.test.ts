// WebGL 2's statics in chunks (src/render/gl/static-plan.ts): planned as on WebGPU, each mesh placed once merged per
// chunk and material and drawn as one instance of the dynamic set, centred on its box; a mesh placed more often stays one instance a
// placement; a mesh merged everywhere is not uploaded unless SceneOptions.keepMergedSources; merging off, or an
// editable scene, keeps every static an instance of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { I_FLAGS, INSTANCE_FLAG_LIGHTMAP, INSTANCE_FLOATS, TRANSFORM_FLOATS } from '../../src/render/instance-layout.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const box = (name: string, material: number) => buildMesh({
  name, positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0], material,
});
/** 40 meshes of two materials placed once each over two 16 m cells, and one mesh placed twice. */
function content(): SceneContent {
  const meshes = [...Array.from({ length: 40 }, (_, k) => box(`b${k}`, k % 2)), box('twice', 0)];
  const statics = [
    ...Array.from({ length: 40 }, (_, k) => ({ mesh: k, position: [(k % 20) * 0.5 + (k < 20 ? 0 : 20), 0, 2] as [number, number, number] })),
    { mesh: 40, position: [3, 0, 6] as [number, number, number] }, { mesh: 40, position: [5, 0, 6] as [number, number, number] },
  ];
  return { meshes, materials: [{ name: 'a' }, { name: 'b', baseColorFactor: [0.2, 0.4, 0.8, 1] }], statics };
}

async function build(options: SceneOptions) {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  const scene = await engine.createScene(content(), options);
  return { fake, engine, scene, gl: scene.internal as unknown as GlRenderScene };
}
const instances = (gl: GlRenderScene): number => gl.dynamic.staticSlot.reduce((n, v) => n + v, 0);

test('webgl2: statics placed once are merged per chunk and material, one instance each; one placed twice stays two', async () => {
  const { fake, engine, scene, gl } = await build({});
  // Two cells × two materials of merged geometry, and the twice-placed mesh's two placements.
  assert.equal(instances(gl), 2 * 2 + 2);
  assert.equal(gl.arena.submeshCount.length, 41 + 4, 'the merged meshes after the content\'s');
  // A mesh merged everywhere is not uploaded, so a spawn of it says so; the twice-placed one spawns.
  assert.equal(gl.arena.uploaded[0], 0);
  assert.throws(() => scene.spawn(0), /merged into static geometry and not uploaded \(set SceneOptions\.keepMergedSources\)/);
  scene.spawn(40);
  engine.frame(scene, engine.createCamera(), 0);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: a merged mesh is centred on its box and spawned there, so its cull sphere is the geometry\'s', async () => {
  const { engine, gl } = await build({});
  // Cell 0's boxes span x 0–10 (material a) and 0.5–10.5 (b), cell 1's 20–30 and 20.5–30.5; y 0–1, z 2. At the
  // identity pose a cell-1 mesh's sphere (centred on the instance origin) would reach 25 m out from the world origin.
  const centres: number[] = [];
  for (let slot = 0; slot < gl.dynamic.staticSlot.length; slot++) {
    if (gl.dynamic.staticSlot[slot] !== 1 || gl.dynamic.mesh[slot] < 41) continue;
    const t = gl.dynamic.transforms, o = slot * TRANSFORM_FLOATS;
    centres.push(Math.round(t[o] * 100) / 100);
    assert.ok(Math.abs(t[o + 1] - 0.5) < 1e-3 && Math.abs(t[o + 2] - 2) < 1e-3, `centred in y and z: ${t[o + 1]}, ${t[o + 2]}`);
    assert.equal(t[o + 3], 1);
    assert.ok(gl.arena.cullRadius[gl.dynamic.mesh[slot]] < 5.2, `the sphere holds the 10 × 1 m strip only: ${gl.arena.cullRadius[gl.dynamic.mesh[slot]]}`);
  }
  assert.deepEqual(centres.sort((a, b) => a - b), [5, 5.5, 25, 25.5]);
  engine.destroy();
});

test('webgl2: statics placed once with a per-axis or negative scale, a lightmap or no shadow merge too, and draw', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const LM = 4;
  const placed = (mesh: number, x: number) => ({ mesh, position: [x, 0, 0] as [number, number, number] });
  const scene = await engine.createScene({
    meshes: Array.from({ length: 5 }, (_, k) => box(`p${k}`, 0)),
    materials: [{ name: 'a' }],
    statics: [
      { ...placed(0, 0), scale: [1, 2, 1] as [number, number, number] },
      { ...placed(1, 2), scale: [-1, 1, 1] as [number, number, number] },
      { ...placed(2, 4), lightmap: { atlas: 0, scale: [0.5, 0.5] as [number, number], offset: [0, 0] as [number, number] } },
      { ...placed(3, 6), castShadows: false },
      placed(4, 8),
    ],
    lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }],
    lightmaps: { width: LM, height: LM, layersPerAtlas: 1, atlasCount: 1, data: new Uint16Array(LM * LM * 4).fill(0x3c00) },
  }, {});
  const gl = scene.internal as unknown as GlRenderScene;
  // Every static is merged, so no source is uploaded: the scaled ones and the plain one share a mesh, the lightmapped
  // one (its atlas) and the one that casts no shadow (a chunk of its own) are merged apart.
  for (let m = 0; m < 5; m++) assert.equal(gl.arena.uploaded[m], 0, `source ${m}`);
  assert.equal(instances(gl), 3);
  let lit = 0, casting = 0;
  for (let slot = 0; slot < gl.dynamic.staticSlot.length; slot++) if (gl.dynamic.staticSlot[slot] === 1) casting += gl.dynamic.castShadow[slot];
  const u = gl.dynamic.recordsU32;
  for (let o = 0; o + INSTANCE_FLOATS <= u.length; o += INSTANCE_FLOATS) if ((u[o + I_FLAGS] & INSTANCE_FLAG_LIGHTMAP) !== 0) lit++;
  assert.equal(casting, 2, 'the merged mesh of the no-shadow static casts none');
  assert.equal(lit, 1, 'the lightmapped merged mesh carries its atlas');
  const camera = engine.createCamera();
  camera.position.set([4, 3, 12]);
  engine.frame(scene, camera, 0);
  engine.frame(scene, camera, 1 / 60);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: a glass static placed once stays an instance, its mesh uploaded for a later spawn, as on WebGPU', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const scene = await engine.createScene({
    meshes: [box('plain', 0), box('pane', 1)],
    materials: [{ name: 'a' }, { name: 'pane', roughnessFactor: 0, glass: { transmissionFactor: 1 } }],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [2, 0, 0] }],
  } as unknown as SceneContent, {});
  const gl = scene.internal as unknown as GlRenderScene;
  assert.equal(gl.arena.uploaded[0], 0, 'the plain static is merged');
  assert.equal(gl.arena.uploaded[1], 1, 'the glass static is not');
  assert.equal(instances(gl), 2);
  scene.spawn('pane');
  engine.frame(scene, engine.createCamera(), 0);
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: keepMergedSources uploads the merged meshes\' sources; merging off or an editable scene keeps a static an instance', async () => {
  let r = await build({ keepMergedSources: true });
  assert.equal(r.gl.arena.uploaded[0], 1);
  r.scene.spawn(0);
  r.engine.destroy();
  r = await build({ mergeStatics: false });
  assert.equal(instances(r.gl), 42);
  r.engine.destroy();
  r = await build({ editable: true });
  assert.equal(instances(r.gl), 42, 'the WebGL 2 applier adds and removes statics as instances');
  r.engine.destroy();
});
