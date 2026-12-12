// `scene=unlit`: unlit materials (KHR_materials_unlit) and vertex colours
// (glTF COLOR_0 in uv.zw), drawn with every pipeline state the extended forward
// module serves (ARCHITECTURE §6), under a shadowed spot light so the shadow
// pass draws them too:
//   back row   unlit on static geometry: opaque textured, mask (grille,
//              double-sided), blended, untextured; the grille casts the
//              shadow of its holes like any mask material
//   middle row vertex colours: a lit sphere (merged static), a lit box with a
//              material that places its normal map on its own (the placed
//              extended module), an unlit box, a blended unlit quad whose
//              colours carry alpha
//   front      spawned: four instances of a coloured, unlit sphere (one
//              draw), a skinned capsule with vertex colours, lit, bending,
//              and the same capsule unlit
// Every object is lit or shadowed differently from its neighbours, so the
// picture shows at a glance which surfaces ignore the light.

import * as mat34 from '../../src/core/math/mat34.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { MeshDesc, Scene } from '../../src/engine.ts';
import { box, builder, capsule, finish, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, grille, rivetNormal, uvGrid } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatX, quatY, type DemoScene } from './content.ts';

/**
 * Writes vertex colours into a mesh's uv.zw (bytes 4–7 of the uv attribute, ARCHITECTURE §5) and marks it,
 * as the packer does for COLOR_0: `color` maps a dequantised position to linear RGBA in [0, 1].
 */
export function painted(mesh: MeshDesc, color: (x: number, y: number, z: number) => number[]): MeshDesc {
  const stride = mesh.layout === 'skinned' ? 32 : 24;
  const vertices = mesh.vertices.slice();
  const dv = new DataView(vertices.buffer);
  for (let v = 0; v < mesh.vertexCount; v++) {
    const p = [0, 1, 2].map(c => mesh.aabbMin[c] + (dv.getUint16(v * stride + c * 2, true) / 65535) * (mesh.aabbMax[c] - mesh.aabbMin[c]));
    const rgba = color(p[0], p[1], p[2]);
    for (let c = 0; c < 4; c++) vertices[v * stride + 20 + c] = Math.round(Math.min(1, Math.max(0, rgba[c] ?? 1)) * 255);
  }
  return { ...mesh, vertices, vertexColors: true };
}

/** A hue around the y axis and a brightness up it: what a coloured shape shows of its colours. */
const rainbow = (x: number, y: number, z: number, top: number): number[] => {
  const h = Math.atan2(z, x) / (2 * Math.PI) + 0.5;
  const k = Math.min(1, Math.max(0.15, y / top));
  return [0, 1, 2].map(i => k * (0.5 + 0.5 * Math.cos(2 * Math.PI * (h - i / 3)))).concat(1);
};

