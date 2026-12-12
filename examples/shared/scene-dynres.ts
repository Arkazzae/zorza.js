// `scene=dynres`: GPU load that can be dialled up, to watch dynamic
// resolution hold the GPU budget. `layers` large blended quads stacked in
// front of the camera make the main pass fill-bound (cost ∝ pixels, so it
// follows the render scale). With `pulse` (default on) the layers are shown
// only from 3 s to 7 s of every 10 s, so one run shows the internal resolution
// dropping and recovering. The viewer turns dynamic resolution on for this
// scene and records the scale in stats.renderScaleTrace. In shot mode the
// viewer keeps dynamic resolution off (repeatable screenshots) unless dynres=1;
// pass a large `hold` (e.g. hold=100000) as well so simulated time keeps
// running through the pulses.

import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, finish, plane, quad, sphere } from './mesh-gen.ts';
import { addMaterial, addMesh, addStatic, contentBuilder, finishContent, srgb, type DemoScene } from './content.ts';

export const PULSE_PERIOD = 10;
export const PULSE_ON = 3;
export const PULSE_OFF = 7;

export async function buildDynresScene(layers: number, pulse: boolean): Promise<DemoScene> {
  const c = contentBuilder();
  const mFloor = addMaterial(c, { name: 'floor', baseColorFactor: srgb(120, 110, 96), roughnessFactor: 0.7 });
  const mBall = addMaterial(c, { name: 'ball', baseColorFactor: srgb(200, 140, 90), roughnessFactor: 0.3, metallicFactor: 0.5 });
  const mVeil = addMaterial(c, { name: 'veil', baseColorFactor: [1, 1, 1, 0.06], roughnessFactor: 0.4, alphaMode: 'blend', doubleSided: true });
  const mPost = addMaterial(c, { name: 'post', baseColorFactor: srgb(60, 60, 70), roughnessFactor: 0.5 });

  let b = builder(); plane(b, 20, 20, 4, 4, 4);
  const floor = addMesh(c, finish(b, 'floor', { material: mFloor }));
  b = builder(); sphere(b, 0.4, 48, 32);
  const ball = addMesh(c, finish(b, 'ball', { material: mBall }));
  b = builder(); box(b, 0.3, 2.5, 0.3);
  const post = addMesh(c, finish(b, 'post', { material: mPost }));
  b = builder(); quad(b, 9, 5.5);
  const veil = addMesh(c, finish(b, 'veil', { material: mVeil }));

  addStatic(c, { mesh: floor });
  for (let i = 0; i < 7; i++) addStatic(c, { mesh: ball, position: [(i - 3) * 1.1, 0.4, -3 - (i % 2)] });
  for (let i = 0; i < 6; i++) addStatic(c, { mesh: post, position: [(i - 2.5) * 2.2, 1.25, -6] });
  c.lights.push(
    { kind: 'spot', position: [2, 6, 3], direction: [-2, -6, -6], color: [1, 0.9, 0.8], intensity: 60, range: 20, innerAngle: 0.5, outerAngle: 0.8, layer: 0 },
    { kind: 'point', position: [-2, 2, 0], color: [0.6, 0.7, 1], intensity: 3, range: 8, layer: 0 },
  );

  const handles = new Int32Array(Math.max(0, layers | 0));
  let shown = true;
  return {
    content: finishContent(c),
    options: { dynamicCapacity: Math.max(16, handles.length) },
    envIntensity: 0.6,
    exposure: 1,
    post: { dynamicResolution: true },
    orbit: { yaw: 0, pitch: 0.15, distance: 6.5, target: [0, 1.0, -2.5] },
    setup(scene: Scene) {
      for (let i = 0; i < handles.length; i++) {
        const h = scene.spawn(veil, { tint: [0.6 + 0.4 * ((i * 7) % 5) / 4, 0.7, 0.6 + 0.4 * ((i * 3) % 4) / 3, 1] });
        // Stacked between the camera and the scene, each one covering the whole view.
        scene.setTransform(h, 0.05 * Math.sin(i), 1.2, 1.5 - (i / Math.max(1, handles.length)) * 3, 0, 0, 0, 1, 1);
        handles[i] = h;
      }
    },
    update(scene: Scene, t: number) {
      const phase = t % PULSE_PERIOD;
      const on = !pulse || (phase >= PULSE_ON && phase < PULSE_OFF);
      if (on === shown) return;
      shown = on;
      for (let i = 0; i < handles.length; i++) scene.setVisible(handles[i], on);
    },
    shotCamera(camera: Camera, frame: number) {
      const yaw = 0.2 * Math.sin((frame / 600) * Math.PI * 2);
      lookAt(camera, Math.sin(yaw) * 6.5, 1.0 + 6.5 * Math.sin(0.15), -2.5 + Math.cos(yaw) * 6.5, 0, 1.0, -2.5);
    },
  };
}
