# Custom meshes (`buildMesh` and `buildMeshes`)

If your game generates terrain, roads, or custom vertex buffers at runtime, `buildMesh` and `buildMeshes` pack plain arrays into `MeshDesc` records using the exact same encoder as `tools/pack.ts`.

For built-in primitives and hierarchical part models, see [Geometry in code](geometry-in-code.md).

## Basic usage

```ts
import { buildMesh } from 'zorzajs';

// 2 m square facing +Y (counter-clockwise winding)
const floor = buildMesh({
  name: 'floor',
  positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1],
  normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  indices: [0, 2, 1, 0, 3, 2],
  material: 0,
});
```

## `MeshInput` fields

With `n = positions.length / 3`, arrays can be plain `number[]` or typed arrays (floats round to `float32`):

| Field | Length | Default | Meaning |
| --- | --- | --- | --- |
| `name` | | required | Used in error messages and `scene.spawn(name)` |
| `positions` | `3n` | required | Vertex positions in meters (at least 1 vertex) |
| `indices` | multiple of 3 | required | Counter-clockwise triangle indices (`0..n-1`, at least 1 triangle) |
| `normals` | `3n` | auto smooth | Normalized; a zero-length normal throws |
| `uvs` | `2n` | `0` | `uv0` with top-left origin |
| `tangents` | `4n` | generated | `(x, y, z, bitangentSign)`, orthogonalized against normal |
| `lightmapUvs` | `2n` | `0` | In `[0, 1]`; mutually exclusive with `colors` |
| `colors` | `4n` | none | Linear RGBA (`Uint8Array`/`Uint8ClampedArray` `0..255`, or floats in `[0, 1]`); mutually exclusive with `lightmapUvs` |
| `joints`, `weights` | `4n` each | none | Provide both for the 32 B skinned layout (joints `0..255`, non-negative weights normalized to sum 255) |
| `submeshes` | | single range | `{ firstIndex, indexCount, material }[]`; mutually exclusive with `material` |
| `material` | | `0` | Material index for the single submesh |
| `wideIndices` | | `false` | `buildMesh` only: allow `uint32` indices above 65,535 vertices |
| `ranges` | | input's own | `{ aabbMin, aabbMax, uvMin?, uvMax? }`: pin the quantization box and `uv0` range (see below) |
| `attributes` | `size · n` each | none | `{ name, size, values }[]`: your own vertex attributes, 1 to 4 floats a vertex (see below) |

## Precision, vertex order, and tangents

Vertices encode into the renderer's compact layouts (`24 B` static, `32 B` skinned):

| Attribute | Storage | Max quantization error |
| --- | --- | --- |
| Position | `unorm16` per axis over AABB | `axisExtent / 131,070` (0.76 mm over 100 m) |
| `uv0` | `unorm16` over UV range | `uvExtent / 131,070` |
| Normal and tangent | Octahedral `snorm16` pairs + 1-bit sign | `< 0.005°` |
| Vertex color / skin weight | `unorm8` | `1 / 510` (color), `< 1 / 255` (weights) |

Vertices and triangles stay in your exact input order with no welding or dropping. The one exception is auto-generated tangents: if you omit `tangents`, vertices along a mirrored UV seam split and append copies at the end of the vertex buffer. If your normal maps were baked against MikkTSpace tangents, compute and pass explicit `tangents`. For flat shading, duplicate vertices per face (or use `createModel().build(name, { flat: true })`).

## Pinned quantization ranges

By default, positions are quantized over the mesh's own bounding box. Rebuilding the mesh with one vertex moved past that box therefore changes every vertex's bytes and the mesh's `aabbMin`/`aabbMax`. To keep them fixed, pass `ranges`:
- Positions are then quantized over `[aabbMin, aabbMax]`, and `uv0` over `[uvMin, uvMax]` when you give those.
- A value outside its pinned range throws, naming the vertex.
- The returned mesh carries exactly these numbers, so you can pass a built mesh back as its own `ranges`.

```ts
const box = { aabbMin: [0, -4, 0], aabbMax: [63, 4, 63] };
const terrain = buildMesh({ ...terrainInput, ranges: box });
const raised = buildMesh({ ...terrainInput, positions: editedPositions, ranges: terrain });
// Same box and uv0 range: only the moved vertices and their generated normals and tangents differ.
```

