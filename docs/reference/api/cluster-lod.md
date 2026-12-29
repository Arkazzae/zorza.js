# Cluster LOD

`zorzajs/cluster-lod` builds a hierarchy for a dense, indexed, rigid mesh. Each camera chooses the coarsest groups within its error bound. WebGPU and WebGL 2 draw ranges from a shared index pool. Ordinary meshes keep their existing draw path.

## Build a mesh

```ts
import { buildClusterMesh } from 'zorzajs/cluster-lod';

const relief = buildClusterMesh({
  name: 'relief', positions, normals, uvs, indices, material: 0,
}, { pixelError: 1 });
const scene = await engine.createScene({
  meshes: [relief], materials, statics: [{ mesh: 0 }],
});
scene.add(0, { position: [2, 0, 0] });
```

Pass one primitive. Use `Float32Array` for XYZ positions, XYZ normals and UV pairs, and `Uint32Array` for triangle indices. A material index defaults to zero. A material name also works when creating a scene. Use numeric indices when packaging pages. Pass `pick` or `stretch` when needed. Build offline or during loading. Inspect `fallbackReason` when `clusterLod` is absent. A mesh that cannot be reduced safely retains its original draw.

`pixelError` defaults to one output pixel. Zero draws the original indices in their original order. The selector accounts for projection, scale and near-plane intersections. The builder limits clusters to `clusterTriangles` triangles (1–128, default 128) and `clusterVertices` vertices (3–256, default 256). `groupClusters` requests 8–32 clusters per group (default 16). `stopRatio` defaults to 0.85 and stops a group that retains too many triangles.

