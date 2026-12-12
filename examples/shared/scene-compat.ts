// `scene=compat`: the backend comparison fixture (docs/development/plan-0.6.0.md, milestone 3), drawn the same on
// WebGPU and WebGL 2 (backend=webgpu|webgl2). Every material is unlit, which both renderers draw, and the picture
// is built so that a wrong convention shows as a wrong pixel:
//   corners    a texture with a different colour in each corner and an F that reads wrongly in a mirror: a
//              flipped UV or render target, or a texture uploaded upside down, moves them
//   mirror     the same panel as a static with scale (−1, 1, 1) and spawned with (−1.3, 1, 1): front faces turn
//              clockwise there, and a renderer that keeps counter-clockwise culls them
//   culled     the panel turned away from the camera, single-sided: nothing may draw
//   occlusion  a near red box over a far blue one, a wall 50 m away behind everything, a small box 0.6 m from
//              the eye over the floor: depth is reverse-Z on both, through GL's clip depth conversion
//   states     an alpha-tested grille (double-sided), a blended veil over the panels, four spawned balls in
//              one instanced draw with vertex colours, a skinned capsule that bends (joint palette; `jointPad`
//              unused joints first place its palette that far into the joint table, which must not change the image)
//   lines      with `lines`, points and lines (Scene.createLines): an opaque zigzag strip through the panels and under
//              the veil, round and square dots, translucent segments over the panels, lines 0.5 and 1 px wide, a
//              segment from behind the camera into the scene (clipped at the near plane) and a set turned by setWorld
// No lights: unlit surfaces ignore them. Lit surfaces have their own fixture, scene=compat-lit (scene-compat-lit.ts).

import * as mat34 from '../../src/core/math/mat34.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, capsule, finish, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, grille, uvGrid, type Pixel } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, type DemoScene } from './content.ts';
import { painted } from './scene-unlit.ts';

/** A ramp with a colour in each corner (red top left, green top right, blue bottom left, yellow bottom right) and an F. */
function corners(size: number): Pixel {
  const c = size >> 3, glyph = (x: number, y: number): boolean => {
    // An F in the middle: a stem and two bars to its right, the upper one longer.
    const u = (x - size * 0.35) / (size * 0.3), v = (y - size * 0.25) / (size * 0.5);
    if (u < 0 || u > 1 || v < 0 || v > 1) return false;
    return u < 0.25 || (v < 0.18) || (v > 0.42 && v < 0.6 && u < 0.75);
  };
  return (x, y, out, o) => {
    let rgb = [40 + (160 * x) / size, 40 + (160 * y) / size, 90];
    if (x < c && y < c) rgb = [230, 30, 30];
    else if (x >= size - c && y < c) rgb = [30, 200, 40];
    else if (x < c && y >= size - c) rgb = [30, 60, 230];
    else if (x >= size - c && y >= size - c) rgb = [240, 220, 20];
    else if (glyph(x, y)) rgb = [250, 250, 250];
    out[o] = rgb[0]; out[o + 1] = rgb[1]; out[o + 2] = rgb[2]; out[o + 3] = 255;
  };
}

