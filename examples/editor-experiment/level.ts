// What the example's level is made of: the game's own assets, which a saved document names and does not hold.

import { box, buildMesh, cylinder } from '../../src/asset/geometry.ts';
import type { SceneContent, SceneOptions } from '../../src/index.ts';
import type { EditorAssets } from './editor.ts';

function solid(name: string, g: ReturnType<typeof box>, material: number) {
  return { ...buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material }), pick: true, stretch: true };
}

function content(): SceneContent {
  return {
    meshes: [
      solid('crate', box(1, 1, 1), 0),
      solid('pillar', cylinder(0.35, 0.35, 2), 1),
      solid('marker', box(0.25, 0.25, 0.25), 3),
      buildMesh({ name: 'floor', positions: [-8, 0, -8, -8, 0, 8, 8, 0, 8, 8, 0, -8], indices: [0, 1, 2, 0, 2, 3], material: 2 }),
    ],
    materials: [
      { name: 'wood', color: [0.45, 0.25, 0.1], roughness: 0.8 },
      { name: 'stone', color: [0.4, 0.4, 0.42], roughness: 0.9 },
      { name: 'ground', color: [0.18, 0.2, 0.18], roughness: 1 },
      { name: 'lamp', unlit: true },
      { name: 'brass', color: [0.9, 0.65, 0.25], metallic: 1, roughness: 0.3 },
    ],
    statics: [{ mesh: 3 }],
    lights: [{ name: 'sun', kind: 'directional', direction: [-0.4, -1, -0.3], intensity: 2.2, castShadows: true }],
  };
}

const options = (): SceneOptions => ({ maxLights: 32, ambient: { intensity: 0.8 } });

export function createLevelAssets(): EditorAssets {
  // A real editor passes the pack's bytes; this level is written in code, so its version stands for them.
  return { content, options, bytes: new TextEncoder().encode('editor-experiment level 1') };
}
