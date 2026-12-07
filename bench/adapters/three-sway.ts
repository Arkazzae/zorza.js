// S16 `sway` on three.js (WebGPU): the cards as InstancedMeshes (one a 16 m chunk) with a MeshStandardNodeMaterial whose positionNode
// adds the sway of sway-scene.ts in each card's own space. three's shadow pass copies the object material's
// positionNode onto its shadow material (Renderer._getShadowNodes falls back to positionNode) and keeps the map's
// alpha test, so the shadows follow the deformation and are cut out by the leaf.
//
// In a positionNode, positionLocal already has the instance matrix applied (NodeMaterial.setupPosition), so the
// offset is computed from positionGeometry and turned into the InstancedMesh's space with the card's own rotation and
// scale. The scene's cards turn about y alone, so one per-instance vec4 carries them: (phase, amp, cos yaw · scale,
// sin yaw · scale). The time is a uniform set from the frame index, so a seek reproduces the pose.

import { trsToMat4 } from '../shared/math.ts';
import { SWAY, SWAY_MAX_DISPLACEMENT, swayGroups, swayTime } from '../shared/sway-scene.ts';
import type { Scene } from '../shared/types.ts';

export interface ThreeSway {
  sync(frame: number): void;
  readonly note: string;
}

/** `geometry`: the card's BufferGeometry (its own; it gets the per-instance attribute). `base`: the scene's foliage material. */
export function bindThreeSway(THREE: any, scene3: any, s: Scene, geometry: any, base: any, webgpu: boolean): ThreeSway {
  if (!webgpu) throw new Error('sway: the three.js row is WebGPU (positionNode); three-webgl is not wired');
  const sway = s.sway!, TSL = THREE.TSL;
  const material = new THREE.MeshStandardNodeMaterial({
    color: base.color, roughness: base.roughness, metalness: base.metalness, map: base.map, alphaTest: base.alphaTest,
  });
  const time = TSL.uniform(0);
  if (sway.deform) {
    const sw = TSL.attribute('sway', 'vec4');
    const h = TSL.positionGeometry.y.div(SWAY.height);
    const ox = TSL.sin(sw.x.add(time.mul(SWAY.freqX))).mul(sw.y).mul(h.mul(h));
    const oz = TSL.cos(sw.x.mul(SWAY.phaseZ).add(time.mul(SWAY.freqZ))).mul(sw.y).mul(SWAY.scaleZ).mul(h.mul(h));
    // A turn by yaw about y takes (x, 0, z) to (x cos + z sin, 0, −x sin + z cos); the scale rides on cos and sin.
    material.positionNode = TSL.positionLocal.add(TSL.vec3(ox.mul(sw.z).add(oz.mul(sw.w)), 0, oz.mul(sw.z).sub(ox.mul(sw.w))));
  }
  const shadows = s.shadowLighting?.enabled === true;
  // One InstancedMesh a chunk (swayGroups: Zorza's static chunks), culled by its bounding sphere, widened by how far a
  // card's tip sways.
  const groups = swayGroups(sway, s.chunkSize);
  for (const group of groups) {
    const g = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'uv']) g.setAttribute(name, geometry.getAttribute(name));
    g.setIndex(geometry.getIndex());
    const mesh = new THREE.InstancedMesh(g, material, group.length);
    let largest = 0;
    for (let i = 0; i < group.length; i++) {
      trsToMat4(sway.trs, group[i] * 8, mesh.instanceMatrix.array, i * 16);
      largest = Math.max(largest, sway.trs[group[i] * 8 + 3]);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (sway.deform) {
      const data = new Float32Array(group.length * 4);
      for (let i = 0; i < group.length; i++) {
        const k = group[i], o = k * 8, scale = sway.trs[o + 3], qy = sway.trs[o + 5], qw = sway.trs[o + 7];
        data[i * 4] = sway.phase[k]; data[i * 4 + 1] = sway.amp[k];
        data[i * 4 + 2] = (qw * qw - qy * qy) * scale; data[i * 4 + 3] = 2 * qw * qy * scale;
      }
      g.setAttribute('sway', new THREE.InstancedBufferAttribute(data, 4));
    }
    mesh.computeBoundingSphere();
    mesh.boundingSphere.radius += SWAY_MAX_DISPLACEMENT * largest;
    mesh.castShadow = shadows; mesh.receiveShadow = shadows;
    mesh.matrixAutoUpdate = false;
    scene3.add(mesh);
  }
  return {
    sync(frame) { time.value = swayTime(frame); },
    note: `${sway.deform
      ? 'sway: MeshStandardNodeMaterial positionNode (card space from positionGeometry, per-instance vec4), the shadow pass takes the same positionNode'
      : 'hook=0: the same instanced meshes without a positionNode'}; one InstancedMesh per 16 m chunk (${groups.length}), frustum-culled by its widened bounding sphere`,
  };
}
