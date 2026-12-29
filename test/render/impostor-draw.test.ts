// Baked impostors drawn in a scene (MaterialDesc.impostor; shaders/impostor-draw.wgsl.ts): what an impostor material
// may be, the word, module and group it gets, where it may be drawn, that it casts no shadow and is never merged, and
// that a scene without one keeps its texts. The images are examples/impostor-draw-check's.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { forwardModuleName, forwardModuleWgsl, loadImpostorText, MODULE_EXTENDED, MODULE_FOG, MODULE_IMPOSTOR, MODULE_DISPLAY_COLOR } from '../../shaders/forward.wgsl.ts';
import { IMPOSTOR_VERTEX_ANCHOR, impostorForwardWgsl } from '../../shaders/impostor-draw.wgsl.ts';
import { impostorQuad } from '../../src/asset/impostor-mesh.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { createFeatureTable, forwardVariantsFor, variantWord } from '../../src/render/forward-variants.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { moduleFeatures } from '../../src/render/forward-pipelines.ts';
import { checkImpostorContent, checkImpostorEdit, impostorQuadProblem } from '../../src/render/impostor-checks.ts';
import type { EditPlan } from '../../src/scene-contract/edit-plan.ts';
import {
  buildMaterialTables, FEATURE_IMPOSTOR, FEATURE_MORPH, FEATURE_SECONDARY_UV, materialFeatures, materialGroupKeys, materialSamplerState, overrideFits, TEX_BASE, TEX_ORM, UNLIT,
} from '../../src/render/materials.ts';
import { M_PBR, MATERIAL_FLOATS } from '../../src/render/material-layout.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';
import '../support/material-options.ts';

const IMP: MaterialDesc = { name: 'imp', alphaMode: 'mask', alphaCutoff: 0.5, colorTexture: 0, ormTexture: 1, impostor: { grid: 8, kind: 'hemisphere' } } as MaterialDesc;
const PLAIN: MaterialDesc = { name: 'plain', alphaMode: 'mask', alphaCutoff: 0.5, colorTexture: 0, ormTexture: 1 } as MaterialDesc;

test('an impostor material: both atlases, mask mode, a grid of 1 to 64, and nothing its text does not draw', () => {
  const ok = (m: Partial<MaterialDesc>): void => { buildMaterialTables([{ ...IMP, ...m } as MaterialDesc], 2); };
  ok({});
  ok({ unlit: true });
  const refused: [Partial<MaterialDesc>, RegExp][] = [
    [{ ormTexture: undefined }, /needs its colour atlas as colorTexture and its normal atlas/],
    [{ colorTexture: undefined }, /needs its colour atlas/],
    [{ alphaMode: 'blend' }, /draws in mask mode/],
    [{ alphaMode: 'opaque' }, /draws in mask mode/],
    [{ impostor: { grid: 0 } }, /impostor\.grid 0/],
    [{ impostor: { grid: 65 } }, /impostor\.grid 65/],
    [{ impostor: { grid: 4, kind: 'cube' as 'sphere' } }, /impostor\.kind cube/],
    [{ normalTexture: 1 }, /takes no normal or emissive texture/],
    [{ hook: 'h' }, /takes no hook/],
    [{ clearcoat: { strength: 1 } }, /takes no clearcoat/],
    [{ glass: { transmission: 1 } }, /takes no glass/],
    [{ uvScaleOffset: [1, 1, 0, 0] }, /takes no texture placements/],
    [{ secondaryUv: ['normal'] }, /takes no second UV set/],
    [{ animatedUv: ['color'] }, /takes no animated UVs/],
  ];
  for (const [m, why] of refused) assert.throws(() => ok(m), why, JSON.stringify(m));
});

