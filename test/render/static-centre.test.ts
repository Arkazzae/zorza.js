// WebGL 2 places a static whose mesh lies far from its origin at the mesh's centre (src/render/gl/static-centre.ts):
// a baked level leaves the views it is not in, and every record still decodes to the place the static had.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { INSTANCE_FLOATS, I_POS_OFFSET, I_POS_SCALE, STRETCH_FLOATS, TRANSFORM_FLOATS } from '../../src/render/instance-layout.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createOutline } from '../../src/scene/editing.ts';
import type { MeshDesc, StaticInstanceDesc as StaticDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

/** A 2 × 2 m wall about (x, 0, z), in its vertices: a piece of a baked level. */
const wall = (name: string, x: number, z = 0): MeshDesc => buildMesh({
  name, positions: [x - 1, -1, z, x + 1, -1, z, x + 1, 1, z, x - 1, 1, z], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});

async function build(content: SceneContent, options: SceneOptions = {}) {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: () => {} });
  const scene = await engine.createScene(content, { mergeStatics: false, ...options });
  return { fake, engine, scene, gl: scene.internal as unknown as GlRenderScene };
}

const draws = (fake: FakeGl): number => fake.calls.filter((c) => String(c[0]).startsWith('drawElements')).length;

/** The static slots in content order, at build. */
const statics = (gl: GlRenderScene): number[] => [...gl.dynamic.staticSlot.keys()].filter((s) => gl.dynamic.staticSlot[s] === 1);

/**
 * Where slot `slot` draws the corner `at` (0 or 1 an axis) of its mesh's box: offset + at × scale of its record, by the
 * slot's ratios and uniform scale, turned and moved. As the vertex stage reads a record and a transform.
 */
function drawn(gl: GlRenderScene, slot: number, at: readonly number[]): number[] {
  const set = gl.dynamic, t = set.transforms, o = slot * TRANSFORM_FLOATS, r = set.records, it = set.firstItem[slot] * INSTANCE_FLOATS;
  const local = [0, 1, 2].map((k) => (r[it + I_POS_OFFSET + k] + at[k] * r[it + I_POS_SCALE + k]) * t[o + 3] * (set.st === null ? 1 : set.st.ratios[slot * STRETCH_FLOATS + k]));
  return place([t[o], t[o + 1], t[o + 2]], [t[o + 4], t[o + 5], t[o + 6], t[o + 7]], local);
}

/** p + q v q⁻¹. */
function place(p: readonly number[], q: readonly number[], v: readonly number[]): number[] {
  const [x, y, z, w] = q;
  const a = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])];
  return [
    p[0] + v[0] + w * a[0] + y * a[2] - z * a[1], p[1] + v[1] + w * a[1] + z * a[0] - x * a[2], p[2] + v[2] + w * a[2] + x * a[1] - y * a[0],
  ];
}

/** Every corner of the box lands where the static's own transform puts the mesh's corner, to float32 rounding. */
function assertDrawnWhere(gl: GlRenderScene, slot: number, mesh: MeshDesc, desc: Omit<StaticDesc, 'mesh'>, name: string): void {
  const s = desc.scale ?? 1, scale = typeof s === 'number' ? [s, s, s] : s;
  for (let corner = 0; corner < 8; corner++) {
    const at = [corner & 1, (corner >> 1) & 1, corner >> 2];
    const v = at.map((b, k) => (b ? mesh.aabbMax[k] : mesh.aabbMin[k]) * scale[k]);
    const want = place(Array.from(desc.position ?? [0, 0, 0]), Array.from(desc.rotation ?? [0, 0, 0, 1]), v), got = drawn(gl, slot, at);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(got[k] - want[k]) < 1e-3, `${name}, corner ${at}, axis ${k}: ${got[k]} for ${want[k]}`);
  }
}

