// `scene=additive`: additive materials (MaterialDesc.alphaMode 'additive', ARCHITECTURE §7) in every pipeline state they
// use, over a bright and a dark background, under a shadowed spot light:
//   backdrop    two unlit panels, a mid grey one on the left and a near-black one on the right; their seam runs down
//               the middle of everything below
//   colours     red, green and blue puffs (unlit, a soft round texture whose alpha scales the light) overlapping as
//               three circles, once over each panel: the overlaps are yellow, cyan, magenta and white, the sums
//   fire        a column of static orange puffs on the seam, fading upwards through their tints, partly behind a
//               spawned blue glass pane (blended): static blend bundles draw before the spawned blended items, so the
//               puffs behind the pane are seen through it, and the spawned list sorts the pane, the sparks in front of
//               it and the two puffs drifting behind it far to near
//   sparks      spawned unlit additive balls rising from the fire and fading out (the dynamic path, tint alpha)
//   lit         two overlapping lit additive spheres and a lit additive skinned capsule beside an opaque sphere: only
//               the opaque one casts a shadow
//   far         puffs at 30 and 40 m, over the dark clear colour and over a far grey panel: with fog=1 they fade out,
//               never towards the fog colour
// URL: fog=1 builds it with the viewer's fog (density 0.03).

import type { Instance } from '../../src/scene/instance.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { builder, capsule, finish, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, type Pixel } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, type DemoScene } from './content.ts';

/** A soft round puff: white, its alpha falling from 1 at the centre to 0 at the rim (smoothstep of the radius). */
function puff(size: number): Pixel {
  return (x, y, o, i) => {
    const dx = (x + 0.5) / size * 2 - 1, dy = (y + 0.5) / size * 2 - 1;
    const t = Math.min(1, Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy)));
    o[i] = o[i + 1] = o[i + 2] = 255;
    o[i + 3] = Math.round(255 * t * t * (3 - 2 * t));
  };
}

const SPARKS = 18;