## Your own vertex attributes

`attributes` adds named per-vertex streams beside the built-in ones, such as a cloth's bend weight or a strategy map's overlay vector. Shader hooks and materials will read them by name. That half arrives with custom shading in 0.6.0; until then the renderer draws such a mesh without its attributes.

```ts
const flag = buildMesh({
  ...flagInput,
  attributes: [
    { name: 'bend', size: 1, values: bendWeights },     // one float a vertex
    { name: 'overlay', size: 3, values: overlayColors }, // three floats a vertex
  ],
});
```

- Values are stored as `float32`, exactly as given, `size` (1 to 4) per vertex in vertex order. The mesh gives them back as `attributes`: `{ name, size, data }`, with `data` holding little-endian `float32` bytes.
- A mesh has at most 4 attributes and 16 floats a vertex. A name is 1 to 32 letters, digits and underscores starting with a letter, and unique in the mesh, ignoring case. It must not be a built-in input (`position`, `normal`, `tangent`, `uv`, `uv0`, `uv1`, `color`, `joints`, `weights`, `secondaryUv`, `morph`, `lightmapUv`, `instance`, in any case) or start with `gl_` or `a_`.
- A vertex copied at a mirrored UV seam takes its values along, and so does every part `buildMeshes` splits a large mesh into.
- Values are never moved by a transform. Once the renderer reads attributes, a mesh that has them is not merged into static geometry; it stays instanced.
- With `mutable: true`, a scene edit's `updateMesh` uploads only the vertices whose values changed in each attribute, seam copies included. `replaceMesh` and `updateMesh` keep a mesh's attribute names and sizes.
- Packs keep the same attributes from glTF files: see `--attribute` in [Tools](../reference/tools.md#packts).

## Skinned meshes

Pass `joints` and `weights`, then spawn with `jointOffset` from your `AnimWorld` instance:

```ts
const arm = buildMesh({
  name: 'arm',
  positions: [0, 0, 0, 0.1, 0, 0, 0, 1, 0, 0.1, 1, 0],
  indices: [0, 1, 2, 2, 1, 3],
  joints: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
  weights: [1, 0, 0, 0, 1, 0, 0, 0, 0.7, 0.3, 0, 0, 0.7, 0.3, 0, 0],
});
```

> [!IMPORTANT]
> Because `buildMesh` only sees the bind pose, widen `boundsMin` and `boundsMax` on the returned `MeshDesc` if animations move limbs outside the bind box (`boundsMin`/`boundsMax` must enclose `aabbMin`/`aabbMax`), or animated parts will frustum-cull too early.

## Exceeding 65,535 vertices

Above 65,535 vertices, `buildMesh` throws unless you either split with `buildMeshes(input)` (recommended: returns `<name>/0`, `<name>/1`, ... using `uint16` indices and one shared quantization box so seams stay exact) or pass `{ wideIndices: true }` to `buildMesh` (keeps one mesh with `uint32` indices at twice the index memory).

```ts
import { buildMeshes, type StaticInstanceDesc } from 'zorzajs';

const parts = buildMeshes(terrainInput); // e.g. 90,601 vertices -> 2 uint16 meshes
const statics: StaticInstanceDesc[] = parts.map((_, i) => ({
  mesh: i,
  position: [0, 0, 0],
  rotation: [0, 0, 0, 1],
  scale: 1,
}));
```

Every invalid input (bad array lengths, non-finite float32 values, out-of-range indices, zero normals, degenerate tangents, float colors outside `[0, 1]`, conflicting `colors`/`lightmapUvs` or `submeshes`/`material`) throws an `EngineError` naming the function, mesh, and field.

## How `buildMesh` differs from `tools/pack.ts`

| Aspect | `tools/pack.ts` | `buildMesh` |
| --- | --- | --- |
| Duplicate vertices and zero-area triangles | Welds duplicates and drops degenerate triangles | Keeps your exact vertices and triangles |
| Missing normals | Flat normals (glTF spec) | Smooth area-weighted normals |
| Out-of-range colors or lightmap UVs | Clamps with a warning | Throws `EngineError` |
| Morph targets | Packed automatically | Attach `MeshDesc.morph` yourself |
