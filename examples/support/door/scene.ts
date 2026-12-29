// The door scene of the integration checks: two rooms with a doorway between them. The room shell is static content
// with lightmap UVs, built in code; the door, a row of instanced posts, a hidden ghost, the back room's lamp and the
// camera come from a GLB packed as an authored scene. Only the engine's public entries are used.

import { buildMesh } from '../../../src/asset/geometry.ts';
import type { PackContent } from '../../../src/asset/pack-reader.ts';
import type { LightDesc, MaterialDesc, SceneContent, StaticInstanceDesc, TextureDesc } from '../../../src/index.ts';
import { buildPack } from '../../../src/pack/index.ts';
import { boxQuads, quad, quads, writeGlb, type Quads, type Vec3 } from './glb.ts';

/** glTF node indices of the door pack. */
export const NODE = { hinge: 0, leaf: 1, posts: 2, ghost: 3, lamp: 4, eye: 5 } as const;
export const HINGE: Vec3 = [-0.6, 0, 0];
export const POSTS: readonly Vec3[] = [[-2.3, 0.25, 1.6], [-1.75, 0.25, 1.6], [-1.2, 0.25, 1.6], [1.2, 0.25, 1.6], [1.75, 0.25, 1.6]];
export const GHOST: Vec3 = [1.6, 1.2, 1];
/** A crate the game hides at run time, before the scene is saved. */
export const CRATE: Vec3 = [-1.8, 1.2, 1];
/** The centre of the red box behind the door, the thing a view through the doorway must see. */
export const RED: Vec3 = [0, 0.6, -1.9];
export const LAMP: Vec3 = [0, 2.4, -1];
export const SUN: LightDesc = { name: 'sun', kind: 'directional', direction: [-0.35, -0.8, -0.5], intensity: 1.2 };
export const SKY: Vec3 = [0.45, 0.55, 0.75];
/** The sign on the door's front face, in the closed door's pose. */
export const SIGN: Vec3 = [0, 1.65, 0.061];
/** The screen on the front wall that shows the portal camera's picture, and the camera's target in the texture list. */
export const SCREEN: Vec3 = [1.7, 1.7, 0.11];
export const TARGET_SIZE = 128;

export async function doorPack(sharedGeometry = false): Promise<Uint8Array> {
  const sign = quads();
  quad(sign, [0.3, 1.45, 0.061], [0.6, 0, 0], [0, 0.4, 0]);
  const glb = await writeGlb([
    { name: 'leaf', primitives: [{ quads: boxQuads([0, 0, -0.05], [1.2, 2.2, 0.05]), material: 0 }, { quads: sign, material: 1 }] },
    { name: 'post', primitives: [{ quads: boxQuads([-0.1, -0.25, -0.1], [0.1, 0.25, 0.1]), material: 2 }] },
    { name: 'ghost', primitives: [{ quads: boxQuads([-0.3, -0.3, -0.3], [0.3, 0.3, 0.3]), material: 3 }] },
  ], {
    asset: { version: '2.0', extras: { name: 'door' } },
    extensionsUsed: ['EXT_mesh_gpu_instancing', 'KHR_node_visibility', 'KHR_lights_punctual', 'KHR_materials_unlit'],
    extensions: { KHR_lights_punctual: { lights: [{ name: 'Bulb', type: 'point', intensity: 6, range: 8 }] } },
    materials: [
      { name: 'oak', pbrMetallicRoughness: { baseColorFactor: [0.45, 0.22, 0.07, 1], metallicFactor: 0, roughnessFactor: 0.8 } },
      { name: 'sign', emissiveFactor: [0, 0.7, 0], pbrMetallicRoughness: { baseColorFactor: [0, 0, 0, 1], metallicFactor: 0, roughnessFactor: 1 } },
      { name: 'brass', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.65, 0.2, 1], metallicFactor: 0, roughnessFactor: 0.5 } },
      { name: 'ghost', extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorFactor: [1, 0, 1, 1] } },
    ],
    cameras: [{ type: 'perspective', perspective: { yfov: 0.9, znear: 0.1, zfar: 40 } }],
    nodes: [
      { name: 'Hinge', translation: HINGE, children: [NODE.leaf], extras: { tag: 'door' } },
      { name: 'Leaf', mesh: 0 },
      { name: 'Posts', mesh: 1, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 0 } } } },
      { name: 'Ghost', mesh: 2, translation: GHOST, extensions: { KHR_node_visibility: { visible: false } } },
      { name: 'Lamp', translation: LAMP, extensions: { KHR_lights_punctual: { light: 0 } } },
      { name: 'Eye', camera: 0, translation: [0, 1.4, 4.2] },
    ],
    scene: 0,
    scenes: [{ nodes: [NODE.hinge, NODE.posts, NODE.ghost, NODE.lamp, NODE.eye] }],
  }, [new Float32Array(POSTS.flat())]);
  return buildPack([{ file: 'door.glb', bytes: glb, authored: true, extras: ['tag'], sharedGeometry }]).bytes;
}

