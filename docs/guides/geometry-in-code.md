# Geometry in code

The `geometry` functions make boxes, spheres, tubes, extruded outlines and other shapes as plain arrays. `createModel` joins several shapes into one mesh. For your own vertex arrays, see [Custom meshes](custom-meshes.md).

```ts
import { buildMesh, geometry } from 'zorzajs';

const crate = buildMesh({ name: 'crate', ...geometry.box(), material: 2 });
const ball = buildMesh({ name: 'ball', ...geometry.sphere({ radius: 0.5, widthSegments: 24, heightSegments: 12 }) });
```

Each call returns a `Geometry`, `{ positions, normals, uvs, indices, groups }`, which spreads into `buildMesh`. Put the meshes in your scene content's `meshes` and spawn them by name, for example `scene.add('crate')`. To add one to a running scene, see [Change a mesh in a running scene](custom-meshes.md#change-a-mesh-in-a-running-scene). The functions allocate, so call them while loading, not every frame.

Import them from `zorzajs` as `geometry.box`, or from `zorzajs/geometry` as `box`, which runs in Node without the renderer. Pair the render mesh with a collider from `zorzajs/physics`, such as `boxShape(1, 1, 1)` for the crate above.

## Primitives

Each primitive takes an options object or three.js's positional arguments, with three.js r187's defaults, vertex layout and material groups. These two calls make the same open pipe:

```ts
geometry.cylinder({ radius: 0.3, height: 2, openEnded: true });
geometry.cylinder(0.3, 0.3, 2, 32, 1, true);
```

`radius` sets both ends of a cylinder; `radiusTop` and `radiusBottom` set one end each. Lengths are in metres and angles in radians. V runs the other way from three.js (`v = 1 - three.v`), so images land right-side up.

| Function | Parameters and defaults |
| --- | --- |
| `geometry.box` | `(width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1)` (groups 0–5: `+x, -x, +y, -y, +z, -z`) |
| `geometry.sphere` | `(radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = 2π, thetaStart = 0, thetaLength = π)` |
| `geometry.cylinder` | `(radiusTop = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` (groups: side, top, bottom) |
| `geometry.cone` | `(radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` (groups: side 0, bottom 2) |
| `geometry.capsule` | `(radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1)` (`height` is the straight middle section) |
| `geometry.plane` | `(width = 1, height = 1, widthSegments = 1, heightSegments = 1)` (XY plane facing `+Z`) |
| `geometry.circle` | `(radius = 1, segments = 32, thetaStart = 0, thetaLength = 2π)` |
| `geometry.ring` | `(innerRadius = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = 2π)` |
| `geometry.torus` | `(radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = 2π, thetaStart = 0, thetaLength = 2π)` |
| `geometry.torusKnot` | `(radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3)` |
| `geometry.lathe` | `(points = [[0, -0.5], [0.5, 0], [0, 0.5]], segments = 12, phiStart = 0, phiLength = 2π)` |
| `geometry.tube` | `(path, tubularSegments = 64, radius = 1, radialSegments = 8, closed = false)` |
| `geometry.tetrahedron` | `(radius = 1, detail = 0)` |
| `geometry.octahedron` | `(radius = 1, detail = 0)` |
| `geometry.icosahedron` | `(radius = 1, detail = 0)` |
| `geometry.dodecahedron` | `(radius = 1, detail = 0)` |
| `geometry.polyhedron` | `(vertices, indices, radius = 1, detail = 0)` |

## Round the edges of a box

`geometry.roundedBox({ size, radius, segments })` makes a box with rounded edges and corners, for crates, buttons and furniture that should catch a highlight. `size` is one number or `[width, height, depth]`.

```ts
const crate = geometry.roundedBox({ size: [1, 0.8, 1], radius: 0.08, segments: 3 });
```

A radius larger than half the smallest side is clamped to it, and 0 gives `geometry.box`. The six groups and the image direction are the box's.

## Draw the hard edges

`geometry.edges(mesh, angle)` returns the edges where two faces meet at more than `angle` radians, and the borders, as pairs of points.

```ts
const scene = await engine.createScene(content, { lines: true });
const outline = scene.createLines({ kind: 'lines', positions: geometry.edges(geometry.box(), Math.PI / 6) });
```

The default angle is 1°. A box gives 12 segments, and at 30° a cylinder gives its two rims.

