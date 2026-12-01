# Coming from three.js

Direct mapping from three.js classes and patterns to Zorza.js. Keep the one-screen [API digest](../reference/api-digest.md) open alongside this page while porting.

## Five key differences

1. **Up-front scene content:** Instead of mutating a scene graph with `scene.add()`, pass arrays of meshes, textures, materials, static placements, and lights to `engine.createScene(content)`. Every shader pipeline compiles before the first frame.
2. **Static vs. dynamic split:** Fixed level geometry goes in `content.statics` (merged into culled chunks). Moving or spawned objects use `scene.spawn(mesh)` (returning an integer handle) and `scene.setTransform(handle, ...)`.
3. **Baked groups vs. runtime attachments:** Static `THREE.Group` hierarchies bake into one mesh via `createModel().build(name)` (1 draw per material). Independently moving children use separate meshes linked with `scene.attach(child, parent, { offset })`.
4. **Linear numbers everywhere:** Material factors, lights, tints, and `scene.clearColor` are linear RGB(A). Convert sRGB hex literals with `color.fromHex(out, 0xRRGGBB)` from `zorzajs/core` (`Model.add` converts hex automatically).
5. **Top-left UV origin:** Zorza follows glTF (no `flipY`). Built-in primitives (`geometry.box`, etc.) already flip `v` so textures match three.js; custom UVs ported from three.js need `v = 1 - v`.

Everything else matches three.js: right-handed `+Y` up, meters, radians, counter-clockwise winding, quaternions `[x, y, z, w]`, and identical primitive parameter order.

## Renderer, loop, and camera

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `new WebGPURenderer({ canvas })` | `await createEngine(canvas, { tier: 'high' })` | `tier` selects quality knobs (`low`/`medium`/`high`/`ultra`) |
| `renderer.setSize(w, h)` + `setPixelRatio(dpr)` | `engine.resize(cssW, cssH, devicePixelRatio)` | Call at startup and on resize |
| `renderer.setAnimationLoop(fn)` | `engine.start(scene, camera, (dt, time) => ...)` | Or drive your own loop with `engine.frame()` |
| `new Clock()` | `dt` & `time` callback args; `engine.clock` | Seconds |
| `new PerspectiveCamera(fovDeg, aspect, near, far)` | `engine.createCamera(fovRad, near)` | Radians; reverse-Z infinite far plane; aspect auto-tracks canvas |
| `camera.position.set(...)` + `camera.lookAt(...)` | `lookAt(camera, ex, ey, ez, tx, ty, tz)` | |
| `OrbitControls` | `createOrbit()`, `attachOrbit(orbit, canvas)`, `updateOrbit(orbit, dt)`, `applyOrbit(orbit, camera)` | Damping, inertia, pan, `zoomToCursor`, `focusOrbit` |
| `ACESFilmicToneMapping` / `NeutralToneMapping` | `engine.post.toneMapper = 'aces'` / `'neutral'` | Also `'agx'` and `'none'`; three ACES = `'aces'` with exposure `× toneMappingExposure / 0.6` |
| `renderer.toneMappingExposure` | `scene.exposure` | |
| `EffectComposer` + bloom/DoF passes | `engine.post.bloom`, `depthOfField`, `autoExposure`, `vignette`, `engine.setColorLut()` | Built into `engine.post` |
| `scene.background = new Color(c)` | `scene.clearColor.set([r, g, b])` | Linear RGB |
| Manual `.dispose()` | `scene.destroy()`, `engine.destroy()` | Single call frees all GPU objects |

