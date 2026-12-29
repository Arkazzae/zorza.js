# API digest

Frequently used calls and their defaults. For parameter tables and the full module list, see the [API reference](api-reference.md). The [runtime export index](runtime-exports.md) lists the values available from each package entry.

All symbols import from `zorzajs` unless a subpath (`zorzajs/core`, `zorzajs/physics`, etc.) is noted.

[Common signatures](#common-signatures) · [Working with 0.9.0](#working-with-090) · [Working with 0.8.2](#working-with-082) · [Working with 0.8.1](#working-with-081) · [Working with 0.8.0](#working-with-080) · [Migrating from 0.7.2](../guides/migrating-to-0.8.0.md) · [Working with 0.7.1](#working-with-071)

## Working with 0.9.0

Each entry loads only in a page that imports it. For what a 0.8.2 project must change, see [Migrating to 0.9.0](../guides/migrating-to-0.9.0.md).

| Task | Entry point and contract |
| --- | --- |
| [Leave out what walls hide](api/occlusion.md) | WebGPU. While loading, `await createOcclusionCulling(scene)` from `zorzajs/occlusion`. Compare `engine.stats.gpuMsMean` with and without it. |
| [Light each room by its own probes](api/probe-boxes.md) | `irradianceGrid: probeBoxes({ maxBoxes, maxProbes })` from `zorzajs/probe-boxes`. Turned boxes arrive, move and leave through `scene.updateIrradianceGrid`. |
| [Let each room reflect itself](api/reflection-probes.md) | `await createReflectionProbes(scene, { max })` from `zorzajs/reflection-probes`, then `probes.add({ position, size, fade, environment })`. |
| [Hand shadows to the lamps that matter](api/shadow-slots.md#letting-the-director-choose) | `createShadowDirector(scene, { candidates })` from `zorzajs/shadow-slots`, then `director.update(camera, dt)` each frame. |
| [Mark what lies in a box](api/decals.md) | `await createDecals(scene, { materials })` from `zorzajs/decals`, then `decals.add({ material, position, normal, size })`. |
| [Draw water over a bed](api/water.md) | **Experimental.** `await createWaters(scene, [{ bounds, ... }])` from `zorzajs/water` returns `{ list, remove }`. The bed and banks are your opaque geometry. Write a water's fields at any time. |
| [Draw below the canvas size](api/upscale.md) | WebGPU, with `msaa: 1` on the engine. `await createUpscaler(scene)` from `zorzajs/upscale`, then lower `engine.post.renderScale`. |
| [Run screen passes in order](api/shaders-and-hooks.md#screen-pass-lists) | Give the scene option `screen` a list. `scene.screen.pass(name)` has the live `params` and `enabled` of a pass. |
| [Take ready screen passes](api/screen-effects.md) | `antialias()`, `motionBlur()` and, on WebGPU, `ambientOcclusion()` and `screenReflections()` from `zorzajs/screen-effects` return passes for that list. |
| [Draw hands and a weapon](api/first-person.md) | **Experimental.** `await createFirstPersonLayer(scene, { visibility, fovY })` from `zorzajs/first-person`. Instances with that `visibility` are in the layer. |
| [Cut a view at a plane](api/camera-and-views.md#clip-a-view-at-a-plane) | Set `clip: [nx, ny, nz, d]` on the `CameraView` of a mirror. The view draws what has `n·p + d > 0`, and its camera stands on the other side. |
| [Make mist or flame by a function](api/volume-hooks.md) | **Experimental.** `volumeHook({ name, wgsl })` from `zorzajs/volume-hooks`. Put `hook.volume(box)` into the scene option `volumes`. |
| [Soften a blended surface where it meets a wall](api/shaders-and-hooks.md#the-scene-behind-a-blended-surface) | Call `sceneDepthAt` in the surface hook of a blended material. A frame that draws one splits its main pass, and such statics draw one by one. |
| [Give one value to every hook of a scene](api/shaders-and-hooks.md#values-every-hook-shares) | Declare it in `HookDesc.shared`, read `s.globals.name`, and write it with `setHookShared`. |
| [Give one texture to every hook of a scene](api/shaders-and-hooks.md#textures-every-hook-shares) | Name it in `SceneOptions.hookShared.textures`. Each material whose hook declares the name takes it, an edit's too. |
| [Run a compute pass](api/compute.md) | WebGPU. `await createCompute(scene, { buffers, passes })` from `zorzajs/compute`. |
| [Meter exposure, draw a film curve](api/tone.md) | `await createExposureMeter(scene, options)` and `await createFilmCurve(scene, { wgsl })` from `zorzajs/tone`. |
| [Load packs while the game draws](api/pack-reader.md#fetchpackurl-options-from-zorzajsfetch-pack) | **Experimental.** `await fetchPack(url)` from `zorzajs/fetch-pack` downloads and inflates in a worker. |
| [Find a route](api/navigation.md) | **Experimental.** `new RouteFinder(createNavMesh(data)).find(start, goal)` from `zorzajs/navigation`. `RouteFollower` walks a character along it. |
| [Save a scene and open it](api/snapshot.md) | `snapshotToJson(saveScene(scene))` and `await restoreScene(engine, text, { resolve })` from `zorzajs/snapshot`. An editable scene is refused. |
| [Copy a group](api/prefabs.md) | `createPrefab(node)` from `zorzajs/prefabs`, then `prefab.spawn({ position })`. The scene needs `groups: true`. |
| [Select and move objects](api/editing.md) | `selectRect`, `createGizmo` and `await createOutline(scene)` from `zorzajs/editing`. The gizmo needs a scene with `lines: true`. |
| [Read pixels back](api/readback.md) | `createReadback(engine, scene)` from `zorzajs/readback`. `await readback.read({ rect })` settles after the next frame of the scene. |
| [Play a video on a surface](api/video.md) | `createVideoTexture(engine, scene, index, video)` from `zorzajs/video`, with the index of a colour texture of the content. |
| [See where a frame goes](api/devtools.md) | Before `engine.start`, `attach(engine, trace)` with `trace = createTrace()` from `zorzajs/devtools`. Then `await openOverlay(trace)`. |

## Working with 0.8.2

| Task | Entry point and contract |
| --- | --- |
| [Start a 2D app](api/2d.md#first-scene-and-camera) | `await createApp2D(canvas)` from `zorzajs/2d` prepares an engine, scene and camera. Call `await app.start(update)` to draw. |
| [Start a 3D app](api/engine.md#start-a-3d-app) | `await createApp3D(canvas, { objects })` exposes one instance per object name in `app.objects`. |
| [Read a glTF scene](api/pack-reader.md#authored-scenes) | Pack with `authored: true`, then use `authoredCameras` and `addAuthoredModel` to restore the initial view and visibility. |
| [Resolve external glTF files](../guides/json-gltf.md) | `await glbFromGltf(json, { resolve })` from `zorzajs/pack` builds GLB bytes using the resolver you supply. |

## Working with 0.8.1

| Task | Entry point and contract |
| --- | --- |
| [Draw on demand](api/engine.md#viewport-and-on-demand-rendering) | Call `createRenderLoop(engine, scene, camera)` from `zorzajs` or `zorzajs/2d`. Use `loop.invalidate()` to request a frame. |
| [Fit a 2D camera](api/2d.md#camera) | `fitCameraOnResize(engine, camera, bounds)` from `zorzajs/2d` fits now and on resize. Call the returned function to stop. |
| [Filter a 2D layer](api/2d.md#cached-panels-masks-and-filters) | On a transparent engine, call `await filterGroup(engine, layer, filters)` from `zorzajs/2d` before the first `layer.update()`. |

## Working with 0.8.0

| Task | Entry point and contract |
| --- | --- |
| [Load a .glb from an address](api/packer.md#loadglb) | **Experimental.** `await loadGlb(url, { worker?, pack?, signal? })` from `zorzajs/pack` returns `{ name, pack, warnings, events }`. It packs on a worker it starts and terminates itself; a page that refuses the worker packs on its own thread with one warning. Read the meshes with `await model.pack.content()`. |
| [Pack GLB files in the page](api/packer.md) | **Experimental.** `buildPack(inputs, options?)` from `zorzajs/pack` returns `{ bytes, toc, stats, warnings }` synchronously. Open `bytes` with `openPack`. An input it cannot pack throws `GlbError`, which extends `PackError`. Without `options.codecs` it uses its own inflate and deflate. |
| [Drive fog and clouds from time](api/volumes-and-atmosphere.md#shared-atmosphere) | **Experimental.** `createAtmosphere(options)` returns `volume` and `lights` for the scene. Call `update(seconds, scene)` before each frame. `budget: true` bounds the work per update; `fieldTime` and `pendingCells` report the published field and the one in progress. |
| [Update GI as meshes move](api/gi.md#spatial-updates) | `createDynamicDiffuseGi(options)` from `zorzajs/gi`. Its `update(maxProbes)` returns `rangeCount` spans in `starts` and `counts`; upload each with `scene.updateIrradianceGrid`, passing `offsets` as well. Both producers take `sky` and `bounces` (0–8) and have `setSky` and `setMeshEmission`. |
| [Resolve a view on its own](api/camera-and-views.md#camera-views-and-portals) | Set `temporalScale` on a `CameraView`: 1 for its own TAA, 0.5–1 on a texture view to upscale. `list.temporal(i)` returns history age, jitter and raster size, or `null`. Check `engine.caps.taa` first. |
| [Subdivide for the camera](api/content-and-geometry.md#camera-adaptive-subdivision) | Pass `projection` to `tessellate`, or create `createTessellationController(mesh, options)` once and call `await controller.update(projection)` outside rendering. `controller.current` is the last prepared resource. |
| [Read depth in a screen hook](api/shaders-and-hooks.md#depth-in-a-screen-hook) | Set `depth: true` on the `ScreenHookDesc` for `sceneDepthAt`, `sceneWorldAt` and `sceneProject`. The hook then runs before the temporal resolve, depth of field and bloom, and cannot declare `fn display`. |
| [See full error messages](../start/installing.md#error-messages) | The `development` export condition loads the development copy, whose errors carry their full text. The Vite dev server sets it; for Node use `node --conditions=development`. |

## Working with 0.7.1

| Task | Entry point and contract |
| --- | --- |
| [Refine a static mesh](api/content-and-geometry.md#tessellation-and-height-displacement) | Call `tessellate(input, options)` from `zorzajs/geometry` before `buildMesh` or `buildMeshes`. Use `region` and `maxEdgeLength` to limit subdivision. The optional height map affects the entire mesh. |
| [Adjust material UVs](api/shaders-and-hooks.md#portable-shader-hooks) | **Experimental.** Set `surfaceFrame: true` on a hook to get the active view and tangent frame. Define `adjustUv` to move shared PBR samples together. |
| [Limit work in flight](api/engine.md#gpu-completion-and-pacing) | **Experimental.** In your own loop, call `await engine.prepareFrameQueue?.()` once. When `queue.trySubmit` returns `null`, the draw did not run. |
| [Pick a sprite](api/2d.md#picking-and-pointer-events) | Use `sprite.on('click', fn)`. For direct world queries, pass `picking: true` to `createScene` and call `scene.pick(x, y)` after `scene.ready`. |
| [Draw a label](api/2d.md#text) | Use `text: true` on the engine, then `const font = engine.createFont({ family })` and `const label = scene.addText({ font })`. Write `label.text` or call `label.setNumber(score)`. |
| [Draw a changing grid](api/2d.md#data-textures-and-colour-maps) | Use `createEngine2D` from `zorzajs/2d`. Declare `colorMaps` on the scene. For a single texture use `writeTextureRegion`. For a tiled world use `createChunkedSurface`, `markDirty` and `flush`. |
| [Draw overlays and light](api/2d.md#shapes-blend-modes-and-emission) | Declare `bloom`, `spriteHooks` and `renderTargets` on the 2D engine as needed. Declare `blendModes`, `emission` and `shapes` (from `createShapes`) on each scene that uses them. Await `scene.ready` before drawing or capturing. |
| [Render offscreen](api/2d.md#render-targets-and-capture) | `createRenderTarget` returns a texture. Pass it to `render` as the destination and sample it in a later pass. Use `resizeRenderTarget` to replace its storage and `capture` to read pixels. |
| [Frame the world](api/camera-and-views.md#camera) | `frameBounds` uses output pixels for the 3D view and padding. In 2D, `fitCamera` and `zoomCameraAt` take CSS pixels. `clampCamera` confines the 2D view to a world rectangle. |
| [Follow a world point](../guides/attachments-and-anchors.md#2d-world-anchors) | Import `createLabels2D` from `zorzajs/2d`. Call `createLabels2D(scene).add(element, { position: [x, y] })` or pass `{ follow: sprite }`. |
| [Advance a simulation](api/modules.md#fixed-rate-stepping) | `Stepper` from `zorzajs/core` takes `rate` in Hz and `maxSteps` per call. Pass seconds to `advance`. Read `fraction` for interpolation. |
| [Diffuse GI](api/gi.md#overlapping-regions) | Supply a single `irradianceGrid` or a set of up to four grids. Check `scene.irradianceGridCaps?.supported` before updates. Eligible lit hooks opt in with `receiveIrradianceGrid: true`. |
| [Volumetric media](api/volumes-and-atmosphere.md#volumetric-media) | **Experimental.** Declare `volumes` when creating a scene. With `localLights: true`, set `localLightSteps` to 1–64 for a custom sample count. Update density with `scene.volumes[i].write(bytes, region?)`. |

## Common signatures

```ts
// Conventions: meters, seconds, radians; right-handed (+Y up, -Z forward); CCW front faces;
// quaternions [x, y, z, w]; linear RGB(A) floats (sRGB hex -> color.fromHex); top-left UV origin;
// reverse-Z infinite far plane. Load-time calls allocate; per-frame calls allocate nothing.

// Engine & loop
checkSupport(opts?: { powerPreference? }): Promise<{ supported, status, message }>;  isWebGPUAvailable(): Promise<boolean>
createEngine(canvas, { backend?: 'webgpu' | 'webgl2' | 'auto', tier?: 'low' | 'medium' | 'high' | 'ultra', fixedDt?, timestamps?, transparent?, onError?, gpu? }): Promise<Engine>
Engine.createScene(content: SceneInput, options?: SceneOptions): Promise<ModelScene<K>>  // K = keys of content.models
Engine.createEnvironment(source: EnvironmentSource, options?: { size?, rotation?, maxRadiance? }): Promise<Environment>;  defaultEnvironment;  parseRgbe(buf)
Engine.createCamera({ position?, target?, projection? = 'perspective' | 'orthographic', fovY?, height? = 10, near?, far? = 1000 });  Engine.createCamera(fovY = 50° rad, near = 0.05): Camera;  lookAt(cam, ex, ey, ez, tx, ty, tz);  updateCamera(cam, aspect)
Engine.start(scene, cam, update?: (dt, time) => void, after?: () => void);  frame(scene, cam, nowMs, update?);  stop()
Engine.caps.viewTargetMaxSize  // 3D view target side limit in pixels, 0 when unsupported
Engine.prepareViews(scene, views: CameraView[]): Promise<ViewList>   // CameraView { camera, destination? = CANVAS, rect?, mask?, temporalScale?: 1 | 0.5–1 (texture views) }
ViewList.framesSince(i);  temporal(i) -> { historyFrames, jitterX, jitterY, renderWidth, renderHeight } | null;  gpu(i) -> { view, sampleFrame, spanMs, beginNs, endNs, samples, dropped, expired } | null;  record(i) -> { raster, output, viewProj, previous…, jitter, colorValid, visibilityValid, reason };  cut(i);  release()
Engine.frameViews(scene, list, nowMs, update?)  // one update per list
Engine.cut()  // restart single-camera TAA after a shot change
Engine.resize(cssW, cssH, dpr);  setColorLut(lut | null);  destroy();  stats;  knobs;  caps;  clock;  post
Engine.post: { toneMapper: 'neutral' | 'aces' | 'agx' | 'none', bloom, bloomRadius, lutStrength, vignette, grain, grainSeed,
  dither, autoExposure, exposureCompensation, autoExposureMin, autoExposureMax, adaptBrighter, adaptDarker,
  depthOfField, focusDistance, aperture, maxBlur, dynamicResolution, targetGpuMs, renderScale, sharpen, taa = false, taaBlend = 0.1, directOutput = false }
createOrbit(camera, canvas | null, { yaw? = 0.6, pitch? = 0.35, distance? = 6, target?, keyTarget? = canvas, ...Orbit fields }) -> Orbit
Orbit: { yaw, pitch, distance, target, limits, damping, inertia, enable*, *Speed, zoomToCursor, update(dt) -> moving, focus([x, y, z], { distance?, time? }), stop(), remove() }
createFollowCamera({ anchor? = [0, 1, 0], offset? = [0, 2, 6], turnWithTarget? = false, turnTime? = 0.25, recoverTime? = 0.35, margin? = 0.2 })
updateFollowCamera(f, cam, pose /* x y z qx qy qz qw */, dt, obstruction? /* (arm: Float64Array) => void, lowers arm[6] */);  resetFollowCamera(f)
createBodyBindings(capacity = 64): { bind(instance, body), unbind(instance), bodyOf(instance), sync(scene, world, interpolate = true), count, clear() }
createSimulationUpdate({ scene, world, input?, bindings?, interpolate? = true, update?, afterStep?, follow?: { rig, camera, target, obstruction? } }): (dt, time) => void
  // input.beginFrame → update → world.step → bindings.sync → afterStep → updateFollowCamera
nodeWorldPose(scene, object, animInstance, joint, out, offset = 0) -> boolean   // selected model node: px py pz s qx qy qz qw; false for a removed object

// Scene content & options
SceneContent { meshes: MeshDesc[]; textures?: TextureDesc[]; materials?: MaterialDesc[]; statics?: StaticInstanceDesc[]; lights?: LightDesc[] }
SceneInput extends NamedContent with optional meshes, models?: Record<string, LoadedModel> and statics that can also take { model }
  // meshes, materials and lights accept lists or records keyed by name
loadModel(url, { name?, init? }?) -> Promise<LoadedModel>   // experimental
ModelScene.add(model: K, options?) -> ModelInstance   // clips, playing, play(name, options?), stop(options?), joint(name), setGraph(desc), params, trigger(name)
SceneOptions { dynamicCapacity? = 1024, maxInstances?, jointCapacity? = 1024, maxLights?, mergeStatics? = true, chunkSize? = 16,
  keepMergedSources? = false, cutoff?: { size?: { hideBelow, showAbove }, distance?: { hideBeyond, showWithin }, fade? = false }, lightCulling?: 'auto' | 'flat' | 'clustered', fog?: { space?: 'hdr' | 'srgb', color?, density? }, ambient?: AmbientDesc,
  environment?: Environment, stretch?: boolean | 'static', particles?: ParticleKinds, lines? = false, hooks?: HookDesc[], shaders?: ShaderDesc[] }
StaticInstanceDesc { mesh; position?; rotation?; scale?: s | [sx, sy, sz]; materials?; tint?; lightMask?; castShadows?; morphWeights? }
MaterialDesc { name?; color?: '#rrggbb' | [r, g, b]; alpha? = 1; emissive?: '#rrggbb' | [r, g, b]; roughness?; metallic?;
  normalScale?; occlusionStrength?; alphaMode?: 'opaque' | 'mask' | 'blend' | 'additive'; alphaCutoff?; doubleSided?;
  unlit?; fog?; specular?: MaterialSpecular; ior?; glass?: MaterialGlass; colorTexture?; normalTexture?; ormTexture?; emissiveTexture?;
  wrap?: 'repeat' | 'clamp'; sampler?: MaterialSampler; uvScaleOffset?: [su, sv, ou, ov]; normalUv?; ormUv?; emissiveUv?; animatedUv?; colorUv? }
TextureDesc { name?; usage: 'color' | 'normal' | 'orm' | 'emissive' | 'specular' | 'transmission' | 'thickness'; colorSpace?: 'srgb' | 'linear'; mipmaps? = true }
  & ({ image: TextureImage } | { bytes: Uint8Array; mime: string } | { compressed: CompressedLevels { format: 'bc7-rgba-unorm-srgb' | 'bc7-rgba-unorm' | 'bc5-rg-unorm' | `astc-${WxH}-unorm[-srgb]` | 'etc2-rgb8unorm[-srgb]' | 'etc2-rgba8unorm[-srgb]' | 'eac-rg11unorm'; width; height; levels: Uint8Array[] } })
normalMapFromHeight(height, { strength, wrap?: 'repeat' | 'clamp', channel?: 'r'|'g'|'b'|'a', invertY? }): TexturePixels
LightDesc { name?; visible? = true; color?; intensity?; layer?; channels?; castShadows?; shadow? } & (
  { kind: 'directional'; direction } | { kind: 'point'; position; range } |
  { kind: 'spot'; position; range; direction; innerAngle; outerAngle }
)

// Scene instances, lights, particles, attachments & labels
Scene.add(mesh: string | number, { position?, rotation?: [x, y, z, order?] | quaternion?, scale?: n | [x, y, z], parent?, onParentRemoved? = 'remove', tint?: '#rgb' | '#rrggbb' | [r, g, b, a?],
  visible? = true, material?, materials?, castShadows? = true, visibility? = 1, lightMask?, user?, params?, morphWeights?, jointOffset? }?): Instance
Instance: position, rotation (+ order, set(x, y, z, order?)), quaternion, scale (= n | [x, y, z]), worldPosition (read), parent (= other | joint | null), tint (= '#rrggbb' | [r, g, b, a?]), visible, material,
  setMaterial(m, submesh), uvScale, uvOffset, user, params.name, setMorphWeights(w, off?), slot, alive, remove(), on(type, fn), off(type, fn)   // vectors: x, y, z, set(); events need MeshDesc.pick
  // on: 'pointerdown' | 'pointerup' | 'pointermove' | 'pointerover' | 'pointerout' | 'click' -> { type, object, point, normal, distance, x, y, button }
addMany(scene, mesh, count): Many { transforms (8 f32 each), changed(first? = 0, count?), count, capacity, alive, remove() }
MeshDesc.pick? = false (Scene.pick and on());  MeshDesc.stretch? = false (scale per axis, mirrors)
Instance.follow(body | null, { interpolate? = true, offset? = [0, 0, 0] }?)
Scene.destroy(); fields, fieldStride, fieldOffset(name), markFields(first, count)
Scene.transforms (8 f32/slot: px, py, pz, s, qx, qy, qz, qw) + markMoved(first, count);  stretch (4 f32/slot) + markStretched + writeScale
spriteCell(out, cols, rows, frame)
scene.materials[material].setTextureTransform(slot, ou, ov, rotation, su, sv)  // slot in MaterialDesc.animatedUv; createMaterialTracks / sampleMaterialTracks
bindProperties(world, instance, model, { materials, materialMap, authored, placement, cameras }) // factor, light, camera and visibility tracks
const players = createAnimPlayers(); players.add(await loadAnimModel(pack, name, key, []), null) // player.play(clip); players.update(dt)
Scene.allocateJoints(n);  freeJoints(first, n);  joints;  markJoints(first, n)
Scene.addLight(desc) -> Light;  scene.lights.sun.direction.set(x, y, z);  scene.setLayerIntensity(layer, v);  scene.lightCulling
Light: name, kind, color, intensity, visible, set(fields), alive, remove();  point/spot: position, range;  directional/spot: direction;  spot: innerAngle, outerAngle
Scene.clearColor (Float64Array 3);  exposure;  envIntensity;  fog: { color, density } | null;  particles: Particles | null
Scene.ambient: { sky = [1, 1, 1], ground = [1, 1, 1], intensity = 0, direction = [0, 1, 0] }   // Ambient, initialized from SceneOptions.ambient
Scene.addEmitter(name, { position?, rotation?, quaternion?, parent?, rate? }?) -> Emitter
Emitter: position, rotation, quaternion, parent, rate, alive, burst(count), remove({ now? }?)
Scene.particles: kinds, emitters, time, timeScale
Scene.pick(ray, hit = createMeshHit()) -> boolean;  pickBytes   // MeshDesc.pick: true, hit: object | staticIndex, mesh, submesh, triangle, t, point, normal, uv
Scene.createLines(LinesDesc { kind: 'points' | 'segments' | 'strip'; positions; indices?; first?; count?; colors?; color? = [1, 1, 1, 1]; size? = 1 px; round? = true; joins? = true },
  { world?, label?, fog? = true, pickable? = false }) -> LineSet { handle, desc, world, version, pointCount, segmentCount, visible, update(desc), setWorld(m), alive, remove() }   // SceneOptions.lines
Scene.pickLines(camera, viewport { x, y, width, height }, cx, cy, hit = createPrimitiveHit(), slop? = 0 px) -> boolean   // pickable sets; output px; hit: handle, kind 'point' | 'segment', ordinal, point, depth, distance
HookDesc { name; wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut' and/or 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn'; maxDisplacement (vertex); castShadows? = false; params?: { [name]: 'f32' | 'vec2f' | 'vec3f' | 'vec4f' } (≤ 12 floats); attributes?: { [mesh attribute]: 'f32' | … | 'vec4f' } (≤ 4); instance?: { [field]: … } (a prefix of SceneOptions.instanceFields); textures?: string[] (≤ 8; MaterialDesc.hookTextures) }   // MaterialDesc.hook, hookParams; both backends
ShaderDesc { name; wgsl: 'fn vertex(v: MaterialVertexIn) -> MaterialVertexOut' and 'fn fragment(f: MaterialFragmentIn) -> vec4f' (and 'fn coverage(f: MaterialFragmentIn) -> f32' when masked); maxDisplacement; compat: 'omit' | hook name; blend? = 'opaque' | 'mask' | 'premultiplied'; cull? = 'back' | 'none'; castShadows? = false; fog? = true; varyings?: { [name]: 'f32' | … | 'vec4f' } (≤ 8); params?; textures? }   // MaterialDesc.shader, hookParams, hookTextures; WebGL 2 draws compat (a hook, or nothing for 'omit')
scene.materials[material].params[name] = value   // a hook parameter of everything drawn with the material
ScreenHookDesc { name; wgsl: 'fn distort(c: ScreenHookIn) -> vec2f', 'fn grade(c, hdr) -> vec3f' and/or 'fn display(c, color) -> vec3f'; depth? = false; params? (≤ 16 floats) }   // SceneOptions.screen, screenParams; scene.screen!.params[name] = value
  // depth: true adds sceneDepthAt(uv), sceneWorldAt(uv, depth), sceneProject(world); runs before TAA, DoF and bloom; no display
createWaters(scene, [{ bounds | outline: [x, z, …], height? = 0, waves? = 0.035, reach? = 24, foam? = 0.12, refraction? = 0.65, reflectance? = 0.0204,
  absorption?, sky? = null, scatter?, depth?, visibility?, rings?, mirror?: { texture, camera } }]): Promise<{ list: Water[], remove() }>   // experimental, zorzajs/water; water.ripple(x, z, strength? = 1)
createAtmosphere({ position, halfSize, size, medium, cloudBase, cloudTop, sun, fog? = 0, coverage? = 0, growth? = 0, wind? = [0, 0], acceleration? = [0, 0],
  fronts? (≤ 2), detailSize?, flash?, localLightSteps?, budget?: cells | true (12,288) }): Atmosphere   // experimental; SceneOptions.volumes: [volume]
Atmosphere: volume, lights, update(seconds, scene?, volumeIndex = 0, flashIndex = 1) -> bytes, fieldTime, pendingCells, coverageAt(x, z), densityAt(x, y, z), transmittance(from, to, steps = 64)
createLabels(scene, { container? }) -> Labels { add(element, { follow?: Instance, position? = [0, 0, 0] | offset? = [0, 0, 0], anchor? = [0.5, 0.5], enabled? = true }) -> Label, container, count, remove() }
Label { element, position { x, y, z, set }, follow, visible, x, y (CSS px), enabled, removed, remove() }   // moved after each rendered frame; written past 0.1 px
sceneColorForDisplay(out, srgb, toneMapper?, exposure?);  generateLut / neutralLut / neutralStrip / lutFromStrip / lutFromImage

// Geometry in code (zorzajs: geometry.* namespace; zorzajs/geometry: bare names; Three.js r187 params, v flipped)
geometry.box(w=1, h=1, d=1, ws=1, hs=1, ds=1);  sphere(r=1, ws=32, hs=16, ...);  cylinder(rt=1, rb=1, h=1, rs=32, hs=1, open=false, ...)
geometry.cone(r=1, h=1, rs=32, hs=1, open=false, ...);  capsule(r=1, h=1, cap=4, rs=8, hs=1);  plane(w=1, h=1, ws=1, hs=1)
geometry.circle(r=1, seg=32, ...);  ring(ir=0.5, or=1, ts=32, ps=1, ...);  torus(r=1, tube=0.4, rs=12, ts=48, ...);  torusKnot(r=1, tube=0.4, ...)
geometry.lathe(pts, seg=12, ...);  tube(curve, ts=64, r=1, rs=8, closed=false);  tetrahedron|octahedron|icosahedron|dodecahedron(r=1, detail=0)
geometry.polyhedron(verts, idx, r=1, detail=0);  catmullRomCurve(pts, closed?, type?, tension?);  quadraticBezierCurve;  cubicBezierCurve
geometry.tessellate(input: MeshInput, { levels=1, maxEdgeLength?, region?, maxTriangles=1048576, displacement?, projection?: { clipFromLocal, width, height, maxEdgePixels } }?): MeshInput
geometry.createTessellationController(input, { ...tessellate options without projection, prepare(mesh, signal), release?(resource), hysteresis? = 0.1 })
  -> { current, triangles, update(projection): Promise<boolean>, destroy() }   // validates on creation; call update outside rendering
geometry.outline(outer, { holes? });  extrude(outer, { holes?, depth=1 })  // [x, y] rings, either winding; extrude groups: 0 caps, 1 walls
createModel(): Model  // .add(geom|model, { position?, rotation?, quaternion?, scale?, material?, color?, flat? }), .group(xform), .build(name, opts?), .toMeshInput(name, opts?)
buildMesh({ name, positions, indices, normals?, uvs?, colors?, tangents?, lightmapUvs?, material?|submeshes?, joints?, weights?, wideIndices? }): MeshDesc
buildMeshes(input): MeshDesc[]  // splits > 65,535 vertices into uint16 chunks

// Packs (zorzajs or zorzajs/asset)
fetchPackStream(url, opts?) | openPack(buf, opts?) | openPackStream(stream, opts?) -> Promise<Pack>
Pack: content(models?, { compression?: engine.caps, editable?: [texture] }), mesh(ref), skeleton(i), clip(i), reducedClip(i), section(i), release(idx?), done, toc;  placeModel(content, name, pos, rot?, scale?)
packLevel(pack, [{ model, position, rotation?, scale? }], contentOptions?): Promise<{ textures, materials, meshes, statics, textureKeys, textureBytes }>;  PackContent.textureSources: TOC texture per texture
// zorzajs/marching-cubes (experimental)
createFieldChunk({ at: [i, j, k], cells: 1…256, step: 2^n, value: (x, y, z) => number, name? }) -> FieldChunk   // above 0 is inside
editFieldChunks(chunks, { min, max }, (x, y, z, old) => number) -> FieldChunk[]   // the chunks to mesh again, neighbours included
chunkMeshInput(chunk, { maxTriangles, iso?, material?, wideIndices? }) -> MeshInput   // buildMesh, then addMeshes or replaceMesh (merge: false)
chunkRanges(at, cells, step) -> MeshRanges; marchingCubes(field, { maxTriangles, maxVertices?, iso?, name? }) -> Geometry; sampleField(value, cells, spacing)

// zorzajs/pack (experimental): buildPack([{ file, bytes, nodes?, attributes?, impostor?, textureVariants?, volumes? }],
//   { order? = 'priority' | 'input', smallImageBytes? = 262144, nodeAnimation? = true, compress?: ['bc'], imageFallback? = true, codecs? }?) -> { bytes, toc, stats, warnings }
//   PackCodecs { deflateRaw?, inflate?, zstdDecompress? };  GlbError extends PackError

// Diffuse GI (zorzajs/gi)
createDiffuseGi({ bounds: { min, max }, size, maxRayDistance, meshes, lights, raysPerProbe? = 64, sky? = [0, 0, 0], bounces? = 0 (≤ 8) }): DiffuseGi
DiffuseGi: grid { irradiance, visibility, offsets, includesSky? }, bake(), update(maxProbes = 8, out?), setMeshTransform(i, position, rotation?), setLight(i, light), setSky(rgb), setMeshEmission(i, rgb), pendingProbes
createDynamicDiffuseGi({ ...createDiffuseGi options, stale? = 'keep' | 'dark' }): update(maxProbes = 8) -> { count, rays, complete, changed, rangeCount, starts, counts };  isProbeValid(i)
Scene.updateIrradianceGrid({ gridId?, firstProbe? = 0, probeCount?, irradiance, visibility?, offsets?, bounds? } | { gridId, weight });  irradianceGridCaps   // SceneOptions.irradianceGrid
probeBoxes({ maxBoxes, maxProbes, cellSize? = 4, includesSky?, addToLightmaps?, boxes? });  box { position, rotation?, size, probes, fade, weight?, irradiance?, visibility?, maxRayDistance?, offsets? }
  // changes: { boxId, box | null } | { boxId, weight } | { boxId, position?, rotation? } | { boxId, irradiance, firstProbe?, probeCount? }

// 2D
// zorzajs/2d:        createEngine2D(canvas, { backend?: 'auto'|'webgpu'|'webgl2' }); engine.backend, skippedBackends; checkBackendSupport()
//                   engine.createScene(), createTexture(options), await engine.loadTexture(url, options?), createCamera(), render(scene, camera)
//                   await scene.ready; engine.start(scene, camera, (dt, time) => {}); engine.stop()
//                   scene.addGroup(), scene.addLine(options), addMany2D(scene, texture, count, options?)
//                   scene.addSprite({ texture, x?, y?, width?, height?, rotation?, anchor?, tint?, alpha?, ... }) -> Sprite2D
//                   sprite.x, y, rotation, scale, flipX, flipY, tint, alpha, layer, visible (fields; placed at the next render); sprite.remove()
//                   y-up poses: sprite.x = ox + x * k; sprite.y = oy - y * k; sprite.rotation = -angle
// zorzajs/physics2d: new World2D(opts?); world.createBody({ x?, y?, shape?, ... }) -> Body2D (x, y, rotation, velocity, on(name, fn), remove()), step(dt), stepFixed(), writePose(id, out), writePoses(ids, out, count?), debugDraw2D(world, out)

// Standalone modules
// zorzajs/core:    vec2, vec3, vec4, quat (fromEuler, toEuler(out, q, order)), mat4, mat34, aabb, ray, color (fromHex, rgbaFromHex), scalar, EngineError
// zorzajs/physics: new World(opts?), world.createBody(def) -> Body (position, velocity, quaternion, applyImpulse, on(name, fn), remove()), createJoint(world, def) -> Joint,
//                  createWaterVolume(world, def) -> WaterVolume, step, fixedStep, writeTransforms, writeMatrices,
//                  rayCast, shapeCast, overlapShape, overlapAabb, closestPoint, CharacterController, sphereShape/boxShape(w,h,d)/capsuleShape/cylinderShape/convexHull/compound/halfSpace/triangleMesh/heightfield,
//                  stack, pyramid, chain, ragdoll, axisAngle, debugDraw, hash, snapshot, restore, cameraObstruction(world, { radius?, filter? })
// zorzajs/anim:    loadModelAnimations(pack, modelName) -> { skeleton, clips, nodes }; modelNodes(pack, model);  nodeJoint(nodes, name | id) -> joint;  createSkeleton, createClip, clipMask, createMask, compileGraph, createAnimWorld (add, update, bindMorph, addTwoBoneIK, addLookAt, addSpringChain, setInterval), createAnimThrottle() -> { add, remove, update(views), reset }
// zorzajs/input:   createInput (beginFrame(nowMs?), beginTick, claim('keyboard'), record, replay, keyboard.held('KeyW')), createActionMap (action(name, { bindings?, kind?, context? }) -> Action: pressed, released, held, value, x, y), createLook, createTouchControls, createGestures, createPickList
// zorzajs/input/raw: Key, EV_*, P_*, pushInputEvent, PICK_SHAPE_* (integer ids and the event queue)
// zorzajs/audio:   createAudio (define, defineSprite, defineLibrary, load, play -> Sound { volume, pan, pitch, position, playing, time, stop({ fade }), fade }, update, setListenerFromView, createBus, addDucking, defineSnapshot, setReverb),
//                  createMusic(audio), createDialogue(audio);  zorzajs/audio/raw: AudioEvents, EV_*
```