test('webgl2: a baked level of far meshes draws only what is in the view, and in each shadow view only its casters', async () => {
  // 100 walls 40 m apart along x, placed once each with no position.
  const meshes = Array.from({ length: 100 }, (_, k) => wall(`w${k}`, k * 40));
  const content: SceneContent = {
    meshes, materials: [{ name: 'a' }], statics: meshes.map((_, mesh) => ({ mesh })),
    // A spot light over wall 50, outside the camera's view: its one shadow view holds that wall.
    lights: [{ kind: 'spot', position: [2000, 0, 6], direction: [0, 0, -1], innerAngle: 0.3, outerAngle: 0.5, range: 12, intensity: 5, castShadows: true }],
  };
  const { fake, engine, scene, gl } = await build(content);
  const camera = engine.createCamera();
  lookAt(camera, 400, 0, 6, 400, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.equal(engine.stats.dynamicVisible, 1, 'wall 10 alone is in the view');
  assert.equal(engine.stats.shadowViews, 1);
  // Wall 10 in the view, wall 50 into the shadow map, and the full-screen passes.
  assert.ok(draws(fake) < 16, `${draws(fake)} draws`);
  for (const [k, slot] of statics(gl).entries()) {
    assert.ok(gl.dynamic.cullRadius[slot] < 1.5, `ball of wall ${k}: ${gl.dynamic.cullRadius[slot]}`);
    assertDrawnWhere(gl, slot, meshes[k], {}, `wall ${k}`);
  }
  engine.destroy();
});

test('webgl2: a moved, turned, stretched or mirrored static draws where it did; its place is its mesh\'s centre', async () => {
  const half = Math.SQRT1_2;
  const placed: Omit<StaticDesc, 'mesh'>[] = [
    { position: [10, 2, -3] },
    { position: [1, 0, 0], rotation: [0, half, 0, half], scale: 2 },
    { scale: [1, 3, 0.5], rotation: [0, 0, half, half] },
    { position: [0, 5, 0], scale: [-1, 1, 1] },
    { scale: -2 },
  ];
  const meshes = placed.map((_, k) => wall(`m${k}`, 100 + k, -50));
  const { engine, scene, gl } = await build({ meshes, materials: [{ name: 'a' }], statics: placed.map((p, mesh) => ({ mesh, ...p })) });
  engine.frame(scene, engine.createCamera(), 16);
  for (const [k, slot] of statics(gl).entries()) {
    assertDrawnWhere(gl, slot, meshes[k], placed[k], `static ${k}`);
    assert.ok(gl.dynamic.cullRadius[slot] < 1.5, `static ${k}'s ball is its own`);
  }
  // The first: 100 m along x and 50 along −z from where the content placed it.
  const t = gl.dynamic.transforms, o = statics(gl)[0] * TRANSFORM_FLOATS;
  assert.deepEqual([t[o], t[o + 1], t[o + 2]], [110, 2, -53]);
  engine.destroy();
});

test('webgl2: a static keeps its origin when its mesh holds it, or a material reads the mesh\'s own space', async () => {
  const meshes = [buildMesh({ name: 'standing', positions: [-1, 0, 0, 1, 0, 0, 1, 2, 0], indices: [0, 1, 2], uvs: [0, 0, 1, 0, 1, 1] }),
    wall('swayed', 100), wall('blended', 100), wall('painted', 100)];
  const { engine, scene, gl } = await build({
    meshes,
    materials: [{ name: 'a' }, { name: 'sway', hook: 'sway' }, { name: 'glazed', alphaMode: 'blend', alpha: 0.5 }, { name: 'tinted', hook: 'tint' }],
    statics: [{ mesh: 0 }, { mesh: 1, materials: [1] }, { mesh: 2, materials: [2] }, { mesh: 3, materials: [3] }],
  }, { hooks: [
    { name: 'sway', maxDisplacement: 0.5, wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }' },
    { name: 'tint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = o.base * 0.5; return o; }' },
  ] });
  engine.frame(scene, engine.createCamera(), 16);
  const xs = statics(gl).map((slot) => gl.dynamic.transforms[slot * TRANSFORM_FLOATS]);
  // A surface hook is given world space only and a blended material reads none, so their walls move.
  assert.deepEqual(xs, [0, 0, 100, 100]);
  engine.destroy();
});

async function publish(engine: Engine, scene: Scene, stage: (e: ReturnType<Scene['edit']>) => void, clock: { t: number }): Promise<void> {
  const edit = scene.edit();
  stage(edit);
  let done = false;
  const committed = edit.commit().then(() => { done = true; });
  const camera = engine.createCamera();
  for (let k = 0; k < 40 && !done; k++) {
    await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, clock.t += 16);
  }
  await committed;
}