## Project a decal

`geometry.decal(mesh, { position, rotation, size })` cuts the part of a static mesh inside a box and gives it uv across the box. Use it for bullet holes, signs and stains that follow corners and curves.

```ts
const wall = geometry.box(4, 3, 0.2);
const mark = geometry.decal(wall, { position: [0.5, 0, 0.1], size: [0.6, 0.6, 0.3] });
if (mark !== null) {
  const mesh = buildMesh({ name: 'mark', ...mark, material: 1 });
}
```

The box projects along its −z axis, so turn it with `rotation` to face the surface. `position` and `size` are in the space of the mesh's positions: for a placed object, give them in the object's own space and place the decal the same way. Give the decal a material with `alphaMode` `mask` or `blend`. The result is `null` when nothing that faces the box is inside it.

## Give each face of a box its own material

A box has six groups, one per face, in the order `+x, -x, +y, -y, +z, -z`. Pass one material index per group to `createModel().add`:

```ts
import { createModel, geometry } from 'zorzajs';

const die = createModel().add(geometry.box(), { material: [0, 1, 2, 3, 4, 5] }).build('die');
```

Each face draws with its own entry of the scene's `materials`. A cylinder's groups are side, top and bottom. A cone's are side (0) and bottom (2), so its array needs three entries, and entry 1 goes unused.

## Curves

Pass any object with `getPoint(t): [x, y, z] | { x, y, z }` (`t` from 0 to 1) to `geometry.tube`. The built-in curves are `catmullRomCurve`, `quadraticBezierCurve` and `cubicBezierCurve`:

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

`geometry.outline(points, { holes })` fills a 2D ring with a flat mesh in the XY plane facing `+Z`. `geometry.extrude(points, { holes, depth })` turns the same outline into a straight solid from `z = 0` to `z = depth`.

A ring is three or more `[x, y]` or `{ x, y }` points in either winding, with an optional closing point that repeats the first. Each hole must lie strictly inside the outer ring without touching it or another hole.

```ts
import { createModel, geometry } from 'zorzajs';

const platform = geometry.extrude(
  [[0, 0], [12, 0], [14, 6], [8, 6], [8, 3], [4, 3], [4, 6], [0, 6]],
  { holes: [[[1, 0.5], [2, 1], [1, 1.5], [0.5, 1]], [[3.5, 3], [3, 2.5], [3, 3.5]]], depth: 0.5 },
);

// Lay it on the ground: the outline's y runs along -z and the solid rises along +y.
const mesh = createModel().add(platform, { rotation: [-Math.PI / 2, 0, 0], material: [stone, trim] }).build('platform');
```

For curved outlines, draw one outer ring with `geometry.shape()` and each hole with `geometry.path()`. Both take line, Bézier and elliptic arc commands. Raise `curveSegments` to keep more points on curved edges.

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

| Option of `extrude` | Default | What it does |
| --- | --- | --- |
| `depth` | `1` | Length of the solid along `+z`; positive. Leave it out with `extrudePath`. |
| `steps` | `1` | Bands the walls are cut into along the extrusion; at least 1. |
| `curveSegments` | `12` | Points per Bézier segment; arcs take twice as many. `outline` takes it too. |
| `holes` | none | Rings strictly inside the outer ring. `outline` takes it too. |
| `bevelEnabled` | `false` | Bevels the rims of both caps. three.js's default is `true`. |
| `bevelThickness` | `0.2` | How far the bevel reaches past each end; positive. |
| `bevelSize` | `bevelThickness - 0.1` | How far out the walls move from the outline; may be negative. |
| `bevelOffset` | `0` | How far out the caps move from the outline; may be negative. |
| `bevelSegments` | `3` | Bands of the bevel; at least 1. |
| `extrudePath` | none | A curve with `getPoint(t)` to extrude along in place of `+z`. |

The bevel options need `bevelEnabled: true`; given without `bevelEnabled`, they throw.

For an extrusion that bends, pass a 3D curve as `extrudePath` in place of `depth`. Increase `steps` so the wall follows the curve. Use a cross-section narrow enough to follow the tightest bend without overlapping itself.

### Materials and UVs of an extrusion

Group 0 holds both caps and group 1 holds the walls and bevels, so pass two materials: `material: [cap, wall]`. Walls face out of the solid on the outer ring and into each opening on a hole, with sharp edges between them.

