// Levels of several packs joined into the content of one scene, with one texture for each sharing key (packLevel's
// textureKeys): what world streaming does level by level, for a scene that is made at once. Packs that share a library
// (BuildOptions.library) give their common textures the same keys, so each is on the GPU once.

import { fail } from '../core/assert.ts';
import type { MaterialDesc, MeshDesc, StaticInstanceDesc, TextureDesc } from '../scene-contract/content-types.ts';
import type { StreamLevelContent } from './stream-edits.ts';

/** `part` with every texture index it names (a `texture` or `…Texture` field) mapped through `index`. */
function moved<T extends object>(part: T, index: readonly number[]): T {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(part)) {
    if (typeof v === 'number' && (key === 'texture' || key.endsWith('Texture'))) out[key] = index[v];
    else if (key === 'hookTextures') out[key] = Object.fromEntries(Object.entries(v as Record<string, number>).map(([name, t]) => [name, index[t]]));
    // The records of a material (specular, glass, clearcoat, …) are plain objects; its colours are arrays.
    else out[key] = typeof v === 'object' && v !== null && !Array.isArray(v) && !ArrayBuffer.isView(v) ? moved(v as object, index) : v;
  }
  return out as T;
}

/**
 * The content of `levels` (packLevel results) as one: meshes, materials and statics one after another, and one texture
 * for each sharing key, with every index moved to match. A texture without a key stays its level's own. The result goes
 * to createScene, or to a streamed region as one level.
 */
export function joinLevels(levels: readonly StreamLevelContent[]): StreamLevelContent & {
  readonly textureKeys: readonly (string | null)[];
} {
  if (!Array.isArray(levels as unknown)) fail('joinLevels: expected an array of levels');
  const textures: TextureDesc[] = [], materials: MaterialDesc[] = [], meshes: MeshDesc[] = [], statics: StaticInstanceDesc[] = [];
  const textureKeys: (string | null)[] = [], textureBytes: number[] = [];
  const byKey = new Map<string, number>();
  const sized = levels.every((level) => level.textureBytes !== undefined);
  for (const level of levels) {
    const index = level.textures.map((texture, i) => {
      const key = level.textureKeys?.[i] ?? null;
      const found = key === null ? undefined : byKey.get(key);
      if (found !== undefined) return found;
      if (key !== null) byKey.set(key, textures.length);
      textureKeys.push(key);
      if (sized) textureBytes.push(level.textureBytes![i]);
      return textures.push(texture) - 1;
    });
    const firstMaterial = materials.length, firstMesh = meshes.length;
    for (const m of level.materials) materials.push(moved(m, index));
    for (const m of level.meshes) {
      meshes.push({ ...m, submeshes: m.submeshes.map((s) => ({ ...s, material: s.material + firstMaterial })) });
    }
    for (const s of level.statics) {
      statics.push({ ...s, mesh: s.mesh + firstMesh, ...(s.materials === undefined ? null : { materials: s.materials.map((m) => m + firstMaterial) }) });
    }
  }
  return { textures, materials, meshes, statics, textureKeys, ...(sized ? { textureBytes } : {}) };
}