Static placements of clustered or streamed meshes take the per-view instance path. The current level supplies its original mesh for picking and, without [`shadowError`](#cast-shadows-with-a-coarser-cut), for shadow casting. The camera cut has no effect on another camera or on [GI geometry](gi.md#from-scene-content). The hierarchy requires a rigid mesh with one material. Keep skinned, morphing and UV2 lightmap receivers on ordinary meshes. Use a separate dense mesh for details in front of baked walls.

## Cast shadows with a coarser cut

From 0.9.0, `shadowError` makes a mesh cast with a coarser cut of itself. Picking and the camera keep their own detail.

```ts
import { buildClusterMesh } from 'zorzajs/cluster-lod';

const rock = buildClusterMesh({ name: 'rock', positions, normals, uvs, indices }, { shadowError: 0.02 });
```

`shadowError` is an error in the mesh's units, before an instance's scale. It is finite and at least 0, and absent by default. The builder stores the cut after the cluster pool, so the mesh's index data grows by the cut. If the cut is no smaller than the source, the full mesh casts. A bad value throws a `RangeError`.

One cut serves every light and cascade. Choose the error for the closest shadow view that sees the mesh: about one texel of its shadow map is a good start. A larger error can open gaps at contacts or make a surface shadow itself. Compare against a mesh without the option.

The option saves shadow triangles only, and only in frames that draw a shadow view. Meshes built by `packClusterMesh` and `packClusterGroups` do not carry it. The [shadow LOD check](../../../examples/shadow-lod-check/main.ts) draws it on both backends, and the [trial record](../../development/experiments/shadow-budgets.md) has the timings.

## Stream levels

`packClusterMesh(mesh, pageBytes)` returns a JSON manifest and numbered pages of up to 128 KiB by default. Write each page unchanged. A page reader returns its `Uint8Array` and honours the abort signal.

```ts
import { ClusterStream } from 'zorzajs/cluster-lod';

const stream = await ClusterStream.open(manifest, async (page, signal) => {
  const response = await fetch('/relief/' + page, { signal });
  if (!response.ok) throw new Error('Missing relief page ' + page);
  return new Uint8Array(await response.arrayBuffer());
}, 128 * 1024 * 1024);
const scene = await engine.createScene({
  meshes: [stream.mesh], materials, statics: [{ mesh: 0 }],
}, { editable: true });
if (await stream.request(0)) {
  const edit = scene.edit();
  edit.replaceMesh(0, stream.mesh);
  const report = await edit.commit();
  console.log(report.uploadBytes);
}
```

Keep the frame loop running while an edit commits. Start with `stream.mesh` so WebGPU can refine an existing static. A streamed root retains its stretch and mirror variants across replacements. If an unrelated edit fails, retry the commit with `stream.mesh`. A second request for the same resident level returns `false`.

Replacing an ordinary bundled static with a hierarchy requires recreating its placement. Replace an entire cluster mesh when geometry changes. An in-place vertex update would invalidate the error bounds.

`request(error, signal?)` uses absolute object-space error. Zero requests the complete hierarchy and `Infinity` selects the resident root. Intermediate levels are complete fixed cuts. A new request supersedes the last one. No change, cancellation or insufficient budget returns `false`. Missing and corrupt pages reject. The previous cut stays usable. `cancel()` stops pending work. Only a successful request changes `mesh` and `level`. Call `sample(error)` once per frame to count frames above budget in `fallbackFrames`.

The byte budget includes the root, active cut and pending level buffers (`residentBytes` and `loadingBytes`). Allow room for all three during transitions. If a cancelled read still holds the space a new request needs, the new request waits until that read settles. Readers should honour the abort signal promptly.

The budget excludes application caches, the manifest, renderer allocations and GPU memory. `uploadBytes` counts vertex and index payload exposed by the latest request. The scene edit report measures GPU uploads.

## Page by group

`ClusterStream` above switches whole levels. `ClusterGroupStream` pages each group on its own, so detail arrives where the camera looks and leaves where it no longer does. No scene edit is involved.

```ts
import { buildClusterMesh, ClusterGroupStream, packClusterGroups } from 'zorzajs/cluster-lod';

// Offline: write the manifest as JSON and each page as a file.
const { manifest, pages } = packClusterGroups(buildClusterMesh({ name: 'cliff', positions, normals, uvs, indices }));

// In the game.
const stream = await ClusterGroupStream.open(manifest, async (page, signal) => {
  const response = await fetch('/cliff/' + page, { signal });
  if (!response.ok) throw new Error('Missing cliff page ' + page);
  return new Uint8Array(await response.arrayBuffer());
}, { budgetBytes: 64 * 1024 * 1024 });
const scene = await engine.createScene({ meshes: [stream.mesh], materials, statics: [{ mesh: 0 }] });

engine.frame(scene, camera, now);
stream.update(); // once a frame, after drawing
```

A group is split only when the pages of all its replacements are resident and every group above it may be split. Until then the coarser parent draws, so late, missing and damaged pages never leave a hole. `open` reads the hierarchy and the root pages and rejects if one of them fails. A later failure is counted in `failedReads` and retried after a growing delay.

<!-- members: zorzajs/cluster-lod ClusterGroupStreamOptions -->

| Option | Default | Meaning |
| --- | --- | --- |
| `budgetBytes` | required | Hierarchy, slot pool and pages being read. `open` refuses a smaller one and names what it needs |
| `maxInFlight` | 4 | Pages being read or waiting for upload, 1 to 64 |
| `uploadBytesPerFrame` | 512 KiB | Most vertex and index bytes one `update()` makes resident; at least one slot. The first frame of a scene writes every resident slot, past this cap |
| `signal` | none | Aborts `open` |

The pool holds as many equal slots as the budget allows, up to one per page. The renderer's buffers hold one copy of it, which the budget does not count twice. Reads start with the largest projected error in pixels.

A read nothing has wanted for 30 updates is aborted. When the pool is full, the page unused longest leaves first, and only after 30 updates without use. A page still in use gives way only to a request with more than twice its projected error, so a budget that is too small settles on a steady picture.

<!-- members: zorzajs/cluster-lod ClusterGroupStream -->

| Member | Meaning |
| --- | --- |
| `mesh` | Give it to `createScene` |
| `update()` | Call once a frame. It allocates nothing while there is nothing to read |
| `residentBytes`, `poolBytes`, `inFlightBytes` | Occupied, allocated and reserved bytes |
| `uploadBytes`, `peakUploadBytes` | Vertex and index bytes made resident by the latest update, and the most by one |
| `peakUpdateMs` | Longest update that made pages resident |
| `fallbackFrames` | Updates before which a view wanted a group it could not draw |
| `evictedPages` | Pages that gave their slot to another |
| `failedReads`, `lastError` | Failed or damaged reads |
| `pageCount`, `slotCount`, `residentPages`, `settled` | Progress |
| `destroy()` | Aborts reads. What is resident stays drawable |

`packClusterGroups(mesh, pageBytes)` takes pages of 8 KiB to 1 MiB, 128 KiB by default. Each page carries its own vertices, so borders repeat between pages. At `pixelError: 0` with every page resident, the drawn triangles are the source triangles, in a different order.

The groups that could not be reduced are always resident. **Shadows and picking use only those, the coarsest cut**, so a shadow can differ from the silhouette seen up close. [Scene GI](gi.md#from-scene-content) refuses a paged mesh. Give a paged mesh to `createScene`; a scene edit that adds or replaces one is refused. See the [rendering checks](../../../examples/cluster-stream-check/main.ts).

## Cull behind walls

Pass `clusterVisibility: new ClusterVisibility(occluders, 128, mask)` to `createScene`. Each occluder has twelve numbers in `corners`, four world-space XYZ points in perimeter order. Use convex planar quads fully inside real opaque two-sided surfaces. Surround a doorway with separate quads and set the door's `enabled` to false before opening it. Holes, glass and moving surfaces require matching updates from the application.

The CPU builds a conservative reverse-Z depth pyramid for each view matching the exact visibility mask (default −1). Only fully covered cells can hide a positive-error cluster instance. Quads crossing the near plane contribute no coverage. The width must be a power of two from 4 to 1024. Read `hiddenInstances` for the latest view and `depthBytes` for pyramid storage. See the [rendering checks](../../../examples/cluster-gi-check/main.ts).
