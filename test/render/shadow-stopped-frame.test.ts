// A frame that stops between the prepare of the instances and that of the shadow views (an exception, as the game's
// own clusterVisibility source can throw there) loses what moved in it. The next frame draws every shadow view.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { ShadowViews } from '../../src/render/shadow-views.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a caster moved in a stopped frame gets its shadow redrawn`, async () => {
    const fake = installFakeWebGpu(), gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(backend === 'webgpu' ? fake.canvas : new FakeCanvas(gl.gl, 64, 48).canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    const g = box(1, 1, 1);
    const scene = await engine.createScene({
      meshes: [buildMesh({ name: 'box', positions: g.positions, indices: g.indices, normals: g.normals, uvs: g.uvs })],
      materials: [{ name: 'a' }],
      lights: [{ kind: 'spot', position: [0, 6, 0], direction: [0, -1, 0], range: 9, innerAngle: 0.6, outerAngle: 0.8, intensity: 30, castShadows: true }],
    });
    const camera = engine.createCamera(), crate = scene.add(0, { position: [0, 1, 0] });
    lookAt(camera, 0, 5, 8, 0, 0, 0);
    const shadows = (scene as unknown as { internal: { shadows: ShadowViews } }).internal.shadows;
    let time = 0, drawn = 0;
    const frame = (): void => { engine.frame(scene, camera, time += 16); drawn += shadows.updateCount; };
    for (let i = 0; i < 5; i++) frame();
    drawn = 0;
    crate.position.x = 1;
    // The backend's prepare, replaced for one frame by one that throws.
    const views = shadows as unknown as { frame: object };
    const own = views.frame, stop = (): never => { throw new Error('stopped'); };
    views.frame = { ...own, prepareShadows: stop, prepareGlShadows: stop };
    assert.throws(() => engine.frame(scene, camera, time += 16), /stopped/);
    views.frame = own;
    for (let i = 0; i < 20; i++) frame();
    assert.equal(drawn, 1);
    engine.destroy();
    fake.restore();
  });
}
