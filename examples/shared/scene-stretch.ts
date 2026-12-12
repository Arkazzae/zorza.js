// `scene=stretch`: per-axis instance scale and mirrors (ARCHITECTURE §5, §15) in every path that draws them, under a
// shadowed spot light so the shadow pass draws the stretched shapes too. Every textured object carries a UV grid with
// a marker in one corner and a rivet normal map, so a mirror shows as a reversed marker and a wrong tangent frame as
// rivets lit from below.
//   back row     statics: a sphere stretched flat, a box mirrored and a double-sided panel mirrored, each placed once
//                (merged: the scale baked into their vertices; merge=0 draws them with the stretch twins instead, which
//                must give the same picture), and a column placed twice, stretched and mirrored (instanced: twins)
//   middle row   spawned instances of meshes SceneOptions.stretch lists: a box and a sphere uniform (ratios 1, drawn
//                through the stretch twin), stretched, mirrored on one axis and on three, and a box whose x scale
//                swings through 0 and back, changing its mirror state each time; a double-sided panel mirrored (its
//                back face lit as a back face)
//   front row    a skinned capsule stretched and mirrored, bending on two joints; a morphed sphere stretched while its
//                target swells it; attachments: a box on a stretched parent turned by 90° (exact), one on a mirrored
//                parent at a random angle (exact: a mirror of equal axes), one on a stretched parent at 30° (its
//                shear dropped, counted in stats.attachmentsSheared)
// A plain box and ball of meshes the scene does not list stand at the ends of the middle row, drawn by the pipelines
// they always had.

import * as mat34 from '../../src/core/math/mat34.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, capsule, cylinder, finish, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, rivetNormal, uvGrid } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, type DemoScene } from './content.ts';
import { squash, withTargets } from './scene-morph.ts';

