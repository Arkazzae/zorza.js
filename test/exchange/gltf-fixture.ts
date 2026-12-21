// A small static scene for the glTF export tests, with world bounds, poses and values worked out by hand here.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { gltfInputFromContent, type GltfExportInput } from '../../src/exchange/index.ts';
import type { NamedContent } from '../../src/scene-contract/content-types.ts';

/** The 8 corners and 12 triangles of the cube [−0.5, 0.5]³, its normals from the builder. */
export function cube(name: string, material = 0): ReturnType<typeof buildMesh> {
  const positions: number[] = [];
  for (let i = 0; i < 8; i++) positions.push(i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5, i & 4 ? 0.5 : -0.5);
  const uvs = Array.from({ length: 8 }, (_, i) => [i & 1, (i >> 1) & 1]).flat();
  const indices = [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5];
  return buildMesh({ name, positions, indices, uvs, material });
}

export function pixels(rgba: readonly number[]): { width: number; height: number; data: Uint8Array } {
  return { width: 2, height: 2, data: Uint8Array.from([...rgba, ...rgba, ...rgba, ...rgba]) };
}

const QUARTER = Math.SQRT1_2;

export const content: NamedContent = {
  meshes: [cube('door'), cube('lamp-shade', 1)],
  textures: [
    { name: 'albedo', usage: 'color', image: pixels([200, 100, 50, 255]) },
    { name: 'bumps', usage: 'normal', image: pixels([160, 128, 0, 255]) },
    { name: 'orm', usage: 'orm', image: pixels([255, 128, 64, 255]) },
  ],
  materials: [
    {
      name: 'oak', color: [0.5, 0.25, 0.125], roughness: 0.75, metallic: 0.25, normalScale: 0.5, occlusionStrength: 0.5,
      colorTexture: 0, normalTexture: 1, ormTexture: 2, uvScaleOffset: [2, 3, 0.25, 0.5], doubleSided: true,
      sampler: { addressModeU: 'clamp-to-edge', magFilter: 'nearest' },
    },
    {
      name: 'shade', color: [0.8, 0.8, 0.8], alpha: 0.5, alphaMode: 'mask', alphaCutoff: 0.25, emissive: [4, 2, 1], ior: 1.4,
      specular: { strength: 0.5, color: [1, 0.5, 0.25] }, clearcoat: { strength: 0.75, roughness: 0.125 },
      glass: { transmission: 0.5, thickness: 0.25, attenuationDistance: 2, attenuationColor: [0.5, 1, 1] },
    },
  ],
  lights: [
    { name: 'bulb', kind: 'point', position: [1, 2, 3], color: [1, 0.5, 0.25], intensity: 25, range: 12 },
    { name: 'torch', kind: 'spot', position: [0, 4, 0], direction: [1, 0, 0], intensity: 100, range: 8, innerAngle: 0.25, outerAngle: 0.5 },
    { name: 'sun', kind: 'directional', direction: [0, -1, 0], color: [1, 0.875, 0.75], intensity: 3, castShadows: true },
  ],
};

/**
 * `frame` (at x = 10, turned 90° about +Y, scaled 2) holds `door` (moved 1 along its x, scaled 1 × 2 × 1). By hand:
 * the cube spans x 0.5…1.5, y −1…1, z −0.5…0.5 in the frame; doubled, turned (x' = z, z' = −x) and moved, the door
 * spans [9, −2, −3] … [11, 2, −1].
 */
export const DOOR_BOUNDS = [[9, -2, -3], [11, 2, -1]] as const;
/** The frame's own cube, doubled at x = 10. */
export const FRAME_BOUNDS = [[9, -1, -1], [11, 1, 1]] as const;
export const SPARE_BOUNDS = [[-0.5, -3.5, -0.5], [0.5, -2.5, 0.5]] as const;
export const LAMP_BOUNDS = [[-0.5, 4.5, -0.5], [0.5, 5.5, 0.5]] as const;

export function fixture(): GltfExportInput {
  return gltfInputFromContent(content, [
    { id: 'frame', name: 'frame', mesh: 'door', position: [10, 0, 0], rotation: [0, QUARTER, 0, QUARTER], scale: 2, materials: ['oak'] },
    { id: 'door', name: 'door', parent: 'frame', mesh: 'door', position: [1, 0, 0], scale: [1, 2, 1] },
    { id: 'lamp', name: 'lamp', mesh: 'lamp-shade', position: [0, 5, 0] },
    { id: 'spare', name: 'spare', mesh: 'door', position: [0, -3, 0], visible: false },
  ], {
    cameras: [
      { name: 'eye', position: [0, 1, 5], target: [0, 1, 0], fovY: 0.9, near: 0.1 },
      { name: 'plan', projection: 'orthographic', position: [0, 10, 0], target: [0, 0, 0], height: 6, aspect: 1.5, near: 1, far: 50 },
    ],
  });
}
