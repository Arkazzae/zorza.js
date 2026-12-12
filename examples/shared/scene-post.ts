// `scene=post`: a dark room for judging the post chain.
//   - tiny, very bright emissive sources at several depths (sub-pixel at this distance) and one
//     that drifts slowly: bloom stability and fireflies;
//   - polished metal spheres under point lights: small specular highlights;
//   - an emissive ColorChecker-style chart (24 patches, sRGB D65 values) and HDR ramps of seven
//     hues at 2^-3 … 2^5: tone mapping, highlight roll-off, saturated warm colours;
//   - a back wall grazed by a dim spot light: a smooth dark gradient for banding and dither;
//   - a pillar close to the camera and a far wall: depth-of-field near and far fields.
// Bloom is on by default here (PostSettings.bloom 0.04); every effect has a viewer URL switch.

import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { srgbToLinear } from '../../src/core/math/color.ts';
import { box, builder, cylinder, finish, plane, quad, sphere } from './mesh-gen.ts';
import { addMaterial, addMesh, addStatic, contentBuilder, finishContent, srgb, type DemoScene } from './content.ts';

// ColorChecker Classic, sRGB 8-bit (BabelColor averages), row by row.
const CHART: readonly (readonly [number, number, number])[] = [
  [115, 82, 68], [194, 150, 130], [98, 122, 157], [87, 108, 67], [133, 128, 177], [103, 189, 170],
  [214, 126, 44], [80, 91, 166], [193, 90, 99], [94, 60, 108], [157, 188, 64], [224, 163, 46],
  [56, 61, 150], [70, 148, 73], [175, 54, 60], [231, 199, 31], [187, 86, 149], [8, 133, 161],
  [243, 243, 242], [200, 200, 200], [160, 160, 160], [122, 122, 121], [85, 85, 85], [52, 52, 52],
];

// HDR ramp hues (linear) and exposure steps.
const RAMP_HUES: readonly (readonly [number, number, number])[] = [
  [1, 1, 1], [1, 0.06, 0.03], [1, 0.32, 0.04], [1, 0.75, 0.08], [0.08, 1, 0.12], [0.04, 0.2, 1], [0.78, 0.42, 0.3],
];
const RAMP_STEPS = 9;
const RAMP_EV0 = -3;

// Tiny emitters: x, y, z, radius, intensity, colour.
const EMITTERS: readonly (readonly number[])[] = [
  [-3.2, 3.5, -5.5, 0.025, 400, 1, 0.55, 0.2],
  [-2.0, 3.7, -4.0, 0.015, 1500, 1, 0.8, 0.5],
  [-0.9, 3.9, -6.0, 0.02, 250, 0.4, 0.6, 1],
  [0.4, 3.4, -3.2, 0.012, 2500, 1, 0.9, 0.7],
  [1.5, 3.8, -5.0, 0.03, 120, 1, 0.3, 0.1],
  [2.6, 3.5, -3.8, 0.018, 800, 0.6, 1, 0.5],
  [3.4, 3.3, -6.2, 0.022, 600, 1, 0.65, 0.3],
];

