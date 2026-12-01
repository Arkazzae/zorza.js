# Geometry in code

Build meshes procedurally using Three.js-compatible primitives, 3D curves, and hierarchical multi-part models (`createModel`).

For building arbitrary meshes directly from raw vertex/index arrays (`buildMesh` and `buildMeshes`), see [Custom meshes](custom-meshes.md).

All functions here are load-time helpers exported from `zorzajs` (primitives under the `geometry` namespace) and from `zorzajs/geometry` (bare names, works in Node without the renderer).

## Primitives

Every primitive matches the parameter order, defaults, vertex layout, and material groups of Three.js r187 — except `v = 1 - three.v` so images land upright without vertical texture flipping.

| Function | Parameters (with defaults) |
| --- | --- |
| `geometry.box` | `(width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1)` — groups 0–5: `+x, -x, +y, -y, +z, -z` |
| `geometry.sphere` | `(radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = 2π, thetaStart = 0, thetaLength = π)` |
| `geometry.cylinder` | `(radiusTop = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` — groups: side, top, bottom |
| `geometry.cone` | `(radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` |
| `geometry.capsule` | `(radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1)` (`height` = straight section) |
| `geometry.plane` | `(width = 1, height = 1, widthSegments = 1, heightSegments = 1)` (XY plane facing `+Z`) |
| `geometry.circle` | `(radius = 1, segments = 32, thetaStart = 0, thetaLength = 2π)` |
| `geometry.ring` | `(innerRadius = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = 2π)` |
| `geometry.torus` | `(radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = 2π, thetaStart = 0, thetaLength = 2π)` |
| `geometry.torusKnot` | `(radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3)` |
| `geometry.lathe` | `(points = [[0, -0.5], [0.5, 0], [0, 0.5]], segments = 12, phiStart = 0, phiLength = 2π)` |
| `geometry.tube` | `(path, tubularSegments = 64, radius = 1, radialSegments = 8, closed = false)` |
| `geometry.tetrahedron`, `octahedron`, `icosahedron`, `dodecahedron` | `(radius = 1, detail = 0)` |
| `geometry.polyhedron` | `(vertices, indices, radius = 1, detail = 0)` |

Each generator returns a `Geometry` (`{ positions, normals, uvs, indices, groups }`) that spreads directly into `buildMesh`:

```ts
import { buildMesh, geometry } from 'zorzajs';

const crate = buildMesh({ name: 'crate', ...geometry.box(1, 1, 1), material: 2 });
const ball = buildMesh({ name: 'ball', ...geometry.sphere(0.5, 24, 12) });
```

> [!NOTE]
> `zorzajs/physics` also exports `box`, `sphere`, `capsule`, `cylinder`, and `plane` (taking half-extents). When importing both in one file, use `import { geometry } from 'zorzajs'` or `import * as geometry from 'zorzajs/geometry'`.

## Curves

Pass any curve (`{ getPoint(t): [x, y, z] | { x, y, z } }` for `t ∈ [0, 1]`) into `geometry.tube`:

- `geometry.catmullRomCurve(points, closed = false, curveType = 'centripetal' | 'chordal' | 'catmullrom', tension = 0.5)`
- `geometry.quadraticBezierCurve(v0, v1, v2)`
- `geometry.cubicBezierCurve(v0, v1, v2, v3)`

```ts
const rail = geometry.tube(
  geometry.catmullRomCurve([[0, 0, 0], [2, 1, 0], [4, 0, 2], [6, 1, 3]]),
  64,
  0.05,
  8,
);

const spiral = geometry.tube(
  { getPoint: (t) => [Math.cos(t * 12), t * 3, Math.sin(t * 12)] },
  200,
  0.1,
  8,
);
```

## Multi-part models (`createModel`)

`createModel()` composes positioned, rotated, scaled, and nested groups of parts into one `MeshDesc` with one submesh per material (the Zorza equivalent of a static Three.js `Group`):

```ts
import { createModel, geometry } from 'zorzajs';

const cart = createModel();
cart.add(geometry.box(2, 0.5, 1), {
  position: [0, 0.6, 0],
  material: [wood, wood, paint, paint, wood, wood], // one per box face group
});

const wheel = createModel().add(geometry.cylinder(0.3, 0.3, 0.1, 16), {
  rotation: [Math.PI / 2, 0, 0],
  material: metal,
});

for (const side of [1, -1]) {
  const axle = cart.group({ position: [0, 0.3, 0], scale: [1, 1, side] }); // mirrors far side
  for (const x of [-0.7, 0.7]) axle.add(wheel, { position: [x, 0, 0.55] });
}

const mesh = cart.build('cart');
```

### Model options

- **Transforms:** Applied as `scale → rotation → position`, then parent groups. Accepts `rotation` as Euler radians `[x, y, z]` (`'XYZ'` default) or `[x, y, z, order]`, or `quaternion: [x, y, z, w]`, and `scale` as number or `[sx, sy, sz]` (non-zero; odd negative axes flip triangle winding and transform normals via inverse transpose).
- **Per-group materials:** Pass a single material index or an array matching `geometry.groups`. Triangles outside listed groups are omitted.
- **Vertex colors:** Pass `color` as sRGB hex (`0xff8800`, `'#ff8800'`, `'#f80'`, converted to linear) or linear `[r, g, b]` / `[r, g, b, a]`. Multiplies the material's `baseColorFactor` (pair with a white material).
- **Flat shading:** Set `flat: true` on a part or in `model.build(name, { flat: true })` to split vertices per triangle with face normals.
- **Splitting > 65,535 vertices:** Call `buildMeshes(model.toMeshInput(name, options))` or pass `{ wideIndices: true }` to `model.build()`.
- **Moving sub-parts:** Build independently moving parts (doors, turrets, spinning wheels) as separate meshes and join them at runtime with `scene.attach()` ([Attachments](attachments-and-anchors.md)).

See `examples/viewer/index.html?scene=primitives` for all primitives and sample models.
