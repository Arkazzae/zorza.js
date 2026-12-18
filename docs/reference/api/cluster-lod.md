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

Static placements of clustered or streamed meshes take the per-view instance path. The current level supplies its original mesh for picking and shadow casting. The camera cut has no effect on another camera or on [GI geometry](gi.md#from-scene-content). The hierarchy requires a rigid mesh with one material. Keep skinned, morphing and UV2 lightmap receivers on ordinary meshes. Use a separate dense mesh for details in front of baked walls.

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

## Cull behind walls

Pass `clusterVisibility: new ClusterVisibility(occluders, 128, mask)` to `createScene`. Each occluder has twelve numbers in `corners`, four world-space XYZ points in perimeter order. Use convex planar quads fully inside real opaque two-sided surfaces. Surround a doorway with separate quads and set the door's `enabled` to false before opening it. Holes, glass and moving surfaces require matching updates from the application.

The CPU builds a conservative reverse-Z depth pyramid for each view matching the exact visibility mask (default −1). Only fully covered cells can hide a positive-error cluster instance. Quads crossing the near plane contribute no coverage. The width must be a power of two from 4 to 1024. Read `hiddenInstances` for the latest view and `depthBytes` for pyramid storage. See the [rendering checks](../../../examples/cluster-gi-check/main.ts).