test('webgl2 edits: statics added far from their mesh\'s origin, a mesh replaced, and a slot taken again', async () => {
  // The scene's one static stands on its mesh's origin; what the edits bring is far.
  const meshes = [wall('floor', 0)];
  const { engine, scene, gl } = await build({ meshes, materials: [{ name: 'a' }], statics: [{ mesh: 0 }] }, { editable: true });
  const clock = { t: 0 }, far = wall('far', 60, -20);
  let added = -1;
  await publish(engine, scene, (e) => { added = e.addMeshes([far]); e.addStatics([{ mesh: added, position: [0, 1, 0], scale: 2, group: 1 }]); }, clock);
  const slot = statics(gl)[1];
  assertDrawnWhere(gl, slot, far, { position: [0, 1, 0], scale: 2 }, 'added');
  assert.deepEqual(Array.from(gl.dynamic.transforms.slice(slot * TRANSFORM_FLOATS, slot * TRANSFORM_FLOATS + 3)), [120, 1, -40]);
  const other = wall('far', -30, 8);
  await publish(engine, scene, (e) => e.replaceMesh(added, other), clock);
  assertDrawnWhere(gl, slot, other, { position: [0, 1, 0], scale: 2 }, 'replaced');
  assert.deepEqual(Array.from(gl.dynamic.transforms.slice(slot * TRANSFORM_FLOATS, slot * TRANSFORM_FLOATS + 3)), [-60, 1, 16]);
  // A mesh replaced at the scene's own static, which stood still until now.
  const moved = wall('floor', 40);
  await publish(engine, scene, (e) => e.replaceMesh(0, moved), clock);
  assertDrawnWhere(gl, statics(gl)[0], moved, {}, 'the floor, moved away');
  engine.destroy();
});

test('webgl2 edits: the slot of a removed static gives a game instance the mesh\'s own offsets', async () => {
  const { engine, scene, gl } = await build({ meshes: [wall('floor', 0)], materials: [{ name: 'a' }], statics: [{ mesh: 0 }] }, { editable: true });
  const clock = { t: 0 };
  let pier = -1;
  await publish(engine, scene, (e) => { pier = e.addMeshes([wall('pier', 80)]); e.addStatics([{ mesh: pier, group: 1 }]); }, clock);
  const slot = statics(gl)[1];
  assert.equal(gl.dynamic.transforms[slot * TRANSFORM_FLOATS], 80);
  await publish(engine, scene, (e) => e.removeStatics(1), clock);
  engine.frame(scene, engine.createCamera(), clock.t += 16);
  const object = scene.add(pier);
  assert.equal(object.slot, slot, 'the freed slot again');
  assert.equal(gl.dynamic.records[gl.dynamic.firstItem[slot] * INSTANCE_FLOATS + I_POS_OFFSET], 79);
  assert.equal(gl.dynamic.transforms[slot * TRANSFORM_FLOATS], 0);
  engine.destroy();
});

test('webgl2: an outlined static far from its mesh\'s origin is outlined where it is drawn, turned and stretched', async () => {
  const half = Math.SQRT1_2;
  const placed: Omit<StaticDesc, 'mesh'> = { position: [1, 2, 3], rotation: [0, half, 0, half], scale: [2, 1, 3] };
  const mesh = { ...wall('far', 100, -50), pick: true };
  const { engine, scene, gl } = await build({ meshes: [wall('floor', 0), mesh], materials: [{ name: 'a' }], statics: [{ mesh: 0 }, { mesh: 1, ...placed }] });
  (await createOutline(scene)).createSet().add(1);
  engine.frame(scene, engine.createCamera(), 16);
  const pass = (scene.internal as unknown as { outline: { statics: { set: GlRenderScene['dynamic'] }; staticSlots: Map<number, number> } }).outline;
  const outlined = { dynamic: pass.statics.set } as GlRenderScene, slot = pass.staticSlots.get(1)!;
  assertDrawnWhere(outlined, slot, mesh, placed, 'outlined');
  assert.deepEqual(
    Array.from(outlined.dynamic.transforms.slice(slot * TRANSFORM_FLOATS, (slot + 1) * TRANSFORM_FLOATS)),
    Array.from(gl.dynamic.transforms.slice(statics(gl)[1] * TRANSFORM_FLOATS, (statics(gl)[1] + 1) * TRANSFORM_FLOATS)),
  );
  engine.destroy();
});

