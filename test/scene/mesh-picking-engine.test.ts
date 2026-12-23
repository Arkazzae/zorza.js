// Scene.pick through the engine on the fake WebGPU of test/render/fakes.ts: rays from CSS pixels (rayFromCss) under
// both projections and after a resize, aimed at points placed in the world through mat4 (not the picker's maths),
// hit the instance drawn there, with the uv0 of the point. Stretched and mirrored instances, a mirrored static,
// hidden, removed and recycled instances, meshes that do not take part, and the bytes picking holds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeWebGpu } from '../render/fakes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { resolveContent } from '../../src/scene/named.ts';
import { buildMesh, createEngine, geometry, lookAt, type Camera, type NamedContent } from '../../src/engine.ts';
import { EngineError } from '../../src/core/assert.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { rayFromCss } from '../../src/input/picking.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { createPrimitiveHit } from '../../src/scene/instance-transform.ts';
import { pickBox } from './pick-box.ts';

function content(pick = false): NamedContent {
  return {
    // Statics are merged, so the static's mesh is one of its own.
    meshes: [{ ...pickBox('tile'), pick, stretch: true }, pickBox('crate'), { ...pickBox('slab'), pick }],
    materials: [{ name: 'm', roughness: 0.5 }],
    statics: [{ mesh: 'slab', materials: ['m'], position: [0, -3, -6], rotation: [0, 0, 0, 1], scale: [3, -1, 2] }],
  };
}

/** The CSS pixel where the camera draws world point w, for a canvas of width × height CSS pixels. */
function cssOf(cam: Camera, w: number[], width: number, height: number): [number, number] {
  const m = cam.viewProj;
  const x = m[0] * w[0] + m[4] * w[1] + m[8] * w[2] + m[12], y = m[1] * w[0] + m[5] * w[1] + m[9] * w[2] + m[13];
  const c = m[3] * w[0] + m[7] * w[1] + m[11] * w[2] + m[15];
  return [((x / c + 1) / 2) * width, ((1 - y / c) / 2) * height];
}

/** World point of the box's top face at local (x, 1, z), placed by position, rotation and per-axis scale. */
function topPoint(x: number, z: number, position: number[], q: number[], axes: number[]): number[] {
  const m = mat4.fromTRS(mat4.create(), position, q, 1);
  const p = [x * axes[0], axes[1], z * axes[2]];
  return [0, 1, 2].map((i) => m[i] * p[0] + m[4 + i] * p[1] + m[8 + i] * p[2] + m[12 + i]);
}

