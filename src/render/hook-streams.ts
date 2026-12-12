// The vertex streams of hooks that read mesh vertex attributes (RFC 20 rung 1; hooks.ts HookDesc.attributes,
// MeshDesc.attributes). A hook's stream holds, for every vertex of a layout's arena buffer, the attributes it reads in
// its declaration order (HookDef.attributeStride bytes a vertex), so the draw's base vertex finds a mesh's values as it
// finds its vertices: the stream is bound beside the layout's vertex buffer (hooks.ts HOOK_STREAM_SLOT) by the hook's
// pipelines, forward and depth, and the pipeline stays a function of (hook, word). A vertex of a mesh without the
// attributes holds zeros, and such a mesh is refused where a material with the hook is put on it (hookMeshProblem):
// at createScene, spawn and setMaterial, through the rows table. Only a layout one of whose uploaded meshes has every
// attribute gets a stream, and a scene without such hooks none.

import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { HookDef } from './hooks.ts';
import type { MeshArena } from './meshes.ts';

/** Why `mesh` cannot be drawn with `def`'s hook (a missing attribute, or one of another size), or null when it can. */
export function hookMeshProblem(mesh: MeshDesc, def: Pick<HookDef, 'name' | 'attributes'>): string | null {
  for (const a of def.attributes) {
    const own = mesh.attributes?.find((x) => x.name === a.name);
    if (own === undefined) return `hook '${def.name}' reads vertex attribute ${a.name} (${a.type}), which mesh ${mesh.name} does not have`;
    if (own.size !== a.width) return `hook '${def.name}' reads vertex attribute ${a.name} as ${a.type}, but mesh ${mesh.name} has it with ${own.size} value${own.size === 1 ? '' : 's'} a vertex`;
  }
  return null;
}

/** A scene's hook streams, before upload. */
export interface HookStreamData {
  /** By hook id, for hooks with attributes: each layout's stream bytes, null for a layout without a mesh that has them. */
  readonly data: ReadonlyMap<number, readonly (Uint8Array | null)[]>;
  /** By hook id, for hooks with attributes: 1 for each geometry row whose mesh can be drawn with the hook. */
  readonly rows: ReadonlyMap<number, Uint8Array>;
}

/** The streams of the scene's hooks that read attributes, from its meshes and their places in the arena. Load time. */
export function buildHookStreams(meshes: readonly MeshDesc[], arena: MeshArena, hooks: readonly HookDef[]): HookStreamData {
  const data = new Map<number, (Uint8Array | null)[]>(), rows = new Map<number, Uint8Array>();
  // Each layout's vertex count: the end of its last uploaded mesh.
  const vertices = [0, 0];
  for (let m = 0; m < meshes.length; m++) {
    if (arena.uploaded[m] === 0) continue;
    const layout = arena.geometry.layout[arena.firstGeometry[m]];
    vertices[layout] = Math.max(vertices[layout], arena.firstVertex[m] + meshes[m].vertexCount);
  }
  for (const def of hooks) {
    if (def.attributes.length === 0) continue;
    const ok = new Uint8Array(arena.geometry.count), streams: (Uint8Array | null)[] = [null, null];
    const floats = def.attributeStride / 4;
    for (let m = 0; m < meshes.length; m++) {
      const mesh = meshes[m];
      if (arena.uploaded[m] === 0 || hookMeshProblem(mesh, def) !== null) continue;
      const first = arena.firstGeometry[m];
      for (let s = 0; s < arena.submeshCount[m]; s++) ok[first + s] = 1;
      const layout = arena.geometry.layout[first];
      streams[layout] ??= new Uint8Array(vertices[layout] * def.attributeStride);
      const out = new Float32Array(streams[layout]!.buffer);
      const base = arena.firstVertex[m];
      for (const a of def.attributes) {
        const own = mesh.attributes!.find((x) => x.name === a.name)!;
        const view = new DataView(own.data.buffer, own.data.byteOffset, own.data.byteLength);
        for (let v = 0; v < mesh.vertexCount; v++) {
          for (let c = 0; c < a.width; c++) out[(base + v) * floats + a.offset + c] = view.getFloat32((v * a.width + c) * 4, true);
        }
      }
    }
    data.set(def.id, streams);
    rows.set(def.id, ok);
  }
  return { data, rows };
}
