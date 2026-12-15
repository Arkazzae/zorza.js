# Geometry in code

When you want procedural props, greybox levels, or primitives without touching a 3D editor, use the built-in geometry generators, 3D curves, and `createModel()`. For arbitrary raw vertex and index arrays (`buildMesh` and `buildMeshes`), see [Custom meshes](custom-meshes.md).

All of these are load-time helpers exported from `zorzajs` (primitives under the `geometry` namespace) and from `zorzajs/geometry` (bare names, works in Node without the renderer).

## Primitives

Pass named dimensions and omit any field that should use its default. For example, `geometry.cylinder({ radius: 0.3, height: 2, openEnded: true })` makes an open pipe. Use `radiusTop` or `radiusBottom` to override either end. The positional signatures below follow Three.js r187, including its defaults, vertex layout and material groups. Zorza uses `v = 1 - three.v` so images land right-side up.

| Function | Parameters and defaults |
| --- | --- |
| `geometry.box` | `(width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1)` (groups 0–5: `+x, -x, +y, -y, +z, -z`) |
| `geometry.sphere` | `(radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = 2π, thetaStart = 0, thetaLength = π)` |
| `geometry.cylinder` | `(radiusTop = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` (groups: side, top, bottom) |
| `geometry.cone` | `(radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` |
| `geometry.capsule` | `(radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1)` (`height` is the straight middle section) |
| `geometry.plane` | `(width = 1, height = 1, widthSegments = 1, heightSegments = 1)` (XY plane facing `+Z`) |
| `geometry.circle` | `(radius = 1, segments = 32, thetaStart = 0, thetaLength = 2π)` |
| `geometry.ring` | `(innerRadius = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = 2π)` |
| `geometry.torus` | `(radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = 2π, thetaStart = 0, thetaLength = 2π)` |
| `geometry.torusKnot` | `(radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3)` |
| `geometry.lathe` | `(points = [[0, -0.5], [0.5, 0], [0, 0.5]], segments = 12, phiStart = 0, phiLength = 2π)` |
| `geometry.tube` | `(path, tubularSegments = 64, radius = 1, radialSegments = 8, closed = false)` |
| `geometry.tetrahedron`, `octahedron`, `icosahedron`, `dodecahedron` | `(radius = 1, detail = 0)` |
| `geometry.polyhedron` | `(vertices, indices, radius = 1, detail = 0)` |

Each call returns a plain `Geometry` (`{ positions, normals, uvs, indices, groups }`) that spreads straight into `buildMesh`:

```ts
import { buildMesh, geometry } from 'zorzajs';

const crate = buildMesh({ name: 'crate', ...geometry.box(), material: 2 });
const ball = buildMesh({ name: 'ball', ...geometry.sphere({ radius: 0.5, widthSegments: 24, heightSegments: 12 }) });
```

Pair the render mesh with a collider from `zorzajs/physics`, such as `boxShape(1, 1, 1)` for the crate above.

## Curves

Pass any object with `getPoint(t): [x, y, z] | { x, y, z }` (`t` in `[0, 1]`) into `geometry.tube`, or use one of the built-in curve helpers (`catmullRomCurve`, `quadraticBezierCurve`, `cubicBezierCurve`):

```ts
const rail = geometry.tube(
  geometry.catmullRomCurve([[0, 0, 0], [2, 1, 0], [4, 0, 2], [6, 1, 3]]),
  { radius: 0.05 },
);

const spiral = geometry.tube(
  { getPoint: (t) => [Math.cos(t * 12), t * 3, Math.sin(t * 12)] },
  { tubularSegments: 200, radius: 0.1 },
);
```

## Outlines with holes

`geometry.outline(points, { holes })` fills a 2D ring with a flat mesh in the XY plane facing `+Z`. `geometry.extrude(points, { holes, depth })` turns the same outline into a straight solid from `z = 0` to `z = depth` (default `1`). A ring is three or more `[x, y]` or `{ x, y }` points in either winding, with an optional closing point that repeats the first. Each hole must lie strictly inside the outer ring without touching it or another hole.

```ts
import { createModel, geometry } from 'zorzajs';

const platform = geometry.extrude(
  [[0, 0], [12, 0], [14, 6], [8, 6], [8, 3], [4, 3], [4, 6], [0, 6]],
  { holes: [[[1, 0.5], [2, 1], [1, 1.5], [0.5, 1]], [[3.5, 3], [3, 2.5], [3, 3.5]]], depth: 0.5 },
);

// Lay it on the ground: the outline's y runs along -z and the solid rises along +y.
const mesh = createModel().add(platform, { rotation: [-Math.PI / 2, 0, 0], material: [stone, trim] }).build('platform');
```

For curved outlines, draw one outer ring with `geometry.shape()` and each hole with `geometry.path()`. Both take line, Bézier and elliptic arc commands. Raise `curveSegments` to retain more points on curved edges.

```ts
const ring = geometry.shape().absarc(0, 0, 3, 0, 2 * Math.PI);
ring.holes.push(geometry.path().absarc(0, 0, 1, 0, 2 * Math.PI, true));

const rim = geometry.extrude(ring, {
  depth: 0.6,
  steps: 2,
  bevelEnabled: true,
  bevelThickness: 0.1,
  bevelSize: 0.08,
  curveSegments: 16,
});
```