Cap UVs are the point in world units (`u = x`, `v = 1 - y`), so a texture repeats every unit. Wall UVs are in world units too: `u` is the distance along the ring from its first point, and `v` is `1 -` the distance along the extrusion from its start. A 2-unit-deep extrusion repeats the texture twice along its walls. On an extrusion the walls' `u` reaches the length of the longest ring.

The engine stores UVs in steps of the mesh's UV range divided by 65,535. For a 1,000-unit outline a step is about 0.015 of a repeat. To keep the step small, or to stretch one image across the whole shape, scale the `uvs` array into `[0, 1]` before `buildMesh`. [Vertex precision](../architecture/gpu-and-shaders.md#vertex-precision-of-built-meshes) explains the step.

### Vertex order and errors

Vertex `k` of `outline` is the `k`-th point you passed: the outer ring first, then each hole, without closing points. Per-point data such as colors lines up with your input.

A ring that cannot form an outline throws an `EngineError` that names the ring and point:

```text
outline: the edge from holes[0][2] to holes[0][3] touches the edge from outer[5] to outer[6]
```

This happens with fewer than three points, a repeated neighbor, no area, crossing or touching edges, or a hole outside the outer ring or inside another hole.

Triangulation time grows with the square of the point count. Build large outlines while loading or in a scene edit, not in a frame.

## Shapes from SVG

`zorzajs/svg` turns SVG outlines into the shapes `outline` and `extrude` take. `svgPathShapes` reads one path string. It returns a shape for each outer boundary, with its holes.

```ts
import { geometry } from 'zorzajs';
import { svgPathShapes, svgShapes } from 'zorzajs/svg';

const [badge] = svgPathShapes('M10 0A10 10 0 1 1 -10 0A10 10 0 1 1 10 0ZM4 0A4 4 0 1 0 -4 0A4 4 0 1 0 4 0Z', { tolerance: 0.02 });
const ring = geometry.extrude(badge, { depth: 2 });

const logo = svgShapes(await (await fetch(new URL('./logo.svg', import.meta.url))).text());
const parts = logo.elements.flatMap(e => e.shapes.map(shape => ({ geometry: geometry.extrude(shape, { depth: 4 }), fill: e.fill })));
console.log(logo.skipped);
```

`tolerance` is how far a flattened curve may lie from the true one, in SVG units (default 0.1). The y axis is negated, so the drawing stands upright in the engine. Pass `flipY: false` to keep SVG's direction. SVG sizes are often hundreds of units, so scale the mesh down with `createModel`.

`svgShapes` reads `path`, `rect`, `circle`, `ellipse` and `polygon`, with the transforms of their groups. It lists everything else in `skipped`: text, strokes-only elements, `defs`, references and lengths in units other than `px`. It reads no style sheets and applies no `viewBox`. Outlines that cross themselves or each other are not resolved, and `extrude` refuses them with the edge it found.

## 3D text

`zorzajs/font` reads a TrueType font that your game ships and gives the outlines of each glyph. Extrude them like any other shape.

```ts
import { createModel, geometry } from 'zorzajs';
import { parseFont, textShapes } from 'zorzajs/font';

const file = await fetch(new URL('./title.ttf', import.meta.url));
const font = parseFont(await file.arrayBuffer());
const title = textShapes(font, 'ZORZA', { size: 2, tracking: 0.05 });

const word = createModel();
for (const glyph of title.glyphs) {
  for (const shape of glyph.shapes) word.add(geometry.extrude(shape, { depth: 0.3 }), { position: [-title.width / 2, 0, 0] });
}
const mesh = word.build('title');
```

`size` is the em square in world units. The baseline is `y = 0`, and each glyph is already placed along it. `title.missing` lists characters that the font lacks.

This is not text shaping. Each character gives one glyph, placed by its advance, pair kerning and `tracking`. There are no ligatures, contextual forms, mark positioning, right-to-left order or line breaks. Only TrueType outlines work. A CFF (`.otf`) font, a collection or a WOFF file is refused.

A few glyphs have a hole that touches the outline, and `extrude` refuses them by name. Check your title strings while you build the game, and ship only fonts whose licence allows it.

## A collider that matches the shape

`model.toMeshInput(name)` gives the model's arrays after every transform. Pass them to `triangleMesh` from `zorzajs/physics` for a static collider:

```ts
import { triangleMesh } from 'zorzajs/physics';

const ground = createModel().add(platform, { rotation: [-Math.PI / 2, 0, 0] }).toMeshInput('platform');
const collider = triangleMesh(ground.positions, ground.indices);
```

The collider has the shape and orientation of the mesh built from the same model. Place the body where you place the mesh.

## Multi-part models (`createModel`)

`createModel()` places parts and nested groups with positions, rotations and scales, as a static three.js `Group` does. `.build(name)` bakes the whole tree into one `MeshDesc` with one submesh per material:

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

Transforms apply in three.js order: scale, rotate, translate, then the parent groups.

- `position`: `[x, y, z]` in metres, default `[0, 0, 0]`.
- `rotation`: Euler radians `[x, y, z]` (order `'XYZ'`) or `[x, y, z, order]`. Or pass `quaternion: [x, y, z, w]` instead.
- `scale`: a number or `[sx, sy, sz]`, default 1; no factor may be 0. A negative scale mirrors the part, and the model keeps its faces pointing out. Under a non-uniform scale the normals stay perpendicular to the surface.

Each part also takes:

- `material`: one index, or one per `geometry.groups` entry. Triangles outside every listed group are left out.
- `color`: sRGB hex (`0xff8800`, `'#ff8800'`, `'#f80'`), converted to linear, or linear `[r, g, b, a?]` from 0 to 1. It bakes vertex colors, which multiply the material's base color, so pair it with a white material.
- `flat: true`: faceted face normals for this part. `model.build(name, { flat: true })` makes the whole model faceted.

Above 65,535 vertices, pass `{ wideIndices: true }` to `build()`, or split the model with `buildMeshes(model.toMeshInput(name, options))`.

Parts that move on their own at run time, such as turrets, doors and spinning wheels, need separate meshes. Link them with `child.parent = base` ([Attachments](attachments-and-anchors.md)).

Explore procedural geometry live on [zorzajs.vercel.app/examples](https://zorzajs.vercel.app/examples/) or in the [Playground](https://zorzajs.vercel.app/playground/).

## Tessellation and camera-adaptive subdivision

`tessellate(input, options)` from `zorzajs/geometry` subdivides a mesh and displaces its vertices with a height map, once, while loading. The displaced shape casts matching shadows.

```ts
import { buildMesh, plane, tessellate } from 'zorzajs/geometry';

const ridge = buildMesh(tessellate({ name: 'ridge', ...plane(3, 2) }, {
  levels: 5,
  displacement: { width: 5, height: 1, data: Uint8Array.of(0, 0, 255, 0, 0), scale: 0.8, reference: 0 },
}));
```

- `levels`: subdivision rounds, 0 to 8, default 1. Each round splits edges at their midpoints, so a triangle whose three edges split becomes four.
- `maxTriangles`: default 1,048,576. A static build over it throws.
- `displacement`: a height map of `width` × `height` heights, top row first. Bytes stand for 0 to 1, and floats are read as they are.
- Each vertex moves along its normal by `(height - reference) × scale` mesh units. `reference` defaults to 0.5.
- The map is sampled bilinearly over uv0, with texel centres at `(i + 0.5) / width`. It repeats; set `address: 'clamp'` to clamp it.

In the example, only the middle texel is 255. Vertices at the middle of the plane's width rise 0.8 units along `+z`, and the rise falls to 0 toward the sides.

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

`update` splits edges longer than `maxEdgePixels` on screen. `width` and `height` are the viewport in physical pixels. `hysteresis` defaults to 0.1.

`controller.current` is the last value `prepare` returned, or `undefined` before the first level is published and after `destroy()`. Here it is a `MeshDesc`. The [GPU example](../../examples/tessellation-check/main.ts) returns a whole scene from `prepare`, draws `controller.current` with `engine.frame`, and destroys old scenes in `release`. In an editable scene, stage the mesh with `edit.replaceMesh(index, controller.current)`. A replacement may change the vertex count, but it keeps the mesh's name, layout and materials.

- Pass `wideIndices: true` to `buildMesh` when subdivision exceeds 65,535 vertices.
- Provide `release` on the controller options when `prepare` uploads GPU resources, so superseded levels are freed.
- Call `controller.destroy()` on teardown.

See [Tessellation and height displacement](../reference/api/content-and-geometry.md#tessellation-and-height-displacement) for all options and triangle-budget rules.
