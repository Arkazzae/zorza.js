// The plan of one scene edit (RFC 22): what the edit queue (edits.ts) hands the renderer backend to prepare, then to
// publish between frames or to discard. Built when a staged edit reaches the head of the engine's queue, against the
// scene's published content, so it is the whole difference between two revisions.
//
// Every index is a content index (SceneContent order), never a draw position. Indices are never reused: an index once
// released, or reserved by an edit that never published, stays dead, so a handle that survives an edit still names the
// object it named before. An added range is contiguous and takes indices nothing holds: usually past the backend's
// count of that kind, where the backend treats any index skipped on the way as released; but an edit retried after a
// later edit published adds into the hole it reserved below that count. Within one plan an added or replaced index is
// never also released.

import type { MaterialDesc, MeshDesc, StaticInstanceDesc, TextureDesc, VertexAttributeFormat } from './content-types.ts';

/** A static placement as an edit stages it: StaticInstanceDesc with RFC 22's group field. */
export interface EditStaticDesc extends StaticInstanceDesc {
  /** The placement's group, a non-negative integer (default 0): edits remove and release statics by whole groups. */
  readonly group?: number;
}

/**
 * A mesh as an edit stages it: MeshDesc with `mutable` (buildMesh's MeshInput.mutable), which the scene's own content
 * types gain with the backend support. A mutable mesh's vertices can be updated in place (SceneEdit.updateMesh).
 */
export type EditMeshDesc = MeshDesc & {
  readonly mutable?: boolean;
};

/**
 * New vertices for a mutable mesh, its triangles, box and ranges kept: the runs of vertices whose bytes changed, as
 * pairs (first vertex, vertex count), ascending. `secondaryUv` likewise for the secondary UV stream.
 */
export interface EditMeshUpdate {
  readonly index: number;
  readonly desc: MeshDesc;
  readonly vertices: Uint32Array;
  readonly secondaryUv: Uint32Array;
  /**
   * Per vertex attribute of the mesh (its `attributes`, in order), the runs (first vertex, vertex count) whose values
   * changed, seam copies included; empty runs for an attribute that did not change.
   */
  readonly attributes: readonly { readonly name: string; readonly runs: Uint32Array }[];
}

/** A mesh's own vertex attributes as the scene reads them (src/scene-contract/content-types.ts MeshDesc.attributes). */
export interface EditMeshAttribute {
  readonly name: string;
  readonly size: number;
  readonly format?: VertexAttributeFormat;
  readonly data: Uint8Array;
}

/** The vertex attributes of a mesh description, or an empty list. */
export function meshAttributes(desc: MeshDesc): readonly EditMeshAttribute[] {
  return (desc as MeshDesc & { readonly attributes?: readonly EditMeshAttribute[] }).attributes ?? [];
}

/**
 * A texture as an edit stages it: TextureDesc with `editable`, which the scene's own content types gain with the
 * backend support. An editable texture keeps an uncompressed RGBA8 representation that edits can write rectangles to.
 */
export type EditTextureDesc = TextureDesc & {
  /** Rectangles of texels can be written to it in scene edits (default false). RGBA8 usages only: not 'normal'. */
  readonly editable?: boolean;
};

/**
 * A rectangle of texels written to an editable texture's base level: rows top to bottom, four bytes per texel (R, G, B,
 * A) as the texture's usage reads them (sRGB-encoded colour, or linear data), tightly packed. The backend refreshes the
 * mip texels the rectangle affects.
 */
export interface EditTextureWrite {
  readonly texture: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** width × height × 4 bytes, captured when the write was staged. */
  readonly data: Uint8Array;
}

/** Objects added at consecutive indices from `first`. */
export interface EditRange<T> {
  readonly first: number;
  readonly descs: readonly T[];
}

/** A new description for an existing index. */
export interface EditReplace<T> {
  readonly index: number;
  readonly desc: T;
}

/** Content indices by kind, each list ascending. */
export interface EditIndices {
  readonly meshes: readonly number[];
  readonly textures: readonly number[];
  readonly materials: readonly number[];
}

export interface EditPlan {
  /** Cancels this prepare attempt when the editor aborts it or its scene is destroyed. */
  readonly cancellation: AbortController;
  /** The scene revision this edit publishes: the published revision + 1. */
  readonly revision: number;
  /**
   * Milliseconds of CPU work the prepare may take of each frame while the engine draws frames (commit's budgetMs): a
   * slice of it, then the next frame. Since 0.9.0; when no frame comes for 100 ms (no loop, a hidden tab), the slices
   * follow each other. One unit of work longer than the budget is not cut.
   */
  readonly budgetMs: number;
  /** Calls `then` once, at the next frame the engine draws while this edit is the one in turn. */
  readonly nextFrame: (then: () => void) => void;
  /** No frame came for a second when the plan was made: the slices follow each other until one comes. */
  readonly noLoop: boolean;
  readonly addMeshes: EditRange<MeshDesc>;
  /** A replacement keeps the mesh's name, layout, submesh count and materials and its geometry features. */
  readonly replaceMeshes: readonly EditReplace<MeshDesc>[];
  /**
   * Vertex updates of mutable meshes, ascending by index: upload the runs listed (their bytes from `desc.vertices`)
   * and nothing else of the mesh. Bounds (aabb, uv ranges) are unchanged; `desc.boundsMin`/`boundsMax` may differ.
   */
  readonly updateMeshes: readonly EditMeshUpdate[];
  readonly addTextures: EditRange<TextureDesc>;
  /** A replacement keeps the texture's usage (and so its colour space and format family). */
  readonly replaceTextures: readonly EditReplace<TextureDesc>[];
  readonly addMaterials: EditRange<MaterialDesc>;
  /**
   * Rectangles written to editable textures, in the order they were staged (a later one wins where they overlap).
   * They apply after this plan's added and replaced textures exist: a write staged before a replacement of its texture
   * is not listed.
   */
  readonly writeTextures: readonly EditTextureWrite[];
  /**
   * A merged static bakes its mesh as this plan leaves it: the description in addMeshes, replaceMeshes or updateMeshes
   * where the plan has one, the published mesh otherwise.
   */
  readonly addStatics: EditRange<EditStaticDesc>;
  /** Static indices to remove, ascending. */
  readonly removeStatics: readonly number[];
  /** The [mesh, material] pairs SceneEdit.materialPairs named; a scene without a list of pairs has them all. */
  readonly materialPairs?: readonly (readonly [number, number])[];
  /** What to free. Nothing the published revision draws or holds refers to these. */
  readonly release: EditIndices;
}
