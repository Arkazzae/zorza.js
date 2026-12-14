# Coming from three.js

If you already know three.js, this page maps your usual classes and patterns onto Zorza.js. Keep the one-screen [API digest](../reference/api-digest.md) open next to it while porting.

## Five habits that change

1. **Declare scene content up front.** Instead of calling `scene.add()` one object at a time, pass arrays of meshes, textures, materials, static placements, and lights to `engine.createScene(content)` so every pipeline compiles before frame one.
2. **Pick static or dynamic when placing.** Fixed scenery goes in `content.statics` (merged into culled chunks). Moving or spawned things use `scene.spawn(mesh)` (returning an integer handle) and `scene.setTransform(handle, ...)`.
3. **Bake static groups; attach moving parts.** A `THREE.Group` whose parts never move relative to each other bakes into one mesh via `createModel().build(name)` (1 draw per material). Parts that spin or open on their own become separate meshes joined with `scene.attach(child, parent, { offset })`.
4. **Colors are linear numbers.** Material factors, lights, tints, and `scene.clearColor` take linear RGB(A). Convert sRGB hex colors with `color.fromHex(out, 0xRRGGBB)` from `zorzajs/core` (`Model.add` converts hex automatically).
5. **UVs start at the top-left.** Zorza follows glTF and never flips textures vertically. Built-in primitives (`geometry.box`, etc.) already flip V compared to three.js so images look identical; custom UVs ported from three.js need `v = 1 - v`.

> [!TIP]
> Everything else matches three.js: right-handed `+Y` up, meters, radians, counter-clockwise winding, quaternions `[x, y, z, w]`, and the exact same primitive parameter order and defaults.

## Renderer, loop, and camera

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `new WebGPURenderer({ canvas })` | `await createEngine(canvas, { tier: 'high' })` | `tier` picks quality knobs (`low`, `medium`, `high`, `ultra`) |
| `renderer.setSize(w, h)` + `setPixelRatio(dpr)` | `engine.resize(cssW, cssH, devicePixelRatio)` | Call at startup and on resize |
| `renderer.setAnimationLoop(fn)` | `engine.start(scene, camera, (dt, time) => ...)` | Or drive your own loop with `engine.frame()` |
| `new Clock()` | `dt` and `time` callback args; `engine.clock` | Seconds |
| `new PerspectiveCamera(fovDeg, aspect, near, far)` | `engine.createCamera(fovRad, near)` | Radians; reverse-Z infinite far plane; aspect follows canvas |
| `camera.position.set(...)` + `camera.lookAt(...)` | `lookAt(camera, ex, ey, ez, tx, ty, tz)` | |
| `OrbitControls` | `createOrbit()`, `attachOrbit(orbit, canvas)`, `updateOrbit(orbit, dt)`, `applyOrbit(orbit, camera)` | Damping, inertia, pan, `zoomToCursor`, `focusOrbit` |
| `ACESFilmicToneMapping` / `NeutralToneMapping` | `engine.post.toneMapper = 'aces'` / `'neutral'` | Also `'agx'` and `'none'`; three ACES equals `'aces'` with exposure `× toneMappingExposure / 0.6` |
| `renderer.toneMappingExposure` | `scene.exposure` | |
| `EffectComposer` + bloom/DoF passes | `engine.post.bloom`, `depthOfField`, `autoExposure`, `vignette`, `engine.setColorLut()` | Built into `engine.post` |
| `scene.background = new Color(c)` | `scene.clearColor.set([r, g, b])` | Linear RGB |
| Manual `.dispose()` | `scene.destroy()`, `engine.destroy()` | One call frees all GPU objects |

