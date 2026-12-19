// Attachments and instance anchors through the engine, on both backends, in a scene without per-axis scale and in one
// with it (SceneOptions.stretch, and a static placed with a per-axis scale): the floats a run of frames writes (the
// instance transforms, the stretch ratios, the attachment table's worlds and the projected anchors) are compared bit for
// bit with those 94eafeb3 wrote, before the per-axis half moved to scene/attachments-stretch.ts.
// Also: a per-axis scale that comes after the scene was created, on an instance with an attachment and an anchor, is
// refused with its message, and the scene goes on as it was. And the moved loops allocate nothing a frame
// (stretch-alloc-probe.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { attach, setOffset, parentOf, resolveAttachments } from '../../src/scene/attachments.ts';
import { markDirty, liveSlot, setDynamicScale, writeUniformScale } from '../../src/render/dynamic-draws.ts';
import { addInstanceAnchor, addWorldAnchor, createAnchors, projectAnchors } from '../../src/ui/anchors.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
/** The statics' mesh: a static's mesh is merged into the static geometry, so the instances spawn the quad. */
const ground = buildMesh({ name: 'ground', positions: [-4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4], indices: [0, 2, 1, 0, 3, 2] });

/** SHA-256 of the bytes of each array, in order: equal only when every float is equal bit for bit. */
function digest(...arrays: ArrayBufferView[]): string {
  const h = createHash('sha256');
  for (const a of arrays) h.update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
  return h.digest('hex').slice(0, 32);
}

/** Unit quaternions, written out: turns about y by 0, 0.2, … 1.0 radians, and one about a tilted axis. */
const TURNS = [
  [0, 0, 0, 1], [0, 0.09983341664682815, 0, 0.9950041652780258], [0, 0.19866933079506122, 0, 0.9800665778412416],
  [0, 0.29552020666133955, 0, 0.955336489125606], [0, 0.3894183423086505, 0, 0.9210609940028851], [0.1, 0.2, 0.3, 0.9273618495495703],
] as const;

