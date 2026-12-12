import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { Camera, Scene, ViewList } from '../../src/engine.ts';

export const W = 320, H = 180, ppm = 40;
export type Capture = (label: string, scene: Scene, camera: Camera, views?: ViewList) => Uint8ClampedArray;
export type Show = (title: string, image: Uint8ClampedArray) => void;

export function panel(name: string, x: number, y: number, material = 0) {
  return buildMesh({ name, material, positions: [-x, -y, 0, x, -y, 0, x, y, 0, -x, y, 0],
    uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
}