test('its word: the impostor bit with the base and ORM slots, lit or unlit; its module, name and group are its own', () => {
  const lit = materialFeatures(resolveMaterial(IMP, 0)), unlit = materialFeatures(resolveMaterial({ ...IMP, unlit: true }, 0));
  const plain = materialFeatures(resolveMaterial(PLAIN, 0));
  assert.equal(lit & FEATURE_IMPOSTOR, FEATURE_IMPOSTOR);
  assert.equal(lit & 0xff, TEX_BASE | TEX_ORM);
  assert.equal(unlit & 0xff, TEX_BASE | TEX_ORM | UNLIT, 'unlit still binds the normal atlas: its depth drives the parallax');
  assert.equal(plain & FEATURE_IMPOSTOR, 0);
  assert.equal(moduleFeatures(lit) & MODULE_IMPOSTOR, MODULE_IMPOSTOR);
  assert.equal(moduleFeatures(plain) & MODULE_IMPOSTOR, 0);
  assert.equal(forwardModuleName(moduleFeatures(lit)), `${forwardModuleName(moduleFeatures(plain))}.impostor`);
  // A plain material on the same textures and sampler draws with a group (and so a pipeline) of its own.
  const tables = buildMaterialTables([IMP, PLAIN], 2);
  const keys = [0, 1].map((i) => materialGroupKeys(resolveMaterial([IMP, PLAIN][i], i), i, tables, materialSamplerState(resolveMaterial([IMP, PLAIN][i], i)))[1]);
  assert.notEqual(keys[0], keys[1]);
  // The grid and kind in pbr.z and pbr.w; it casts no shadow; only an impostor replaces an impostor.
  assert.equal(tables.data[M_PBR + 2], 8);
  assert.equal(tables.data[M_PBR + 3], 1);
  assert.equal(tables.data[MATERIAL_FLOATS + M_PBR + 2], 1, 'a plain material keeps its normal scale');
  assert.deepEqual([...tables.noCastOf], [1, 0]);
  assert.equal(overrideFits(tables, 0, 1), false);
  assert.equal(overrideFits(tables, 1, 0), false);
  assert.equal(overrideFits(tables, 0, 0), true);
});

test('the impostor text is its module with three entry points, vs_static and VsOut edited; other modules have none of it', async () => {
  // The text loads on demand (forward-pipelines.ts ensureForwardVariants loads it for a scene that draws impostors).
  await loadImpostorText();
  for (const base of [MODULE_EXTENDED, 0, MODULE_FOG, MODULE_FOG | MODULE_EXTENDED, MODULE_DISPLAY_COLOR]) {
    const text = forwardModuleWgsl(base | MODULE_IMPOSTOR), plain = forwardModuleWgsl(base);
    assert.equal(text, impostorForwardWgsl(plain));
    assert.equal(text.split('let ip = impostorSample(raw);').length - 1, 3);
    assert.ok(text.includes('return impostorVertex(fetchInstance(ii), v);') && !text.includes(IMPOSTOR_VERTEX_ANCHOR));
    assert.ok(!plain.includes('impostor'), 'a module without the bit has none of the impostor text');
  }
  assert.ok(!forwardModuleWgsl(0).includes('impostor'));
});

