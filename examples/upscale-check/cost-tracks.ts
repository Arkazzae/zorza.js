import type { Camera, Scene, SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { StaticInstanceDesc } from '../../src/scene-contract/content-types.ts';
import { box, builder, cylinder, finish, plane, torus } from '../shared/mesh-gen.ts';
import { bitmapTexture, rivetNormal } from '../shared/texture-gen.ts';
import { pathFrames } from './cost-measures.ts';

export type Track = 'gallery' | 'rotunda';
export const lamps = 48;

/** A metal pump hall with riveted columns, overhead rings and a travelling brass collar. */
export async function rotunda(lights: number): Promise<SceneContent> {
  const floor = builder(), wall = builder(), pipe = builder(), band = builder(), collar = builder();
  plane(floor, 16, 16, 1, 1, 8);
  box(wall, 16, 7, 0.2, 1, 4);
  cylinder(pipe, 0.26, 6, 24, 1, 2);
  torus(band, 1.6, 0.12, 64, 12, 3);
  torus(collar, 0.58, 0.2, 48, 16, 1);
  const statics: StaticInstanceDesc[] = [{ mesh: 0 }, { mesh: 2, position: [0, 3, 0], scale: [1.5, 1, 1.5] }];
  for (let k = 0; k < 4; k++) {
    const a = k * Math.PI / 2;
    statics.push({ mesh: 1, position: [7 * Math.sin(a), 3.5, 7 * Math.cos(a)], rotation: [0, Math.sin(a / 2), 0, Math.cos(a / 2)] });
    statics.push({ mesh: 3, position: [0, 0.27 + k * 0.97, 0] });
  }
  for (let i = 0; i < 18; i++) {
    const a = Math.PI * i / 9;
    statics.push({ mesh: 2, position: [2.4 * Math.sin(a), 3, 2.4 * Math.cos(a)] });
  }
  return {
    textures: [await bitmapTexture('rivets', 'normal', 256, rivetNormal(256, 8, 0.45))],
    meshes: [finish(floor, 'floor'), finish(wall, 'wall'), finish(pipe, 'pipe', { material: 1 }), finish(band, 'band', { material: 1 }), finish(collar, 'collar', { material: 2 })],
    materials: [
      { name: 'cladding', normalTexture: 0, color: [0.2, 0.25, 0.33], roughness: 0.6 },
      { name: 'steel', normalTexture: 0, color: [0.36, 0.45, 0.51], metallic: 0.7, roughness: 0.3 },
      { name: 'brass', color: [0.9, 0.54, 0.13], metallic: 0.7, roughness: 0.25, reactive: true },
    ],
    statics,
    lights: [
      { kind: 'directional', direction: [0.4, -1, 0.6], color: [1, 1, 1], intensity: 1, castShadows: false },
      ...Array.from({ length: lights }, (_, i) => {
        const a = i * Math.PI / 8;
        return { kind: 'point' as const, position: [3 * Math.sin(a), 0.6 + Math.floor(i / 16) * 1.4, 3 * Math.cos(a)],
          color: i % 2 ? [0.9, 0.47, 0.21] : [0.3, 0.65, 1], range: 11, intensity: 0.8, castShadows: false };
      }),
    ],
  };
}

/** Both paths loop smoothly. A negative frame names the fixed destination of a hard cut. */
export function path(track: Track, camera: Camera, scene: Scene): (frame: number) => void {
  const mover = scene.add(4);
  return frame => {
    const turn = frame * Math.PI * 2 / pathFrames, cut = frame < 0;
    if (track === 'gallery') {
      const x = 0.65 * Math.sin(turn);
      if (cut) lookAt(camera, 2.1, 1.05, 2.15, -0.5, 0.82, -1.5);
      else lookAt(camera, x, 1.5, 3.6, x, 0.7, -1);
      mover.position.set(cut ? -0.65 : 1.15 * Math.cos(turn), 0.95, 0.1);
    } else {
      const a = cut ? 2.5 : 0.62 * Math.sin(turn);
      lookAt(camera, 4.65 * Math.sin(a), cut ? 1.25 : 2.9, 4.65 * Math.cos(a), 0, 1.45, 0);
      mover.position.set(0, cut ? 1.5 : 1.65 + 1.1 * Math.cos(turn), 0);
    }
  };
}