/** The `lines` sets: every shape, both blending paths, sub-pixel widths, near-plane clipping and a world matrix. */
function addCompatLines(scene: Scene): void {
  // Opaque: a zigzag strip in front of the panels, passing under the veil (blended over it) at x < −0.5.
  const zig: number[] = [];
  for (let i = 0; i <= 8; i++) zig.push(-3.2 + i * 0.8, i % 2 === 0 ? 0.45 : 1.55, 0.45);
  scene.createLines({ kind: 'strip', positions: zig, color: [1, 0.85, 0.1, 1], size: 4 }, { label: 'zigzag' });
  // Dots along the floor: round ones with a colour each, square ones.
  const dots: number[] = [], colors: number[] = [];
  for (let i = 0; i < 7; i++) { dots.push(-3 + i, 0.05, 2.6); colors.push(i / 6, 1 - i / 6, 0.5, 1); }
  scene.createLines({ kind: 'points', positions: dots, colors, size: 10 }, { label: 'round dots' });
  scene.createLines({ kind: 'points', positions: dots, indices: [1, 3, 5], size: 6, round: false, color: [0.1, 0.1, 0.1, 1] }, { label: 'square dots' });
  // Translucent: two crossing bands over the panels, then hairlines of 1 and 0.5 px over the floor.
  scene.createLines({ kind: 'segments', positions: [-3, 0.3, 0.2, 2.6, 1.8, 0.2, -3, 1.8, 0.2, 2.6, 0.3, 0.2], color: [0.2, 1, 0.6, 0.5], size: 7 }, { label: 'bands' });
  scene.createLines({ kind: 'segments', positions: [-3, 0.02, 3.2, 3, 0.02, 3.2], size: 1 }, { label: 'hairline' });
  scene.createLines({ kind: 'segments', positions: [-3, 0.02, 3.5, 3, 0.02, 3.5], size: 0.5 }, { label: 'half pixel' });
  // From behind the shot camera (z 6.5) down into the scene: only the part in front of the near plane draws.
  scene.createLines({ kind: 'segments', positions: [0.6, 1.9, 8, -0.4, 0.2, 1.5], color: [1, 0.2, 0.9, 1], size: 3 }, { label: 'through the eye' });
  // A unit square turned 45° about Z and lifted, by its world matrix.
  const square = scene.createLines({ kind: 'strip', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0], size: 2, color: [1, 1, 1, 1] }, { label: 'square' });
  const c = Math.SQRT1_2;
  square.setWorld([0.5 * c, 0.5 * c, 0, 0, -0.5 * c, 0.5 * c, 0, 0, 0, 0, 0.5, 0, 2.2, 1.9, 0.6, 1]);
}

