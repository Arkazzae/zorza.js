// `scene=compat-lit`: the backend comparison fixture for lit surfaces (docs/development/plan-0.6.0.md, milestone 4),
// drawn the same on WebGPU and WebGL 2 (backend=webgpu|webgl2). No shadows: compat-shadows is its shadowed twin. Each term of the shading has a light of its own, so a disagreement can be narrowed down:
//   layer 0   a directional light, warm, from the upper right
//   layer 1   a point light between the spheres, on light channel 1 only: the box at the right (light mask 1) gets none
//   layer 2   a cool spot on the floor at the left
//   ambient   the hemisphere (viewer ambient=0 turns it off), and the studio environment (env=0)
// The viewer's `only=` keeps only the listed layers (only=0,2; only= none). The surfaces:
//   spheres   smooth and rough metal (the studio's cool highlight is towards −X, its warm one towards +Z: a cube face
//             uploaded in the wrong place or upside down moves them), a red dielectric, a textured one (base colour,
//             normal and ORM maps) and an emissive one whose normal map is placed on its own (MaterialDesc.normalUv)
//   panels    a normal-mapped panel and its mirror (scale −1, 1, 1: the tangent frame flips with the winding), a
//             lit alpha-tested grille and a lit blended veil
//   capsule   skinned, bending, with vertex colours, lit
//   uv1       with `uv1`, a panel at the right whose normal, ORM and emissive maps sample a secondary UV set turned a
//             quarter and repeated twice (MeshDesc.secondaryUv, MaterialDesc.secondaryUv), its base colour the primary

import * as mat34 from '../../src/core/math/mat34.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, capsule, finish, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, grille, ormRamp, rivetNormal, runes, uvGrid } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, srgb, type DemoScene } from './content.ts';
import { painted } from './scene-unlit.ts';

