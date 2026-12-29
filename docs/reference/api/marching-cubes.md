# Marching Cubes

> `zorzajs/marching-cubes` is experimental in 0.9.0. Its names and options may change in a later minor release.

`zorzajs/marching-cubes` turns a sampled scalar field into a surface, and keeps a field in chunks that a game changes while it runs: digging, caves, blobs. A sample above `iso` (default 0) is inside. It needs no engine and runs in Node and in workers. The guide is [Digging](../../guides/world-streaming-and-edits.md#digging-marching-cubes-chunks).

```ts
import { buildMesh } from 'zorzajs';
import { chunkMeshInput, createFieldChunk, editFieldChunks } from 'zorzajs/marching-cubes';

const ground = (x: number, y: number, z: number): number => 4 - y;
const chunks = [0, 1].map((x) => createFieldChunk({ at: [x, 0, 0], cells: 16, step: 0.5, value: ground }));
const mesh = buildMesh(chunkMeshInput(chunks[0], { maxTriangles: 8000 }));

// Remove a ball of 1.5 m around (8, 4, 4): both chunks change. The box is a step wider than the ball.
const touched = editFieldChunks(chunks, { min: [6, 2, 2], max: [10, 6, 6] },
  (x, y, z, old) => Math.min(old, Math.hypot(x - 8, y - 4, z - 4) - 1.5));
```

## Chunks

- `createFieldChunk({ at, cells, step, value, name? })` (`FieldChunkOptions`) samples one chunk. `at` is its chunk coordinate (integers, negative too), so its low corner is at `at * cells * step` in the world. `cells` is the number of cells along each side, 1 to 256. `step` is the distance between samples in metres and must be a power of two. `value(x, y, z)` takes a world position and must depend on it alone.
- A chunk holds `(cells + 3)^3` float32 samples in `chunk.field.values`: the corners of its cells and one margin layer around them, for the normals. A chunk of 16 cells takes 27 kB, one of 32 cells 171 kB.
- `editFieldChunks(chunks, box, value)` calls `value(x, y, z, old)` for every sample inside `box`, margin layers included, and returns the chunks in which a sample changed. Mesh exactly those again. Neighbours that only share the layer are among them. Give it every chunk the box can reach, or their shared samples drift apart. `value` must depend on its arguments alone. A result that is not finite throws and leaves the field partly edited.
- `chunkMeshInput(chunk, { maxTriangles, iso?, material?, wideIndices? })` (`ChunkMeshOptions`) gives the input of `buildMesh`, with the chunk's name and `ranges`. Vertices are in world metres, so place the mesh at `[0, 0, 0]`.

A chunk with no surface gives one triangle of zero area at its low corner. It draws nothing, and the mesh index and its static stay.

## Seams

`buildMesh` stores positions as 16-bit fractions of a box, so two meshes built over their own boxes can give a shared point two positions. `chunkRanges(at, cells, step)` returns the chunk's box, which `chunkMeshInput` passes as `ranges`. A point that two chunks share then decodes to one float32 position in both meshes. Its normal has the same bytes. This holds when:

- every chunk of the field has the same `cells` and `step` (no levels of detail),
- `step` is a power of two,
- the chunks lie within 2^24 (16,777,216) steps of the origin. A chunk past that is refused. At a step of 0.25 m this is 4,194 km.

The seam holds up to that limit, but the shape is coarser far from the origin. There float32 rounds the point where the surface crosses a cell. The rounding is 1/512 of a cell at 16,384 steps (4 km at 0.25 m) and 1/8 of a cell at 1,048,576 steps (262 km).

Place every chunk mesh with the same transform and with `merge: false`. Where the field's gradient is exactly zero the normal comes from the chunk's own triangles, and two chunks can differ there.

## Capacity

- `maxTriangles` is required. A surface that needs more is refused with the chunk's name and the count it needs, before anything is allocated. A chunk of `n` cells a side can need at most `5 * n^3`. A flat ground takes about `2 * n^2`.
- Above 65,535 vertices a chunk is refused unless `wideIndices` is set. A chunk of 16 cells cannot reach it. One of 32 cells can, with a field that crosses most lattice edges.

A refused edit has already changed the field. Raise the limit or undo the edit before the next mesh.

## Fields of your own

- `marchingCubes(field, { maxTriangles, iso?, maxVertices?, name? })` (`MarchingCubesOptions`) returns `Geometry` as `zorzajs/geometry` does, for `buildMesh`: shared vertices, normals against the field's gradient, uv 0. `field` is `{ values, dims, spacing, origin?, offset?, margin? }`, `values` x fastest, at most 2^26 samples. The surface is closed when no sample on the outer layer is inside. An empty surface has empty arrays, which `buildMesh` refuses.
- `sampleField(value, cells, spacing, origin?, offset?)` samples a function into such a field with a margin of 1.
- `chunkRanges` gives the ranges for two fields meshed apart that share a face, under the rules above.

## Limits

- Two inside samples across the body of one cell are not examined. The surface stays closed but may join or separate differently from the trilinear field there.
- Sharp edges and corners are rounded to the lattice. There is no simplification, no level of detail, no uv and no colour field. A material without textures suits it.
- A mesh with picking (`pick`) or other `buildMesh` options: spread the input, `buildMesh({ ...chunkMeshInput(chunk, options), pick: true })`, and keep them on every rebuild.

## Time

Measured on a 20-thread desktop with other work running, one edit of a rolling ground, median of 101, in Node 26:

| Chunk | Triangles | Field edit | Meshing | `buildMesh` | Together |
| --- | --- | --- | --- | --- | --- |
| 16 cells | 1,046 | 0.01 ms | 0.15 ms | 0.30 ms | 0.50 ms |
| 32 cells | 3,880 | 0.02 ms | 1.22 ms | 1.23 ms | 2.48 ms |

In Chrome 158 the same edit, staging `replaceMesh` included, takes 0.7 to 0.8 ms at 16 cells and 2.9 to 3.8 ms at 32 (median of 60, both backends). The new surface is drawn a frame or two after `commit`.

One edit allocates about 0.2 MB of JavaScript heap at 16 cells and 0.5 MB at 32, besides the typed arrays of the surface and the mesh (50 kB and 180 kB). Meshing keeps its scratch buffers between calls. There is no worker entry: a chunk of 32 cells is within a few milliseconds.
