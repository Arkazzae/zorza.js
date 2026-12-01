# Custom meshes (`buildMesh` and `buildMeshes`)

Turn arbitrary vertex and index arrays (terrain, roads, procedural props, custom skinned meshes) into GPU-ready `MeshDesc` records using the same encoder as `tools/pack.ts`.

For standard primitives and hierarchical part trees, see [Geometry in code](geometry-in-code.md).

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

`n = positions.length / 3`. Arrays may be plain `number[]` or typed arrays (floats round to `float32`).

| Field | Length | Default | Meaning |
| --- | --- | --- | --- |
| `name` | — | required | Mesh name for `scene.spawn(name)` and error messages |
| `positions` | `3n` | required | Vertex positions in meters (≥ 1 vertex) |
| `indices` | multiple of 3 | required | Counter-clockwise triangle indices (`0 .. n-1`, ≥ 1 triangle) |
| `normals` | `3n` | auto smooth | Normalized; zero-length normal throws |
| `uvs` | `2n` | `0` | `uv0` in glTF convention (top-left origin) |
| `tangents` | `4n` | generated | `(x, y, z, bitangentSign)`; orthogonalized against normal |
| `lightmapUvs` | `2n` | `0` | In `[0, 1]`; mutually exclusive with `colors` |
| `colors` | `4n` | none | Linear RGBA (`Uint8Array`/`Uint8ClampedArray` `0..255`, or floats in `[0, 1]`); mutually exclusive with `lightmapUvs` |
| `joints`, `weights` | `4n` each | none | Provide both to emit the 32 B skinned vertex layout (joints `0..255`, non-negative weights normalized to sum 255) |
| `submeshes` | — | single range | `{ firstIndex, indexCount, material }[]` (mutually exclusive with `material`) |
| `material` | — | `0` | Material index for the single submesh |
| `wideIndices` | — | `false` | `buildMesh` only: emit `uint32` indices above 65,535 vertices |

## Encoding precision and vertex order

`buildMesh` uses the exact same quantizers as `tools/pack.ts` (`static` 24 B/vertex, `skinned` 32 B/vertex):

| Attribute | Storage | Max quantization error |
| --- | --- | --- |
| Position | `unorm16` per axis over AABB | `axisExtent / 131,070` (0.76 mm over 100 m) |
| `uv0` | `unorm16` over UV range | `uvExtent / 131,070` |
| Normal & tangent | Octahedral `snorm16` pairs + 1-bit sign | `< 0.005°` |
| Vertex color / skin weight | `unorm8` | `1 / 510` (color), `< 1 / 255` (weights) |

- Vertices and triangles stay in your exact input order (no welding or dropping).
- **Generated tangents:** When `tangents` is omitted, tangents derive from `uv0` and triangles; vertices sitting on a mirrored UV seam are split and appended at the end of the vertex buffer. If your normal maps were baked for MikkTSpace, compute and pass explicit tangents.
- **Flat shading:** Duplicate vertices per face with face normals (or use `createModel().build(name, { flat: true })`).

## Skinned meshes and bounds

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

Because `buildMesh` only sees the bind pose, widen `boundsMin` and `boundsMax` on the returned `MeshDesc` if your animations extend past the bind AABB (`boundsMin`/`boundsMax` must enclose `aabbMin`/`aabbMax`).

## More than 65,535 vertices

Above 65,535 vertices, `buildMesh` throws unless you choose one of:

1. **`buildMeshes(input)`** *(recommended)* — splits into `<name>/0`, `<name>/1`, ... under 65,535 vertices with `uint16` indices. All parts share the full input's quantization box and UV range so seams stay exact.
2. **`buildMesh({ ...input, wideIndices: true })`** — keeps one mesh with `uint32` indices (2× index bytes) and exact input vertex order.

```ts
import { buildMeshes, type MeshInput, type StaticInstanceDesc } from 'zorzajs';

const parts = buildMeshes(terrainInput); // e.g. 90,601 vertices -> 2 uint16 meshes
const statics: StaticInstanceDesc[] = parts.map((_, i) => ({
  mesh: i,
  position: [0, 0, 0],
  rotation: [0, 0, 0, 1],
  scale: 1,
}));
```

## Validation errors

Every invalid input (bad array length, non-finite float32, out-of-range index, zero normal, degenerate tangent, float color outside `[0, 1]`, `colors` + `lightmapUvs`, `submeshes` + `material`, > 65,535 vertices without `wideIndices`) throws an `EngineError` naming the function, mesh, and field.

## `tools/pack.ts` vs. `buildMesh`

| Aspect | `tools/pack.ts` | `buildMesh` |
| --- | --- | --- |
| Duplicate vertices & degenerate triangles | Welds duplicates; drops zero-area triangles | Preserves your exact vertices & triangles |
| Missing normals | Flat normals (glTF spec) | Smooth area-weighted normals |
| Out-of-range colors / lightmap UVs | Clamps with warning | Throws `EngineError` |
| Morph targets | Packed automatically | Attach `MeshDesc.morph` manually |