test('an impostor draws only on an impostor quad, at createScene and in what an edit adds', () => {
  const quad = impostorQuad('q', [1, 2, 3], 2);
  assert.equal(impostorQuadProblem(quad), null);
  assert.deepEqual(Array.from(quad.aabbMin), [-1, 0, 1]);
  assert.deepEqual(Array.from(quad.aabbMax), [3, 4, 5]);
  const flat = buildMesh({ name: 'flat', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], material: 1 });
  assert.match(impostorQuadProblem(flat)!, /not a cube/);
  const tri = buildMesh({ name: 'tri', positions: [0, 0, 0, 1, 0, 1, 0, 1, 0], indices: [0, 1, 2] });
  assert.match(impostorQuadProblem(tri)!, /3 vertices/);
  const mats = [resolveMaterial(IMP, 0), resolveMaterial(PLAIN, 1)];
  checkImpostorContent([quad, flat], [], mats);
  assert.throws(() => checkImpostorContent([quad, { ...flat, submeshes: [{ ...flat.submeshes[0], material: 0 }] }], [], mats), /mesh 1 \(flat\) has a box that is not a cube/);
  assert.throws(() => checkImpostorContent([quad], [{ mesh: 0, materials: [1] }], mats), /cannot replace material 0/);
  // An edit: what it adds is held to the same rules, against the scene's meshes and materials with its own added.
  const none = { first: 0, descs: [] };
  const plan = (p: Partial<EditPlan>): EditPlan => ({ addMeshes: none, replaceMeshes: [], addMaterials: none, addStatics: none, ...p }) as unknown as EditPlan;
  checkImpostorEdit(plan({ addStatics: { first: 3, descs: [{ mesh: 0 }, { mesh: 1 }] } }), [quad, flat], mats);
  assert.throws(() => checkImpostorEdit(plan({ addMeshes: { first: 2, descs: [{ ...flat, submeshes: [{ ...flat.submeshes[0], material: 0 }] }] } }), [quad, flat], mats),
    /mesh 2 \(flat\) has a box that is not a cube/);
  assert.throws(() => checkImpostorEdit(plan({ replaceMeshes: [{ index: 0, desc: tri }] }), [quad, flat], mats), /mesh 0 \(tri\) has 3 vertices/);
  assert.throws(() => checkImpostorEdit(plan({ addStatics: { first: 5, descs: [{ mesh: 1, materials: [0] }] } }), [quad, flat], mats), /static 5: material 0 \(imp\) cannot replace material 1/);
  // A material the edit adds counts: a quad mesh of the scene drawn with it, the plain one refused.
  const addImp = { first: 2, descs: [IMP as MaterialDesc] };
  assert.throws(() => checkImpostorEdit(plan({ addMaterials: addImp, addMeshes: { first: 2, descs: [{ ...flat, submeshes: [{ ...flat.submeshes[0], material: 2 }] }] } }), [quad, flat], mats),
    /material 2 \(.*\) is an impostor, but mesh 2 \(flat\)/);
  assert.throws(() => impostorQuad('bad', [0, 0, 0], 0), /radius 0/);
});

const ATLAS = { width: 4, height: 4, data: new Uint8Array(64).fill(255) };
function content(statics: SceneContent['statics'] = []): SceneContent {
  return {
    textures: [{ name: 'c', usage: 'color', image: ATLAS, mipmaps: false }, { name: 'n', usage: 'orm', image: ATLAS, mipmaps: false }],
    meshes: [impostorQuad('imp', [0, 0, 0], 1, 0)], materials: [IMP], statics, lights: [],
  } as unknown as SceneContent;
}