## Geometry, groups, and transforms

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `BoxGeometry`, `SphereGeometry`, `CylinderGeometry`, `ConeGeometry`, `CapsuleGeometry`, `PlaneGeometry`, `CircleGeometry`, `RingGeometry`, `TorusGeometry`, `TorusKnotGeometry`, `LatheGeometry`, `TubeGeometry`, `TetrahedronGeometry`, `OctahedronGeometry`, `IcosahedronGeometry`, `DodecahedronGeometry`, `PolyhedronGeometry` | `geometry.box`, `sphere`, `cylinder`, `cone`, `capsule`, `plane`, `circle`, `ring`, `torus`, `torusKnot`, `lathe`, `tube`, `tetrahedron`, `octahedron`, `icosahedron`, `dodecahedron`, `polyhedron` | Identical parameters & defaults (`zorzajs` namespace `geometry.*` or `zorzajs/geometry` bare names) |
| `CatmullRomCurve3`, `QuadraticBezierCurve3`, `CubicBezierCurve3` | `geometry.catmullRomCurve`, `quadraticBezierCurve`, `cubicBezierCurve` | Any `{ getPoint(t) }` works with `geometry.tube` |
| `BufferGeometry` + `setAttribute` + `setIndex` | `buildMesh({ name, positions, normals, uvs, indices })` | Omit `normals` for smooth area-weighted normals |
| `BufferGeometryUtils.mergeGeometries` / static `Group` | `createModel().add(...).group(...).build(name)` | Bakes transforms, inverse-transpose normals, mirrors, and per-group materials |
| `flatShading: true` | `model.build(name, { flat: true })` or `{ flat: true }` on a part | Geometry-level face normals |
| `mesh.position.set(x, y, z)` | `scene.setPosition(h, x, y, z)` | |
| `mesh.rotation.set(x, y, z)` | `quat.fromEuler(q, x, y, z)` + `scene.setTransform(...)` | Same Euler orders (`'XYZ'` default); `Model.add` accepts `[x, y, z, order]` directly |
| `mesh.scale.set(sx, sy, sz)` | `scene.setScale(h, sx, sy, sz)` (list mesh in `SceneOptions.stretch`) | Statics take `scale: [sx, sy, sz]` without listing |
| `mesh.material = otherMat` | `scene.setMaterial(h, materialIndex, submesh?)` | Dynamic instances; zero shader compile |
| `mesh.visible = false` / `scene.remove(mesh)` | `scene.setVisible(h, false)` / `scene.despawn(h)` | |
| `parent.add(child)` (moving) | `scene.attach(child, parent, { offset })` | Also supports skeleton joints |
| `InstancedMesh` + `setMatrixAt` / `setColorAt` | Multiple `scene.spawn(mesh)` + `scene.transforms` + `scene.markMoved()` / `setTint()` | Instancing is automatic for identical mesh + material state |

## Materials, textures, lights, and FX

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `MeshStandardMaterial` | `MaterialDesc` | `baseColorTexture`, `normalTexture`, `ormTexture` (R=AO, G=rough, B=metal), `emissiveTexture` |
| `MeshBasicMaterial` | `MaterialDesc` with `unlit: true` | |
| `MeshPhysicalMaterial` specular | `MaterialDesc.specular` (`KHR_materials_specular`) | |
| `transparent: true` / `alphaTest` / `AdditiveBlending` | `alphaMode: 'blend'` / `'mask'` (`alphaCutoff`) / `'additive'` | |
| `CanvasTexture(canvas)` | `TextureDesc` with `image: canvas` (`HTMLCanvasElement` / `OffscreenCanvas` / `ImageData` / `TexturePixels`) | Uploaded at `createScene` |
| `bumpMap` + `bumpScale` | `normalMapFromHeight(height, { strength })` | Load-time Sobel conversion; `strength ≈ bumpScale / width` |
| `texture.repeat`, `texture.offset` | `MaterialDesc.uvScaleOffset: [rx, ry, ox, 1 - ry - oy]` | Dynamic per-instance: `scene.setUvTransform` + `spriteCell` |
| `DirectionalLight`, `PointLight`, `SpotLight` | `LightDesc` in `content.lights` + `setLight*` | `range` required for point/spot; `innerAngle`/`outerAngle` half-angles in radians |
| `AmbientLight` | `scene.envIntensity` | Scales built-in environment lighting |
| `FogExp2(color, density)` | `SceneOptions.fog: { color, density }` + `scene.fog` | Use `sceneColorForDisplay` for `WebGLRenderer` display colors |
| `Points` / particle sprites | `SceneOptions.particles` + `scene.particles` | GPU-evaluated billboard emitters with shapes, bounce, soft fade |
| `GLTFLoader` | `tools/pack.ts` → `fetchPackStream` + `placeModel` | Ahead-of-time `.bin` packs |
| `AnimationMixer` | `zorzajs/anim` (`createAnimWorld`, `compileGraph`) | Layered graphs, IK, look-at, spring bones, morph weights |
| `Raycaster` | `zorzajs/input` (`createPickList`) or `zorzajs/physics` (`world.rayCast`) | |
| `CSS2DRenderer` | `scene.addInstanceAnchor` + `applyAnchorElements` | Zero-alloc 3D-to-CSS projection |
| `Vector3`, `Quaternion`, `Matrix4`, `Color` | `zorzajs/core` (`vec3`, `quat`, `mat4`, `color`) | Allocation-free `fn(out, a, b)` |

## Side-by-side example: building a cart

```ts
// Zorza.js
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
import { color, quat } from 'zorzajs/core';

const q = quat.create(); // allocate once at load
quat.fromEuler(q, 0, yaw, 0, 'XYZ'); // matches THREE.Quaternion.setFromEuler

const linear = color.fromHex(new Float32Array(3), 0xff8800); // sRGB hex -> linear RGB
```