For an extrusion that bends, supply a 3D curve as `extrudePath` in place of `depth`. Increase `steps` so the wall follows the curve. Use a cross-section narrow enough to follow the tightest bend without overlapping itself.

Group 0 holds both caps and group 1 holds the walls and bevels, so `model.add` takes one material for each. Walls face out of the solid on the outer ring and into each opening on a hole, with sharp edges between them. Cap UVs are the point in world units (`u = x`, `v = 1 - y`), so a texture repeats every unit. Wall UVs run `u` along the ring from its first point and `v` along the extrusion from its start, flipped. `buildMesh` stores UVs as 16-bit values over the mesh's own UV range, so the step is that range divided by 65,535. For a 1,000-unit outline that is about 0.015 of a repeat, and on an extrusion the walls' `u` reaches the length of the longest ring. To stretch one image across a whole map, scale the `uvs` array into `[0, 1]` yourself, which also keeps the step small.

Vertex `k` of `outline` is the `k`-th point you passed, outer ring first and then each hole, with closing points left out, so per-point data such as colors lines up with your input. Rings that cannot form an outline throw an `EngineError` that names the ring and point. That includes fewer than three points, a repeated neighbour, no area, crossing or touching edges, and holes outside the outer ring or inside each other. For example: `outline: the edge from holes[0][2] to holes[0][3] touches the edge from outer[5] to outer[6]`. Triangulation cost grows with the square of the point count, so build large outlines while loading or during an explicit edit.

## Multi-part models (`createModel`)

`createModel()` is Zorza's answer to a static Three.js `Group`. You place parts and nested groups with positions, rotations, and scales, and `.build(name)` bakes the whole tree into one `MeshDesc` with one submesh per material:

```ts
import { createModel, geometry } from 'zorzajs';

const cart = createModel();
cart.add(geometry.box(2, 0.5, 1), {
  position: [0, 0.6, 0],
  material: [wood, wood, paint, paint, wood, wood], // one per box face group
});

const wheel = createModel().add(geometry.cylinder({ radius: 0.3, height: 0.1, radialSegments: 16 }), {
  rotation: [Math.PI / 2, 0, 0],
  material: metal,
});

for (const side of [1, -1]) {
  const axle = cart.group({ position: [0, 0.3, 0], scale: [1, 1, side] }); // mirrors the far side
  for (const x of [-0.7, 0.7]) axle.add(wheel, { position: [x, 0, 0.55] });
}

const mesh = cart.build('cart');
```

Transforms apply in Three.js order (scale, rotate, translate, then parent groups). Pass `rotation` as Euler radians `[x, y, z]` (`'XYZ'` default) or `[x, y, z, order]`, or `quaternion: [x, y, z, w]`, and `scale` as a number or `[sx, sy, sz]` (odd negative axes flip triangle winding and transform normals by the inverse transpose automatically).

Pass a single `material` index or one per `geometry.groups` entry (triangles outside listed groups are skipped). Pass `color` as sRGB hex (`0xff8800`, `'#ff8800'`, `'#f80'`, auto-converted to linear) or linear `[r, g, b, a?]` to bake vertex colors (pair with a white material). Set `flat: true` on a part or on `model.build(name, { flat: true })` for faceted face normals. If a model exceeds 65,535 vertices, pass `{ wideIndices: true }` to `build()` or split it via `buildMeshes(model.toMeshInput(name, options))`.

Parts that need to move independently at runtime (turrets, doors, spinning wheels) should be built as separate meshes and linked with `scene.attach()` ([Attachments](attachments-and-anchors.md)).

Explore procedural geometry live on [zorzajs.vercel.app/examples](https://zorzajs.vercel.app/examples/) or in the [Playground](https://zorzajs.vercel.app/playground/).

## Tessellation and camera-adaptive subdivision

Use `tessellate` from `zorzajs/geometry` to subdivide a static mesh and displace its vertices with a height map at load time, so the displaced silhouette casts matching shadows.

For meshes that adapt detail to the camera, create a `createTessellationController` once and call `controller.update(projection)` outside rendering:

```ts
import { updateCamera } from 'zorzajs';
import { buildMesh, createTessellationController, plane } from 'zorzajs/geometry';

const source = { name: 'ridge', ...plane(3, 2) };
const controller = createTessellationController(source, {
  levels: 5,
  maxTriangles: 2048,
  hysteresis: 0.1,
  displacement: {
    width: 5,
    height: 1,
    data: Uint8Array.of(0, 0, 255, 0, 0),
    scale: 0.8,
    reference: 0,
  },
  prepare: (mesh) => buildMesh(mesh),
});

updateCamera(camera, width, height);
await controller.update({ clipFromLocal: camera.viewProj, width, height, maxEdgePixels: 7 });
const ready = controller.current;
```

- Pass `wideIndices: true` to `buildMesh` when subdivision exceeds 65,535 vertices.
- Provide `release` on the controller options when `prepare` uploads GPU resources so superseded levels are freed.
- Call `controller.destroy()` on teardown.

See [Tessellation and height displacement](../reference/api/content-and-geometry.md#tessellation-and-height-displacement) for all options and triangle-budget rules.