export async function buildCompatLitScene(keep: string | null = null, uv1 = false): Promise<DemoScene> {
  const c = contentBuilder();
  const [tFloor, tGrid, tNormal, tOrm, tRunes, tGrille] = (await Promise.all([
    bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [180, 172, 160], [96, 90, 82])),
    bitmapTexture('uv grid', 'baseColor', 256, uvGrid(256)),
    bitmapTexture('rivets.normal', 'normal', 256, rivetNormal(256, 4, 1.6)),
    bitmapTexture('rivets.orm', 'orm', 256, ormRamp(256, 4)),
    bitmapTexture('runes', 'emissive', 256, runes(256)),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 3)),
  ])).map(t => addTexture(c, t));

  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, normalTexture: tNormal, normalScale: 0.4, roughnessFactor: 0.8, uvScaleOffset: [4, 4, 0, 0] });
  const mMirror = addMaterial(c, { name: 'smooth metal', baseColorFactor: srgb(240, 236, 228), metallicFactor: 1, roughnessFactor: 0.08 });
  const mRough = addMaterial(c, { name: 'rough metal', baseColorFactor: srgb(220, 180, 120), metallicFactor: 1, roughnessFactor: 0.55 });
  const mRed = addMaterial(c, { name: 'red', baseColorFactor: srgb(200, 40, 30), roughnessFactor: 0.3 });
  const mTextured = addMaterial(c, { name: 'textured', baseColorTexture: tGrid, normalTexture: tNormal, ormTexture: tOrm, roughnessFactor: 1, metallicFactor: 1 });
  const mRunes = addMaterial(c, {
    name: 'runes', baseColorFactor: srgb(60, 56, 52), emissiveTexture: tRunes, emissiveFactor: [3, 2, 1.2], normalTexture: tNormal,
    normalUv: [0, 2, -2, 0, 0.25, 0], roughnessFactor: 0.5,
  });
  const mPanel = addMaterial(c, { name: 'rivet panel', baseColorTexture: tGrid, normalTexture: tNormal, roughnessFactor: 0.35 });
  const mGrille = addMaterial(c, { name: 'grille', baseColorTexture: tGrille, baseColorFactor: [1, 0.6, 0.25, 1], alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true, roughnessFactor: 0.5, metallicFactor: 0.5 });
  const mVeil = addMaterial(c, { name: 'veil', baseColorFactor: [0.3, 0.6, 1, 0.4], alphaMode: 'blend', doubleSided: true, roughnessFactor: 0.1 });
  const mWhite = addMaterial(c, { name: 'white', roughnessFactor: 0.6 });

  let b = builder(); plane(b, 14, 14, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });

  b = builder(); sphere(b, 0.45, 48, 32);
  const ball = addMesh(c, finish(b, 'sphere', { material: mMirror }));
  [mMirror, mRough, mRed, mTextured, mRunes].forEach((m, i) => addStatic(c, { mesh: ball, position: [-2.4 + i * 1.2, 0.45, 0.3], materials: [m] }));

  b = builder(); quad(b, 1.1, 1.1);
  const panel = addMesh(c, finish(b, 'panel', { material: mPanel }));
  addStatic(c, { mesh: panel, position: [-2.0, 1.75, -0.8] });
  addStatic(c, { mesh: panel, position: [-0.7, 1.75, -0.8], scale: [-1, 1, 1] });
  addStatic(c, { mesh: panel, position: [0.6, 1.75, -0.8], rotation: quatY(-0.3), materials: [mGrille] });
  b = builder(); quad(b, 2.6, 0.6);
  addStatic(c, { mesh: addMesh(c, finish(b, 'veil', { material: mVeil })), position: [-1.2, 0.5, 1.3] });

  if (uv1) {
    const mUv1 = addMaterial(c, {
      name: 'secondary uv', baseColorTexture: tGrid, normalTexture: tNormal, ormTexture: tOrm, emissiveTexture: tRunes,
      emissiveFactor: [1, 0.6, 0.3], roughnessFactor: 1, metallicFactor: 1, secondaryUv: ['normal', 'orm', 'emissive'],
    });
    // Four vertices in the order given, so the secondary set can be written beside them.
    const q = buildMesh({
      name: 'uv1 panel', positions: [-0.55, -0.55, 0, 0.55, -0.55, 0, 0.55, 0.55, 0, -0.55, 0.55, 0],
      normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3],
    });
    const secondary = Float32Array.of(0, 0, 0, 2, 2, 2, 2, 0);
    const mesh = { ...q, secondaryUv: new Uint8Array(secondary.buffer), submeshes: q.submeshes.map(sm => ({ ...sm, material: mUv1 })) };
    addStatic(c, { mesh: addMesh(c, mesh), position: [1.9, 1.75, -0.8] });
  }

  b = builder(); box(b, 0.8, 0.8, 0.8);
  // Light mask 1: channel 0 only, so the point light (channel 1) does not reach it.
  addStatic(c, { mesh: addMesh(c, finish(b, 'box', { material: mWhite })), position: [3.0, 0.4, -0.4], rotation: quatY(0.5), lightMask: 1 });

  b = builder(); capsule(b, 0.16, 1.2, 20, 24, true);
  const capsuleMesh = addMesh(c, painted(finish(b, 'capsule', { layout: 'skinned', material: mWhite }), (_x, y) => [1, 0.3 + 0.5 * y, 0.2, 1]));

  c.lights.push(
    { kind: 'directional', direction: [-0.5, -1, -0.6], color: [1, 0.92, 0.8], intensity: 2.2, layer: 0 },
    { kind: 'point', position: [0, 1.1, 1.2], color: [1, 0.6, 0.3], intensity: 6, range: 5, layer: 1, channels: 2 },
    { kind: 'spot', position: [-3.5, 3.5, 2.5], direction: [0.4, -1, -0.3], color: [0.5, 0.7, 1], intensity: 40, range: 9, innerAngle: 0.25, outerAngle: 0.45, layer: 2 },
  );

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
    options: { dynamicCapacity: 16, ambient: { intensity: 0.6, sky: [0.5, 0.6, 0.8], ground: [0.25, 0.2, 0.15] } },
    envIntensity: 1,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.25, distance: 7, target: [0, 0.8, 0] },
    setup(scene: Scene) {
      if (keep !== null) {
        const layers = new Set(keep.split(',').filter(s => s !== '').map(Number));
        for (let i = 0; i < 3; i++) scene.setLayerIntensity(i, layers.has(i) ? 1 : 0);
      }
      joints = scene.allocateJoints(3);
      bend = scene.spawn(capsuleMesh, { jointOffset: joints });
      scene.setPosition(bend, 2.2, 0, 1.2);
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
      lookAt(camera, 0.3, 2.4, 6.4, 0, 0.8, 0);
    },
  };
}
