// `scene=instances100k`: 100,000 dynamic instances of four small meshes, all
// moving every frame (a rotating disc of orbiting, spinning shapes). The
// update writes straight into the scene's transform array (at the slots of
// the handles) and marks the whole slot range moved once, the bulk path for
// many movers. Motion uses
// rotation recurrences (no trig per instance) advanced by whole fixed steps,
// so it is deterministic in shot mode.

import { createRng } from '../../src/core/math/scalar.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, cylinder, finish, plane, sphere, torus } from './mesh-gen.ts';
import { bitmapTexture, checker } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, srgb, type DemoScene } from './content.ts';

export const INSTANCE_COUNT = 100000;
const STEP = 1 / 60;
const PALETTE = [srgb(220, 80, 60), srgb(60, 150, 220), srgb(240, 200, 80), srgb(90, 190, 110), srgb(200, 200, 210), srgb(170, 90, 200)];

export async function buildInstances100kScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const tChecker = addTexture(c, await bitmapTexture('checker', 'baseColor', 256, checker(8, 256, [190, 186, 176], [80, 76, 70])));
  const ground = addMaterial(c, { name: 'ground', baseColorTexture: tChecker, roughnessFactor: 0.9 });
  const matte = addMaterial(c, { name: 'matte', roughnessFactor: 0.55 });
  const metal = addMaterial(c, { name: 'metal', baseColorFactor: srgb(230, 230, 235), metallicFactor: 1, roughnessFactor: 0.3 });
  let b = builder(); plane(b, 340, 340, 4, 4, 40);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: ground })) });
  b = builder(); box(b, 0.5, 0.5, 0.5, 1);
  const cube = addMesh(c, finish(b, 'cube', { material: matte }));
  b = builder(); sphere(b, 0.3, 8, 5);
  const ball = addMesh(c, finish(b, 'ball', { material: metal }));
  b = builder(); torus(b, 0.28, 0.1, 10, 5);
  const ring = addMesh(c, finish(b, 'ring', { material: matte }));
  b = builder(); cylinder(b, 0.22, 0.5, 8, 1);
  const can = addMesh(c, finish(b, 'can', { material: metal }));
  const meshes = [cube, ball, ring, can];
  for (let k = 0; k < 12; k++) {
    const a = (k / 12) * Math.PI * 2;
    c.lights.push({ kind: 'point', position: [Math.cos(a) * 90, 12, Math.sin(a) * 90], color: [1, 0.85, 0.7], intensity: 220, range: 60, layer: 0 });
  }
  c.lights.push({ kind: 'spot', position: [0, 160, 0], direction: [0, -1, 0], color: [0.9, 0.92, 1], intensity: 12000, range: 400, innerAngle: 0.6, outerAngle: 0.9, layer: 0 });

  // Per instance: orbit radius and height, orbit angle (cos, sin) and its per-step rotation,
  // spin axis, spin half-angle (cos, sin) and its per-step rotation.
  const rng = createRng(5);
  const N = INSTANCE_COUNT;
  const radius = new Float32Array(N), height = new Float32Array(N);
  const oc = new Float64Array(N), os = new Float64Array(N), ostepC = new Float64Array(N), ostepS = new Float64Array(N);
  const axis = new Float32Array(N * 3);
  const sc = new Float64Array(N), ss = new Float64Array(N), sstepC = new Float64Array(N), sstepS = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const r = 6 + Math.sqrt(rng()) * 150;
    radius[i] = r;
    height[i] = 0.6 + rng() * 6 + 3 * Math.exp(-r / 40);
    const a = rng() * Math.PI * 2;
    oc[i] = Math.cos(a); os[i] = Math.sin(a);
    const w = (1.4 / Math.sqrt(r)) * STEP;
    ostepC[i] = Math.cos(w); ostepS[i] = Math.sin(w);
    let ax = rng() - 0.5, ay = rng() - 0.5, az = rng() - 0.5;
    const l = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
    ax /= l; ay /= l; az /= l;
    axis[i * 3] = ax; axis[i * 3 + 1] = ay; axis[i * 3 + 2] = az;
    const h = rng() * Math.PI;
    sc[i] = Math.cos(h); ss[i] = Math.sin(h);
    const sw = (0.5 + rng() * 2) * STEP * 0.5;
    sstepC[i] = Math.cos(sw); sstepS[i] = Math.sin(sw);
  }
  let first = 0;
  let steps = 0;

  return {
    content: finishContent(c),
    options: { dynamicCapacity: N },
    envIntensity: 0.6,
    exposure: 1,
    autoCamera: true,
    orbit: { yaw: 0.3, pitch: 0.4, distance: 80, target: [0, 0, 0] },
    setup(scene: Scene) {
      // A fresh scene hands out consecutive slots, so the instances are one slot range.
      for (let i = 0; i < N; i++) {
        const h = scene.spawn(meshes[i & 3], { tint: PALETTE[i % PALETTE.length] });
        if (i === 0) first = scene.slotOf(h);
        else if (scene.slotOf(h) !== first + i) throw new Error('instances100k: slots are not consecutive');
      }
      scene.envIntensity = 0.6;
    },
    update(scene: Scene, t: number) {
      // Advance whole fixed steps up to time t (0 steps while a shot holds time still).
      const target = Math.round(t / STEP);
      const n = Math.min(target - steps, 4);
      steps = target;
      if (n <= 0) return;
      const tr = scene.transforms;
      for (let i = 0; i < N; i++) {
        let c0 = oc[i], s0 = os[i], c1 = sc[i], s1 = ss[i];
        for (let k = 0; k < n; k++) {
          const nc = c0 * ostepC[i] - s0 * ostepS[i]; s0 = s0 * ostepC[i] + c0 * ostepS[i]; c0 = nc;
          const mc = c1 * sstepC[i] - s1 * sstepS[i]; s1 = s1 * sstepC[i] + c1 * sstepS[i]; c1 = mc;
        }
        oc[i] = c0; os[i] = s0; sc[i] = c1; ss[i] = s1;
        const o = (first + i) * 8;
        tr[o] = c0 * radius[i]; tr[o + 1] = height[i]; tr[o + 2] = s0 * radius[i]; tr[o + 3] = 1;
        tr[o + 4] = axis[i * 3] * s1; tr[o + 5] = axis[i * 3 + 1] * s1; tr[o + 6] = axis[i * 3 + 2] * s1; tr[o + 7] = c1;
      }
      scene.markMoved(first, N);
    },
    shotCamera(camera: Camera, frame: number) {
      // Low over the disc looking across it: near shapes are readable, far ones fill the view, many are culled.
      const a = 0.3 + frame * 0.002;
      lookAt(camera, Math.sin(a) * 70, 16, Math.cos(a) * 70, Math.sin(a) * 10, 2, Math.cos(a) * 10);
    },
  };
}