/** Each quad of `q` gets a lightmap chart of its own, in a grid of 3 × 2 with a gutter. */
function charted(q: Quads): number[] {
  const uvs: number[] = [];
  for (let face = 0; face < q.positions.length / 12; face++) {
    const x = (face % 3) / 3 + 0.02, y = Math.floor(face / 3) / 2 + 0.03, w = 0.29, h = 0.44;
    uvs.push(x, y, x + w, y, x + w, y + h, x, y + h);
  }
  return uvs;
}

/** The room's parts: name, box, colour. A part is one mesh and one static, and receives a lightmap. */
const PARTS: readonly [string, Vec3, Vec3, Vec3][] = [
  ['floor', [-3, -0.2, -3], [3, 0, 5], [0.55, 0.55, 0.55]],
  ['back', [-3, 0, -3.2], [3, 2.8, -3], [0.1, 0.45, 0.15]],
  ['left', [-3.2, 0, -3], [-3, 2.8, 2], [0.6, 0.6, 0.55]],
  ['right', [3, 0, -3], [3.2, 2.8, 2], [0.6, 0.6, 0.55]],
  ['wallLeft', [-3, 0, -0.1], [-0.62, 2.8, 0.1], [0.65, 0.62, 0.55]],
  ['wallRight', [0.62, 0, -0.1], [3, 2.8, 0.1], [0.65, 0.62, 0.55]],
  ['lintel', [-0.62, 2.22, -0.1], [0.62, 2.8, 0.1], [0.65, 0.62, 0.55]],
  ['red', [-0.35, 0, -2.2], [0.35, 1.2, -1.6], [0.8, 0.03, 0.02]],
];

export interface DoorContent {
  content: SceneContent;
  /** Indices of the statics that take a lightmap. */
  receivers: number[];
}

/**
 * The content of the scene: the pack's meshes, materials and textures first, so that the placement's indices hold, then
 * the room. With `screen`, a texture target for the portal camera and a screen that shows it, drawn with visibility 2.
 */
export function doorContent(pack: PackContent, screen: boolean): DoorContent {
  const textures: TextureDesc[] = [...pack.textures ?? []];
  const materials: MaterialDesc[] = [...pack.materials ?? []];
  const meshes = [...pack.meshes];
  const statics: StaticInstanceDesc[] = [];
  for (const [name, lo, hi, color] of PARTS) {
    const q = boxQuads(lo, hi);
    materials.push({ name, color, roughness: 1, metallic: 0 });
    meshes.push({ ...buildMesh({ name, ...q, lightmapUvs: charted(q), material: materials.length - 1 }), pick: true });
    statics.push({ mesh: meshes.length - 1 });
  }
  const receivers = statics.map((_, i) => i);
  materials.push({ name: 'crate', color: [0.9, 0.9, 0.1], roughness: 1 });
  meshes.push({ ...buildMesh({ name: 'crate', ...boxQuads([-0.25, -0.25, -0.25], [0.25, 0.25, 0.25]), material: materials.length - 1 }), pick: true });
  if (screen) {
    textures.push({ name: 'screen', usage: 'color', target: { width: TARGET_SIZE, height: TARGET_SIZE } });
    materials.push({ name: 'screen', unlit: true, colorTexture: textures.length - 1 });
    const q = quads();
    quad(q, [-0.6, -0.55, 0], [1.2, 0, 0], [0, 1.1, 0]);
    const uvs = [0, 1, 1, 1, 1, 0, 0, 0];
    meshes.push(buildMesh({ name: 'screen', ...q, uvs, material: materials.length - 1 }));
    statics.push({ mesh: meshes.length - 1, position: SCREEN, visibility: 2 });
  }
  for (const mesh of pack.meshes) mesh.pick = true;
  return { content: { meshes, materials, textures, statics, lights: [SUN] }, receivers };
}

/** The lights the lightmaps are baked from: the room's sun and the lamp that the pack places at run time. */
export const BAKE_LIGHTS = [
  { kind: 'directional' as const, direction: SUN.direction as Vec3, intensity: 1.2 },
  { kind: 'point' as const, position: LAMP, intensity: 6, range: 8 },
];
