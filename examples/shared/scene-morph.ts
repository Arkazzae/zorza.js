// `scene=morph`: meshes with morph targets (MeshDesc.morph, ARCHITECTURE §5–§7) in every path that draws them,
// under a shadowed spot light so the shadow pass draws the morphed shapes too:
//   left    a static sphere placed twice with fixed weights (squashed; squashed and dented): static instances,
//           never merged, blocks written once at scene build
//   middle  five spawned spheres whose two weights follow waves of their own (Scene.setMorphWeights every
//           frame): position and normal deltas, uploaded only for the blocks that change
//   right   a skinned capsule that bends on two joints while a morph target swells its middle: morph first,
//           then skin, as glTF orders them
// A plain box and the floor come first in the static vertex buffer, so a morphed mesh's vertices never start
// at its first vertex (the block header folds the mesh's first arena vertex into its delta base).

import * as mat34 from '../../src/core/math/mat34.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { MeshDesc, Scene } from '../../src/engine.ts';
import { box, builder, capsule, finish, plane, sphere, type MeshBuilder } from './mesh-gen.ts';
import { bitmapTexture, checker } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, type DemoScene } from './content.ts';

type V3 = [number, number, number];
/** A target: the position and normal delta of a vertex at weight 1, from its position and normal. */
type Target = (p: V3, n: V3) => { dp: V3; dn: V3 };

const SNORM = 32767;

/**
 * Gives `mesh` (made by finish from `b`) morph targets: position and normal deltas in the pack's layout (3 words per
 * target and vertex, snorm16 over each target's largest component), default weights, and the box around every
 * shape weights in [0, 1] give it, which culling needs.
 */
export function withTargets(b: MeshBuilder, mesh: MeshDesc, targets: Target[], weights: number[]): MeshDesc {
  const count = b.pos.length / 3;
  const deltas = new Int16Array(targets.length * count * 6);
  const scales: number[] = [];
  const lo = Array.from(mesh.aabbMin), hi = Array.from(mesh.aabbMax);
  const reachLo = new Float64Array(count * 3), reachHi = new Float64Array(count * 3);
  targets.forEach((target, t) => {
    const dps = new Float64Array(count * 3), dns = new Float64Array(count * 3);
    let sp = 0, sn = 0;
    for (let v = 0; v < count; v++) {
      const p: V3 = [b.pos[v * 3], b.pos[v * 3 + 1], b.pos[v * 3 + 2]], n: V3 = [b.nrm[v * 3], b.nrm[v * 3 + 1], b.nrm[v * 3 + 2]];
      const { dp, dn } = target(p, n);
      for (let c = 0; c < 3; c++) {
        dps[v * 3 + c] = dp[c]; dns[v * 3 + c] = dn[c];
        sp = Math.max(sp, Math.abs(dp[c])); sn = Math.max(sn, Math.abs(dn[c]));
        reachLo[v * 3 + c] += Math.min(0, dp[c]); reachHi[v * 3 + c] += Math.max(0, dp[c]);
      }
    }
    sp = Math.fround(sp); sn = Math.fround(sn);
    scales.push(sp, sn, 0);
    for (let v = 0; v < count; v++) {
      const o = (t * count + v) * 6;
      for (let c = 0; c < 3; c++) {
        deltas[o + c] = sp > 0 ? Math.round(Math.max(-1, Math.min(1, dps[v * 3 + c] / sp)) * SNORM) : 0;
        deltas[o + 3 + c] = sn > 0 ? Math.round(Math.max(-1, Math.min(1, dns[v * 3 + c] / sn)) * SNORM) : 0;
      }
    }
  });
  for (let v = 0; v < count; v++) {
    for (let c = 0; c < 3; c++) {
      lo[c] = Math.min(lo[c], b.pos[v * 3 + c] + reachLo[v * 3 + c]);
      hi[c] = Math.max(hi[c], b.pos[v * 3 + c] + reachHi[v * 3 + c]);
    }
  }
  return {
    ...mesh,
    morph: { targetCount: targets.length, attributes: 2, deltas: new Uint8Array(deltas.buffer), scales, weights },
    boundsMin: lo, boundsMax: hi,
  };
}

const len = (x: number, y: number, z: number): number => Math.hypot(x, y, z) || 1;

/** Squashes along y by `s` (an ellipsoid of a sphere); the exact normal of the squashed shape. */
export const squash = (s: number): Target => (p, n) => {
  const nx = n[0], ny = n[1] / s, nz = n[2], l = len(nx, ny, nz);
  return { dp: [0, p[1] * (s - 1), 0], dn: [nx / l - n[0], ny / l - n[1], nz / l - n[2]] };
};

