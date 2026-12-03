import type { Scene } from './types.ts';

/** Each of the 256 live drawables advances one place through the same material list every frame. */
export function bindMaterialSwaps<T>(scene: Scene, create: (i: number, x: number, y: number, z: number) => T,
  setMaterial: (drawable: T, material: number) => void): (frame: number) => void {
  const points = scene.materialSwaps!.positions;
  const drawables: T[] = [];
  for (let p = 0; p < points.length; p += 3) drawables.push(create(p / 3, points[p], points[p + 1], points[p + 2]));
  return frame => {
    for (let i = 0; i < drawables.length; i++) setMaterial(drawables[i], (frame + i) % scene.materials.length);
  };
}
