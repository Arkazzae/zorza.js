// What a track is played with besides its manifest, for the occlusion comparison: a surface hook on every material
// (hooks), statics that scene edits add and remove while the camera moves (edits), and a camera view into a texture
// shown on a panel beside the canvas's view (mirror). cutoff and fade change no content: the player gives the scene a size
// cutoff (SceneOptions.cutoff), without and with its fade.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import type { MeshDesc, SceneContent, StaticInstanceDesc } from '../../src/scene-contract/content-types.ts';
import type { TrackManifest } from './manifest.ts';

export const VARIANTS = ['hooks', 'edits', 'mirror', 'cutoff', 'fade'] as const;
export type Variant = typeof VARIANTS[number];

type Vec = [number, number, number];

export const SHADE = { name: 'shade', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.8; return o; }' };

/** One frame's changes, made before it is drawn: a commit, a size, a cut. */
export interface Step {
  readonly name: string;
  readonly add?: { readonly group: number; readonly statics: StaticInstanceDesc[] }[];
  readonly remove?: number[];
  readonly size?: [number, number];
  readonly cut?: boolean;
}

export interface Extras {
  readonly content: SceneContent;
  /** By frame; edits only. */
  readonly steps: ReadonlyMap<number, Step>;
  /** The texture the mirror's view draws into; -1 without one. */
  readonly target: number;
  readonly mirrorPose: readonly [Vec, Vec] | null;
}

/** A point `at` of the way from a frame's eye to its target, moved to the right and up by parts of that distance. */
function ahead(manifest: TrackManifest, frame: number, at: number, right = 0, up = 0): { position: Vec; yaw: number; distance: number } {
  const { eye, target } = manifest.frames[frame];
  const d = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  const length = Math.hypot(...d), distance = length * at, flat = Math.hypot(d[0], d[2]) || 1;
  const side = [-d[2] / flat, 0, d[0] / flat];
  return {
    position: [eye[0] + d[0] * at + side[0] * right * distance, eye[1] + d[1] * at + up * distance, eye[2] + d[2] * at + side[2] * right * distance],
    yaw: Math.atan2(d[0], d[2]), distance,
  };
}

function cube(width: number, height: number, depth: number): MeshDesc {
  const shape = box(width, height, depth);
  return buildMesh({ name: `variant ${width} ${height} ${depth}`, positions: shape.positions, indices: shape.indices, normals: shape.normals, uvs: shape.uvs });
}

const yawed = (yaw: number): [number, number, number, number] => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];

