# Geometry built in code

How to turn arrays your game computes (terrain, roads, procedural props, debug shapes) into meshes the renderer draws, with `buildMesh` and `buildMeshes`. For someone who has the [quick start](../start/quick-start.md) running.

A pack is the usual source of meshes ([assets and packs](assets-and-packs.md)). When the geometry only exists at run time, build the renderer's `MeshDesc` from plain arrays instead. Both functions are exported from `src/engine.ts` and run at load time: they allocate and validate, so call them before `createScene`, never per frame.

## A first mesh

```ts
import { buildMesh, type Engine, type MaterialDesc } from '../../src/engine.ts';

// A 2 m square facing +Y: four vertices, two counter-clockwise triangles.
const floor = buildMesh({
  name: 'floor',
  positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1],
  normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  indices: [0, 2, 1, 0, 3, 2],
});

const stone: MaterialDesc = {
  name: 'stone', baseColorFactor: [0.5, 0.48, 0.45, 1], emissiveFactor: [0, 0, 0], roughnessFactor: 0.9, metallicFactor: 0,
  normalScale: 1, occlusionStrength: 1, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false,
};

async function level(engine: Engine) {
  return engine.createScene({
    meshes: [floor], textures: [], materials: [stone], lights: [],
    statics: [{ mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }],
  });
}
```

The mesh's one submesh is drawn with material 0 (`material` sets another; `submeshes` gives several). Like a packed mesh, it can be placed as a static, as here, or spawned by name with `scene.spawn('floor')`; a mesh that is placed is merged and cannot also be spawned unless `SceneOptions.keepMergedSources` is set ([scenes](scenes-and-instances.md#statics-and-dynamic-instances)).

## What goes in

`MeshInput`. Arrays may be plain number arrays or typed arrays; floats are rounded to float32 first, as a glTF file stores them. *n* is the number of vertices, `positions.length / 3`.

| Field | Length | Default | Meaning |
| --- | --- | --- | --- |
| `name` | | required | Error messages and `scene.spawn(name)` use it. |
| `positions` | 3*n* | required | Metres, at least one vertex. |
| `indices` | multiple of 3 | required | Triangle list, counter-clockwise front faces, at least one triangle, each index an integer below *n*. |
| `normals` | 3*n* | smooth normals | Normalised here. A zero normal fails. |
| `uvs` | 2*n* | 0 | uv0, any range, glTF's convention (origin at the top left). |
| `tangents` | 4*n* | generated | x, y, z and the bitangent sign w: bitangent = sign(w) × cross(normal, tangent). |
| `lightmapUvs` | 2*n* | 0 | In [0, 1]. Not with `colors`. |
| `colors` | 4*n* | none | Linear RGBA: a `Uint8Array` or `Uint8ClampedArray` of 0 to 255, or floats in [0, 1]. Not with `lightmapUvs`. |
| `joints`, `weights` | 4*n* each | none | Both or neither. With them the mesh is skinned. |
| `submeshes` | | one range | `{ firstIndex, indexCount, material }` over `indices`, as `MeshDesc.submeshes`; `firstIndex` and `indexCount` multiples of 3. |
| `material` | | 0 | The material of the one range when `submeshes` is absent. Not with `submeshes`. |
| `wideIndices` | | `false` | `buildMesh` only: allow more than 65 535 vertices in one mesh (below). |

## What comes out

A `MeshDesc`, the record the pack reader gives too:

- `layout` `'static'` (24 bytes a vertex) or, with `joints` and `weights`, `'skinned'` (32 bytes), in the layouts of [ARCHITECTURE.md §5](../../ARCHITECTURE.md#vertex-layouts).
- `indices` as uint16 and `indexFormat: 'uint16'` (uint32 with `wideIndices` above 65 535 vertices), `submeshes` as given, `vertexColors: true` when `colors` was given, and `indicesChecked: true` (every index was checked here, so `createScene` does not check them again).
- `aabbMin` and `aabbMax`, the box of the positions, which is also the box the positions are quantised over. The renderer culls with the sphere around it ([ARCHITECTURE.md §7](../../ARCHITECTURE.md#7-rendering-srcrender)). `uvMin` and `uvMax`, the range of uv0.

Vertex *i* of the input is vertex *i* of the mesh, and the triangles are the input's, in its order. Nothing is welded, dropped or reordered, so data you keep per vertex (morph targets, colours you write later) still lines up. The one exception is generated tangents at a mirrored UV seam (below), which append vertices after yours.

## Precision

The vertices are encoded by the packer's own code, so a mesh built here is exactly as precise as a packed one:

| Attribute | Stored as | Largest error |
| --- | --- | --- |
| Position | unorm16 per axis over the box | half a step: the box's size on that axis / 131 070 (a 100 m axis: 0.76 mm) |
| uv0 | unorm16 per axis over the uv range | its range / 131 070 per axis |
| Normal, tangent | octahedral snorm16 pair | under 0.005° |
| Bitangent sign | one bit | exact |
| Lightmap UV | unorm16 over [0, 1] | 1 / 131 070 |
| Colour | unorm8 | 1 / 510 per channel; bytes from a `Uint8Array` are stored as they are |
| Skin weight | unorm8, the four summing to 255 | under 1 / 255 |

An axis on which every position is equal (a flat floor) has a box of size 0 there: every vertex stores 0 and decodes to that value exactly. A mesh without `uvs` has a uv range of 0.

## Normals and tangents

Without `normals`, each vertex gets the area-weighted mean of the normals of the triangles that use it, which is smooth shading over shared vertices. For flat shading, give each face its own vertices (or your own normals). A vertex no triangle uses gets +Y.

Given `tangents` are made perpendicular to the normal and normalised; one that is zero or parallel to its normal fails. Without them the tangents are generated from uv0 and the triangles exactly as the packer generates them for a glTF primitive without `TANGENT`: each triangle's tangent along increasing u, weighted by its corner angle, made perpendicular to the normal, with the sign of the bitangent along decreasing v. That follows the glTF and MikkTSpace conventions and is close to, not identical with, MikkTSpace. Where the triangles at one vertex disagree on the handedness of uv0 (a mirrored UV seam), the vertex is split, as the packer splits it for a normal-mapped material: the copy is appended after your vertices and takes the mirrored triangles, so `vertexCount` grows. Without `uvs` there is nothing to derive a tangent from, and every tangent is some vector perpendicular to the normal. If your normal maps were baked against MikkTSpace tangents, compute those and pass them.

## Vertex colours and lightmap UVs

Both live in the same four bytes of every vertex (`uv.zw`), so a mesh has one or the other. Colours are linear and multiply the base colour and alpha like a tint ([materials](materials-and-textures.md#unlit-and-vertex-colours)); a mesh with colours draws with pipeline variants of its own and cannot take a lightmap.

```ts
import { buildMesh } from '../../src/engine.ts';

const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]); // red, green, blue
const swatch = buildMesh({ name: 'swatch', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], colors: rgba });
```

Float colours outside [0, 1] fail rather than clamp: pass bytes as a `Uint8Array`.

## Skinned meshes

`joints` (integers 0 to 255, indices into the skeleton's joints) and `weights` (not negative, not all zero), four per vertex, make the mesh skinned. The weights are treated as the packer treats glTF's: a joint named twice counts once, the slots are ordered by weight, and the weights are scaled to sum to exactly 255 by largest remainder. Spawn it with the joints your animation instance writes ([animation](animation.md)):

```ts
import { buildMesh, type Scene } from '../../src/engine.ts';

declare const scene: Scene;          // a scene whose content includes `arm` below
declare const jointOffset: number;   // where the animation instance writes its joints

const arm = buildMesh({
  name: 'arm',
  positions: [0, 0, 0, 0.1, 0, 0, 0, 1, 0, 0.1, 1, 0],
  indices: [0, 1, 2, 2, 1, 3],
  joints: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
  weights: [1, 0, 0, 0, 1, 0, 0, 0, 0.7, 0.3, 0, 0, 0.7, 0.3, 0, 0],
});
const handle = scene.spawn('arm', { jointOffset });
```

The mesh's box is its bind pose. A skinned instance is culled with that box, so a pose that leaves it can be culled while in view; widen `boundsMin` and `boundsMax` before `createScene` when your animation moves it far (`{ ...arm, boundsMin: [-2, -1, -2], boundsMax: [2, 3, 2] }`; they must hold the box). The packer measures this from the clips; here the clips are yours.

## Submeshes and materials

```ts
import { buildMesh } from '../../src/engine.ts';

// Six triangles: the first two drawn with material 1, the rest with material 4.
const sign = buildMesh({
  name: 'sign',
  positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 2, 0, 0, 2, 1, 0, 3, 0, 0, 3, 1, 0],
  indices: [0, 1, 2, 2, 1, 3, 1, 4, 3, 3, 4, 5, 4, 6, 5, 5, 6, 7],
  submeshes: [{ firstIndex: 0, indexCount: 6, material: 1 }, { firstIndex: 6, indexCount: 12, material: 4 }],
});
```

Material numbers index `SceneContent.materials`; `createScene` checks them. A spawn or a static can still give other materials per submesh.

## More than 65 535 vertices

A uint16 index reaches 65 535 vertices. Above that `buildMesh` fails and says so, and you choose:

- **`buildMeshes(input)`** returns several meshes, named `<name>/0`, `<name>/1` and so on, each under the limit with uint16 indices, as the packer splits a large group. Triangles are taken in submesh order and a new mesh starts where the next triangle would pass the limit, so a submesh can continue in the next mesh. Every part is quantised over the box and uv range of the whole input, so a vertex on a seam has the same bytes in both parts and the seam is exact. A part's vertices are renumbered in the order its triangles first use them, and each part is culled with the sphere around the whole input's box. At or under the limit it returns `[buildMesh(input)]`.
- **`wideIndices: true`** keeps one mesh with uint32 indices, twice the index bytes, with your vertex order. Up to 65 535 vertices the indices stay uint16 either way.

```ts
import { buildMeshes, type MeshInput, type StaticInstanceDesc } from '../../src/engine.ts';

/** A height field of (n + 1)² vertices over size × size metres. Normals and tangents are computed. */
function terrain(n: number, size: number, height: (x: number, z: number) => number): MeshInput {
  const positions = new Float32Array((n + 1) * (n + 1) * 3), uvs = new Float32Array((n + 1) * (n + 1) * 2);
  const indices = new Uint32Array(n * n * 6);
  for (let j = 0, v = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++, v++) {
      const x = (i / n - 0.5) * size, z = (j / n - 0.5) * size;
      positions.set([x, height(x, z), z], v * 3);
      uvs.set([i / 8, j / 8], v * 2);
    }
  }
  for (let j = 0, k = 0; j < n; j++) {
    for (let i = 0; i < n; i++, k += 6) {
      const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
      indices.set([a, c, b, b, c, d], k);
    }
  }
  return { name: 'terrain', positions, uvs, indices };
}

const parts = buildMeshes(terrain(300, 600, (x, z) => 4 * Math.sin(x / 40) * Math.cos(z / 55))); // 90 601 vertices: 2 meshes
const statics: StaticInstanceDesc[] = parts.map((_, k) => ({ mesh: k, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }));
```

## Errors

Every check runs in the call and throws an `EngineError` (match it by `error.name === 'EngineError'`) whose message names the function, the mesh and the field, for example `buildMesh: mesh 'terrain': normals of vertex 12 has zero length`. It fails on:

- an array whose length is not 2, 3 or 4 times the vertex count as the table says, an empty `positions`, or `indices` that are not whole triangles;
- a value that is not finite once rounded to float32 (`1e39` is Infinity there), or positions or uvs that span more than a float32 holds;
- an index that is not an integer from 0 to *n* − 1;
- a zero normal, or a tangent that is zero or parallel to its normal;
- `colors` together with `lightmapUvs`, a float colour or a lightmap UV outside [0, 1];
- `joints` without `weights` or the reverse, a joint that is not an integer from 0 to 255, a negative weight, or a vertex whose weights are all 0;
- a submesh that is not whole triangles or reaches past the indices, a material that is not an integer from 0, an empty `submeshes`, or both `submeshes` and `material`;
- more than 65 535 vertices in `buildMesh` without `wideIndices` (generated tangents count, since they can add vertices), or `wideIndices: true` given to `buildMeshes`.

```ts
import { buildMesh, type MeshDesc, type MeshInput } from '../../src/engine.ts';

function tryBuild(input: MeshInput): MeshDesc | null {
  try {
    return buildMesh(input);
  } catch (e) {
    if (e instanceof Error && e.name === 'EngineError') { console.warn(e.message); return null; }
    throw e;
  }
}
```

## The same bytes as a pack

`buildMesh` encodes with the packer's code (`src/asset/vertex-streams.ts` and the quantisers of `src/asset/pack-format.ts`), not a copy of it: the same arrays, written into a glTF primitive and packed, give the same vertex bytes, triangle for triangle (`test/asset/mesh-builder-packer.test.ts`). What the packer does beyond that, and `buildMesh` does not:

| | Packer | `buildMesh` |
| --- | --- | --- |
| Equal vertices | Welded | Kept |
| Triangles flat in the 16-bit grid | Dropped | Kept |
| Order | Triangles for the vertex cache, vertices by first use | Yours |
| No normals | Flat normals (glTF's rule) | Smooth normals |
| Mirrored UV seams | Split for a normal-mapped material only | Always split |
| Colours or lightmap UVs outside [0, 1] | Clamped, with a warning | Fail |
| More than 65 535 vertices | Split by part; one part that large gets uint32 indices | Fail, `buildMeshes` or `wideIndices` |
| Morph targets | Packed | Not built: add `MeshDesc.morph` yourself |

For morph targets, build the mesh and add `morph` (and `boundsMin`, `boundsMax` around every shape the weights give) to it; `examples/shared/scene-morph.ts` (`withTargets`) shows how, quantising the deltas as the pack does.

The example pages build every mesh this way: `examples/shared/mesh-gen.ts` fills arrays with shape helpers (planes, boxes, spheres, tori, cylinders, capsules, panels) and hands them to `buildMesh` in `finish`.