export async function buildCompatScene(jointPad = 0, lines = false): Promise<DemoScene> {
  const c = contentBuilder();
  const [tCorners, tGrid, tGrille, tFloor] = (await Promise.all([
    bitmapTexture('corners', 'baseColor', 256, corners(256)),
    bitmapTexture('uv grid', 'baseColor', 256, uvGrid(256)),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 3)),
    bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [150, 146, 140], [90, 86, 80])),
  ])).map(t => addTexture(c, t));

  const mFloor = addMaterial(c, { name: 'floor', unlit: true, baseColorTexture: tFloor, uvScaleOffset: [4, 4, 0, 0] });
  const mCorners = addMaterial(c, { name: 'corners', unlit: true, baseColorTexture: tCorners });
  const mWall = addMaterial(c, { name: 'far wall', unlit: true, baseColorTexture: tGrid, baseColorFactor: [0.8, 0.8, 0.8, 1] });
  const mGrille = addMaterial(c, { name: 'grille', unlit: true, baseColorTexture: tGrille, baseColorFactor: [1, 0.55, 0.2, 1], alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true });
  const mVeil = addMaterial(c, { name: 'veil', unlit: true, baseColorFactor: [0.2, 0.6, 1, 0.45], alphaMode: 'blend', doubleSided: true });
  const mRed = addMaterial(c, { name: 'red', unlit: true, baseColorFactor: [0.85, 0.1, 0.1, 1] });
  const mBlue = addMaterial(c, { name: 'blue', unlit: true, baseColorFactor: [0.1, 0.25, 0.9, 1] });
  const mWhite = addMaterial(c, { name: 'white', unlit: true });

  let b = builder(); plane(b, 14, 14, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });
  b = builder(); quad(b, 120, 60, 8);
  addStatic(c, { mesh: addMesh(c, finish(b, 'far wall', { material: mWall })), position: [0, 20, -50] });

  b = builder(); quad(b, 1.2, 1.2);
  const panel = addMesh(c, finish(b, 'corners', { material: mCorners }));
  addStatic(c, { mesh: panel, position: [-2.4, 1.0, 0] });
  addStatic(c, { mesh: panel, position: [-1.0, 1.0, 0], scale: [-1, 1, 1] });
  addStatic(c, { mesh: panel, position: [0.4, 1.0, 0], rotation: quatY(Math.PI) });
  addStatic(c, { mesh: panel, position: [1.8, 1.0, 0], rotation: quatY(-0.3), materials: [mGrille] });
  b = builder(); quad(b, 2.4, 0.7);
  addStatic(c, { mesh: addMesh(c, finish(b, 'veil', { material: mVeil })), position: [-1.7, 0.55, 0.7] });

  b = builder(); box(b, 1, 1, 1);
  const cube = addMesh(c, finish(b, 'cube', { material: mWhite }));
  addStatic(c, { mesh: cube, position: [3.3, 0.5, -1.2], materials: [mBlue] });
  addStatic(c, { mesh: cube, position: [2.9, 0.35, 0.1], scale: [0.7, 0.7, 0.7], rotation: quatY(0.6), materials: [mRed] });

  b = builder(); sphere(b, 0.22, 24, 16);
  const ball = addMesh(c, painted(finish(b, 'ball', { material: mWhite }), (x, y, z) => [x / 0.44 + 0.5, y / 0.44 + 0.5, z / 0.44 + 0.5, 1]));
  b = builder(); capsule(b, 0.16, 1.2, 20, 24, true);
  const capsuleMesh = addMesh(c, painted(finish(b, 'capsule', { layout: 'skinned', material: mWhite }), (_x, y) => [1, 0.3 + 0.5 * y, 0.2, 1]));

  let joints = 0, bend = 0;
  const j1 = mat34.create(), j2 = mat34.create(), k = mat34.create();
  const rotZAbout = (out: Float32Array, angle: number, py: number): void => {
    const cs = Math.cos(angle), sn = Math.sin(angle);
    out[0] = cs; out[1] = -sn; out[2] = 0; out[3] = sn * py;
    out[4] = sn; out[5] = cs; out[6] = 0; out[7] = py * (1 - cs);
    out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0;
  };

  return {
    content: finishContent(c),
    options: { dynamicCapacity: 16, stretch: ['corners'], lines },
    envIntensity: 1,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.2, distance: 6.6, target: [0, 0.9, 0] },
    setup(scene: Scene) {
      for (let i = 0; i < 4; i++) scene.setPosition(scene.spawn(ball), -1.2 + i * 0.55, 0.22, 1.9);
      const mirrored = scene.spawn(panel);
      scene.setPosition(mirrored, -3.6, 1.0, 1.0);
      scene.setScale(mirrored, -1.3, 1, 1);
      if (jointPad > 0) scene.allocateJoints(jointPad);
      joints = scene.allocateJoints(3);
      bend = scene.spawn(capsuleMesh, { jointOffset: joints });
      scene.setPosition(bend, 1.2, 0, 1.6);
      // 0.6 m in front of the shot camera, low and to the right: it covers the floor behind it.
      const near = scene.spawn(cube);
      scene.setPosition(near, 0.22, 1.86, 5.95);
      scene.setScale(near, 0.12, 0.12, 0.12);
      if (lines) addCompatLines(scene);
    },
    update(scene: Scene, t: number) {
      rotZAbout(j1, 0.4 * Math.sin(t * 1.5), 1.2 * 0.25);
      rotZAbout(k, 0.6 * Math.sin(t * 1.5 + 0.8), 1.2 * 0.6);
      mat34.mul(j2, j1, k);
      mat34.write(scene.joints, (joints + 1) * 12, j1);
      mat34.write(scene.joints, (joints + 2) * 12, j2);
      scene.markJoints(joints, 3);
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 2.2, 6.5, 0, 0.9, 0);
    },
  };
}
