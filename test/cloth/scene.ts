// A stand-in for the scene a cloth draws into, and the skinning the card does, for the tests of src/cloth.
import type { ClothScene } from '../../src/cloth/index.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

export interface FakeScene extends ClothScene {
  object: { position: { x: number; y: number; z: number; set(x: number, y: number, z: number): void }; scale: number; removed: boolean; remove(): boolean };
  marks: number;
  freed: number;
}

export function fakeScene(): FakeScene {
  let high = 256;
  const scene = {
    joints: new Float32Array(12 * 4096),
    marks: 0,
    freed: 0,
    object: {
      position: { x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } },
      scale: 1,
      alive: true,
      removed: false,
      remove() { this.removed = true; this.alive = false; return true; },
    },
    allocateJoints: (n: number) => (high += n) - n,
    freeJoints: (_first: number, n: number) => { scene.freed += n; },
    markJoints: () => { scene.marks++; },
    add: () => scene.object,
  };
  return scene as unknown as FakeScene;
}

/** Vertex v of a skinned mesh as the card places it: the weighted joints, then the object's scale and position. */
export function drawn(scene: FakeScene, mesh: MeshDesc, v: number, offset = 256): number[] {
  const view = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset + v * 32, 32);
  const local = [0, 1, 2].map(a => mesh.aabbMin[a] + view.getUint16(a * 2, true) / 65535 * (mesh.aabbMax[a] - mesh.aabbMin[a]));
  const out = [0, 0, 0];
  for (let k = 0; k < 4; k++) {
    const w = view.getUint8(28 + k) / 255, m = (offset + view.getUint8(24 + k)) * 12, j = scene.joints;
    for (let row = 0; row < 3; row++) {
      out[row] += w * (j[m + row * 4] * local[0] + j[m + row * 4 + 1] * local[1] + j[m + row * 4 + 2] * local[2] + j[m + row * 4 + 3]);
    }
  }
  const p = scene.object.position, s = scene.object.scale;
  return [p.x + s * out[0], p.y + s * out[1], p.z + s * out[2]];
}