test('webgl2 edits: far statics added past the capacity at build are placed too, and the earlier ones keep their centres', async () => {
  // Room for the build's one static and one instance.
  const first = wall('pier', 80);
  const { engine, scene, gl } = await build({ meshes: [first], materials: [{ name: 'a' }], statics: [{ mesh: 0 }] }, { editable: true, dynamicCapacity: 1 });
  const clock = { t: 0 }, capacity = gl.dynamic.capacity;
  for (let k = 0; k < 8; k++) scene.add(0);
  assert.ok(gl.dynamic.capacity > capacity, 'the instances grew the set');
  const far = wall('far', -200, 30);
  await publish(engine, scene, (e) => { const mesh = e.addMeshes([far]); e.addStatics(Array.from({ length: 4 }, (_, k) => ({ mesh, position: [0, k, 0] }))); }, clock);
  const slots = statics(gl);
  assert.equal(slots.length, 5);
  assert.ok(slots[4] >= capacity, 'past what the set held at build');
  for (let k = 0; k < 4; k++) assertDrawnWhere(gl, slots[k + 1], far, { position: [0, k, 0] }, `added ${k}`);
  // The build's static still knows the centre it was moved by.
  const moved = wall('pier', -10, 4);
  await publish(engine, scene, (e) => e.replaceMesh(0, moved), clock);
  assertDrawnWhere(gl, slots[0], moved, {}, 'the build\'s, replaced');
  engine.destroy();
});

/** The slots of the blended draws, in draw order. */
const blendedOrder = (gl: GlRenderScene): number[] => {
  const set = gl.dynamic;
  return Array.from(set.drawOrder.subarray(set.opaqueEnd, set.visibleItems), (it) => set.itemInstance[it]);
};

test('webgl2: blended statics in world coordinates sort far to near by their middles, from either side', async () => {
  // Three panes one behind another along z, authored in world coordinates and listed middle, near, far.
  const meshes = [wall('middle', 40, 0), wall('near', 40, 5), wall('far', 40, -5)];
  const { engine, scene, gl } = await build({ meshes, materials: [{ name: 'pane', alphaMode: 'blend', alpha: 0.5 }], statics: meshes.map((_, mesh) => ({ mesh })) });
  const [middle, near, far] = statics(gl), camera = engine.createCamera();
  lookAt(camera, 40, 0, 20, 40, 0, 0);
  engine.frame(scene, camera, 16);
  assert.deepEqual(blendedOrder(gl), [far, middle, near]);
  lookAt(camera, 40, 0, -20, 40, 0, 0);
  engine.frame(scene, camera, 32);
  assert.deepEqual(blendedOrder(gl), [near, middle, far]);
  for (const [k, slot] of statics(gl).entries()) assertDrawnWhere(gl, slot, meshes[k], {}, `pane ${k}`);
  engine.destroy();
});

test('webgl2: a blended static about its own origin is left as it was, to the bit', async () => {
  const mesh = wall('window', 0);
  const placed = { position: [3.25, 1, -2.5] as const, rotation: [0, 0.6, 0, 0.8] as const };
  const { engine, gl } = await build({ meshes: [mesh, wall('far', 90)], materials: [{ name: 'pane', alphaMode: 'blend', alpha: 0.5 }], statics: [{ mesh: 0, ...placed }, { mesh: 1 }] });
  const [slot] = statics(gl), at = slot * TRANSFORM_FLOATS;
  assert.deepEqual(Array.from(gl.dynamic.transforms.subarray(at, at + 8)), Array.from(new Float32Array([...placed.position, 1, ...placed.rotation])));
  engine.destroy();
});

test('webgl2 edits: a far blended static added, replaced and removed', async () => {
  const { engine, scene, gl } = await build({ meshes: [wall('floor', 0)], materials: [{ name: 'a' }, { name: 'pane', alphaMode: 'blend', alpha: 0.5 }], statics: [{ mesh: 0 }] }, { editable: true });
  const clock = { t: 0 }, far = wall('pane', 60, -20);
  let added = -1;
  await publish(engine, scene, (e) => { added = e.addMeshes([far]); e.addStatics([{ mesh: added, materials: [1], group: 3 }]); }, clock);
  let slot = statics(gl)[1];
  assertDrawnWhere(gl, slot, far, {}, 'added');
  assert.equal(gl.dynamic.transforms[slot * TRANSFORM_FLOATS], 60);
  const moved = wall('pane', -30, 8);
  await publish(engine, scene, (e) => e.replaceMesh(added, moved), clock);
  slot = statics(gl)[1];
  assertDrawnWhere(gl, slot, moved, {}, 'replaced');
  assert.equal(gl.dynamic.transforms[slot * TRANSFORM_FLOATS], -30);
  await publish(engine, scene, (e) => e.removeStatics(3), clock);
  assert.equal(statics(gl).length, 1);
  engine.destroy();
});
