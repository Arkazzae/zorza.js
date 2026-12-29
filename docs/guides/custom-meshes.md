# Custom meshes (`buildMesh` and `buildMeshes`)

`buildMesh` turns arrays of positions, normals, UVs and indices into a `MeshDesc`, a mesh you put in your scene content's `meshes`. Use it for terrain, roads or any geometry your game makes at run time. `buildMeshes` does the same for a mesh over 65,535 vertices.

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

Spawn the result by its name, `scene.add('floor')`, or place it as a static by its index in `meshes`. For built-in primitives and models made of parts, see [Geometry in code](geometry-in-code.md).

## `MeshInput` fields

With `n = positions.length / 3`, arrays can be plain `number[]` or typed arrays (floats round to `float32`):

| Field | Length | Default | Meaning |
| --- | --- | --- | --- |
| `name` | | required | Used in error messages and `scene.add(name)` |
| `pick` | `boolean` | `false` | Include triangles in ray picks and pointer events. Requires static layout without morph targets. |
| `stretch` | `boolean` | `false` | Allow unequal or negative axis scales on dynamic instances. |
| `positions` | `3n` | required | Vertex positions in meters (at least 1 vertex) |
| `indices` | multiple of 3 | required | Counter-clockwise triangle indices (`0..n-1`, at least 1 triangle) |
| `normals` | `3n` | auto smooth | Normalized; a zero-length normal throws |
| `uvs` | `2n` | `0` | `uv0` with top-left origin |
| `tangents` | `4n` | generated | `(x, y, z, bitangentSign)`, orthogonalized against normal |
| `lightmapUvs` | `2n` | `0` | In `[0, 1]`; mutually exclusive with `colors` |
| `colors` | `4n` | none | Linear RGBA (`Uint8Array`/`Uint8ClampedArray` `0..255`, or floats in `[0, 1]`); mutually exclusive with `lightmapUvs` |
| `joints` | `4n` | none | Joint indices `0..255`; give with `weights` for the 32 B skinned layout |
| `weights` | `4n` | none | Non-negative, not all zero per vertex; normalized to sum 255; give with `joints` |
| `submeshes` | | single range | `{ firstIndex, indexCount, material }[]`; mutually exclusive with `material` |
| `material` | | `0` | Material index for the single submesh |
| `wideIndices` | | `false` | `buildMesh` only: allow `uint32` indices above 65,535 vertices |
| `ranges` | | input's own | `{ aabbMin, aabbMax, uvMin?, uvMax? }`: pin the quantization box and `uv0` range (see below) |
| `mutable` | | `false` | Lets a scene edit's `updateMesh` change the vertices in place (see below) |
| `attributes` | `size · n` each | none | `{ name, size, values }[]`: your own vertex attributes, 1 to 4 floats a vertex (see below) |

## Vertex order and tangents

Vertices and triangles stay in your exact input order, with no welding or dropping. The one exception is generated tangents: if you omit `tangents`, vertices along a mirrored UV seam split, and their copies go at the end of the vertex buffer.

If your normal maps were baked against MikkTSpace tangents, compute and pass explicit `tangents`. For flat shading, duplicate vertices per face, or use `createModel().build(name, { flat: true })`.