/** A run: parents moved, turned and (with per-axis scale) stretched and mirrored, chains, a keepWorld, an offset with axis factors, anchors. */
function run(engine: Engine, scene: Scene, stretched: boolean, timing: 'before' | 'after' | 'resolved'): string {
  // No sine, cosine or tangent in the run: ECMAScript leaves their last bit to the engine, so another Node or
  // processor could differ there with nothing broken. An orthographic camera on the z axis (its view matrix's
  // lengths are whole: 9 and 1), and turns written as constants.
  const camera = engine.createCamera({ projection: 'orthographic', height: 10, near: 0.1, far: 100 });
  lookAt(camera, 0, 0, 9, 0, 0, 0);
  // The reference used packed transforms, an explicit attachment offset and keepWorld. Exercise those same
  // operations directly, including the keepWorld path that is no longer part of the public object API.
  const dyn = scene.internal.dynamic, att = scene.attachments, table = createAnchors();
  const a = scene.add(0)._handle, b = scene.add(0)._handle, c = scene.add(0)._handle, d = scene.add(0)._handle;
  function pose(h: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number, scale: number): void {
    const slot = liveSlot(dyn, h);
    dyn.transforms.set([x, y, z, scale, qx, qy, qz, qw], slot * 8);
    if (dyn.st) writeUniformScale(dyn, slot, scale);
    markDirty(dyn, slot);
  }
  pose(a, 0.5, 0.25, -1, 0, 0.3826834323650898, 0, 0.9238795325112867, 1.5);
  attach(att, dyn, b, a, { offset: [1, 0.5, 0, 0.75, 0, 0, 0.7071067811865476, 0.7071067811865476] });
  attach(att, dyn, c, b, { offset: { position: [0.25, 1, -0.5], quaternion: [0.1, 0.2, 0.3, 0.9273618495495703], scale: 1.25 } });
  pose(d, -2, 1, 0.5, 0, 0, 0, 1, 0.8);
  const anchors = [addInstanceAnchor(table, a, 0.5, 1, 0), addInstanceAnchor(table, c, -0.25, 0.5, 0.75), addWorldAnchor(table, 1, 2, 3)];
  for (let f = 0; f < 6; f++) {
    // The historical result used c's frame-1 pose. Request it explicitly before moving a.
    if (f === 2 && timing === 'before') attach(att, dyn, d, c, { keepWorld: true });
    const q = TURNS[f];
    pose(a, 0.5 + f * 0.125, 0.25, -1 + f * 0.0625, q[0], q[1], q[2], q[3], 1.5);
    if (stretched) setDynamicScale(dyn, liveSlot(dyn, a), 1 + f * 0.25, f % 2 === 0 ? 0.5 : -0.75, 1.5);
    if (f === 2 && timing !== 'before') {
      if (timing === 'resolved') resolveAttachments(att, dyn);
      attach(att, dyn, d, c, { keepWorld: true });
    }
    if (f === 3) setOffset(att, dyn, b, stretched ? [1, 0.5, 0, 0.75, 0, 0, 0.7071067811865476, 0.7071067811865476, 1, 2, 0.5] : [0.5, 0.5, 0.5, 1, 0, 0, 0, 1]);
    engine.frame(scene, camera, 16 * (f + 1));
    if (f === 2 && timing !== 'before') {
      const start = liveSlot(dyn, d) * 8;
      for (const [i, expected] of [-2, 1, 0.5].entries()) {
        assert.ok(Math.abs(dyn.transforms[start + i] - expected) < 1e-6, 'keepWorld must preserve the current position');
      }
    }
    projectAnchors(table, camera, dyn, 64, 48);
  }
  assert.ok(anchors.every((h) => h > 0));
  const ratios = dyn.st !== null ? dyn.st.ratios : new Float32Array(0);
  return digest(dyn.transforms.subarray(0, dyn.count * 8), ratios.subarray(0, dyn.count * 4), att.world.subarray(0, att.rowsUsed * 8),
    att.worldRatios.subarray(0, att.rowsUsed * 4), table.out.subarray(0, table.count * 4));
}

const SCENES: Record<string, { statics: SceneContent['statics']; options: SceneOptions; stretched: boolean }> = {
  plain: { statics: [{ mesh: 1 }], options: {}, stretched: false },
  'SceneOptions.stretch': { statics: [{ mesh: 1 }], options: { stretch: true }, stretched: true },
  'a static with a per-axis scale': { statics: [{ mesh: 1, scale: [1, 2, 0.5] }], options: {}, stretched: false },
};

/**
 * What 94eafeb3 wrote, by backend and scene (this file run there). On WebGPU a scene whose only per-axis scale is a
 * static's gets no stretch store for its dynamic set (renderer.ts gives one only for meshes SceneOptions.stretch lists),
 * so it writes what the plain scene writes; on WebGL 2 its statics spawn as stretch-capable instances, with the store.
 */
const BASE: Record<string, string> = {
  'webgpu plain': 'bf30b08c7c9be77fc2358376cf23df30',
  'webgpu SceneOptions.stretch': '51c6801be8137702712c177ae308e468',
  'webgpu a static with a per-axis scale': 'bf30b08c7c9be77fc2358376cf23df30',
  'webgl2 plain': '2e3c55477ba87f2c1d92b3e9819afda0',
  'webgl2 SceneOptions.stretch': 'cb3133f16dc193da12c4b1e24c9048c6',
  'webgl2 a static with a per-axis scale': '83a6b9e27ee4b7e6e3c3153d94b5d228',
};