## Geometry, groups, and transforms

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `BoxGeometry`, `SphereGeometry`, `CylinderGeometry`, `ConeGeometry`, `CapsuleGeometry`, `PlaneGeometry`, `CircleGeometry`, `RingGeometry`, `TorusGeometry`, `TorusKnotGeometry`, `LatheGeometry`, `TubeGeometry`, `TetrahedronGeometry`, `OctahedronGeometry`, `IcosahedronGeometry`, `DodecahedronGeometry`, `PolyhedronGeometry` | `geometry.box`, `sphere`, `cylinder`, `cone`, `capsule`, `plane`, `circle`, `ring`, `torus`, `torusKnot`, `lathe`, `tube`, `tetrahedron`, `octahedron`, `icosahedron`, `dodecahedron`, `polyhedron` | Identical parameters and defaults (`zorzajs` namespace `geometry.*` or `zorzajs/geometry` bare names) |
| `new Shape()`, `new Path()` | `geometry.shape()`, `geometry.path()` | Draw with line, Bézier and arc commands. Push openings to `shape.holes`. Each drawing represents one ring. |
| `ShapeGeometry`, `ExtrudeGeometry` | `geometry.outline(shape)`, `geometry.extrude(shape, options)` | Takes drawn paths, point rings and compatible three.js shapes. Extrusion uses material group 0 for caps and 1 for walls and bevels. Set `bevelEnabled: true` explicitly. A Zorza bevel can extend past the ends of `extrudePath`. Wall UVs follow the perimeter and extrusion distance. |
| `CatmullRomCurve3`, `QuadraticBezierCurve3`, `CubicBezierCurve3` | `geometry.catmullRomCurve`, `quadraticBezierCurve`, `cubicBezierCurve` | Any `{ getPoint(t) }` works with `geometry.tube` |
| `BufferGeometry` + `setAttribute` + `setIndex` | `buildMesh({ name, positions, normals, uvs, indices })` | Leave out `normals` for smooth area-weighted normals |
| `BufferGeometryUtils.mergeGeometries` / static `Group` | `createModel().add(...).group(...).build(name)` | Bakes transforms, inverse-transpose normals, mirrors, and per-group materials |
| `flatShading: true` | `model.build(name, { flat: true })` or `{ flat: true }` on a part | Geometry-level face normals |
| `mesh.position.set(x, y, z)` | `scene.setPosition(h, x, y, z)` | |
| `mesh.rotation.set(x, y, z)` | `scene.setTransform(h, { euler: [x, y, z] })` | Same Euler orders (`'XYZ'` default); `Model.add` takes `[x, y, z, order]` directly |
| `mesh.scale.set(sx, sy, sz)` | `scene.setScale(h, sx, sy, sz)` (list mesh in `SceneOptions.stretch`) | Statics accept `scale: [sx, sy, sz]` without listing |
| `mesh.material = otherMat` | `scene.setMaterial(h, materialIndex, submesh?)` | Dynamic instances; zero shader compile |
| `mesh.visible = false` / `scene.remove(mesh)` | `scene.setVisible(h, false)` / `scene.despawn(h)` | |
| `parent.add(child)` (moving) | `scene.attach(child, parent, { offset })` | Also follows skeleton joints |
| `InstancedMesh` + `setMatrixAt` / `setColorAt` | Multiple `scene.spawn(mesh)` + `scene.transforms` + `scene.markMoved()` / `setTint()` | Matching mesh + material state instances automatically |

## Materials, textures, lights, and FX

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `MeshStandardMaterial` | `MaterialDesc` | `baseColorTexture`, `normalTexture`, `ormTexture` (R=AO, G=rough, B=metal), `emissiveTexture` |
| `MeshBasicMaterial` | `MaterialDesc` with `unlit: true` | |
| `MeshPhysicalMaterial` specular | `MaterialDesc.specular` (`KHR_materials_specular`) | |
| `transparent: true` / `alphaTest` / `AdditiveBlending` | `alphaMode: 'blend'` / `'mask'` (`alphaCutoff`) / `'additive'` | |
| `CanvasTexture(canvas)` | `TextureDesc` with `image: canvas` (`HTMLCanvasElement`, `OffscreenCanvas`, `ImageData`, or `TexturePixels`) | Read once during `createScene` |
| `bumpMap` + `bumpScale` | `normalMapFromHeight(height, { strength })` | Load-time Sobel pass; `strength ≈ bumpScale / width` |
| `texture.repeat`, `texture.offset` | `MaterialDesc.uvScaleOffset: [rx, ry, ox, 1 - ry - oy]` | Per-instance animation: `scene.setUvTransform` + `spriteCell`; per-material animation every frame (water): `animatedUv` + `scene.setTextureTransform` ([animating a material](materials-and-textures.md#animating-a-material)) |
| `DirectionalLight`, `PointLight`, `SpotLight` | `LightDesc` in `content.lights` + `setLight*` | `range` required on point/spot; `innerAngle`/`outerAngle` are half-angles in radians |
| `AmbientLight(color, intensity)` | `scene.ambient` with `sky` = `ground` = the color | Colors converted from sRGB; it adds to the built-in environment's light (`scene.envIntensity`, `0` turns that off) |
| `HemisphereLight(sky, ground, intensity)` | `scene.ambient` (first values in `SceneOptions.ambient`) | Same formula and numbers, colors converted from sRGB ([ambient light](lights-and-shadows.md#ambient-light-hemisphere)) |
| `FogExp2(color, density)` | `SceneOptions.fog: { color, density }` + `scene.fog` | Use `sceneColorForDisplay` for `WebGLRenderer` colors |
| `Points` / particle sprites | `SceneOptions.particles` + `scene.particles` | GPU billboard emitters with shapes, bounce, soft fade |
| `GLTFLoader` | `npx zorzajs pack` + `fetchPackStream` + `placeModel` | Ahead-of-time `.bin` packs |
| `AnimationMixer` | `zorzajs/anim` (`createAnimWorld`, `compileGraph`) | Layered graphs, IK, look-at, spring bones, morph weights |
| `Raycaster` | `zorzajs/input` (`createPickList`) or `zorzajs/physics` (`world.rayCast`) | |
| `CSS2DRenderer` | `scene.addInstanceAnchor` + `applyAnchorElements` | Allocation-free 3D-to-CSS projection |
| `Vector3`, `Quaternion`, `Matrix4`, `Color` | `zorzajs/core` (`vec3`, `quat`, `mat4`, `color`) | Allocation-free `fn(out, a, b)` |

## Example: building a cart

```ts
import { createModel, geometry, type MeshDesc, type StaticInstanceDesc } from 'zorzajs';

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
```

## Euler rotations and colors

```ts
import { color } from 'zorzajs/core';

scene.setTransform(h, { euler: [pitch, yaw, roll, 'YXZ'] });
const material = { baseColorFactor: color.rgbaFromHex(0xff8800) };
```