export async function buildPostScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const mFloor = addMaterial(c, { name: 'floor', baseColorFactor: srgb(38, 36, 34), roughnessFactor: 0.32 });
  const mWall = addMaterial(c, { name: 'wall', baseColorFactor: srgb(92, 88, 84), roughnessFactor: 0.95 });
  const mFrame = addMaterial(c, { name: 'chart frame', baseColorFactor: srgb(20, 20, 20), roughnessFactor: 0.8 });
  const mPillar = addMaterial(c, { name: 'pillar', baseColorFactor: srgb(120, 84, 60), roughnessFactor: 0.6 });
  const metals = [0.04, 0.1, 0.18, 0.3].map((r, i) => addMaterial(c, {
    name: `metal ${i}`, baseColorFactor: i % 2 ? srgb(250, 210, 150) : srgb(235, 235, 240), metallicFactor: 1, roughnessFactor: r,
  }));
  const chart = CHART.map((rgb, i) => addMaterial(c, {
    name: `chart ${i}`, baseColorFactor: [0, 0, 0, 1], roughnessFactor: 1,
    emissiveFactor: [srgbToLinear(rgb[0] / 255), srgbToLinear(rgb[1] / 255), srgbToLinear(rgb[2] / 255)],
  }));
  const ramps: number[] = [];
  for (let h = 0; h < RAMP_HUES.length; h++) for (let s = 0; s < RAMP_STEPS; s++) {
    const k = Math.pow(2, RAMP_EV0 + s);
    const hue = RAMP_HUES[h];
    ramps.push(addMaterial(c, { name: `ramp ${h}.${s}`, baseColorFactor: [0, 0, 0, 1], roughnessFactor: 1, emissiveFactor: [hue[0] * k, hue[1] * k, hue[2] * k] }));
  }
  const emitters = EMITTERS.map((e, i) => addMaterial(c, {
    name: `emitter ${i}`, baseColorFactor: [0, 0, 0, 1], roughnessFactor: 1, emissiveFactor: [e[5] * e[4], e[6] * e[4], e[7] * e[4]],
  }));
  const mDrifter = addMaterial(c, { name: 'drifter', baseColorFactor: [0, 0, 0, 1], roughnessFactor: 1, emissiveFactor: [900, 620, 300] });

  let b = builder(); plane(b, 16, 16, 4, 4, 4);
  const floor = addMesh(c, finish(b, 'floor', { material: mFloor }));
  b = builder(); box(b, 14, 6, 0.3);
  const wall = addMesh(c, finish(b, 'wall', { material: mWall }));
  b = builder(); quad(b, 1, 1);
  const patch = addMesh(c, finish(b, 'patch', { material: chart[0] }));
  b = builder(); box(b, 2.14, 1.46, 0.02);
  const frame = addMesh(c, finish(b, 'frame', { material: mFrame }));
  b = builder(); sphere(b, 1, 24, 16);
  const ball = addMesh(c, finish(b, 'ball', { material: emitters[0] }));
  b = builder(); sphere(b, 0.32, 64, 40);
  const metal = addMesh(c, finish(b, 'metal', { material: metals[0] }));
  b = builder(); cylinder(b, 0.22, 3.2, 32, 1);
  const pillar = addMesh(c, finish(b, 'pillar', { material: mPillar }));

  addStatic(c, { mesh: floor });
  addStatic(c, { mesh: wall, position: [0, 3, -7] });
  // Chart: 6 × 4 patches of 0.3 m on a dark frame, centre (0, 2.09, −2.5).
  const P = 0.3, G = 0.04;
  addStatic(c, { mesh: frame, position: [0, 2.09, -2.52] });
  for (let i = 0; i < 24; i++) {
    const col = i % 6, row = Math.floor(i / 6);
    addStatic(c, { mesh: patch, position: [(col - 2.5) * (P + G), 2.6 - row * (P + G), -2.5], scale: P, materials: [chart[i]] });
  }
  // Ramps: 7 rows × 9 steps of 0.16 m below the chart.
  const R = 0.16, RG = 0.025;
  for (let h = 0; h < RAMP_HUES.length; h++) for (let s = 0; s < RAMP_STEPS; s++) {
    addStatic(c, { mesh: patch, position: [(s - 4) * (R + RG), 1.25 - h * (R + RG), -2.5], scale: R, materials: [ramps[h * RAMP_STEPS + s]] });
  }
  EMITTERS.forEach((e, i) => addStatic(c, { mesh: ball, position: [e[0], e[1], e[2]], scale: e[3], materials: [emitters[i]] }));
  [[-2.4, 0.32, 0.2], [-1.0, 0.32, 0.6], [1.0, 0.32, 0.6], [2.4, 0.32, 0.2]].forEach((p, i) => addStatic(c, { mesh: metal, position: p, materials: [metals[i]] }));
  addStatic(c, { mesh: pillar, position: [-1.55, 1.6, 2.4] });

  c.lights.push(
    // Grazing wash on the back wall: a long, dark gradient.
    { kind: 'spot', position: [0, 5.8, -6.2], direction: [0, -1, -0.12], color: [1, 0.85, 0.7], intensity: 6, range: 12, innerAngle: 0.5, outerAngle: 1.1, layer: 0 },
    // Key lights for the metal spheres.
    { kind: 'point', position: [-1.8, 1.6, 1.6], color: [1, 0.7, 0.45], intensity: 3, range: 6, layer: 0 },
    { kind: 'point', position: [1.9, 1.4, 1.4], color: [0.5, 0.7, 1], intensity: 3, range: 6, layer: 0 },
    { kind: 'point', position: [0, 2.9, -4.4], color: [1, 0.8, 0.6], intensity: 1.2, range: 5, layer: 0 },
  );

  const content = finishContent(c);
  let drifter = 0;
  return {
    content,
    options: { dynamicCapacity: 8 },
    envIntensity: 0.12,
    exposure: 1,
    post: { bloom: 0.04 },
    orbit: { yaw: 0, pitch: 0.12, distance: 7.2, target: [0, 1.4, -2.5] },
    setup(scene: Scene) {
      drifter = scene.spawn(ball, { materials: [mDrifter] });
      scene.setTransform(drifter, 0, 3.6, -4.6, 0, 0, 0, 1, 0.016);
      scene.exposure = 1;
      scene.envIntensity = 0.12;
    },
    update(scene: Scene, t: number) {
      // Sub-pixel drift: the bloom of a moving point source must not flicker.
      scene.setPosition(drifter, 0.9 * Math.sin(t * 0.37), 3.6 + 0.1 * Math.sin(t * 0.9), -4.6);
    },
    shotCamera(camera: Camera, frame: number) {
      const yaw = 0.12 * Math.sin((frame / 900) * Math.PI * 2);
      const d = 7.2, pitch = 0.12;
      lookAt(camera, Math.sin(yaw) * Math.cos(pitch) * d, 1.4 + Math.sin(pitch) * d, -2.5 + Math.cos(yaw) * Math.cos(pitch) * d, 0, 1.4, -2.5);
    },
  };
}