Positions are stored to within 0.76 mm over a 100 m mesh, and normals to within 0.005°. [Vertex precision](../architecture/gpu-and-shaders.md#vertex-precision-of-built-meshes) gives the storage and error of each attribute.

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

## Walls that meet

Positions are stored in 16 bits over the box of each mesh. Two meshes that meet therefore round their shared edge twice, and a bright sky shows through the crack as single pixels. Give the meshes of a level one grid with `buildAlignedMesh` and a step, a power of two in metres:

```ts
import { buildAlignedMesh } from 'zorzajs/geometry';

const step = 1 / 2048;
const walls = [buildAlignedMesh(west, step), buildAlignedMesh(east, step)];
```

A packed level takes the step as an option for each input, `positionStep` in the API and `--position-step 1/2048` in the CLI ([packer](../reference/api/packer.md#a-grid-that-meshes-share)). The corners, and the distances between the origins, of meshes that shall meet must be multiples of the step.

A corner that lies in the middle of a neighbour's edge still leaves a crack. With `SceneOptions.cutoff` and `fade`, an object on a grid does not fade: it is there until the end of the range and then goes at once.

## Tiles that meet

Positions are stored in 16 bits over the box of each mesh, so two terrain tiles can round one shared border differently. The gap is a fraction of a millimetre, and it shows as sparkling cracks along the seam. Two settings close it:

```ts
// One box for every tile, in each tile's own coordinates, with room for the lowest and the highest ground.
const ranges = { aabbMin: [0, -20, 0], aabbMax: [32, 60, 32] };
const meshes = [buildMesh({ ...west, ranges }), buildMesh({ ...east, ranges })];
const scene = await engine.createScene({
  meshes,
  statics: [
    { mesh: 0, position: [0, 0, 0], merge: false },
    { mesh: 1, position: [32, 0, 0], merge: false },
  ],
});
```

`ranges` makes both tiles round on one grid. `merge: false` keeps the engine from baking a tile into the static geometry of its chunk, which rounds again over the bounds of that chunk. Each tile then costs a draw of its own.

Give the two border rows the same coordinates and heights, and place the tiles at whole numbers of metres. A wider height range makes each step coarser: over 80 m it is 1.2 mm. `buildMeshes` does the same for the parts it splits one input into.

## Change a mesh in a running scene

Build the mesh with `mutable: true` and pinned `ranges`, and create the scene with `editable: true`. Later, build it again with its own `ranges` and stage the result with a scene edit's `updateMesh`:

```ts
const box = { aabbMin: [0, -4, 0], aabbMax: [63, 8, 63] }; // room for every height you will edit
const terrain = buildMesh({ ...terrainInput, ranges: box, mutable: true });
const scene = await engine.createScene({ meshes: [terrain] }, { editable: true });
scene.add(0);

const edit = scene.edit();
edit.updateMesh(0, buildMesh({ ...terrainInput, positions: editedPositions, ranges: terrain, mutable: true }));
await edit.commit();
```

A vertex moved outside the pinned box throws, so leave room in it. The engine uploads only the vertices whose bytes changed. An update keeps the vertex count, the triangles and the submeshes; to change them, use `edit.replaceMesh(index, mesh)`. `updateMesh` is refused while a merged static places the mesh: spawn it, or add its static in an edit with `merge: false`.

To add a mesh the scene did not start with, call `edit.addMeshes([mesh])`. It returns the index of the first added mesh. [Runtime scene edits](world-streaming-and-edits.md) covers groups, statics and commit budgets.

## Per-vertex colors

Pass `colors`, four per vertex, as bytes from 0 to 255 or floats from 0 to 1:

```ts
const tile = buildMesh({
  name: 'tile',
  positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1],
  indices: [0, 2, 1, 0, 3, 2],
  colors: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]),
});
```

The colors are linear RGBA and multiply the material's base color and alpha. With the default white material the corners show red, green, blue and white, blended across each triangle. A mesh with `colors` cannot take `lightmapUvs`.

## Your own vertex attributes

`attributes` adds named per-vertex streams beside the built-in ones, such as a cloth's bend weight or a strategy map's overlay vector. A [custom shader](../reference/api/shaders-and-hooks.md#portable-shader-hooks) can read the streams it declares by name.

```ts
const flag = buildMesh({
  ...flagInput,
  attributes: [
    { name: 'bend', size: 1, values: bendWeights },     // one float a vertex
    { name: 'overlay', size: 3, values: overlayColors }, // three floats a vertex
  ],
});
```

- `buildMesh` stores values as `float32`, exactly as given, `size` (1 to 4) per vertex in vertex order. The mesh gives them back as `attributes`: `{ name, size, data }`, with `data` holding little-endian `float32` bytes.
- From 0.9.0, `compactAttributes(mesh, { bend: 'float16x2' })` from `zorzajs/geometry` stores attributes in [compact formats](../reference/api/shaders-and-hooks.md#compact-attribute-formats), and each one it changes has a `format`.
- A mesh has at most 4 attributes and 16 floats a vertex. A name is 1 to 32 letters, digits and underscores starting with a letter, and unique in the mesh, ignoring case.
- A name must not be a built-in input (`position`, `normal`, `tangent`, `uv`, `uv0`, `uv1`, `color`, `joints`, `weights`, `secondaryUv`, `morph`, `lightmapUv`, `instance`, in any case) or start with `gl_` or `a_`.
- A vertex copied at a mirrored UV seam takes its values along, and so does every part `buildMeshes` splits a large mesh into.
- Values are never moved by a transform, also when static geometry is merged. From 0.9.0, in a scene with hooks, statics of meshes whose attribute names, sizes and formats agree merge like other statics. A `mutable` mesh with attributes stays instanced.
- A merged mesh is not kept for later spawns: set `SceneOptions.keepMergedSources`, or place the static with a scene edit's `merge: false`, as for any other mesh.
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

const reach = 0.5; // metres the animations move past the bind box
const animatedArm = {
  ...arm,
  boundsMin: [arm.aabbMin[0] - reach, arm.aabbMin[1] - reach, arm.aabbMin[2] - reach],
  boundsMax: [arm.aabbMax[0] + reach, arm.aabbMax[1] + reach, arm.aabbMax[2] + reach],
};
```

`buildMesh` sees only the bind pose. If animations move limbs outside the bind box, widen `boundsMin` and `boundsMax` as above and put `animatedArm` in `meshes`. Otherwise the engine culls the arm too early, while part of it is still in view. The bounds must enclose `aabbMin` and `aabbMax`.

## Exceeding 65,535 vertices

Above 65,535 vertices, `buildMesh` throws. Choose one:

- `buildMeshes(input)` splits the mesh into `<name>/0`, `<name>/1`, … with `uint16` indices. Every part shares one quantization box, so the seams match exactly. Place every part.
- `buildMesh({ ...input, wideIndices: true })` keeps one mesh with `uint32` indices, at twice the index memory.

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

## Errors

Invalid input throws an `EngineError` that names the function, the mesh and the field:

```text
buildMesh: mesh 'floor': normals has 9 numbers, expected 12 (3 for each of the 4 vertices)
```

The same happens for wrong array lengths, values that are not finite as `float32`, indices out of range, zero normals and degenerate tangents. It also happens for float colors outside `[0, 1]`, both `colors` and `lightmapUvs`, or both `submeshes` and `material`.

## How `buildMesh` differs from `npx zorzajs pack`

`buildMesh` quantizes vertices with the packer's code, so the same arrays give the same vertex bytes as a packed glTF primitive. It treats your input differently:

| Aspect | `npx zorzajs pack` | `buildMesh` |
| --- | --- | --- |
| Duplicate vertices and zero-area triangles | Welds duplicates and drops degenerate triangles | Keeps your exact vertices and triangles |
| Missing normals | Flat normals (glTF spec) | Smooth area-weighted normals |
| Out-of-range colors or lightmap UVs | Clamps with a warning | Throws `EngineError` |
| Morph targets | Packed automatically | Attach `MeshDesc.morph` yourself |

Reference: [Mesh builders](../reference/api/content-and-geometry.md#mesh-builders-buildmesh-buildmeshes) and [`MeshInput`](../reference/api/content-and-geometry.md#meshinput).