test('Scene.pick: the instance and uv0 under a CSS pixel, under both projections and after a resize', async () => {
  const fake = installFakeWebGpu({ width: 640, height: 360 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene(content(true), { stretch: true });
    assert.ok(scene.pickBytes > 0);
    const q = [0, Math.sin(0.3), 0, Math.cos(0.3)];
    const placed = [
      { position: [-3, 0, 0], axes: [1, 1, 1] },
      { position: [0, 0.5, 1], axes: [1.5, 0.5, -1] }, // stretched and mirrored on z
      { position: [3.5, 0, 0], axes: [-1, 1, 1.25] },
    ].map((p) => {
      const h = scene.add('tile', { position: p.position, quaternion: q, scale: p.axes });
      return { ...p, object: h };
    });
    const crate = scene.add('crate', { position: [0, 4, 6] });
    const r = new Float32Array(6), hit = createMeshHit();
    let now = 0;
    const cameras = [
      engine.createCamera({ fovY: 0.9, near: 0.2 }),
      engine.createCamera({ projection: 'orthographic', height: 16, near: 0.5, far: 200 }),
    ];
    for (const [width, height] of [[640, 360], [300, 500]] as const) {
      engine.resize(width, height, 1);
      for (const cam of cameras) {
        lookAt(cam, 2, 14, 12, 0, 0, 0);
        engine.frame(scene, cam, (now += 16.7));
        for (const p of placed) {
          for (const [x, z] of [[0.3, -0.4], [-0.7, 0.6], [0.85, 0.85]]) {
            const w = topPoint(x, z, p.position, q, p.axes);
            const [cx, cy] = cssOf(cam, w, width, height);
            rayFromCss(r, cx, cy, width, height, cam.invViewProj);
            const what = `${cam.projection} ${width}×${height} ${p.axes} at ${x}, ${z}`;
            assert.ok(scene.pick(r, hit), `${what}: no hit`);
            assert.ok(hit.object === p.object, what);
            assert.ok(Math.abs(hit.uv[0] - (x + 1) / 2) < 1e-3 && Math.abs(hit.uv[1] - (z + 1) / 2) < 1e-3, `${what}: uv ${hit.uv}`);
            assert.ok(Math.hypot(hit.point[0] - w[0], hit.point[1] - w[1], hit.point[2] - w[2]) < 2e-3, `${what}: point ${hit.point} vs ${w}`);
          }
        }
        // The mirrored static: its top face (local y = 1) is its lower side, at y = −4.
        const w = topPoint(0.2, -0.5, [0, -3, -6], [0, 0, 0, 1], [3, -1, 2]);
        const [cx, cy] = cssOf(cam, w, width, height);
        rayFromCss(r, cx, cy, width, height, cam.invViewProj);
        // From above the ray meets the static's other side first (its local bottom, y = −2).
        assert.ok(scene.pick(r, hit));
        assert.equal(hit.staticIndex, 0);
        assert.equal(hit.submesh, 0, 'the local bottom is in submesh 0');
        assert.ok(Math.abs(hit.point[1] + 2) < 1e-3, `y ${hit.point[1]}`);
        // A crate, which does not take part, is never hit.
        const [kx, ky] = cssOf(cam, [0, 5, 6], width, height);
        rayFromCss(r, kx, ky, width, height, cam.invViewProj);
        assert.ok(!scene.pick(r, hit) || hit.object !== crate);
      }
    }
    // Hidden, then removed: missed at once, before any frame; the slot's next instance answers with its own object.
    const target = placed[1], w = topPoint(0.1, 0.1, target.position, q, target.axes);
    const cam = cameras[1];
    const [cx, cy] = cssOf(cam, w, 300, 500);
    rayFromCss(r, cx, cy, 300, 500, cam.invViewProj);
    assert.ok(scene.pick(r, hit) && hit.object === target.object);
    target.object.visible = false;
    assert.ok(!scene.pick(r, hit) || hit.object !== target.object, 'hidden');
    target.object.visible = true;
    const slot = target.object.slot;
    target.object.remove();
    assert.ok(!scene.pick(r, hit) || hit.object !== target.object, 'removed');
    engine.frame(scene, cam, (now += 16.7));
    const again = scene.add('tile', { position: target.position, quaternion: q, scale: target.axes });
    assert.equal(again.slot, slot, 'the removed instance\'s slot is reused');
    assert.equal(target.object.alive, false);
    assert.ok(scene.pick(r, hit));
    assert.ok(hit.object === again);
    assert.ok(again !== target.object);
    // A scene without the option keeps nothing and refuses to pick.
    const plain = await engine.createScene(content());
    assert.equal(plain.pickBytes, 0);
    assert.throws(() => plain.pick(r, hit), (e: unknown) => e instanceof EngineError && /no mesh of the scene says pick: true/.test(e.message));
    // Nor points and lines (SceneOptions.lines): pickLines refuses by name, and once destroyed resets the hit.
    const ph = createPrimitiveHit(), view = { x: 0, y: 0, width: 640, height: 360 };
    assert.throws(() => plain.pickLines(cameras[0], view, 320, 180, ph), (e: unknown) => e instanceof EngineError && /pickLines: the scene was created without SceneOptions\.lines/.test(e.message));
    ph.set = 2; ph.ordinal = 5; ph.depth = 1;
    plain.destroy();
    assert.equal(plain.pickLines(cameras[0], view, 320, 180, ph), false);
    assert.deepEqual([ph.set, ph.ordinal, ph.depth], [-1, -1, Infinity]);
    scene.destroy();
    assert.equal(scene.pick(r, hit), false);
    assert.equal(scene.pickBytes, 0);
    // engine.destroy while picking's code loads: createScene rejects before its build starts, and nothing stays.
    const loading = engine.createScene(content(true), { lines: true });
    engine.destroy();
    await assert.rejects(loading, (e: unknown) => e instanceof EngineError && /destroyed while the scene was loading/.test(e.message));
    assert.equal(fake.live.size, 0, [...fake.live].map((x) => `${x.kind} ${x.label}`).join(', '));
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('WebGL picking preserves a static index when its draw slot rounds toward the viewer', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2' });
  try {
    const scene = await engine.createScene({
      meshes: [{ ...pickBox(), pick: true }], materials: [{ name: 'base' }],
      statics: [{ mesh: 0, position: [0, -2.1, 0] }],
    });
    const hit = createMeshHit();
    assert.ok(scene.pick(new Float32Array([0, 5, 0.3, 0, -1, 0]), hit));
    assert.equal(hit.staticIndex, 0);
    assert.equal(hit.object, null);
  } finally { engine.destroy(); }
});

test('named geometry builds like buildMesh and coexists with packed meshes', () => {
  const box = Object.freeze({ ...geometry.box(), name: 'old', material: 'red', pick: true, stretch: true });
  const tile = buildMesh({ ...geometry.plane(), name: 'plane' });
  const input: NamedContent = {
    meshes: { tile, crate: box, plain: geometry.box(), numbered: { ...geometry.box(), material: 1 } },
    materials: { stone: {}, red: { color: '#c8102e' } },
    statics: [{ mesh: 'crate' }],
  };
  const out = resolveContent(input, buildMesh);
  assert.deepEqual(out.meshes[0], { ...tile, name: 'tile' });
  assert.deepEqual(out.meshes[1], buildMesh({ ...box, name: 'crate', material: 1 }));
  assert.equal(out.meshes[2].submeshes[0].material, 0);
  assert.equal(out.meshes[3].submeshes[0].material, 1);
  assert.equal(out.statics?.[0].mesh, 1);
  assert.equal(box.name, 'old');
  assert.equal(box.material, 'red');
  assert.ok(resolveContent(out) === out);
});

test('createScene builds named geometry before picking and reports invalid inputs by name', async () => {
  const fake = installFakeWebGpu({ width: 640, height: 360 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const materials = { stone: { color: '#8a8378' }, red: { color: '#c8102e' } };
    await assert.rejects(engine.createScene({ meshes: { crate: { ...geometry.box(), material: 'reed' } }, materials }),
      (e: unknown) => e instanceof EngineError && /reed.*red/.test(e.message));
    await assert.rejects(engine.createScene({ meshes: { crate: { ...geometry.box(), indices: [0, 1, 999] } } }),
      (e: unknown) => e instanceof EngineError && /crate.*indices/.test(e.message));
    const scene = await engine.createScene({
      meshes: {
        floor: { ...geometry.box(20, 1, 20), material: 'stone' },
        crate: { ...geometry.box(), material: 'red', pick: true },
      },
      materials,
      statics: [{ mesh: 'floor', position: [0, -0.5, 0] }],
    });
    const crate = scene.add('crate', { position: [0, 0.5, 0] });
    const hit = createMeshHit();
    assert.ok(scene.pick(new Float32Array([0.1, 0.5, 4, 0, 0, -1]), hit));
    assert.ok(hit.object === crate);
    assert.ok(Math.abs(hit.point[2] - 0.5) < 1e-4);
    scene.destroy();
    engine.destroy();
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
