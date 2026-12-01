# Coming from three.js

What each three.js class or call you reach for becomes in Zorza.js, for someone porting a game or writing a new one with three.js habits. The code here imports from the package (`zorzajs`, `zorzajs/core`, …) as a game does ([installing](../start/installing.md)); in this repository's pages the same names come from `../../src/engine.ts` and the module entries. For a one-screen list of signatures to keep beside you, or to paste into an assistant's context, see the [API digest](../reference/api-digest.md).

Zorza gives a general equivalent of a three.js feature and says how to convert, rather than imitating three.js: there is no compatibility mode. Where the two differ on purpose, the table says so.

## Five differences that shape the port

1. **A scene is built once, from content declared up front.** three.js grows a scene graph object by object. Here `engine.createScene(content)` takes arrays of meshes, textures, materials, static placements and lights, refers to them by index, and compiles every pipeline before the first frame. What moves afterwards is a dynamic instance: `scene.spawn(mesh)` returns a handle (a number) and you move it with `scene.setTransform(handle, …)`.
2. **Static or dynamic.** A placement in `content.statics` never moves and is merged with its neighbours into few draw calls; a spawned instance moves every frame at the cost of one slot. three.js decides nothing of this; here you decide it when you place something.
3. **A model of many parts is one mesh.** A `Group` of meshes that never move relative to each other is baked by `createModel()` into one mesh with one draw call per material. Parts that do move on their own (a turret, a door, a wheel that spins) are meshes of their own, joined at run time with `scene.attach(child, parent, { offset })`.
4. **Colours are linear numbers.** Materials, lights, tints and the clear colour take linear RGB. A three.js hex colour is sRGB: convert it with `color.fromHex(out, 0xRRGGBB)` from `zorzajs/core`. A model part's `color` takes the hex number itself and converts it, as three.js's `Color` does.
5. **The UV origin is the image's top left** (glTF's), and no texture is flipped. three.js's own generators assume its image textures' default `flipY`; the primitives here (`geometry.box`, …) flip v for you, so an image lands on each face as it does in three.js. UVs you computed for three.js yourself need `v = 1 − v`.

The conventions are otherwise the same: right-handed, +Y up, metres, radians, counter-clockwise front faces, quaternions `[x, y, z, w]`, and three.js's parameter order for every primitive.

## The mapping

