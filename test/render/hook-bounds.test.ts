// Exercise the shared visibility path through each backend's actual scene build.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const rock = buildMesh({ name: 'rock', positions: [-0.25, 0, 0, 0.25, 0, 0, 0, 0.25, 0], indices: [0, 1, 2] });
const pair = {
  ...buildMesh({ name: 'pair', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] }),
  submeshes: [{ firstIndex: 0, indexCount: 3, material: 0 }, { firstIndex: 3, indexCount: 3, material: 1 }],
};
const shift: HookDesc = {
  name: 'shift', maxDisplacement: 14, castShadows: true,
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position - vec3f(14.0, 0.0, 0.0), v.normal, v.tangent); }',
};
const content: SceneContent = {
  meshes: [rock, pair], materials: [{ name: 'base' }, { name: 'moving', hook: 'shift' }, { name: 'spray', alphaMode: 'blend', hook: 'shift' }],
  lights: [
    { kind: 'point', position: [0, 0, 2], intensity: 1, range: 5, castShadows: true },
    { kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true },
  ],
};

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': one mesh, two material assignments. Only the displaced instance reaches the camera and local light', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium' });
    try {
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const scene = await engine.createScene(content, { hooks: [shift], dynamicCapacity: 1 });
      const moving = scene.spawn(0, { materials: [1], position: [14, 0, 0] });
      const plain = scene.spawn(0, { position: [14, 0, 0] }); // grow after the first slot
      const { shadows } = scene.internal;
      let time = 0;
      function check(visible: number) {
        engine.frame(scene, camera, time += 16);
        assert.equal(engine.stats.dynamicVisible, visible, 'main view');
        let local = 0;
        for (let v = 0; v < shadows.viewCount; v++) {
          if (shadows.lightOf[v] === 0) local = Math.max(local, shadows.dynCount[v]);
        }
        assert.equal(local, visible, 'local shadow caster count');
      }
      check(1);
      scene.setMaterial(moving, 0);
      check(0);
      scene.setMaterial(plain, 1);
      check(1);
      scene.despawn(plain);
      check(0);
      scene.spawn(0, { position: [14, 0, 0] });
      check(0);
      const both = scene.spawn(1, { position: [14, 0, 0] });
      check(2);
      scene.setMaterial(both, 1, 0);
      scene.setMaterial(both, 0, 1);
      check(2); // the first submesh still needs the displacement
      scene.setMaterial(both, 0, 0);
      check(0);
      scene.setMaterial(both, 2, 1);
      engine.frame(scene, camera, time += 16);
      assert.equal(engine.stats.dynamicVisible, 2, 'the blended and opaque items share one conservative sphere');
      assert.ok(scene.internal.arena.cullRadius[0] < 1, 'source radius stays local to the rock');
    } finally { engine.destroy(); gpu?.restore(); }
  });

  test(backend + ': static shadow fit includes the last static and uses only its own override and scale', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium' });
    try {
      const scene = await engine.createScene({ ...content, statics: [
        { mesh: 0, position: [64, 0, 0] },
        { mesh: 0, position: [28, 0, 0], materials: [1], scale: 2 },
      ] }, { hooks: [shift], mergeStatics: false, editable: true });
      const bounds = scene.internal.shadows.bounds;
      assert.equal(bounds[0], -0.5, 'shifted left edge');
      assert.equal(bounds[3], 64.25, 'unaffected right edge');
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      engine.frame(scene, camera, 16);
      assert.equal(engine.stats.staticTriangles + engine.stats.dynamicTriangles, 1, 'the shifted object reaches the main view');
      // Edits can interleave GL's static slots with game spawns. Only statics fit the cascades.
      scene.spawn(0, { position: [999, 0, 0] });
      let time = 16;
      async function publish(stage: (edit: ReturnType<typeof scene.edit>) => void) {
        const edit = scene.edit();
        stage(edit);
        const done = edit.commit();
        for (let k = 0; k < 20 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
          await new Promise(resolve => setImmediate(resolve));
          engine.frame(scene, camera, time += 16);
        }
        await done;
      }
      await publish(e => e.addStatics([{ mesh: 0, position: [80, 0, 0], group: 7, materials: [1] }]));
      assert.equal(scene.internal.shadows.bounds[3], 94.25);
      await publish(e => e.removeStatics(7));
      assert.equal(scene.internal.shadows.bounds[3], 64.25);
    } finally { engine.destroy(); gpu?.restore(); }
  });
}