export async function buildStretchScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const tFloor = addTexture(c, await bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [150, 146, 140], [110, 106, 100])));
  const tGrid = addTexture(c, await bitmapTexture('uv grid', 'baseColor', 256, uvGrid(256)));
  const tRivets = addTexture(c, await bitmapTexture('rivets', 'normal', 256, rivetNormal(256, 4, 2)));
  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.9, uvScaleOffset: [3, 3, 0, 0] });
  const mGrid = addMaterial(c, { name: 'grid', baseColorTexture: tGrid, normalTexture: tRivets, roughnessFactor: 0.45 });
  const mClay = addMaterial(c, { name: 'clay', baseColorFactor: [0.75, 0.42, 0.3, 1], roughnessFactor: 0.55 });
  const mSkin = addMaterial(c, { name: 'skin', baseColorTexture: tGrid, normalTexture: tRivets, roughnessFactor: 0.6 });
  const mPanel = addMaterial(c, { name: 'panel', baseColorTexture: tGrid, normalTexture: tRivets, doubleSided: true, alphaMode: 'mask', alphaCutoff: 0.3, roughnessFactor: 0.5 });

  let b = builder(); plane(b, 12, 9, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });
  // Statics placed once: merged, the per-axis scale and the mirror baked into their vertices.
  b = builder(); sphere(b, 0.5, 40, 28);
  const ball = addMesh(c, finish(b, 'ball', { material: mGrid }));
  addStatic(c, { mesh: addMesh(c, finish(b, 'flat ball', { material: mGrid })), position: [-3.6, 0.25, -2.4], rotation: quatY(0.5), scale: [2, 0.5, 1] });
  b = builder(); box(b, 0.8, 0.8, 0.8);
  const crate = addMesh(c, finish(b, 'crate', { material: mGrid }));
  addStatic(c, { mesh: addMesh(c, finish(b, 'mirrored crate', { material: mGrid })), position: [-1.8, 0.6, -2.6], rotation: quatY(-0.4), scale: [-1, 1.5, 1] });
  // A column placed twice: instanced, drawn with the stretch twins of its mesh, one mirrored.
  b = builder(); cylinder(b, 0.3, 1, 28, 1, 2);
  const column = addMesh(c, finish(b, 'column', { material: mGrid }));
  addStatic(c, { mesh: column, position: [0.2, 0, -2.8], scale: [1.4, 1.6, 0.6] });
  addStatic(c, { mesh: column, position: [1.5, 0, -2.6], rotation: quatY(0.9), scale: [0.8, 1.2, -1.8] });

  b = builder(); quad(b, 1.2, 0.9, 1);
  const panel = addMesh(c, finish(b, 'panel', { material: mPanel }));
  addStatic(c, { mesh: addMesh(c, finish(b, 'static panel', { material: mPanel })), position: [3.2, 0.6, -2.6], rotation: quatY(2.6), scale: [-1.2, 1, 1] });
  b = builder(); box(b, 0.8, 0.8, 0.8);
  const plainCrate = addMesh(c, finish(b, 'plain crate', { material: mGrid }));
  b = builder(); sphere(b, 0.5, 40, 28);
  const plainBall = addMesh(c, finish(b, 'plain ball', { material: mGrid }));
  b = builder(); capsule(b, 0.18, 1.3, 24, 28, true);
  const bendy = addMesh(c, finish(b, 'capsule', { layout: 'skinned', material: mSkin }));
  b = builder(); sphere(b, 0.5, 48, 32);
  const blob = addMesh(c, withTargets(b, finish(b, 'morph ball', { material: mClay }), [squash(0.45)], [0]));

  c.lights.push(
    { kind: 'spot', position: [0.8, 5.2, 3.2], direction: [-0.15, -1, -0.55], color: [1, 0.93, 0.82], intensity: 95, range: 14, innerAngle: 0.55, outerAngle: 0.9, layer: 0, castShadows: true },
    { kind: 'point', position: [-3.5, 2.6, 2.8], color: [0.6, 0.75, 1], intensity: 9, range: 10, layer: 0 },
  );

  let swing = 0, capsuleHandle = 0, jointBase = 0, morphed = 0, turning = 0;
  const j1 = mat34.create(), j2 = mat34.create(), k = mat34.create();
  const weights = new Float32Array(1);
  const rotZAbout = (out: Float32Array, angle: number, py: number): void => {
    const cs = Math.cos(angle), sn = Math.sin(angle);
    out[0] = cs; out[1] = -sn; out[2] = 0; out[3] = sn * py;
    out[4] = sn; out[5] = cs; out[6] = 0; out[7] = py * (1 - cs);
    out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0;
  };
  const y = (a: number): number[] => quatY(a);

  return {
    content: finishContent(c),
    options: { dynamicCapacity: 64, stretch: [crate, ball, panel, bendy, blob] },
    envIntensity: 0.3,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.3, distance: 9, target: [0, 0.7, -0.6] },
    setup(scene: Scene) {
      const place = (mesh: number, x: number, z: number, rot: number, s: number[] | null, height = 0.4): number => {
        const h = scene.spawn(mesh);
        const q = y(rot);
        if (s === null) scene.setTransform(h, x, height, z, q[0], q[1], q[2], q[3], 1);
        else scene.setTransformAxes(h, x, height, z, q[0], q[1], q[2], q[3], s[0], s[1], s[2]);
        return h;
      };
      // Middle row: unlisted, uniform, stretched, mirrored on one axis, mirrored on three (a point reflection), swinging.
      place(plainCrate, -5.2, 0, 0.3, null);
      place(plainBall, 5.6, 0.6, 0.5, null, 0.5);
      place(crate, -4, 0, 0.3, null);
      place(crate, -2.8, 0, 0.3, [1.6, 0.6, 1]);
      place(crate, -1.6, 0, 0.3, [-1, 1, 1]);
      place(ball, -0.4, 0, 0.5, null, 0.5);
      place(ball, 0.8, 0, 0.5, [1.8, 0.9, 0.7], 0.5);
      place(ball, 2.0, 0, 0.5, [-0.9, -0.9, -0.9], 0.5);
      swing = place(crate, 3.3, 0, -0.4, [1, 1, 1]);
      // A double-sided panel, mirrored, turned so its back faces the camera half the time.
      place(panel, 4.6, -0.2, 0.6, [-1.2, 1, 1], 0.6);
      // Front row: a skinned capsule stretched and mirrored; a morphed ball stretched.
      jointBase = scene.allocateJoints(3);
      capsuleHandle = scene.spawn(bendy, { jointOffset: jointBase });
      scene.setTransformAxes(capsuleHandle, -3.4, 0, 1.8, 0, 0, 0, 1, -1.3, 1, 1.6);
      morphed = scene.spawn(blob);
      scene.setTransformAxes(morphed, -1.8, 0.5, 1.8, 0, 0, 0, 1, 1.5, 1, 0.8);
      // Attachments: under a stretched parent turned by 90° (exact), under a mirror of equal axes at any angle (exact),
      // under a stretched parent at 30° (the shear dropped and counted).
      const parentA = place(crate, 0, 1.8, 0, [2, 0.5, 1]);
      const childA = scene.spawn(crate);
      scene.attach(childA, parentA, { offset: [0.25, 1.2, 0, 0.5, 0, 0, Math.SQRT1_2, Math.SQRT1_2] });
      const parentB = place(crate, 1.6, 1.8, 0.7, [-1, 1, 1]);
      const childB = scene.spawn(ball);
      const qb = [Math.sin(0.4) * 0.6, Math.sin(0.4) * 0.8, 0, Math.cos(0.4)];
      scene.attach(childB, parentB, { offset: [0.3, 0.9, 0, 0.6, qb[0], qb[1], qb[2], qb[3], 1, 0.6, 1] });
      const parentC = place(crate, 3.2, 1.8, 0, [2.2, 0.5, 0.5]);
      turning = parentC;
      const childC = scene.spawn(crate);
      scene.attach(childC, parentC, { offset: [0, 1.1, 0, 0.5, 0, 0, Math.sin(Math.PI / 12), Math.cos(Math.PI / 12)] });
    },
    update(scene: Scene, t: number) {
      // The swinging box: x scale through 0 to negative and back (its mirror state changes as it passes 0).
      scene.setScale(swing, Math.cos(t * 0.9), 1, 1);
      rotZAbout(j1, 0.35 * Math.sin(t * 1.2), 1.3 * 0.25);
      rotZAbout(k, 0.55 * Math.sin(t * 1.2 + 0.8), 1.3 * 0.6);
      mat34.mul(j2, j1, k);
      mat34.write(scene.joints, (jointBase + 1) * 12, j1);
      mat34.write(scene.joints, (jointBase + 2) * 12, j2);
      scene.markJoints(jointBase, 3);
      weights[0] = 0.5 + 0.5 * Math.sin(t * 1.7);
      scene.setMorphWeights(morphed, weights);
      // The parent of the sheared child turns, so its row is resolved (and counted in stats.attachmentsSheared) every frame.
      const q = y(0.3 * Math.sin(t * 0.7));
      scene.setTransformAxes(turning, 3.2, 0.4, 1.8, q[0], q[1], q[2], q[3], 2.2, 0.5, 0.5);
      void capsuleHandle;
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0.3, 3.4, 7.4, 0.2, 0.7, -0.4);
    },
  };
}