"Planned" means on the roadmap and not built: designed in [ARCHITECTURE.md](../../ARCHITECTURE.md), or listed in [Not built yet](../README.md#not-built-yet); "not built" means neither.

### Renderer, loop and camera

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `new WebGPURenderer({ canvas })`, `new WebGLRenderer(…)` | `const engine = await createEngine(canvas, { tier: 'high' })` | WebGPU only; a WebGL 2 tier is planned. `tier` picks the quality knobs. |
| `renderer.setSize(w, h)`, `setPixelRatio(dpr)` | `engine.resize(cssWidth, cssHeight, devicePixelRatio)` | Call it on resize. |
| `renderer.setAnimationLoop(fn)` | `engine.start(scene, camera, (dt, time) => { … })` | Or `engine.frame(scene, camera, now, update)` from your own loop. |
| `new Clock()`, `clock.getDelta()` | the `dt` and `time` of the update callback; `engine.clock` | |
| `new PerspectiveCamera(fov, aspect, near, far)` | `engine.createCamera(fovY, near)` | `fovY` in radians (three.js: degrees). No far plane (reverse-Z, infinite); the aspect follows the canvas. |
| `camera.position.set(…)`, `camera.lookAt(…)` | `lookAt(camera, ex, ey, ez, tx, ty, tz)` | |
| `OrbitControls` | `createOrbit()`, `attachOrbit(orbit, canvas)`, `applyOrbit(orbit, camera)` in the update | A simple orbit for viewers and tools. |
| `renderer.toneMapping = ACESFilmicToneMapping` | `engine.post.toneMapper = 'aces'` | Also `'neutral'` (three.js's `NeutralToneMapping`), `'agx'`, `'none'`. three.js's ACES equals `'aces'` with the exposure × `toneMappingExposure / 0.6` ([fog guide](fog.md#fog-and-tone-mapping)). |
| `renderer.toneMappingExposure` | `scene.exposure` | |
| `EffectComposer` + `UnrealBloomPass` | `engine.post.bloom`, `bloomRadius` | Depth of field, auto exposure, LUTs and vignette are fields of `engine.post` too ([post-processing](post-processing-and-quality.md)). |
| `scene.background = new Color(c)` | `scene.clearColor.set([r, g, b])` | Linear. |
| `dispose()` of everything | `scene.destroy()`, `engine.destroy()` | One call each releases everything. |

### Geometry

Every primitive takes three.js's parameters in three.js's order with its defaults, and returns plain arrays: `positions`, `normals`, `uvs`, `indices` and three.js's material `groups`. From `zorzajs` they are the namespace `geometry` (`geometry.box(1, 1, 1)`), from `zorzajs/geometry` bare names ([geometry guide](geometry-in-code.md#primitives)).

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `new BoxGeometry(w, h, d, ws, hs, ds)` | `geometry.box(w, h, d, ws, hs, ds)` | The same vertices, normals and triangles as three.js r187 (bit for bit in Node); v is flipped (difference 5 above). Six groups, one per face. |
| `SphereGeometry`, `CylinderGeometry`, `ConeGeometry`, `CapsuleGeometry`, `PlaneGeometry`, `CircleGeometry`, `RingGeometry`, `TorusGeometry`, `TorusKnotGeometry`, `LatheGeometry`, `TubeGeometry` | `geometry.sphere`, `cylinder`, `cone`, `capsule`, `plane`, `circle`, `ring`, `torus`, `torusKnot`, `lathe`, `tube` | Same parameters. `lathe` takes `[x, y]` pairs or `{ x, y }` objects; `tube` takes a curve. |
| `TetrahedronGeometry`, `OctahedronGeometry`, `IcosahedronGeometry`, `DodecahedronGeometry`, `PolyhedronGeometry` | `geometry.tetrahedron(radius, detail)`, `octahedron`, `icosahedron`, `dodecahedron`, `polyhedron(vertices, indices, radius, detail)` | Faceted at detail 0, smooth above, as three.js. |
| `new CatmullRomCurve3(points, closed, curveType, tension)` | `geometry.catmullRomCurve(points, closed, curveType, tension)` | Centripetal by default, as three.js. Also `quadraticBezierCurve`, `cubicBezierCurve`; any `{ getPoint(t) }` is a curve. |
| `ExtrudeGeometry`, `ShapeGeometry`, `Shape` | not built | |
| `new BufferGeometry()` + `setAttribute('position', …)`, `setIndex` | `buildMesh({ name, positions, normals, uvs, indices })` | Plain arrays in, a `MeshDesc` out ([geometry guide](geometry-in-code.md)). A primitive spreads into it: `buildMesh({ name: 'crate', ...geometry.box(1, 1, 1) })`. |
| `geometry.computeVertexNormals()` | leave `normals` out | Smooth, area-weighted. |
| `color` attribute + `vertexColors: true` | `colors` in `buildMesh`, or a model part's `color` | Vertex colours always multiply the material's base colour. |
| `flatShading: true` (material) | `model.build(name, { flat: true })`, or `flat: true` on a part | A property of the geometry here: each triangle gets its face normal. |
| `geometry.translate`, `rotateX`, `scale` | a model part's `position`, `rotation`, `scale` | |
| `BufferGeometryUtils.mergeGeometries` | `createModel()` … `.build(name)` | |

### Objects, groups and transforms

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `new Mesh(geometry, material)` + `scene.add(mesh)` | the mesh in `content.meshes`, its material index in `content.materials`, then a static `{ mesh, position, rotation, scale }` in `content.statics`, or `scene.spawn(mesh)` | A spawned mesh may be given by name: `scene.spawn('crate')`. |
| `new Mesh(geometry, [m0, m1, …])` (groups) | `model.add(geometry, { material: [m0, m1, …] })` | The triangles of group k take `material[k]`, one submesh per material. |
| `new Group()`, `group.add(mesh)` with `mesh.position`, `rotation`, `scale` | `const m = createModel(); m.add(geometry.box(…), { position, rotation, scale, material, color })`, `m.group({ position, rotation, scale })` for a nested group, then `m.build(name)` | Baked into one mesh: normals through the inverse transpose, mirrored parts kept counter-clockwise ([models](geometry-in-code.md#models-of-parts)). A model can be added to another, several times. |
| `mesh.position.set(x, y, z)` | `scene.setPosition(h, x, y, z)` | Dynamic instances. |
| `mesh.rotation.set(x, y, z)` | `quat.fromEuler(q, x, y, z)` (`zorzajs/core`), then `scene.setTransform(h, px, py, pz, q[0], q[1], q[2], q[3], s)` | Same Euler convention and orders (`'XYZ'` by default). A model part takes `rotation: [x, y, z]` or `[x, y, z, 'YXZ']` directly. |
| `mesh.quaternion` | the rotation of `setTransform` | `[x, y, z, w]`. |
| `mesh.scale.set(s, s, s)` | the last argument of `setTransform` | |
| `mesh.scale.set(sx, sy, sz)` | `scene.setScale(h, sx, sy, sz)` with the mesh listed in `SceneOptions.stretch`; a static's `scale: [sx, sy, sz]`; a model part's `scale` | Negative factors mirror ([per-axis scale](scenes-and-instances.md#per-axis-scale-and-mirrors)). |
| `mesh.visible = false` | `scene.setVisible(h, false)` | |
| `scene.remove(mesh)` | `scene.despawn(h)` | The handle is dead at once. |
| `parent.add(child)` at run time | `scene.attach(child, parent, { offset })` | Child follows parent, or a joint of a skinned parent. |
| `mesh.castShadow = false` | `castShadows: false` on the spawn or the static | `receiveShadow` is always on. |
| `material.color` per object | `scene.setTint(h, r, g, b, a)`, `SpawnOptions.tint` | Linear, multiplies the base colour. |

### Instancing

There is no instanced mesh class: placing one mesh many times instances it.

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `new InstancedMesh(geometry, material, count)` for things that never move | `count` statics of the same mesh | A mesh placed once is merged; placed several times, drawn instanced. |
| `InstancedMesh` for things that move | `count` × `scene.spawn(mesh)` | Each instance is a handle. |
| `setMatrixAt(i, matrix)` | `scene.setTransform(handles[i], px, py, pz, qx, qy, qz, qw, s)` | Or write `scene.transforms` (8 floats per slot: `px, py, pz, scale, qx, qy, qz, qw` at `scene.slotOf(h) * 8`) and call `scene.markMoved(firstSlot, count)`: the `instanceMatrix.needsUpdate` of Zorza. |
| `setColorAt(i, color)` | `scene.setTint(handles[i], r, g, b, a)` | |
| `instancedMesh.count = n` | `scene.despawn` or `scene.setVisible` | |

### Materials and textures

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `new MeshStandardMaterial({ color, roughness, metalness, emissive })` | a `MaterialDesc`: `baseColorFactor`, `roughnessFactor`, `metallicFactor`, `emissiveFactor` | `name`, the four factors, `normalScale`, `occlusionStrength`, `alphaMode`, `alphaCutoff` and `doubleSided` are required; textures and the rest are optional ([fields](materials-and-textures.md#material-fields)). |
| `map`, `normalMap`, `roughnessMap` + `metalnessMap` + `aoMap`, `emissiveMap` | `baseColorTexture`, `normalTexture`, `ormTexture` (R occlusion, G roughness, B metallic), `emissiveTexture` | Indices into `content.textures`. |
| `MeshBasicMaterial` | `unlit: true` | |
| `MeshLambertMaterial`, `MeshPhongMaterial` | a `MaterialDesc` with a high `roughnessFactor` | One physically based model. |
| `MeshPhysicalMaterial` | `specular` (`KHR_materials_specular`) | Transmission and clearcoat are not built; refractive glass is planned. |
| `ShaderMaterial`, node materials | planned (custom shaders, ARCHITECTURE §20) | |
| `transparent: true, opacity: a` | `alphaMode: 'blend'`, `baseColorFactor[3] = a` | |
| `alphaTest: t` | `alphaMode: 'mask'`, `alphaCutoff: t` | |
| `blending: AdditiveBlending` | `alphaMode: 'additive'` | ([additive](materials-and-textures.md#additive)) |
| `side: DoubleSide` | `doubleSided: true` | |
| `new TextureLoader().load(url)` | `{ name, usage: 'baseColor', colorSpace: 'srgb', bytes, mime: 'image/png' }` in `content.textures`, the bytes fetched by you | Or ship it in a pack. |
| `new CanvasTexture(canvas)` drawn once | `image: await createImageBitmap(canvas, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })` in a `TextureDesc` | |
| `canvasTexture.needsUpdate = true` every frame | not built | Textures are fixed once the scene is built. For labels over objects, use anchors (below). |
| `texture.repeat`, `texture.offset` | `MaterialDesc.uvScaleOffset: [repeat.x, repeat.y, offset.x, 1 − repeat.y − offset.y]` | v runs the other way (difference 5), hence the last term; with repeating textures and a whole `repeat.y` it is `−offset.y`. Per instance: `scene.setUvTransform(h, …)`; sprite sheets: `spriteCell`. |
| `texture.wrapS = ClampToEdgeWrapping`, `magFilter = NearestFilter` | `wrap: 'clamp'`, `sampler: { magFilter: 'nearest' }` | |

### Lights and atmosphere

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `new DirectionalLight(color, intensity)` | `{ kind: 'directional', direction, color, intensity, … }` in `content.lights` | `direction` is the way the light travels. |
| `new PointLight(color, intensity, distance)` | `{ kind: 'point', position, color, intensity, range, layer: 0 }` | `range` is required. |
| `new SpotLight(…, angle, penumbra)` | `{ kind: 'spot', …, outerAngle, innerAngle }` | Half-angles in radians. |
| `light.castShadow = true`, `light.shadow.mapSize` | `castShadows: true`, `shadow: { resolution }` | ([lights and shadows](lights-and-shadows.md)) |
| `light.position.set` at run time | `scene.setLightPosition(i, x, y, z)`, `setLightDirection`, `setLight(i, desc)` | |
| `AmbientLight` | `scene.envIntensity` | The built-in environment lighting; a flat ambient term does not exist. |
| `HemisphereLight` | planned | |
| `new FogExp2(color, density)` | `SceneOptions.fog: { color, density }`, then `scene.fog.density` | The same formula. The colour is linear; for a colour given as three.js's `WebGLRenderer` shows it, see [fog](fog.md#fog-and-tone-mapping). |
| `new Fog(color, near, far)` | not built | Exponential squared fog only. |

### Loading, animation, input, audio and the rest

| three.js | Zorza.js | Notes |
| --- | --- | --- |
| `GLTFLoader` | `node tools/pack.ts model.glb --out level.bin`, then `fetchPackStream(url)`, `pack.content()`, `placeModel(content, name, position)` | Packs are prepared ahead of time ([assets and packs](assets-and-packs.md)). |
| `AnimationMixer`, `AnimationClip` | `zorzajs/anim`: `createAnimWorld`, `createClip`, `compileGraph` | ([animation](animation.md)) |
| `Raycaster` | `zorzajs/input`: `createPickList` and the ray helpers; `zorzajs/physics`: `world.rayCast` | ([input](input.md#picking)) |
| `AudioListener`, `PositionalAudio` | `zorzajs/audio`: `createAudio`, spatial voices | ([audio](audio.md)) |
| `CSS2DRenderer`, labels | anchors: `scene.addInstanceAnchor(h, x, y, z)`, `createAnchorElements`, `applyAnchorElements` | ([anchors](scenes-and-instances.md#anchors-for-html-interfaces)) |
| `Vector3`, `Quaternion`, `Matrix4`, `Color` | `zorzajs/core`: `vec3`, `quat`, `mat4`, `color` | Functions that write into an `out` argument, so nothing allocates per frame. |
| `Sprite`, `Points` | planned (particles, ARCHITECTURE §18) | |
| `Line`, `LineSegments` | not built | |
| `TextGeometry`, engine-drawn text | planned (§16) | HTML over anchors meanwhile. |

## A model, side by side

A three.js group of meshes:

```ts
// three.js
const cart = new THREE.Group();
const body = new THREE.Mesh(new THREE.BoxGeometry(2, 0.5, 1), [wood, wood, paint, paint, wood, wood]);
body.position.y = 0.6;
cart.add(body);
for (const [x, z] of [[-0.7, 0.55], [0.7, 0.55], [-0.7, -0.55], [0.7, -0.55]]) {
  const wheel = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.1, 16), metal);
  wheel.position.set(x, 0.3, z);
  wheel.rotation.x = Math.PI / 2;
  cart.add(wheel);
}
scene.add(cart);
cart.position.set(4, 0, -2);
```

The same in Zorza, `wood`, `paint` and `metal` being indices into `content.materials`:

```ts
import { createModel, geometry, type MeshDesc, type StaticInstanceDesc } from 'zorzajs';

declare const wood: number, paint: number, metal: number;
const meshes: MeshDesc[] = [], statics: StaticInstanceDesc[] = [];   // for createScene's content

const cart = createModel();
cart.add(geometry.box(2, 0.5, 1), { position: [0, 0.6, 0], material: [wood, wood, paint, paint, wood, wood] });
for (const [x, z] of [[-0.7, 0.55], [0.7, 0.55], [-0.7, -0.55], [0.7, -0.55]]) {
  cart.add(geometry.cylinder(0.3, 0.3, 0.1, 16), { position: [x, 0.3, z], rotation: [Math.PI / 2, 0, 0], material: metal });
}
meshes.push(cart.build('cart'));                   // one mesh, one draw call per material
statics.push({ mesh: meshes.length - 1, position: [4, 0, -2], rotation: [0, 0, 0, 1], scale: 1 });
```

To move the cart every frame, spawn it instead of placing it (`scene.spawn('cart')`) and call `scene.setTransform` in the update. To spin its wheels, build the wheel as a mesh of its own, spawn four and `scene.attach` each to the cart with its offset.

## Rotations

three.js's `Euler` is `[x, y, z]` with an order, `'XYZ'` by default: the matrix is Rx · Ry · Rz. `quat.fromEuler(out, x, y, z, order?)` from `zorzajs/core` gives the same quaternion as three.js's `Quaternion.setFromEuler`, for all six orders:

```ts
import { quat } from 'zorzajs/core';
import type { Scene } from 'zorzajs';

declare const scene: Scene;
declare const h: number;

const q = quat.create();                                   // once, at load
function update(yaw: number): void {
  quat.fromEuler(q, 0, yaw, 0);                             // mesh.rotation.set(0, yaw, 0)
  scene.setTransform(h, 0, 0, 0, q[0], q[1], q[2], q[3], 1);
}
```

## Colours

| three.js | Zorza.js |
| --- | --- |
| `new Color(0xff8800)` (sRGB hex, made linear by three.js's colour management) | `color.fromHex(new Float32Array(3), 0xff8800)` (`zorzajs/core`), or `color: 0xff8800` on a model part |
| `new Color(r, g, b)` with linear components | `[r, g, b]` as it is |
| `color.convertSRGBToLinear()` | `color.srgbToLinear(c)` per component |