/** A dent pushed in along the normal around `c`; the normal is left as it is. */
const dent = (c: V3, radius: number, depth: number): Target => (p, n) => {
  const d2 = ((p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2) / (radius * radius);
  const k = -depth * Math.exp(-d2 * 3);
  return { dp: [n[0] * k, n[1] * k, n[2] * k], dn: [0, 0, 0] };
};

/** A swelling of a capsule's middle (height h), radial. */
const swell = (h: number, amount: number): Target => (p) => {
  const k = amount * Math.max(0, Math.sin(Math.PI * Math.min(1, Math.max(0, p[1] / h))));
  const r = Math.hypot(p[0], p[2]) || 1;
  return { dp: [(p[0] / r) * k, 0, (p[2] / r) * k], dn: [0, 0, 0] };
};

export async function buildMorphScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const tFloor = addTexture(c, await bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [150, 146, 140], [110, 106, 100])));
  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.9, uvScaleOffset: [3, 3, 0, 0] });
  const mClay = addMaterial(c, { name: 'clay', baseColorFactor: [0.75, 0.42, 0.3, 1], roughnessFactor: 0.55 });
  const mSteel = addMaterial(c, { name: 'steel', baseColorFactor: [0.8, 0.82, 0.86, 1], roughnessFactor: 0.3, metallicFactor: 1 });
  const mSkin = addMaterial(c, { name: 'skin', baseColorFactor: [0.35, 0.6, 0.85, 1], roughnessFactor: 0.6 });

  let b = builder(); plane(b, 9, 6, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });
  b = builder(); box(b, 0.5, 0.5, 0.5);
  addStatic(c, { mesh: addMesh(c, finish(b, 'plain box', { material: mSteel })), position: [-3.4, 0.25, 1.2], rotation: quatY(0.4) });

  b = builder(); sphere(b, 0.5, 48, 32);
  const ball = addMesh(c, withTargets(b, finish(b, 'morph sphere', { material: mClay }), [squash(0.45), dent([0.3, 0.2, 0.35], 0.3, 0.25)], [0, 0]));
  // Static, with fixed weights: squashed, and squashed and dented.
  addStatic(c, { mesh: ball, position: [-2.6, 0.5, -0.6], morphWeights: [0.8, 0] });
  addStatic(c, { mesh: ball, position: [-1.4, 0.5, -1.2], rotation: quatY(-0.6), morphWeights: [0.4, 1], materials: [mSteel] });

  b = builder(); capsule(b, 0.18, 1.3, 24, 28, true);
  const bendy = addMesh(c, withTargets(b, finish(b, 'morph capsule', { layout: 'skinned', material: mSkin }), [swell(1.3, 0.16)], [0]));

  c.lights.push(
    { kind: 'spot', position: [0.6, 4.8, 2.8], direction: [-0.15, -1, -0.5], color: [1, 0.92, 0.8], intensity: 80, range: 12, innerAngle: 0.5, outerAngle: 0.85, layer: 0, castShadows: true },
    { kind: 'point', position: [-3, 2.4, 2.4], color: [0.6, 0.75, 1], intensity: 8, range: 9, layer: 0 },
  );

  const balls: number[] = [];
  const weights = new Float32Array(2);
  let capsuleHandle = 0, jointBase = 0;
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
    orbit: { yaw: 0, pitch: 0.25, distance: 7.5, target: [0, 0.7, -0.3] },
    setup(scene: Scene) {
      for (let i = 0; i < 5; i++) {
        const h = scene.spawn(ball, i === 2 ? { morphWeights: [0.5, 0.5], materials: [mSteel] } : {});
        scene.setPosition(h, -0.4 + i * 0.75, 0.5, 0.6 + (i % 2) * 0.5);
        balls.push(h);
      }
      jointBase = scene.allocateJoints(3);
      capsuleHandle = scene.spawn(bendy, { jointOffset: jointBase });
      scene.setPosition(capsuleHandle, 0.9, 0, -2.2);
    },
    update(scene: Scene, t: number) {
      // The middle ball keeps the weights it was spawned with: its block is never uploaded again.
      for (let i = 0; i < balls.length; i++) {
        if (i === 2) continue;
        weights[0] = 0.5 + 0.5 * Math.sin(t * 1.3 + i);
        weights[1] = Math.max(0, Math.sin(t * 0.9 + i * 1.7));
        scene.setMorphWeights(balls[i], weights);
      }
      rotZAbout(j1, 0.35 * Math.sin(t * 1.2), 1.3 * 0.25);
      rotZAbout(k, 0.55 * Math.sin(t * 1.2 + 0.8), 1.3 * 0.6);
      mat34.mul(j2, j1, k);
      mat34.write(scene.joints, (jointBase + 1) * 12, j1);
      mat34.write(scene.joints, (jointBase + 2) * 12, j2);
      scene.markJoints(jointBase, 3);
      weights[0] = 0.5 + 0.5 * Math.sin(t * 2.1);
      scene.setMorphWeights(capsuleHandle, weights, 0);
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 2.6, 5.8, 0, 0.6, -0.3);
    },
  };
}
