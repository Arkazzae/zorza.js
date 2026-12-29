# Coming from three.js

If you already know three.js, this page maps your usual classes and patterns onto Zorza.js. Keep the [API digest](../reference/api-digest.md) open next to it while porting.

## Five habits that change

1. **Declare the initial scene.** Pass named meshes, materials and lights together with any texture and static placement arrays to `engine.createScene(content)`. If you need to add assets later, pass `{ editable: true }` as the second argument. A [scene edit](../reference/api/scene.md#scene-edits) publishes its changes together between frames.
2. **Pick static or dynamic when placing.** Fixed scenery goes in `content.statics` (merged into culled chunks). Moving or spawned things use `scene.add(mesh)` and the returned object’s `position` and `rotation`.
3. **Bake static groups; attach moving parts.** A `THREE.Group` whose parts never move relative to each other bakes into one mesh via `createModel().build(name)` (1 draw per material). Parts that spin or open on their own become separate meshes joined with `child.parent = parent`.
4. **Use hex strings for paint.** Material `color` and instance `tint` accept sRGB hex strings like `'#c83c27'`. Arrays use linear values. For lights and `scene.clearColor`, use linear arrays or convert with `color.fromHex(out, 0xRRGGBB)` from `zorzajs/core`.
5. **UVs start at the top-left.** Zorza follows glTF and never flips textures vertically. Built-in primitives (`geometry.box`, etc.) already flip V compared to three.js so images look identical; custom UVs ported from three.js need `v = 1 - v`.

> [!TIP]
> Both engines use right-handed coordinates with `+Y` up, meters, radians, counter-clockwise winding and quaternions in `[x, y, z, w]` order.

Start with the [spinning crate](../start/quick-start.md#1-render-a-spinning-crate). Declare `crate: { ...geometry.box(), material: 'paint' }` under `meshes`, then call `const crate = scene.add('crate')`. Use `crate.position.x += 1` to move it. For another copy, call `scene.add('crate')` again.

## Renderer, loop, and camera

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `new WebGPURenderer({ canvas })` | `await createEngine(canvas, { tier: 'high' })` | `tier` picks quality knobs (`low`, `medium`, `high`, `ultra`) |
| `renderer.setSize(w, h)` + `setPixelRatio(dpr)` | `engine.resize(cssW, cssH, devicePixelRatio)` | For manual sizing only. With CSS sizing and no canvas size attributes, the engine follows the canvas automatically. |
| `renderer.setAnimationLoop(fn)` | `engine.start(scene, camera, (dt, time) => ...)` | Or drive your own loop with `engine.frame()` |
| `new Clock()` | `dt` and `time` callback args; `engine.clock` | Seconds |
| `new PerspectiveCamera(fovDeg, aspect, near, far)` | `engine.createCamera(fovRad, near)` | Radians; reverse-Z infinite far plane; aspect follows canvas |
| `camera.position.set(...)` + `camera.lookAt(...)` | `lookAt(camera, ex, ey, ez, tx, ty, tz)` | |
| `ACESFilmicToneMapping` / `NeutralToneMapping` | `engine.post.toneMapper = 'aces'` / `'neutral'` | Also `'agx'` and `'none'` |
| `renderer.toneMappingExposure = e` | `scene.exposure = e / 0.6` with `'aces'`; `scene.exposure = e` with the other tone mappers | three.js ACES scales by `e / 0.6` inside the tone mapper; Zorza's `'aces'` does not |
| `OrbitControls` | `const orbit = createOrbit(camera, canvas, options)`, then `orbit.update(dt)` each frame | Damping, inertia, pan, `zoomToCursor`, `orbit.focus` |
| `EffectComposer` + bloom/DoF passes | `engine.post.bloom`, `depthOfField`, `autoExposure`, `vignette`, `engine.setColorLut()` | Built into `engine.post` |
| `scene.background = new Color(c)` | `scene.clearColor.set([r, g, b])` | Linear RGB |
| Manual `.dispose()` | `scene.destroy()`, `engine.destroy()` | One call frees all GPU objects |

## Geometry, groups, and transforms

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `BoxGeometry`, `SphereGeometry`, `CylinderGeometry`, `ConeGeometry`, `CapsuleGeometry`, `PlaneGeometry`, `CircleGeometry`, `RingGeometry`, `TorusGeometry`, `TorusKnotGeometry`, `LatheGeometry`, `TubeGeometry`, `TetrahedronGeometry`, `OctahedronGeometry`, `IcosahedronGeometry`, `DodecahedronGeometry`, `PolyhedronGeometry` | `geometry.box`, `sphere`, `cylinder`, `cone`, `capsule`, `plane`, `circle`, `ring`, `torus`, `torusKnot`, `lathe`, `tube`, `tetrahedron`, `octahedron`, `icosahedron`, `dodecahedron`, `polyhedron` | Identical parameters and defaults (`zorzajs` namespace `geometry.*` or `zorzajs/geometry` bare names) |
| `new Shape()`, `new Path()` | `geometry.shape()`, `geometry.path()` | Draw with line, Bézier and arc commands. Push openings to `shape.holes`. Each drawing represents one ring. |
| `ShapeGeometry`, `ExtrudeGeometry` | `geometry.outline(shape)`, `geometry.extrude(shape, options)` | Takes drawn paths, point rings and compatible three.js shapes. Use `steps` to subdivide the walls. Pass either `depth` or `extrudePath`. Set `bevelEnabled: true` explicitly. A bevel can extend past the ends of a path. Caps use material group 0, walls and bevels group 1. Wall UVs follow the perimeter and extrusion distance. |
| `CatmullRomCurve3`, `QuadraticBezierCurve3`, `CubicBezierCurve3` | `geometry.catmullRomCurve`, `quadraticBezierCurve`, `cubicBezierCurve` | Any `{ getPoint(t) }` works with `geometry.tube` |
| `BufferGeometry` + `setAttribute` + `setIndex` | `buildMesh({ name, positions, normals, uvs, indices })` | Leave out `normals` for smooth area-weighted normals |
| `BufferGeometryUtils.mergeGeometries` / static `Group` | `createModel().add(...).group(...).build(name)` | Bakes transforms, inverse-transpose normals, mirrors, and per-group materials |
| `flatShading: true` | `model.build(name, { flat: true })` or `{ flat: true }` on a part | Geometry-level face normals |
| `mesh.position.set(x, y, z)` | `h.position.set(x, y, z)` | |
| `mesh.rotation.set(x, y, z)` | `h.rotation.set(x, y, z)` | Same Euler orders (`'XYZ'` default); `Model.add` takes `[x, y, z, order]` directly |
| `mesh.scale.set(sx, sy, sz)` | `h.scale.set(sx, sy, sz)` (set `stretch: true` on the mesh) | Statics accept `scale: [sx, sy, sz]` without listing |
| `mesh.material = otherMat` | `h.material = materialIndex` | On a mesh instance, use `h.setMaterial(materialIndex, submesh)` for just one part |
| `mesh.visible = false` / `scene.remove(mesh)` | `h.visible = false` / `h.remove()` | |
| `scene.add(mesh)` with new geometry | `const edit = scene.edit()`, then `edit.addMeshes(...)`, `edit.addStatics(...)` and `await edit.commit()` | Requires an editable scene. The commit resolves once the edit publishes, at the next frame or, when no frame comes, about 50 ms after the edit is prepared. Without a render loop, call `engine.frame()` after it to show the change. |
| `parent.add(child)` (moving) | `child.parent = parent` | Also follows skeleton joints |
| `InstancedMesh` + `setMatrixAt` / `setColorAt` | `const h = scene.add(mesh)`, then `h.position.set(x, y, z)` and `h.tint = color` | For bulk writes to `scene.transforms`, call `scene.markMoved(firstSlot, count)` |

## Materials, textures, lights, and FX

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `MeshStandardMaterial` | `MaterialDesc` | `colorTexture`, `normalTexture`, `ormTexture` (R=AO, G=rough, B=metal), `emissiveTexture` |
| `MeshBasicMaterial` | `MaterialDesc` with `unlit: true` | |
| `MeshPhysicalMaterial` specular | `MaterialDesc.specular` (`KHR_materials_specular`) | |
| `transparent: true` / `alphaTest` / `AdditiveBlending` | `alphaMode: 'blend'` / `'mask'` (`alphaCutoff`) / `'additive'` | |
| `CanvasTexture(canvas)` | `TextureDesc` with `image: canvas` (`HTMLCanvasElement`, `OffscreenCanvas`, `ImageData`, or `TexturePixels`) | Read once during `createScene`. A [scene edit](../reference/api/scene.md#scene-edits) can change it afterwards: `writeTextureRegion` writes a rectangle of RGBA8 texels to a texture described with `editable: true`, and `replaceTexture` swaps in a new image (both need `SceneOptions.editable`) |
| `bumpMap` + `bumpScale` | `normalMapFromHeight(height, { strength })` | Load-time Sobel pass; `strength ≈ bumpScale / width` |
| `texture.repeat`, `texture.offset` | `MaterialDesc.uvScaleOffset: [rx, ry, ox, 1 - ry - oy]` | Per-instance animation: `object.uvScale` and `object.uvOffset` + `spriteCell`; per-material animation every frame (water): `animatedUv` + `scene.materials[material].setTextureTransform` ([animating a material](materials.md#animating-a-material)) |
| `DirectionalLight`, `PointLight`, `SpotLight` | `lights: { sun: daylight }`, then `scene.lights.sun` | `range` required on point/spot; `innerAngle`/`outerAngle` are half-angles in radians; a `decay` other than 2 is [`withDecay`](../reference/api/lights.md#withdecaylight-decay) of `zorzajs/lights` |
| `AmbientLight(color, intensity)` | `scene.ambient` with `sky` = `ground` = the color | Colors converted from sRGB; it adds to the built-in environment's light (`scene.envIntensity`, `0` turns that off) |
| `HemisphereLight(sky, ground, intensity)` | `scene.ambient` (first values in `SceneOptions.ambient`) | Same formula and numbers, colors converted from sRGB ([ambient light](lights-and-shadows.md#ambient-light-hemisphere)) |
| `FogExp2(color, density)` | `SceneOptions.fog: { color, density }` + `scene.fog` | Use `sceneColorForDisplay` for `WebGLRenderer` colors |
| `Points` / particle sprites | `SceneOptions.particles` + `scene.particles` | GPU billboard emitters with shapes, bounce, soft fade |
| `GLTFLoader` | [`loadModel(url)`](../reference/api/scene.md#packed-models) for a pack or `loadGlb(url)` from `zorzajs/pack` for a GLB | Pass the result to `engine.createScene({ models: { hero } })`. See [packing in the browser](packing-in-the-browser.md) and [supported glTF features](../reference/gltf-support.md). |
| `AnimationMixer` | [`actor.play(clipName)`](animation.md#play-a-packed-clip) or `zorzajs/anim` (`createAnimWorld`, `compileGraph`) | Layered graphs, IK, look-at, spring bones, morph weights |
| `Raycaster` | `zorzajs/input` (`createPickList`) or `zorzajs/physics` (`world.rayCast`) | |
| `CSS2DRenderer` | `const labels = createLabels(scene)`, then `labels.add(element, { follow: h })` | Create one label set per scene |
| `Vector3`, `Quaternion`, `Matrix4`, `Color` | `zorzajs/core` (`vec3`, `quat`, `mat4`, `color`) | Allocation-free `fn(out, a, b)` |

## From a dropped GLB to a scene

Given a browser `File` called `file` and an existing `engine`, load the model at the origin. `buildPack` is synchronous and holds the page's thread while it packs. For large files, or with `compress`, pack on workers instead: `createPackWorkers` from `zorzajs/pack` takes workers you create (each importing `zorzajs/pack/worker`), and the `build(inputs, options)` of the packer it returns resolves to the same pack, byte for byte ([packing on workers](packing-in-the-browser.md#packing-on-workers)).

```ts
import { placeModel } from 'zorzajs';
import { openPack } from 'zorzajs/asset';
import { buildPack } from 'zorzajs/pack';

const bytes = new Uint8Array(await file.arrayBuffer());
const packed = buildPack([{ file: file.name, bytes }]);
const pack = await openPack(packed.bytes);
try {
  const content = await pack.content(undefined, { compression: engine.caps });
  const { meshes, textures, materials } = content;
  const statics = placeModel(content, pack.toc.models[0]!.name, [0, 0, 0]);
  const scene = await engine.createScene({ meshes, textures, materials, statics });
  engine.start(scene, engine.createCamera({ position: [0, 1, 5] }));
} finally {
  pack.release();
}
```

## Building a cart and adding another during play

```ts
import { createModel, geometry, type MeshDesc, type StaticInstanceDesc } from 'zorzajs';

const wood = 0, paint = 1, metal = 2;
const materials = [{ name: 'wood' }, { name: 'paint' }, { name: 'metal', metallic: 1 }];
const cart = createModel();
cart.add(geometry.box(2, 0.5, 1), {
  position: [0, 0.6, 0],
  material: [wood, wood, paint, paint, wood, wood],
});
for (const [x, z] of [[-0.7, 0.55], [0.7, 0.55], [-0.7, -0.55], [0.7, -0.55]]) {
  cart.add(geometry.cylinder(0.3, 0.3, 0.1, 16), {
    position: [x, 0.3, z],
    rotation: [Math.PI / 2, 0, 0],
    material: metal,
  });
}

const meshes: MeshDesc[] = [cart.build('cart')];
const statics: StaticInstanceDesc[] = [
  { mesh: 0, position: [4, 0, -2], rotation: [0, 0, 0, 1], scale: 1 },
];
const scene = await engine.createScene({ meshes, materials, statics }, { editable: true });
engine.start(scene, engine.createCamera({ position: [2, 1, 5] }));

// Later, reuse the existing mesh for a second static placement.
const edit = scene.edit();
edit.addStatics([{ mesh: 0, position: [0, 0, -2] }]);
await edit.commit();
```

## Euler rotations and colors

```ts
h.rotation.set(pitch, yaw, roll, 'YXZ');
const material = { color: '#ff8800' };
```
