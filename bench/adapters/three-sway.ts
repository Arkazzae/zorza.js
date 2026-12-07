// S16 `sway` on three.js (WebGPU): the cards as one InstancedMesh with a MeshStandardNodeMaterial whose positionNode
// adds the sway of sway-scene.ts in each card's own space. three's shadow pass copies the object material's
// positionNode onto its shadow material (Renderer._getShadowNodes falls back to positionNode) and keeps the map's
// alpha test, so the shadows follow the deformation and are cut out by the leaf.
//
// In a positionNode, positionLocal already has the instance matrix applied (NodeMaterial.setupPosition), so the
// offset is computed from positionGeometry and turned into the InstancedMesh's space with the card's own rotation and
// scale. The scene's cards turn about y alone, so one per-instance vec4 carries them: (phase, amp, cos yaw · scale,
// sin yaw · scale). The time is a uniform set from the frame index, so a seek reproduces the pose.

import { trsToMat4 } from '../shared/math.ts';
import { SWAY, swayTime } from '../shared/sway-scene.ts';
import type { Scene } from '../shared/types.ts';

export interface ThreeSway {
  sync(frame: number): void;
  readonly note: string;
}

/** `geometry`: the card's BufferGeometry (its own; it gets the per-instance attribute). `base`: the scene's foliage material. */
export function bindThreeSway(THREE: any, scene3: any, s: Scene, geometry: any, base: any, webgpu: boolean): ThreeSway {
  if (!webgpu) throw new Error('sway: the three.js row is WebGPU (positionNode); three-webgl is not wired');
  const sway = s.sway!, TSL = THREE.TSL;
  const mesh = new THREE.InstancedMesh(geometry, null, sway.count);
  for (let k = 0; k < sway.count; k++) trsToMat4(sway.trs, k * 8, mesh.instanceMatrix.array, k * 16);
  mesh.instanceMatrix.needsUpdate = true;
  const material = new THREE.MeshStandardNodeMaterial({
    color: base.color, roughness: base.roughness, metalness: base.metalness, map: base.map, alphaTest: base.alphaTest,
  });
  const time = TSL.uniform(0);
  if (sway.deform) {
    const data = new Float32Array(sway.count * 4);
    for (let k = 0; k < sway.count; k++) {
      const o = k * 8, scale = sway.trs[o + 3], qy = sway.trs[o + 5], qw = sway.trs[o + 7];
      data[k * 4] = sway.phase[k]; data[k * 4 + 1] = sway.amp[k];
      data[k * 4 + 2] = (qw * qw - qy * qy) * scale; data[k * 4 + 3] = 2 * qw * qy * scale;
    }
    geometry.setAttribute('sway', new THREE.InstancedBufferAttribute(data, 4));
    const sw = TSL.attribute('sway', 'vec4');
    const h = TSL.positionGeometry.y.div(SWAY.height);
    const ox = TSL.sin(sw.x.add(time.mul(SWAY.freqX))).mul(sw.y).mul(h.mul(h));
    const oz = TSL.cos(sw.x.mul(SWAY.phaseZ).add(time.mul(SWAY.freqZ))).mul(sw.y).mul(SWAY.scaleZ).mul(h.mul(h));
    // A turn by yaw about y takes (x, 0, z) to (x cos + z sin, 0, −x sin + z cos); the scale rides on cos and sin.
    material.positionNode = TSL.positionLocal.add(TSL.vec3(ox.mul(sw.z).add(oz.mul(sw.w)), 0, oz.mul(sw.z).sub(ox.mul(sw.w))));
  }
  mesh.material = material;
  const shadows = s.shadowLighting?.enabled === true;
  mesh.castShadow = shadows; mesh.receiveShadow = shadows;
  // One draw for the whole field, which the camera always sees part of.
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  scene3.add(mesh);
  return {
    sync(frame) { time.value = swayTime(frame); },
    note: sway.deform
      ? 'sway: one InstancedMesh, MeshStandardNodeMaterial positionNode (card space from positionGeometry, per-instance vec4), the shadow pass takes the same positionNode'
      : 'hook=0: the same InstancedMesh without a positionNode',
  };
}
