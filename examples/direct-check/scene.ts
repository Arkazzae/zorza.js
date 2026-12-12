import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { SceneContent } from '../../src/engine.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';

export const W = 320, H = 240;

export function aimCamera(camera: Camera): void {
  lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
}

const geometryMesh = (name: string, g: ReturnType<typeof box>, material: number): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

export const CONTENT = {
  textures: [],
  meshes: [
    buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] }),
    geometryMesh('box', box(1, 1, 1), 1), geometryMesh('ball', sphere(0.6, 24, 16), 2), geometryMesh('lamp', box(0.4, 0.4, 0.4), 3),
    geometryMesh('cutout', box(0.8, 0.8, 0.8), 4),
  ],
  materials: [
    { name: 'ground', baseColorFactor: [0.6, 0.6, 0.6, 1], roughnessFactor: 0.8 },
    { name: 'red', baseColorFactor: [0.8, 0.2, 0.15, 1], roughnessFactor: 0.5 },
    { name: 'blue', baseColorFactor: [0.15, 0.3, 0.85, 1], roughnessFactor: 0.3, metallicFactor: 0.5 },
    { name: 'lamp', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [1, 0.8, 0.4], emissiveStrength: 8 },
    { name: 'cutout', baseColorFactor: [0.2, 0.75, 0.3, 0.8], alphaMode: 'mask', alphaCutoff: 0.5, roughnessFactor: 0.6 },
  ],
  statics: [
    { mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1.2, 0.5, 0] }, { mesh: 2, position: [0.9, 0.6, -0.5] },
    { mesh: 3, position: [0.2, 1.6, 0.6] }, { mesh: 1, position: [2.4, 0.5, -2.5] }, { mesh: 4, position: [-2.6, 0.4, -1.2] },
  ],
  lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
} as unknown as SceneContent;
