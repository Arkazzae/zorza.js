# Geometry built in code

How to make meshes in code: from the primitives three.js users know (`geometry.box`, `geometry.sphere`, …, with three.js's parameters), from models of many placed parts (`createModel`), and from arrays your game computes (terrain, roads, procedural props, debug shapes) with `buildMesh` and `buildMeshes`. For someone who has the [quick start](../start/quick-start.md) running.

A pack is the usual source of meshes ([assets and packs](assets-and-packs.md)). When the geometry only exists at run time, build the renderer's `MeshDesc` in code instead. Everything here is exported from `src/engine.ts` (in a game: `zorzajs`, the primitives as the namespace `geometry`) and from `src/asset/geometry.ts` (in a game: `zorzajs/geometry`, which needs no renderer and runs under Node, the primitives as bare names). It runs at load time: it allocates and validates, so call it before `createScene`, never per frame.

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

## Primitives

Each generator has the name, the parameters, their order and their defaults of a three.js r187 geometry class, so code written for three.js carries over call for call (`new THREE.CylinderGeometry(0.5, 0.5, 2, 16)` becomes `geometry.cylinder(0.5, 0.5, 2, 16)`):

| Function | three.js class | Parameters (defaults) |
| --- | --- | --- |
| `box` | `BoxGeometry` | `width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1` |
| `sphere` | `SphereGeometry` | `radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = 2π, thetaStart = 0, thetaLength = π` |
| `cylinder` | `CylinderGeometry` | `radiusTop = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π` |
| `cone` | `ConeGeometry` | `radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π` |
| `capsule` | `CapsuleGeometry` | `radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1` (`height` is the straight part) |
| `plane` | `PlaneGeometry` | `width = 1, height = 1, widthSegments = 1, heightSegments = 1` (in the xy plane, facing +z) |
| `circle` | `CircleGeometry` | `radius = 1, segments = 32, thetaStart = 0, thetaLength = 2π` |
| `ring` | `RingGeometry` | `innerRadius = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = 2π` |
| `torus` | `TorusGeometry` | `radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = 2π, thetaStart = 0, thetaLength = 2π` |
| `torusKnot` | `TorusKnotGeometry` | `radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3` |
| `lathe` | `LatheGeometry` | `points = [[0, −0.5], [0.5, 0], [0, 0.5]], segments = 12, phiStart = 0, phiLength = 2π` (points as `[x, y]` or `{ x, y }`) |
| `tube` | `TubeGeometry` | `path` (default: a quadratic Bézier curve from (−1, −1, 0) through (−1, 1, 0) to (1, 1, 0)), `tubularSegments = 64, radius = 1, radialSegments = 8, closed = false` |
| `tetrahedron`, `octahedron`, `icosahedron`, `dodecahedron` | `TetrahedronGeometry`, … | `radius = 1, detail = 0` |
| `polyhedron` | `PolyhedronGeometry` | `vertices, indices, radius = 1, detail = 0` |

Each returns a `Geometry`: `positions` and `normals` (x, y, z per vertex, unit normals), `uvs` (u, v per vertex) as `Float32Array`s, `indices` (three per counter-clockwise triangle) as a `Uint32Array`, and three.js's material `groups` (`{ start, count, materialIndex }`): a box has one per face (+x, −x, +y, −y, +z, −z), a cylinder or cone its side, top and bottom (a cap of radius 0 is left out), the others none. The arrays are yours to change. A geometry spreads straight into `buildMesh`:

```ts
import { buildMesh, geometry } from '../../src/engine.ts';

const crate = buildMesh({ name: 'crate', ...geometry.box(1, 1, 1), material: 2 });
const ball = buildMesh({ name: 'ball', ...geometry.sphere(0.5, 24, 12) });
```

**The same arrays as three.js.** The vertices, normals, triangles and groups are three.js r187's, in its order: the generators are ported from its sources with its arithmetic, so their float32 arrays equal three's bit for bit where the JavaScript engines' `Math.sin` and the like agree. `bench/geometry/three-primitives.ts` compares 33 calls with the vendored three.js in Node (all equal, bit for bit), and `test/asset/primitives.test.ts` checks the fingerprints it writes of three's arrays (counts, groups and triangles exactly, the floats within a tolerance) on any machine. One difference, on purpose: **v is 1 − three.js's v.** Zorza's UV origin is the image's top left, as glTF's, and nothing is flipped; three.js's generators assume its image textures' default `flipY`, which puts the origin at the bottom left. With v flipped, an image lands on each face as it does in three.js: upright on the faces of a box seen from outside, its top at the top of a cylinder. A polyhedron's u goes past 1 on the triangles across its seam, and the pole rows of a sphere and a capsule are offset by half a segment, as three's.

Segment counts are rounded down. Where three.js raises a count to a minimum (a sphere's 3 by 2, a circle's 3) the same minimum applies; where three.js would compute NaN (no segments, a cylinder of height 0, a circle of radius 0, two equal consecutive points of a lathe) the call fails with an `EngineError` instead. A negative size turns three.js's box inside out, and so it does here: to mirror a part, give it a negative scale in a model (below).

### Curves

`tube` follows a curve: anything with `getPoint(t)` for `t` from 0 to 1, returning `[x, y, z]` or `{ x, y, z }` (a three.js `Curve` subclass has that shape). It walks the curve at equal distances (measured at `arcLengthDivisions`, default 200, steps of `t`) and builds three.js's parallel-transport frames, so the same path gives three.js's vertices.

| Function | three.js class |
| --- | --- |
| `catmullRomCurve(points, closed = false, curveType = 'centripetal', tension = 0.5)` | `CatmullRomCurve3`: through every point; `'centripetal'` (three's default) never overshoots into a loop or cusp between close points, `'chordal'` follows the chords more tightly, `'catmullrom'` is the uniform spline with `tension` |
| `quadraticBezierCurve(v0, v1, v2)` | `QuadraticBezierCurve3` |
| `cubicBezierCurve(v0, v1, v2, v3)` | `CubicBezierCurve3` |

```ts
import { geometry } from '../../src/engine.ts';

const rail = geometry.tube(geometry.catmullRomCurve([[0, 0, 0], [2, 1, 0], [4, 0, 2], [6, 1, 3]]), 64, 0.05, 8);
const spiral = geometry.tube({ getPoint: t => [Math.cos(t * 12), t * 3, Math.sin(t * 12)] }, 200, 0.1, 8);
```

Not built: `ExtrudeGeometry`, `ShapeGeometry` and `Shape` (a 2D outline extruded or filled), `EdgesGeometry`, `WireframeGeometry`.

**Names shared with physics.** `zorzajs/physics` has collision shapes named `box`, `sphere`, `capsule`, `cylinder` and `plane`, with other parameters (a physics box takes half extents). `zorzajs` therefore exports the primitives as the namespace `geometry`; in a file that imports `zorzajs/geometry` and `zorzajs/physics` both, import one of them as a namespace (`import * as geometry from 'zorzajs/geometry'`).

## Models of parts

A model is a tree of parts, each a geometry placed by a position, rotation and scale as a three.js `Object3D` is, under groups with transforms of their own; `build` bakes it into one mesh with one submesh per material, so it draws in one call per material. It is the `Group` of meshes of three.js that never move relative to each other:

```ts
import { createModel, geometry } from '../../src/engine.ts';

declare const wood: number, paint: number, metal: number;   // indices into SceneContent.materials

const cart = createModel();
cart.add(geometry.box(2, 0.5, 1), { position: [0, 0.6, 0], material: [wood, wood, paint, paint, wood, wood] });
const wheel = createModel().add(geometry.cylinder(0.3, 0.3, 0.1, 16), { rotation: [Math.PI / 2, 0, 0], material: metal });
for (const side of [1, -1]) {
  const axle = cart.group({ position: [0, 0.3, 0], scale: [1, 1, side] });   // the far side: the near one mirrored
  for (const x of [-0.7, 0.7]) axle.add(wheel, { position: [x, 0, 0.55] });
}
const mesh = cart.build('cart');   // a MeshDesc with a submesh for each of wood, paint and metal, in ascending order
```

- **`model.add(part, options)`** adds a part and returns the model, so calls chain. The part is a `Geometry` or any arrays of the same shape (`positions`, and optionally `indices`, `normals`, `uvs`, `colors`, `groups`; without `indices` every three vertices are a triangle, as a three.js geometry without an index). The arrays are read when the model is built. Given a model instead, it adds that model's parts under the options' transform: a model can be added at several places (the wheel above, four times) but never inside itself.
- **`model.group(transform)`** adds an empty group and returns it, to add parts in its space.
- **Transforms** are three.js's: a vertex is scaled, then rotated, then moved by `position`, then the same for each group above. `rotation` is Euler angles in radians, `[x, y, z]` in the order `'XYZ'` (three.js's default; the matrix Rx · Ry · Rz), or `[x, y, z, order]` as three.js's `Euler.toArray` gives them; `quaternion` (`[x, y, z, w]`) instead of `rotation`; `scale` one number or three, negative to mirror, never 0. Normals go through the inverse transpose, so they stay perpendicular to the surface under a non-uniform scale, and a part mirrored by an odd number of negative scales (its own and its groups') has its triangles reversed, so its front faces stay counter-clockwise.
- **`material`** is an index into `SceneContent.materials` (default 0), or an array with one per geometry group, as three.js's `new Mesh(geometry, [materials])`: the triangles of group k take `material[k]`, and triangles in no group are left out, as three.js leaves them undrawn. The mesh has one submesh per material, in ascending order.
- **`color`** gives the part a vertex colour: a `0xRRGGBB` number or a `'#rrggbb'` or `'#rgb'` string, sRGB and converted to linear as three.js's `Color` converts them, or linear `[r, g, b]` or `[r, g, b, a]` in [0, 1]. It multiplies the geometry's own `colors` (3 or 4 per vertex, floats in [0, 1] or bytes in a `Uint8Array`). Vertex colours multiply the material's base colour, so give coloured parts a white material. `build` writes them when any part or geometry has a colour (`colors: false` leaves them out, `colors: true` writes white for parts without).
- **`flat`** (on `build`, or on a part to override it) gives every triangle vertices of its own with its face normal: the faceted look of three.js's `flatShading: true`, at three vertices per triangle. Triangles of zero area (a lathe's at its axis) are left out. Without `flat`, a part keeps its normals, or gets smooth area-weighted ones computed after its transform when its geometry has none.
- **`model.build(name, options)`** is `buildMesh(model.toMeshInput(name, options))`; `options.wideIndices` goes to `buildMesh` for a model of more than 65 535 vertices. **`model.toMeshInput(name, options)`** gives the baked arrays and submeshes as `buildMesh` takes them, to change before building or to split with `buildMeshes`.

A part that has to move on its own at run time (a turret, a door, a wheel that turns) is a mesh of its own: build it from a model of its own, spawn it and `scene.attach` it to the rest ([attachments](scenes-and-instances.md#attachments)). Errors name a part by its path of child indices from the root: `model.build: mesh 'cart': part 1.0.0: …` is the cylinder of the first wheel of the first axle above.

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

The example pages build their meshes this way: `examples/shared/mesh-gen.ts` fills arrays with shape helpers of its own (planes, boxes, spheres, tori, cylinders, capsules, panels, with UV layouts that are not three.js's, so their pictures stay as they were) and hands them to `buildMesh` in `finish`. The viewer's `scene=primitives` (`examples/shared/scene-primitives.ts`) shows every primitive with a UV grid and a normal map, and two models: a cart with a material per face of its box and wheels mirrored by their group, and a flat-shaded, vertex-coloured robot in nested groups.