// Clip the actual displaced triangles in homogeneous coordinates. This independent reference never
// reads the renderer's culling planes or bounds and catches edge crossings even when no vertex is inside.
function intersects(matrix: Float32Array, triangle: number[][]): boolean {
  let polygon = triangle.map(([x, y, z]) => {
    const row = (i: number) => matrix[i] * x + matrix[i + 4] * y + matrix[i + 8] * z + matrix[i + 12];
    const a = row(0), b = row(1), c = row(2), w = row(3);
    return [w + a, w - a, w + b, w - b, c, w - c];
  });
  for (let plane = 0; plane < 6; plane++) {
    const kept: number[][] = [];
    let a = polygon[polygon.length - 1];
    for (const b of polygon) {
      if ((a[plane] < 0) !== (b[plane] < 0)) {
        const t = a[plane] / (a[plane] - b[plane]);
        kept.push(a.map((x, i) => x + (b[i] - x) * t));
      }
      if (b[plane] >= 0) kept.push(b);
      a = b;
    }
    if (kept.length < 3) return false;
    polygon = kept;
  }
  return true;
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': clipped rain, branches and rocks survive camera and shadow culling', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium' });
    try {
      const names = ['rock', 'branch', 'rain'];
      const shapes = [
        [[-0.25, 0, 0], [0.25, 0, 0], [0, 0.25, 0]],
        [[-0.12, 0, 0], [0.12, 0, 0], [0, 1, 0]],
        [[-0.02, 0, 0], [0.02, 0, 0], [0, 0.15, 0]],
      ];
      const scene = await engine.createScene({
        meshes: shapes.map((shape, i) => buildMesh({ name: names[i], positions: shape.flat(), indices: [0, 1, 2] })),
        materials: [{ name: 'rock' }, { name: 'bent', hook: 'wind', hookParams: { bend: 0 } }, { name: 'drop', hook: 'fall' }],
        lights: [
          { kind: 'point', position: [1, 1, 2], intensity: 1, range: 40, castShadows: true },
          { kind: 'directional', direction: [0.25, -1, -0.5], intensity: 1, castShadows: true },
        ],
      }, { stretch: [0, 1, 2], dynamicCapacity: 2, hooks: [
        { name: 'wind', params: { bend: 'f32' }, maxDisplacement: 4, castShadows: true,
          wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(v.position.y * v.params.bend, 0.0, 0.0), v.normal, v.tangent); }' },
        { name: 'fall', maxDisplacement: 37, castShadows: true,
          wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position - vec3f(0.0, 37.0, 0.0), v.normal, v.tangent); }' },
      ] });
      const { dynamic: dyn, shadows, arena } = scene.internal;
      const camera = engine.createCamera({ near: 0.15, far: 50, height: 11 });
      let seed = 193;
      const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
      const population = Array.from({ length: 90 }, (_, i) => {
        const kind = i % 3, angle = 2 * Math.PI * random();
        const sx = (i % 2 ? -1 : 1) * (0.5 + 1.5 * random()), sy = 0.5 + 1.5 * random();
        const handle = scene.spawn(kind, { materials: [kind], scale: [sx, sy, 0.75], euler: [0, angle, 0] });
        return { kind, handle, angle, sx, sy, x: random() * 26 - 13, y: random() * 12 - 6, z: random() * 20 - 10 };
      });
      const passes = ['camera', 'point shadow', 'directional shadow'];
      const entries = passes.map(() => [0, 0, 0]), rejectedRocks = passes.map(() => 0);
      for (let frame = 0; frame < 16; frame++) {
        const phase = frame * Math.PI / 8, bend = 4 * Math.cos(phase);
        camera.projection = frame % 2 ? 'perspective' : 'orthographic';
        lookAt(camera, 9 * Math.sin(phase), 2, 9 * Math.cos(phase), 0, 0, 0);
        scene.setHookParam(1, 'bend', bend);
        const triangles = population.map(({ kind, handle, angle, sx, sy, x, y, z }) => {
          const slot = handle & dyn.slotMask;
          const py = y + (kind === 2 ? 37 * sy + 2 * Math.sin(phase) : 0);
          scene.setPosition(handle, x, py, z);
          const world = (moved: boolean) => shapes[kind].map(([u, v]) => {
            const dx = sx * (u + (moved && kind === 1 ? v * bend : 0));
            const dy = sy * (v - (moved && kind === 2 ? 37 : 0));
            return [x + Math.cos(angle) * dx, py + dy, z - Math.sin(angle) * dx];
          });
          return { slot, kind, posed: world(true), rest: world(false) };
        });
        engine.frame(scene, camera, (frame + 1) * 16);
        const compare = (matrix: Float32Array, order: Uint32Array, view: number) => {
          const submitted = new Set(order), pass = view < 0 ? 0 : shadows.lightOf[view] === 0 ? 1 : 2;
          for (const { slot, kind, posed, rest } of triangles) {
            const kept = submitted.has(dyn.firstItem[slot]);
            if (!kept && kind === 0) rejectedRocks[pass]++;
            if (!intersects(matrix, posed)) continue;
            assert.ok(kept, names[kind] + ' slot ' + slot + ' disappeared at frame ' + frame + ' view ' + view);
            if (!kind || !intersects(matrix, rest)) entries[pass][kind]++;
          }
        };
        compare(camera.viewProj, dyn.drawOrder.subarray(0, dyn.visibleItems), -1);
        // All displaced vertices are inside the point light's range, even when their emitter is outside.
        for (let v = 0; v < shadows.viewCount; v++) {
          if (!shadows.liveValid[v]) continue;
          const first = v * shadows.itemCapacity;
          compare(shadows.viewProjOf[v], shadows.order.subarray(first, first + shadows.dynCount[v]), v);
        }
      }
      passes.forEach((pass, i) => {
        assert.ok(entries[i].every(n => n > 0), pass + ' saw rocks and deformations entering the view: ' + entries[i]);
        assert.ok(rejectedRocks[i] > 0, pass + ' still culls distant rocks');
      });
      assert.ok(arena.cullRadius[0] < 0.5);
      for (const p of population) if (!p.kind) assert.equal(dyn.cullRadius[p.handle & dyn.slotMask], arena.cullRadius[0]);
    } finally { engine.destroy(); gpu?.restore(); }
  });
}