export function extrasOf(variant: Variant | undefined, manifest: TrackManifest, content: SceneContent, chunkSize: number): Extras {
  const none = { content, steps: new Map<number, Step>(), target: -1, mirrorPose: null };
  if (variant === undefined || variant === 'cutoff' || variant === 'fade') return none;
  if (variant === 'hooks') return { ...none, content: { ...content, materials: content.materials!.map((m) => ({ ...m, hook: SHADE.name })) } };
  const materials = [...content.materials!], meshes = [...content.meshes], length = manifest.frames.length;
  if (variant === 'mirror') {
    const at = ahead(manifest, 0, 0.5, 0.25), size = at.distance * 0.3;
    const textures = [...(content.textures ?? []), { name: 'variant mirror', usage: 'color' as const, target: { width: 256, height: 144 } }];
    materials.push({ colorTexture: textures.length - 1, unlit: true });
    meshes.push(cube(size * 16 / 9, size, size * 0.02));
    const { eye, target } = manifest.frames[0];
    return {
      // Its own visibility bit, which the mirror's view leaves out: a view cannot draw what samples its own target.
      content: { ...content, textures, materials, meshes, statics: [...content.statics!, { mesh: meshes.length - 1, materials: [materials.length - 1], position: at.position, rotation: yawed(at.yaw), visibility: 2 }] },
      steps: none.steps, target: textures.filter((t) => "target" in t).length - 1, mirrorPose: [[...target] as Vec, [...eye] as Vec],
    };
  }
  const frame = (part: number): number => Math.floor(length * part);
  const added = frame(0.1), walled = frame(0.25), behind = walled + 10, open = behind + 20, resized = frame(0.6);
  const colour = materials.push({ color: [0.9, 0.4, 0.1], roughness: 0.6 }) - 1;
  const wall = ahead(manifest, walled, 0.3);
  meshes.push(cube(wall.distance * 0.9, wall.distance * 0.6, wall.distance * 0.02));
  const wallMesh = meshes.length - 1, later = ahead(manifest, resized, 0.3);
  meshes.push(cube(chunkSize * 0.08, chunkSize * 0.08, chunkSize * 0.08));
  const small = meshes.length - 1;
  const wallAt = (p: typeof wall): StaticInstanceDesc => ({ mesh: wallMesh, materials: [colour], position: p.position, rotation: yawed(p.yaw) });
  // Sixty-four cells around what the camera looks at, three boxes in each: a zone streamed in.
  const [x, y, z] = manifest.frames[added].target;
  const zone = Array.from({ length: 64 * 3 }, (_, i): StaticInstanceDesc => ({
    mesh: small, materials: [colour],
    position: [x + ((i / 3 | 0) % 8 - 4) * chunkSize + (i % 3) * chunkSize * 0.2, y + (i % 3) * chunkSize * 0.05, z + ((i / 24 | 0) - 4) * chunkSize + chunkSize * 0.3],
  }));
  // One cell of its own, which commits of a single chunk add and remove while the sixty-four stand.
  const one = (group: number, cell: number): NonNullable<Step['add']>[number] => ({
    group, statics: [0, 1, 2].map((i): StaticInstanceDesc => ({ mesh: small, materials: [colour], position: [x + (cell + i * 0.2) * chunkSize, y, z + 6 * chunkSize] })),
  });
  const single: [number, Step][] = [0, 1, 2, 3, 4, 5].map((i) => {
    const at = i < 3 ? behind + 4 + i * 4 : open + 2 + (i - 3) * 3;
    const group = 10 + (i >> 1);
    return [at, i % 2 === 0 ? { name: 'one chunk added', add: [one(group, i)] } : { name: 'one chunk removed', remove: [group] }];
  });
  // A cell of the zone is its own group, so that one can be taken back while it still waits to be taken in.
  const cells = Array.from({ length: 64 }, (_, i) => ({ group: 100 + i, statics: zone.slice(i * 3, i * 3 + 3) }));
  // A commit a frame right after the zone: a chunk more, and a cell of the zone taken back from the end.
  const busy: [number, Step][] = Array.from({ length: 8 }, (_, i) => (i % 2 === 0
    ? [added + 1 + i, { name: 'a chunk added while others wait', add: [one(20 + i, 8 + i)] }]
    : [added + 1 + i, { name: 'a waiting chunk removed', remove: [163 - i] }]));
  const hidden = Array.from({ length: 15 }, (_, i): StaticInstanceDesc => ({ mesh: small, materials: [colour], position: ahead(manifest, walled, 0.4, (i % 5 - 2) * 0.12, ((i / 5 | 0) - 1) * 0.1).position }));
  const steps = new Map<number, Step>([
    ...single,
    ...busy,
    [added, { name: 'sixty chunks added', add: cells }],
    [walled, { name: 'a wall added in front of what is seen', add: [{ group: 2, statics: [wallAt(wall)] }] }],
    [behind, { name: 'statics added behind the wall', add: [{ group: 3, statics: hidden }] }],
    [open, { name: 'the wall removed', remove: [2] }],
    [resized, { name: 'a wall added with a resize and a cut', add: [{ group: 2, statics: [wallAt(later)] }], size: [1600, 900], cut: true }],
    [resized + 10, { name: 'the wall removed with a cut', remove: [2], cut: true }],
    [resized + 20, { name: 'two groups removed, the size back', remove: [3, ...cells.map((c) => c.group)], size: [manifest.width, manifest.height] }],
  ]);
  return { ...none, content: { ...content, materials, meshes }, steps };
}