test('on the engine: impostor statics load and draw with no late compile on both backends, editable scenes too', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    const statics = Array.from({ length: 6 }, (_, k) => ({ mesh: 0, position: [k * 3, 0, 0] as [number, number, number] }));
    const scene = await engine.createScene(content(statics), { mergeStatics: true });
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    // An editable scene draws them, and an edit adds another beside them.
    const editable = await engine.createScene(content(statics), { editable: true });
    const edit = editable.edit();
    edit.addStatics([{ mesh: 0, position: [20, 0, 0] }]);
    let committed = false;
    const done = edit.commit().then(() => { committed = true; });
    // Frames until it publishes, the loop let go between them so the edit's load work runs.
    for (let f = 0; f < 40 && !committed; f++) { await new Promise((r) => setImmediate(r)); engine.frame(editable, camera, 32 + f * 16); }
    await done;
    assert.equal(engine.stats.lateCompiles, 0);
    editable.destroy();
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const glEngine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    // WebGL 2 draws them with the impostor text (shaders/gl/impostor-draw.glsl.ts): six statics, one instanced draw.
    const statics = Array.from({ length: 6 }, (_, k) => ({ mesh: 0, position: [k * 3, 0, 0] as [number, number, number] }));
    const scene = await glEngine.createScene(content(statics), { mergeStatics: true });
    const camera = glEngine.createCamera();
    camera.position.set([7.5, 0, 40]);
    const before = gl.calls.length;
    glEngine.frame(scene, camera, 16);
    assert.equal(glEngine.stats.lateCompiles, 0);
    assert.deepEqual(gl.misuse, []);
    const draws = gl.calls.slice(before).filter(c => c[0] === 'drawElementsInstanced');
    assert.deepEqual(draws.map(c => c[5]), [6], 'the six impostors in one instanced draw');
    const sources = gl.named('shaderSource').map(c => c[2] as string);
    assert.ok(sources.some(t => t.includes('Surface s = impostorSurface();')), 'the fragment shades the impostor\'s surface');
    assert.ok(sources.some(t => t.includes('v_impCentre = vec4(centre, scale);')), 'the vertex turns the quad to the camera');
    const editable = await glEngine.createScene(content(statics), { editable: true });
    const edit = editable.edit();
    edit.addStatics([{ mesh: 0, position: [20, 0, 0] }]);
    let committed = false;
    const done = edit.commit().then(() => { committed = true; });
    // Frames until it publishes, the loop let go between them so the edit's load work runs.
    for (let f = 0; f < 40 && !committed; f++) { await new Promise((r) => setImmediate(r)); glEngine.frame(editable, camera, 32 + f * 16); }
    await done;
    assert.equal(glEngine.stats.lateCompiles, 0);
    assert.deepEqual(gl.misuse, []);
    editable.destroy();
  } finally {
    glEngine.destroy();
  }
});

// Every material is listed on every kind of geometry of the scene, and the impostor's text does not compose on these.
test('an impostor is not listed on a second UV set or morph targets, and a scene that has those beside it loads', async () => {
  const tri = { positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2], material: 0 };
  const uvs = buildMesh({ name: 'uv2', ...tri }), still = buildMesh({ name: 'morph', ...tri });
  const morph = { ...still, morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(3 * 8), scales: [1, 0, 0], weights: [0] }, boundsMin: still.aabbMin, boundsMax: still.aabbMax };
  const two = { ...uvs, secondaryUv: new Uint8Array(new Float32Array(6).buffer) };
  const card = impostorQuad('far', [0, 0, 0], 1, 1);
  const scene = (meshes: unknown[]): SceneContent => ({
    meshes, materials: [PLAIN, IMP], lights: [], statics: [{ mesh: 0 }],
    textures: [{ name: 'c', usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64) } }, { name: 'n', usage: 'orm', image: { width: 4, height: 4, data: new Uint8Array(64) } }],
  }) as unknown as SceneContent;
  const table = createFeatureTable();
  const listed = [...forwardVariantsFor(scene([two, morph, card]), { features: table })].map((v) => variantWord(table, v));
  const impostors = listed.filter((w) => (w & FEATURE_IMPOSTOR) !== 0);
  assert.ok(impostors.length > 0);
  assert.deepEqual(impostors.filter((w) => (w & (FEATURE_MORPH | FEATURE_SECONDARY_UV)) !== 0), []);

  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    for (const other of [two, morph]) {
      const loaded = await engine.createScene(scene([other, card]));
      engine.frame(loaded, camera, 16);
      loaded.destroy();
      // The first impostor, brought by an edit.
      const editable = await engine.createScene({ ...scene([other]), materials: [PLAIN] }, { editable: true });
      const edit = editable.edit(), material = edit.addMaterials([IMP]), mesh = edit.addMeshes([impostorQuad('far', [0, 0, 0], 1, material)]);
      edit.addStatics([{ mesh, position: [0, 1, 0] }]);
      let committed = false;
      const done = edit.commit().then(() => { committed = true; });
      for (let f = 0; f < 40 && !committed; f++) { await new Promise((r) => setImmediate(r)); engine.frame(editable, camera, 32 + f * 16); }
      await done;
      editable.destroy();
    }
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    engine.destroy();
  } finally {
    fake.restore();
  }
});