export async function buildAdditiveScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tFloor, tPuff] = await Promise.all([
    bitmapTexture('floor', 'color', 256, checker(8, 256, [70, 68, 64], [52, 50, 47])),
    bitmapTexture('puff', 'color', 128, puff(128)),
  ].map(p => p.then(t => addTexture(c, t))));

  const mFloor = addMaterial(c, { name: 'floor', colorTexture: tFloor, roughness: 0.9, uvScaleOffset: [4, 4, 0, 0] });
  const mBright = addMaterial(c, { name: 'bright backdrop', unlit: true, color: [0.42, 0.42, 0.42] });
  const mDark = addMaterial(c, { name: 'dark backdrop', unlit: true, color: [0.004, 0.004, 0.005] });
  const puffOf = (name: string, rgb: number[]): number => addMaterial(c, {
    name, unlit: true, colorTexture: tPuff, color: rgb, alphaMode: 'additive', doubleSided: true,
  });
  const mRed = puffOf('red puff', [0.9, 0, 0]), mGreen = puffOf('green puff', [0, 0.9, 0]), mBlue = puffOf('blue puff', [0, 0, 0.9]);
  const mFire = puffOf('fire puff', [2.2, 0.75, 0.18]);
  const mSpark = addMaterial(c, { name: 'spark', unlit: true, color: [4, 2.2, 0.6], alphaMode: 'additive' });
  const mLitAdd = addMaterial(c, { name: 'lit additive', color: [0.45, 0.7, 1], alpha: 0.75, roughness: 0.3, alphaMode: 'additive' });
  const mOpaque = addMaterial(c, { name: 'opaque reference', color: [0.75, 0.72, 0.68], roughness: 0.4 });
  const mGlass = addMaterial(c, { name: 'blue glass', color: [0.1, 0.3, 0.9], alpha: 0.45, roughness: 0.1, alphaMode: 'blend', doubleSided: true });

  let b = builder(); plane(b, 14, 14, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })) });
  b = builder(); quad(b, 4, 3.4);
  const panel = addMesh(c, finish(b, 'backdrop', { material: mBright }));
  addStatic(c, { mesh: panel, position: [-2, 1.7, -3] });
  addStatic(c, { mesh: panel, position: [2, 1.7, -3], materials: [mDark] });

  b = builder(); quad(b, 1, 1);
  const puffMesh = addMesh(c, finish(b, 'puff', { material: mFire }));
  // The three colours as overlapping circles, once over each panel.
  for (const x of [-1.9, 1.9]) {
    addStatic(c, { mesh: puffMesh, position: [x, 2.55, -2.4], scale: 1.3, materials: [mRed] });
    addStatic(c, { mesh: puffMesh, position: [x - 0.38, 1.9, -2.4], scale: 1.3, materials: [mGreen] });
    addStatic(c, { mesh: puffMesh, position: [x + 0.38, 1.9, -2.4], scale: 1.3, materials: [mBlue] });
  }
  // The fire on the seam: overlapping puffs, larger and fainter as they rise.
  for (let k = 0; k < 5; k++) {
    addStatic(c, {
      mesh: puffMesh, position: [0.06 * Math.sin(k * 2.1), 0.45 + k * 0.36, -1.4 + 0.02 * k], scale: 0.8 + 0.16 * k,
      tint: [1, 1, 1, 1 - 0.17 * k],
    });
  }

  // Lit additive spheres overlapping, and the opaque one beside them.
  b = builder(); sphere(b, 0.42, 40, 28);
  const ball = addMesh(c, finish(b, 'ball', { material: mLitAdd }));
  addStatic(c, { mesh: ball, position: [-2.75, 0.62, 0.2] });
  addStatic(c, { mesh: ball, position: [-2.2, 0.62, 0.35] });
  addStatic(c, { mesh: ball, position: [2.6, 0.62, 0.2], materials: [mOpaque] });
  b = builder(); capsule(b, 0.2, 0.9, 20, 16, true);
  const capsuleMesh = addMesh(c, finish(b, 'capsule', { layout: 'skinned', material: mLitAdd }));

  // Far puffs, scaled with their distance: over the dark clear colour, and over a far grey panel.
  b = builder(); quad(b, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'far panel', { material: mBright })), position: [8, 16, -46], scale: 10 });
  for (const [x, y, z, s] of [[-4, 13, -30, 6], [6.5, 15.5, -40, 7], [10, 12, -40, 5]]) {
    addStatic(c, { mesh: puffMesh, position: [x, y, z], scale: s });
  }

  b = builder(); sphere(b, 0.055, 12, 8);
  const sparkMesh = addMesh(c, finish(b, 'spark', { material: mSpark }));

  c.lights.push(
    { kind: 'spot', position: [0.8, 5, 3.2], direction: [-0.12, -1, -0.55], color: [1, 0.92, 0.8], intensity: 90, range: 14, innerAngle: 0.5, outerAngle: 0.85, layer: 0, castShadows: true },
    { kind: 'point', position: [-2.4, 1.6, 1.4], color: [0.7, 0.8, 1], intensity: 6, range: 6, layer: 0 },
  );

  const fade = [1, 1, 1, 1];
  const sparks = new Array<Instance>(SPARKS);
  const drift: Instance[] = [];
  let capsuleHandle: Instance, jointBase = 0;
  return {
    content: finishContent(c),
    options: { dynamicCapacity: 32 },
    envIntensity: 0.25,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.04, distance: 8, target: [0, 1.7, -1.5] },
    setup(scene: Scene) {
      for (let i = 0; i < SPARKS; i++) sparks[i] = scene.add(sparkMesh);
      // Two spawned puffs drifting over the seam, at full and at half strength (tint alpha).
      drift[0] = scene.add(puffMesh, { materials: [mFire] });
      drift[1] = scene.add(puffMesh, { materials: [mBlue], tint: [1, 1, 1, 0.5] });
      // The blended pane, in front of the lower half of the fire and behind the sparks: spawned, so it sorts with them.
      const pane = scene.add(puffMesh, { materials: [mGlass] });
      pane.position.set(0, 0.65, -0.95);
      pane.scale = 1.1;
      // A skinned lit additive capsule among the lit spheres (the skinned layout's variant).
      jointBase = scene.allocateJoints(3);
      capsuleHandle = scene.add(capsuleMesh, { jointOffset: jointBase });
      capsuleHandle.position.set(-1.65, 0.2, 0.25);
      capsuleHandle.quaternion.set(0, Math.sin(0.3), 0, Math.cos(0.3));
      scene.envIntensity = 0.25;
    },
    update(_scene: Scene, t: number) {
      for (let i = 0; i < SPARKS; i++) {
        const phase = i / SPARKS, h = (t * 0.45 + phase) % 1, a = phase * Math.PI * 6 + t * 1.7;
        sparks[i].position.set(0.32 * Math.sin(a) * (0.4 + h), 0.25 + 2.4 * h, -0.55 + 0.22 * Math.cos(a));
        fade[3] = 1 - h;
        sparks[i].tint = fade;
      }
      drift[0].position.set(0.9 * Math.sin(t * 0.5), 2.45, -2.0);
      drift[0].scale = 0.9;
      drift[1].position.set(-0.9 * Math.sin(t * 0.5), 2.7, -1.95);
      drift[1].scale = 1.1;
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 2.0, 6.4, 0, 1.9, -3);
    },
  };
}