export async function buildUnlitScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tGrid, tGrille, tNormal, tFloor] = (await Promise.all([
    bitmapTexture('uv grid', 'baseColor', 256, uvGrid(256)),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 3)),
    bitmapTexture('rivets.normal', 'normal', 256, rivetNormal(256, 3, 2.5)),
    bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [150, 146, 140], [110, 106, 100])),
  ])).map(t => addTexture(c, t));

  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.9, uvScaleOffset: [3, 3, 0, 0] });
  const mUnlitTex = addMaterial(c, { name: 'unlit textured', unlit: true, baseColorTexture: tGrid, normalTexture: tNormal });
  const mUnlitMask = addMaterial(c, { name: 'unlit grille', unlit: true, baseColorTexture: tGrille, baseColorFactor: [1, 0.55, 0.2, 1], alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true });
  const mUnlitBlend = addMaterial(c, { name: 'unlit glass', unlit: true, baseColorFactor: [0.2, 0.6, 1, 0.45], alphaMode: 'blend', doubleSided: true });
  const mUnlitFlat = addMaterial(c, { name: 'unlit flat', unlit: true, baseColorFactor: [0.9, 0.12, 0.35, 1], emissiveFactor: [5, 5, 5] });
  const mLit = addMaterial(c, { name: 'lit white', roughnessFactor: 0.45 });
  const mLitPlaced = addMaterial(c, {
    name: 'lit, normal placed', baseColorTexture: tGrid, normalTexture: tNormal, roughnessFactor: 0.5,
    normalUv: affineOfTransform({ offset: [0, 0], rotation: Math.PI / 5, scale: [2, 2] }),
  });
  const mUnlitWhite = addMaterial(c, { name: 'unlit white', unlit: true });
  const mUnlitClear = addMaterial(c, { name: 'unlit white, blended', unlit: true, alphaMode: 'blend', doubleSided: true });
  const mSkin = addMaterial(c, { name: 'skin', roughnessFactor: 0.6 });

  let b = builder(); plane(b, 9, 6, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });

  // Back row: unlit on static geometry.
  b = builder(); quad(b, 1.2, 1.2);
  const panel = addMesh(c, finish(b, 'panel', { material: mUnlitTex }));
  addStatic(c, { mesh: panel, position: [-2.4, 1.3, -1.8] });
  addStatic(c, { mesh: panel, position: [-0.8, 1.3, -1.8], materials: [mUnlitMask], rotation: quatY(0.4) });
  addStatic(c, { mesh: panel, position: [0.8, 1.3, -1.8], materials: [mUnlitBlend], rotation: quatY(-0.3) });
  b = builder(); sphere(b, 0.5, 32, 20);
  addStatic(c, { mesh: addMesh(c, finish(b, 'flat sphere', { material: mUnlitFlat })), position: [2.4, 1.0, -1.8] });
  // The grille again, lying flat above the floor: its holes must show in the shadow it casts.
  addStatic(c, { mesh: panel, position: [-0.8, 1.9, 0.1], rotation: quatX(-Math.PI / 2), materials: [mUnlitMask] });

  // Middle row: vertex colours.
  b = builder(); sphere(b, 0.45, 40, 28);
  const colorSphere = addMesh(c, painted(finish(b, 'colour sphere', { material: mLit }), (x, y, z) => rainbow(x, y + 0.45, z, 0.9)));
  addStatic(c, { mesh: colorSphere, position: [-2.4, 0.45, 0] });
  b = builder(); box(b, 0.8, 0.8, 0.8, 4, 1);
  const colorBox = painted(finish(b, 'colour box', { material: mLitPlaced }), (x, y, z) => [x + 0.5, y + 0.5, z + 0.5, 1]);
  const boxMesh = addMesh(c, colorBox);
  addStatic(c, { mesh: boxMesh, position: [0.6, 0.4, 0], rotation: quatY(0.5) });
  addStatic(c, { mesh: boxMesh, position: [1.7, 0.4, 0.3], rotation: quatY(-0.4), materials: [mUnlitWhite] });
  b = builder(); quad(b, 1, 1);
  const veil = addMesh(c, painted(finish(b, 'colour veil', { material: mUnlitClear }), (x, y) => [x + 0.5, 0.3, 1 - (x + 0.5), 0.15 + 0.7 * (y + 0.5)]));
  addStatic(c, { mesh: veil, position: [3.2, 0.9, 0.4], rotation: quatY(-0.6) });

  // Front: spawned.
  b = builder(); sphere(b, 0.22, 24, 16);
  const ball = addMesh(c, painted(finish(b, 'colour ball', { material: mUnlitWhite }), (x, y, z) => rainbow(x, y + 0.22, z, 0.44)));
  b = builder(); capsule(b, 0.16, 1.2, 20, 24, true);
  const capsuleMesh = addMesh(c, painted(finish(b, 'colour capsule', { layout: 'skinned', material: mSkin }), (x, y, z) => rainbow(x, y, z, 1.2)));

  c.lights.push(
    { kind: 'spot', position: [1.2, 4.6, 2.6], direction: [-0.25, -1, -0.45], color: [1, 0.9, 0.78], intensity: 70, range: 12, innerAngle: 0.5, outerAngle: 0.8, layer: 0, castShadows: true },
    { kind: 'point', position: [-3.2, 2.2, 2.2], color: [0.6, 0.75, 1], intensity: 10, range: 9, layer: 0 },
  );

  const balls: number[] = [];
  let caps = [0, 0], jointBase = [0, 0];
  const j1 = mat34.create(), j2 = mat34.create(), k = mat34.create();
  const rotZAbout = (out: Float32Array, angle: number, py: number): void => {
    const cs = Math.cos(angle), sn = Math.sin(angle);
    out[0] = cs; out[1] = -sn; out[2] = 0; out[3] = sn * py;
    out[4] = sn; out[5] = cs; out[6] = 0; out[7] = py * (1 - cs);
    out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0;
  };

  return {
    content: finishContent(c),
    options: { dynamicCapacity: 16 },
    envIntensity: 0.3,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.25, distance: 7.5, target: [0, 0.9, -0.3] },
    setup(scene: Scene) {
      for (let i = 0; i < 4; i++) {
        const h = scene.spawn(ball);
        scene.setPosition(h, -1.5 + i * 0.6, 0.22, 1.5);
        balls.push(h);
      }
      jointBase = [scene.allocateJoints(3), scene.allocateJoints(3)];
      caps = [scene.spawn(capsuleMesh, { jointOffset: jointBase[0] }), scene.spawn(capsuleMesh, { jointOffset: jointBase[1], materials: [mUnlitWhite] })];
      scene.setPosition(caps[0], 1.4, 0, 1.6);
      scene.setPosition(caps[1], 2.3, 0, 1.6);
      scene.envIntensity = 0.3;
    },
    update(scene: Scene, t: number) {
      for (let s = 0; s < 2; s++) {
        rotZAbout(j1, 0.3 * Math.sin(t * 1.5 + s), 1.2 * 0.25);
        rotZAbout(k, 0.5 * Math.sin(t * 1.5 + s + 0.8), 1.2 * 0.6);
        mat34.mul(j2, j1, k);
        mat34.write(scene.joints, (jointBase[s] + 1) * 12, j1);
        mat34.write(scene.joints, (jointBase[s] + 2) * 12, j2);
        scene.markJoints(jointBase[s], 3);
      }
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 2.6, 5.6, 0, 0.8, -0.3);
    },
  };
}