async function onBackend(backend: 'webgpu' | 'webgl2', use: (engine: Engine) => Promise<void>): Promise<void> {
  if (backend === 'webgpu') {
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { fixedDt: 1 / 60 });
    try { await use(engine); } finally { engine.destroy(); fake.restore(); }
  } else {
    const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
    try { await use(engine); } finally { engine.destroy(); }
  }
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: attachments and anchors write the floats the base wrote, with and without per-axis scale`, async () => {
    const got: Record<string, string> = {};
    await onBackend(backend, async (engine) => {
      for (const [name, { statics, options, stretched }] of Object.entries(SCENES)) {
        const scene = await engine.createScene({ meshes: [quad, ground], materials: [{ name: 'paint' }], statics }, options);
        got[`${backend} ${name}`] = run(engine, scene, stretched, 'before');
        scene.destroy();
        const fresh = async (timing: 'after' | 'resolved') => {
          const current = await engine.createScene({ meshes: [quad, ground], materials: [{ name: 'paint' }], statics }, options);
          try { return run(engine, current, stretched, timing); }
          finally { current.destroy(); }
        };
        assert.equal(await fresh('after'), await fresh('resolved'), `${name}: reparenting after an edit matches a full chain update`);
      }
    });
    for (const [key, value] of Object.entries(got)) assert.equal(value, BASE[key], `${key}: ${JSON.stringify(got)}`);
  });

  test(`${backend}: a per-axis scale after the scene was created, on an instance with an attachment and an anchor, is refused`, async () => {
    await onBackend(backend, async (engine) => {
      const scene = await engine.createScene({ meshes: [quad, ground], materials: [{ name: 'paint' }], statics: [{ mesh: 1 }] });
      assert.equal(scene.internal.dynamic.st, null, 'a scene without per-axis scale has no stretch store');
      const dyn = scene.internal.dynamic, att = scene.attachments, table = createAnchors();
      const p = scene.add(0), c = scene.add(0), parent = p._handle, child = c._handle;
      const camera = engine.createCamera();
      attach(att, dyn, child, parent, { offset: [1, 0, 0, 1, 0, 0, 0, 1] });
      assert.ok(addInstanceAnchor(table, parent, 0, 1, 0) > 0);
      engine.frame(scene, camera, 16);
      projectAnchors(table, camera, dyn, 64, 48);
      const before = digest(scene.internal.dynamic.transforms, table.out);
      const refused = /setScale: \(1, 2, 1\) on an instance of mesh 0 \(quad\): unequal or negative components need stretch: true on the mesh/;
      assert.throws(() => p.scale.set(1, 2, 1), refused);
      assert.throws(() => c.scale.set(-1, -1, -1), /setScale: \(-1, -1, -1\) on an instance of mesh 0 \(quad\): unequal or negative components/);
      assert.throws(() => { p.scale = [2, 1, 1]; }, /setScale: \(2, 1, 1\)/);
      assert.throws(() => attach(att, dyn, child, parent, { offset: [1, 0, 0, 1, 0, 0, 0, 1, 1, 2, 1] }), /attach: offset factors per axis \(1, 2, 1\) need the child's mesh 0 marked stretch: true/);
      engine.frame(scene, camera, 32);
      projectAnchors(table, camera, dyn, 64, 48);
      assert.equal(digest(scene.internal.dynamic.transforms, table.out), before, 'the refused calls changed nothing');
      assert.equal(parentOf(att, dyn, child), parent);
      scene.destroy();
    });
  });
}

test('per-axis scale writes, attachment updates and anchor projection allocate nothing per frame', async () => {
  const outputs = await checkAllocationProbe(new URL('./stretch-alloc-probe.ts', import.meta.url));
  for (const output of outputs) {
    assert.match(output, /"name":"resolveAttachments and projectAnchors with per-axis scale","sampledBytes":0,/);
    assert.match(output, /"name":"setDynamicScale with tagged fractions","sampledBytes":0,/);
    assert.match(output, /"name":"instance.scale.set with tagged fractions","sampledBytes":0,/);
  }
});
