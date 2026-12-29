# Wireframe

> `zorzajs/wireframe` is experimental in 0.9.0. Its names and options may change in a later minor release.

`zorzajs/wireframe` gives the edges of a mesh's triangles as [line segments](../../guides/picking-and-lines.md#drawing-and-picking-3d-points-and-lines). Drawing them is the lines' own work, so no material and no forward pipeline changes, and a page that does not import it pays nothing.

```ts
import { wireframeLines } from 'zorzajs/wireframe';

const wire = scene.createLines({ ...wireframeLines(mesh), color: [0, 0, 0, 1], size: 1 });
wire.setWorld(worldMatrix); // where the mesh stands: a column-major 4 × 4
```

`wireframeLines(mesh)` takes a `MeshDesc` and returns `{ kind, positions, indices }`, each edge once, in the mesh's own space. Two vertices at the same place count as one, so a seam of uvs or normals does not double its edges.

The set does not follow an object by itself: call `setWorld` when the object moves. A skinned or morphed mesh is drawn as it rests. The lines are depth tested against the scene, so where they lie on the surface they were taken from, part of each width is under it. To see all of it, give the surface's material a negative [`depthBias`](../../guides/materials.md#paint-and-stamps-that-lie-on-a-surface), or set the set's `onTop` to draw the lines over everything.
