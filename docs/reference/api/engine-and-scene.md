# Engine, Scene, Camera, Post, and Anchors API

Exported from `zorzajs` (`src/index.ts` / `src/engine.ts`).

## Engine and support checks

```ts
createEngine(canvas: HTMLCanvasElement | OffscreenCanvas, options?: EngineOptions): Promise<Engine>
checkBackendSupport(options?: { powerPreference?: GPUPowerPreference }): Promise<BackendSupport>
checkSupport(options?: { powerPreference?: GPUPowerPreference }): Promise<WebGPUSupport>
isWebGPUAvailable(): Promise<boolean>
```

`checkBackendSupport()` reports both backends and the choice that `backend: 'auto'` would make. Import it and the
`Backend`, `BackendPreference` and `BackendSupport` types from `zorzajs` or `zorzajs/2d`.

`checkSupport()` tests adapter availability without throwing and returns `{ supported, status, message }` (`status` is `'ok' | 'fallback-adapter' | 'insecure-context' | 'no-webgpu' | 'no-adapter'`). `isWebGPUAvailable()` returns `(await checkSupport()).supported`.

### `EngineOptions`

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `backend` | `'webgpu' \| 'webgl2' \| 'auto'` | `'auto'` | The renderer to start. See [Backends](#backends) |
| `tier` | `'low' \| 'medium' \| 'high' \| 'ultra'` | `'high'` | Selects [quality knobs](../../guides/post-processing-and-quality.md#quality-tiers) |
| `fixedDt` | `number` | `0` | Finite and nonnegative. Positive values advance the clock by exactly that many seconds per frame |
| `timestamps` | `boolean` | auto (`caps.timestampQuery`) | Set `false` to disable GPU timestamp queries |
| `transparent` | `boolean` | `false` | Shows the page through the canvas where nothing is drawn. See [Transparent canvas](#transparent-canvas) |
| `onError` | `(message: string) => void` | `console.error` | Uncaptured GPU errors and device loss; bad values found in a live record during a frame (`scene.ambient`), once per bad value, without throwing |
| `gpu` | `{ powerPreference?, disableFeatures? }` | `'high-performance'`, none | Optional device overrides. `disableFeatures` lists WebGPU features, or WebGL 2 extensions on that backend, to treat as absent |

### Transparent canvas

`createEngine(canvas, { transparent: true })` lets the page show through the canvas where nothing is drawn, on both backends. The scene is cleared to alpha 0, so `scene.clearColor` is not used. Opaque surfaces cover the page, blended surfaces cover it by their alpha and antialiased edges by their coverage. The canvas receives premultiplied colour (WebGPU `alphaMode: 'premultiplied'`; a WebGL 2 context with `alpha: true`).

The output pass divides each scene sample by its coverage, applies exposure, tone mapping, the LUT, grain and dither to that colour, and multiplies the result by the coverage again. A covered pixel therefore looks as it does on an opaque engine, except where an effect reads neighbouring pixels across the edge of what was drawn. There it finds nothing instead of `scene.clearColor`: upscaling sharpening and depth of field near the edge, bloom (the uncovered area adds no glow) and rough glass, whose blurred view reaches further. Post effects do not spread coverage: bloom and depth of field stop at the edge of what was drawn. Automatic exposure weights the frame by coverage, so it meters only what was drawn, where an opaque engine also meters its background. Glass shows black where nothing was drawn behind it. Additive surfaces and additive particles cover nothing, and the engine never writes colour above alpha, so they add light only over what was drawn and do not show over the page. On WebGPU a transparent engine keeps the scene in `rgba16float`, even where `rg11b10ufloat` is renderable. An opaque engine keeps its passes and pixels.

### `Engine`

| Member | Type / Signature | Meaning |
| --- | --- | --- |
| `backend`, `skippedBackends` | readonly properties | The backend that started, and each backend `'auto'` skipped with the stage that failed and the reason |
| `stats`, `knobs`, `caps`, `clock`, `post`, `destroyed` | readonly properties | Preallocated [stats](../stats.md), tier knobs, adapter caps, frame clock, mutable `PostSettings`, teardown state |
| `setColorLut(lut)` | `(lut: ColorLut \| null) => void` | Upload 3D color LUT (`null` = neutral); load-time call |
| `cut()` | `void` | A camera cut: the next frame's temporal antialiasing (`post.taa`) starts its history afresh. Camera views cut one view with `ViewList.cut` |
| `createEnvironment(source, options?)` | `Promise<Environment>` | Bake diffuse irradiance and specular reflections from [HDR or sRGB pixels](../../guides/lights-and-shadows.md#reflection-environments) |
| `defaultEnvironment` | `Environment` | The engine-owned studio shared by scenes that use the default |
| `createScene(content, options?)` | `Promise<Scene>` | Uploads scene resources and compiles all needed pipelines |
| `createCamera({ position?, target?, projection?, fovY?, height?, near?, far? })`, `createCamera(fovY?, near?)` | `Camera` | Default `projection` = `'perspective'`, `fovY` = `50°` in radians, `near` = `0.05` m; orthographic `height` = `10` m, `far` = `1000` m. See [Orthographic projection](#orthographic-projection) |
| `resize(cssW, cssH, dpr)` | `void` | Updates canvas backing store (capped by `knobs.maxDpr`) and anchor CSS viewport |
| `frame(scene, camera, nowMs, update?)` | `void` | Advances the clock and renders one frame. A stale or invalid timestamp contributes zero wall-clock time and preserves the last valid timestamp |
| `caps.viewTargetMaxSize` | `number` | Maximum width or height of a camera view target in pixels. Zero means the device cannot render one. The field is optional in the shared `Caps` type and present on both 3D backends. |
| `caps.bc`, `caps.astc`, `caps.etc2` | `boolean` | The block-compressed texture families the device samples: BC7 and BC5 (WebGPU's `texture-compression-bc`; WebGL 2's `EXT_texture_compression_bptc` and `EXT_texture_compression_rgtc`), ASTC (`texture-compression-astc`; `WEBGL_compressed_texture_astc`), ETC2 and EAC (`texture-compression-etc2`; `WEBGL_compressed_texture_etc`). WebGPU guarantees `bc`, or both `astc` and `etc2`; WebGL 2 promises none. Pass `engine.caps` as a pack's `compression` to load its [variants](../pack-format.md#texture-variants), and choose [one pack per family](../pack-format.md#one-family-per-pack) by them. On WebGL 2 an extension is enabled when a texture needs it |
| `prepareViews(scene, views)` | `Promise<ViewList>` | Check the ordered camera views and allocate their targets and passes. Call during loading. |
| `frameViews(scene, list, nowMs, update?)` | `void` | Advance the clock, run the update and publish scene edits once, then draw each camera from that snapshot. |
| `start(scene, camera, update?, after?)` | `void` | Runs `requestAnimationFrame` loop; stops if scene is destroyed |
| `stop()`, `destroy()` | `void` | Stops loop; `destroy()` frees all live scenes, engine resources, and `GPUDevice` (idempotent) |

### Camera views and portals

Check the target size before creating the scene. WebGL 2 needs `EXT_color_buffer_float` for these textures. Canvas views still work when the limit is zero. Use a single-camera shot or a material without the target in that case.

```ts
const limit = engine.caps.viewTargetMaxSize ?? 0;
const width = 1280, height = 536;
const portal = width <= limit && height <= limit
  ? { name: 'portal', usage: 'emissive' as const, target: { width, height } }
  : null;
```

A target takes positive integer dimensions and either `baseColor` or `emissive` usage. Check other scene constraints too. For instance, WebGPU rejects these targets with display-space fog. Allocate large targets with the rest of the scene so allocation failures surface before playback.

Number targets from zero in their order among the scene's target textures. Give the first view `destination: 0` and a visibility mask that excludes the screen sampling it. Draw the consuming camera afterwards with the default canvas destination. A view's `rect` uses output pixels from the top left of its destination. Release the list with `list.release()` when finished.

Prepared views have independent `list.framesSince(i)` counters. A resize of that view or `list.cut(i)` restarts its counter. Views draw without jitter by default and preserve single-camera history between calls to `frame`. Set `temporalScale: 1` on an individual camera view to enable its own TAA. On a texture view, values from 0.5 to 1 select a fixed raster scale and reconstruct the full destination rectangle before a later camera samples it. A canvas view keeps the engine's render scale. Check `engine.caps.taa` first. The live `list.temporal(i)` reports history age, jitter and raster dimensions, or returns `null` for an unjittered view. See [temporal rendering and its costs](../../development/temporal-0.7.2.md).

When a list has a temporal view, `prepareViews` makes every opaque material whose base colour is a target sample it without that frame's jitter, so a portal stays as sharp as the view that drew it. Masked, blended, additive, glass and impostor materials, a target in the emissive slot, and meshes with morph targets or a secondary UV set still sample it jittered. `prepareViews` refuses such a material when it also names a `hook`, animates its base colour placement (`animatedUv`) or reads a `secondaryUv` set.

When the shot changes, call `engine.cut()` before resuming `frame`, even when reusing the same camera. See the [portal and split-screen checks](../../../examples/views-check/main.ts).

### Backends

`createEngine(canvas, { backend })` defaults to `'auto'`: it tries WebGPU first, including a software adapter, then falls back to WebGL 2 if WebGPU fails before it takes the canvas. `'webgpu'` and `'webgl2'` force one renderer, and `engine.backend` tells which one started. A forced backend either starts or throws an error that gives the reason. A canvas keeps the first context type it is given, so to retry with a different backend, create a new canvas.

The WebGL 2 renderer is incomplete. It draws metallic-roughness and unlit materials (opaque, alpha-tested, blended and additive, with base colour, normal, ORM and emissive textures and their placements (the base colour's animated by `setTextureTransform` too, and any but the base colour on a secondary UV set), `KHR_materials_specular`, and vertex colours), and glass (`MaterialDesc.glass`, refracting the scene behind it, blurring it by roughness and dispersing it as on WebGPU; without `EXT_color_buffer_float` it draws as WebGPU's fallback does, a blended surface without refraction), on static and skinned meshes, with morph targets, including per-axis and mirrored instance scale, and [points and lines](#points-and-lines). Lit surfaces receive every point, spot and directional light, with layers and channels and their shadow maps (spot, point and cascaded directional, as on WebGPU, from the same atlas layout, with the same filtering and biases; no static cache, so a view is redrawn whole when anything in it changes), baked lightmaps (`SceneContent.lightmaps`), the hemisphere ambient light, and the default studio environment or a custom one (`createEnvironment`, baked into float cube maps, so with `EXT_color_buffer_float` only). It renders at the tier's render scale, `renderScale` or dynamic resolution, which on WebGL 2 follows the frame time, as on WebGPU without timestamp queries. Its post passes read the same post uniform as WebGPU's: depth of field, bloom and auto exposure (with `EXT_color_buffer_float`; depth of field on the tiers that allow it), then the upscaling with sharpening, exposure, tone mapping, the colour LUT (`setColorLut`), vignette, grain, dither and the debug ramp. Without `EXT_color_buffer_float` the scene target is 8-bit, and values above 1 are kept by a reversible range compression; blended and additive surfaces then composite in that compressed range, which shifts a veil's colour slightly, and overlapping bright additive surfaces saturate sooner. Fog (`SceneOptions.fog`) applies to its surfaces and line sets as on WebGPU, in display space (`space: 'srgb'`) only with `EXT_color_buffer_float`. `createScene` rejects content it cannot draw yet and names the material or option and the backend. Particles (`SceneOptions.particles`) draw as on WebGPU, after the blended surfaces, soft ones fading where the tier keeps scene depth. Without `EXT_color_buffer_float`, `createEnvironment` throws and names it. Post settings it does not apply (depth of field, bloom and auto exposure on the 8-bit target) are reported once through `onError`. Its per-scene tables (instances, joints, materials, lights) are textures with rows of 1 024 texels, at most `MAX_TEXTURE_SIZE` rows. The joint table takes 3 texels a joint and doubles its size when it grows. An `allocateJoints` that would take it past that limit throws and names the table, and the scene keeps the joints it had.

### `SceneOptions`

| Field | Default | Meaning |
| --- | --- | --- |
| `dynamicCapacity` | `1024` | Initial dynamic instance capacity (grows on demand) |
| `maxInstances` | `max(65535, dynamicCapacity)` | Max live instances; sets `generationLimit`. On WebGL 2 statics are instances too (each instanced static one, each chunk's merged mesh of a material one): they take slots above this maximum where its handle split has room and count against it otherwise (the default 65 535 has none, so `scene.maxInstances` reports 65 535 less the statics) |
| `jointCapacity` | `1024` | Initial joint matrix capacity |
| `maxLights` | `max(64, content.lights?.length ?? 0)` | Maximum light slots |
| `mergeStatics`, `chunkSize`, `keepMergedSources` | `true`, `16`, `false` | Static chunk merging, chunk edge (m), retain merged meshes for spawning. On WebGL 2 each merged mesh is drawn as one instance, culled by its own bounds; an editable scene does not merge there |
| `lightCulling` | `'auto'` | `'auto'` (clustered ≥ 12 local lights), `'flat'`, or `'clustered'` |
| `fog` | none | `{ space?, color?, density? }` enables fog variants and live `scene.fog` |
| `ambient` | off | `{ sky?, ground?, intensity?, direction? }` (`AmbientDesc`): first values of `scene.ambient` (defaults `[1, 1, 1]`, `[1, 1, 1]`, `0`, `[0, 1, 0]`); a negative or non-finite value or a zero direction fails naming the field |
| `environment` | `engine.defaultEnvironment` | A live `Environment` from this engine. `scene.envIntensity` scales diffuse and specular light from it |
| `particles` | none | `readonly ParticleKindDesc[]` enables `scene.particles` |
| `stretch` | none | `true` or mesh names/indices enable per-axis scale and mirrors on dynamic instances. Use `'static'` for per-axis placement at load time with uniform-scale spawns. This lets fixed scenes skip unused variants on both backends. Editable scenes retain the full variant set. |
| `pick` | none | `{ meshes: (string \| number)[] }` (`PickOptions`): meshes `scene.pick` can hit. See [Mesh picking](#mesh-picking) |
| `lines` | `false` | `true` makes what points and lines draw with (WebGPU pipelines, WebGL 2 programs) while the scene loads and enables `scene.createLines`. See [Points and lines](#points-and-lines) |
| `hooks` | none | `HookDesc[]`: portable shader hooks the scene's materials may name (`MaterialDesc.hook`). See [Portable shader hooks](#portable-shader-hooks) |
| `shaders` | none | `ShaderDesc[]`: custom material definitions the scene's materials may name (`MaterialDesc.shader`). See [Custom material definitions](#custom-material-definitions). WebGL 2 draws each with its `compat` stand-in |
| `screen` | none | One [screen hook](#screen-hooks) (`ScreenHookDesc`) for the scene's canvas output on WebGPU and WebGL 2 |
| `screenParams` | none | Values of the screen hook's parameters by name: a number for an `f32`, 2–4 numbers for a vector; 0 where unset. Change them with `setScreenParam` |
| `editable` | `false` | `true` keeps what scene edits need and enables `scene.edit()`. See [Scene edits](#scene-edits). A scene that is never edited draws as it would without the option |
| `instanceFields` | none | Named floats every instance carries beyond `user`, in order: `{ name: 'f32' \| 'vec2f' \| 'vec3f' \| 'vec4f' \| { type, default? } }`, 16 floats at most, each field inside one `vec4f`. Spawns, statics and `setField` set them, and [hooks](#portable-shader-hooks) read them, on both backends. Not yet with `stretch` |

Capacity options accept whole numbers. `maxInstances` must be positive, and the initial capacities may be zero. Unknown quality tiers and light-culling modes throw an `EngineError`.

### Fog

`FogDesc.space` selects when the scene mixes exponential-squared fog. The default `'hdr'` uses scene-linear RGB and mixes before exposure and tone mapping. Use `'srgb'` to match the fog order of Three.js WebGL. Supply the displayed RGB components in `[0, 1]`.

```ts
const scene = await engine.createScene(content, {
  fog: { space: 'srgb', color: [0.8, 0.9, 0.96], density: 0.02 },
});
```

In `'srgb'`, the renderer applies manual exposure, tone mapping and sRGB conversion to each fragment, then mixes the fog and blends transparent layers. `MaterialDesc.fog: false` exempts a material from fog. Bloom and automatic exposure operate on HDR scenes. Use `scene.clearColor` in scene-linear RGB in either mode.

The scene's fog space is set at creation. Write `scene.fog.color` and `scene.fog.density` to update the next frame. Density is per meter along the camera's view axis, measured from the camera position under either projection, and defaults to zero. The default HDR fog color is the default clear color. The default sRGB fog color uses that clear color with Neutral tone mapping and exposure 1.

## Scene

| Member | Signature / Type | Meaning |
| --- | --- | --- |
| `spawn` | `(mesh: number \| string, options?: SpawnOptions) => number` | Spawns dynamic instance, returns handle |
| `despawn`, `isAlive`, `slotOf` | `(h) => boolean \| number` | Kill handle (flushed end of update); liveness check; transform slot (`-1` if dead) |
| `handleEpoch`, `isAliveSince` | `(h) => number`, `(h, epoch) => boolean` | Wrap-safe handle liveness check |
| `instancesAlive`, `maxInstances`, `generationLimit` | `number` | Live count, handle split cap, reuses before wrap |
| `setTransform` | `(h, { position?, euler?, quaternion?, scale? }) => void` | Updates the supplied fields. Supply Euler angles in radians (optional fourth element for order, default XYZ) or a unit quaternion in xyzw order. A scalar scale preserves axis ratios and follows the rules of the overload below. A three-component scale follows `setScale` rules. A refused scale leaves the instance as it was. |
| `syncBody` | `(instance, world, body, interpolate = true) => boolean` | Copies a 3D physics body's origin and orientation and preserves mesh scale. Returns false if either handle is dead. Pass false for the current fixed-step pose. |
| `setTransform` | `(h, px, py, pz, qx, qy, qz, qw, scale) => void` | Pose + uniform scale (preserves proportions on stretched meshes). A negative scale mirrors an instance of a mesh `stretch` lists. For any other mesh it throws an `EngineError` naming the mesh, as `setScale` does, and nothing is written |
| `setRotation` | `(h, axis, radians) => void` | Sets absolute orientation around the given axis (`'x'`, `'y'`, or `'z'`), preserving position and scale |
| `setPosition`, `setScale`, `setTransformAxes` | `(h, ...)` | Position only; per-axis/mirror scale (requires `stretch`); full pose + per-axis scale |
| `transforms`, `markMoved` | `Float32Array`, `(first, count) => void` | Bulk 8-float slots (`px, py, pz, s, qx, qy, qz, qw`); re-read after spawns |
| `stretch`, `markStretched` | `Float32Array`, `(first, count) => void` | Bulk 4-float ratio slots (`rx, ry, rz, 0`); pair with `writeScale()` |
| `setTint`, `setVisible` | `(h, r, g, b, a)`, `(h, visible)` | Linear RGBA tint; visibility toggle |
| `setUser` | `(h, a, b, c)` | Three values [portable shader hooks](#portable-shader-hooks) read as `user`; the shadows the instance casts follow a change |
| `setField` | `(h, name, x, y?, z?, w?)` | Sets an instance field (`SceneOptions.instanceFields`): `x` for an `f32` up to `x, y, z, w` for a `vec4f`. Uploaded once when a float changed; allocation-free; a stale handle does nothing. `EngineError` on an undeclared name or a missing or non-finite number |
| `fields`, `fieldStride`, `fieldOffset(name)`, `markFields` | `Float32Array`, `number`, `(name) => number`, `(first, count) => void` | Bulk instance fields: `fieldStride` floats per slot, field `name` at `fields[slot * fieldStride + fieldOffset(name)]` (`-1` for an undeclared name). Write, then `markFields`; re-read `fields` after spawns. Empty in a scene without fields |
| `setUvTransform` | `(h, su, sv, ou, ov) => void` | Per-instance UV scale/offset (use with `spriteCell()`); applies after the material's placement, before it on a material whose first textured slot is animated |
| `setHookParam` | `(material, name, x, y?, z?, w?) => void` | Sets a parameter of the material's [hook](#portable-shader-hooks) (`HookDesc.params`) for everything drawn with the material, its shadow included; an unchanged value writes nothing; allocation-free. Throws `EngineError` on an undeclared name or a missing or non-finite number |
| `setScreenParam` | `(name, x, y?, z?, w?) => void` | Sets a parameter of the scene's [screen hook](#screen-hooks) (`ScreenHookDesc.params`) for the next frame; an unchanged value writes nothing; allocation-free. Throws `EngineError` when the scene has no screen hook, on an undeclared name or a missing or non-finite number |
| `setTextureTransform` | `(material, slot, offsetU, offsetV, rotation, scaleU, scaleV) => void` | Moves a material's texture slot (`TextureSlot`: `'baseColor' \| 'normal' \| 'orm' \| 'emissive' \| 'specular' \| 'transmission' \| 'thickness'`) for every instance and static drawn with it: its whole `KHR_texture_transform` from the mesh UVs. The slot must be in `MaterialDesc.animatedUv`, else `EngineError`; one upload of the changed parameter blocks per frame; unchanged values write nothing; allocation-free. [Animating a material](../../guides/materials-and-textures.md#animating-a-material) |
| `setMaterial` | `(h, material, submesh?) => void` | Swap material in place (zero shader compile) |
| `setMorphWeights` | `(h, weights, offset = 0) => void` | Update morph target weights (uploads changed blocks only) |
| `setLight`, `setLightPosition`, `setLightDirection`, `setLayerIntensity` | `(index, ...)` | Runtime light updates (`layer` 0–7) |
| `allocateJoints`, `freeJoints`, `joints`, `markJoints` | joint buffer management | 12 floats (3×4 row-major) per joint |
| `attach`, `detach`, `setAttachmentOffset`, `parentOf` | hierarchy management | `offset` accepts `{ position?, euler?, quaternion?, scale? }` or a packed array. `setAttachmentOffset` replaces the local transform. When `stretch` does not list the child's mesh, offset factors per axis or a negative offset scale throw, as `setScale` does; a dead or unattached child still returns `false`. Max depth `MAX_ATTACH_DEPTH` (`8`) |
| `addAnchor`, `addInstanceAnchor`, `setAnchorPosition`, `removeAnchor`, `anchors` | HTML anchor management | See [Anchors](#anchors) |
| `pick`, `pickBytes` | `(ray, hit: MeshHit) => boolean`, `number` | Nearest triangle of a mesh in `SceneOptions.pick` along a ray; CPU bytes held for it. See [Mesh picking](#mesh-picking) |
| `createLines` | `(desc: LinesDesc, options?: LineSetOptions) => LineSet` | World-space points, segments or a strip drawn at sizes in output pixels (`SceneOptions.lines`). See [Points and lines](#points-and-lines) |
| `pickLines` | `(camera, viewport, cx, cy, hit: PrimitiveHit, slop?) => boolean` | The point or segment of a pickable set under a cursor in output pixels. See [Points and lines](#points-and-lines) |
| `lightCulling`, `exposure`, `envIntensity`, `clearColor`, `fog`, `particles` | scene state | Writable runtime fields (`clearColor` & `fog.color` are `Float64Array(3)`; a [transparent](#transparent-canvas) engine does not use `clearColor`) |
| `ambient` | `Ambient` `{ sky, ground, intensity, direction }` | Hemisphere ambient light (three.js `HemisphereLight`: `intensity × mix(ground, sky, ½(n·direction) + ½)`, diffuse only, added to the environment's diffuse light, not on lightmapped statics). Always present; `sky`, `ground`, `direction` are `Float64Array(3)`. A write applies next frame (one 16² cube remake, `stats.gpuMs.ambient`); the arrays cannot be replaced; a bad value (a negative or non-finite one, a zero direction) never throws in a frame: the scene keeps its last valid ambient light and the problem, naming the field and value, goes once to `EngineOptions.onError` (else the console) until the value is corrected. See [ambient light](../../guides/lights-and-shadows.md#ambient-light-hemisphere) |
| `edit` | `() => SceneEdit` | Opens an edit of an editable scene (`SceneOptions.editable`): stage what to add, replace, write and release, then `commit()`. See [Scene edits](#scene-edits) |
| `meshIndex(name)`, `destroy()`, `destroyed` | utilities | Look up mesh index; release scene scope |

`SpawnOptions` accepts the same pose fields as `setTransform`, with its scale rules: a refused scale spawns nothing. For example, `scene.spawn('crate', { position: [0, 2, 0], euler: [0, 1, 0] })` creates an oriented crate two units above the origin. Appearance and rendering options are `{ materials?, tint?, user?, fields?, lightMask?, jointOffset?, visible?, castShadows?, morphWeights? }`, where `user` gives the three values hooks read (default 0, 0, 0) and `fields` the instance fields by name (the others take their defaults; a reused slot starts from them too). `AttachOptions` accepts `{ offset?, keepWorld?, joint?: { source, index }, onParentRemoved?: 'remove' | 'detach' }`. Two bulk helpers ship alongside `Scene`: `writeScale(transforms, stretch, slot, sx, sy, sz)` returns the mirror parity (`0 | 1`), and `spriteCell(out, cols, rows, frame)` writes UV scale/offset for a sprite sheet frame and returns `out`.

Instance setters reject components that cannot be stored as finite float32 values. Writes through the bulk arrays are unchecked.

### Mesh picking

`SceneOptions.pick` opts meshes into triangle picking. `scene.pick(ray, hit)` then finds the nearest triangle along a ray among the static placements and the live, visible dynamic instances of those meshes.

```ts
import { createMeshHit } from 'zorzajs';
import { rayFromCss } from 'zorzajs/input';

const scene = await engine.createScene(content, { pick: { meshes: ['tile', 'piece'] } });
const ray = new Float32Array(6), hit = createMeshHit();

canvas.addEventListener('pointerdown', (e) => {
  rayFromCss(ray, e.offsetX, e.offsetY, canvas.clientWidth, canvas.clientHeight, camera.invViewProj);
  if (scene.pick(ray, hit)) select(hit.handle, hit.uv[0], hit.uv[1]);
});
```

- The scene copies only the listed meshes, while it loads: positions (12 B per vertex), uv0 (4 B per vertex), indices (2 B each, 4 B above 65,536 vertices), a bounding volume hierarchy over the triangles (about 12 B per triangle) and 40 B per static placement that uses them. `scene.pickBytes` reports the total. A scene without the option holds nothing, and its `pick` throws `EngineError`.
- A listed mesh must use the static vertex layout and have no morph targets: the copy would hold only the bind pose of a skinned or morphed mesh. Others fail `createScene` with `EngineError`, as does an unknown name.
- `MeshHit` (`createMeshHit()`) holds `handle` (the dynamic instance, or `0`), `staticIndex` (its index in `SceneContent.statics`, or `-1`), `mesh`, `submesh`, `triangle` (its indices start at `firstIndex + 3 × triangle` of the submesh), `t` (distance along the ray), `point`, `normal` (unit, the front side of the triangle in the world, mirrors included) and `uv` (uv0 at the hit, before the instance's UV transform). A miss resets it to `t = Infinity` and `mesh = -1`.
- Instances are placed as they are drawn, with per-axis scale and mirrors (`SceneOptions.stretch`). A pick reads the transforms as they are now, so it sees `setTransform`, `setVisible` and `despawn` at once. Attached children are where the last frame put them.
- Both sides of every triangle count, whatever the material culls. Hidden instances and hits behind the ray origin do not.
- The test runs on the CPU, so it gives the same answer on every backend, and allocates nothing. It visits every instance of the listed meshes, and walks each one's hierarchy, nearest boxes first, so it tests only the few triangles near the ray even on a large mesh.

### GPU completion and pacing

`await engine.prepareFrameQueue?.()` loads an experimental two-slot queue once. Use it with an application-owned loop. `Engine.start` keeps its normal animation-frame scheduling. `queue.trySubmit(() => engine.frame(scene, camera, now), signal)` draws synchronously when a slot is free. A null result means the draw did not run. Wait for one of the outstanding promises before trying again. A completion measures GPU work submitted so far. Display refresh and presentation latency are separate.

A promise resolves to `complete`, `cancelled`, `destroyed`, `lost` or `unavailable`. Aborting a wait still leaves submitted work in the queue until its fence passes. Stop submitting in hidden tabs and on pause. Resume on the next visible animation frame. A missing fence disables the queue and ordinary animation frames remain available. On device loss recreate the engine. Destruction closes all outstanding waits.

### Portable shader hooks

A hook is WGSL that changes how a material's meshes are drawn, while they keep the engine's lighting, shadows, instancing and batching (RFC 20, rung 1). A scene registers hooks in `SceneOptions.hooks`, and a material names one in `MaterialDesc.hook`:

```ts
const sway = {
  name: 'sway',
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
    let bend = sin(v.time * 2.0 + v.position.x) * 0.05 * v.uv.y;
    return VertexHookOut(v.position + vec3f(bend, 0.0, 0.0), v.normal, v.tangent);
  }`,
  maxDisplacement: 0.05,
  castShadows: true,
};
const scene = await engine.createScene({ ...content, materials: [{ name: 'leaf', hook: 'sway' }] }, { hooks: [sway] });
```

| `HookDesc` field | Meaning |
| --- | --- |
| `name` | Unique in the engine for its life: a later scene may register it again only with the same description |
| `receiveIrradianceGrid` | Experimental. Use the [stock diffuse receiver](gi.md#rendering-the-grid) on a lit opaque or masked hook. Defaults to false. |
| `surfaceFrame` | Experimental. Set to `true` for the active view and the optional `fn adjustUv(u: UvHookIn) -> vec2f` stage described below. Defaults to false. |
| `wgsl` | Any combination of `fn vertex(v: VertexHookIn) -> VertexHookOut`, `fn surface(s: SurfaceHookIn) -> SurfaceHookIn` and `fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f`, with helpers, structs and constants |
| `maxDisplacement` | Required for a vertex hook. Give the maximum distance a vertex can move in mesh units at scale 1, across every input and time. A bound that is too small can hide visible geometry or its shadow. |
| `castShadows` | Default `false`. `true` makes hooked meshes cast shadows that follow the deformation |
| `params` | Default none. Parameters each material sets, by name and type (`'f32'`, `'vec2f'`, `'vec3f'` or `'vec4f'`), at most 12 floats with each parameter inside one `vec4f`. The hook reads them as `v.params.<name>` and `s.params.<name>` |
| `attributes` | Default none. Mesh vertex attributes the hook reads (`MeshDesc.attributes`, from `buildMesh` or a pack), by name and type: `'f32'` for an attribute of size 1 up to `'vec4f'` for size 4, at most 4. The hook reads them as `v.attributes.<name>` and, interpolated across the triangle, `s.attributes.<name>` |
| `textures` | Default none. Names of up to 8 textures the hook samples, each a `texture_2d<f32>` of that name, with `hookSampler`, the material's sampler: `textureSampleLevel` in a vertex hook, `textureSample` in a surface hook. Each material that names the hook gives them (`MaterialDesc.hookTextures`), white where it gives none. They share the fragment stage's sampled textures with the engine's, 16 on most devices: the engine's shaders take 9 (11 with `KHR_materials_specular`), so a hook's material takes 7 (or 5); `createScene` refuses a material past that, naming it |
| `instance` | Default none. The instance fields the hook reads (`SceneOptions.instanceFields`), by name and type: the first fields of the scene's layout, in its order. The hook reads them as `v.instance.<name>` and `s.instance.<name>` |

With `surfaceFrame: true` the fragment inputs also expose world-space `eye`, `view` (towards the active eye, constant camera back axis for orthographic views), `geometricNormal` before the normal map, `tangent`, and `cameraRight` and `cameraUp`, the active camera's unit right and up axes (the first two rows of its view matrix, the same for every fragment of the view). `cameraRight`, `cameraUp` and the camera's back axis make its view frame: `dot(n, s.cameraRight)` and `dot(n, s.cameraUp)` are a world normal's view-space x and y. Reconstruct the bitangent with `cross(s.geometricNormal, s.tangent.xyz) * s.tangent.w`. The handedness accounts for mirrored placement and back faces. Back faces reverse all three frame axes. The frame uses the primary mesh chart. A collapsed tangent projects to zero.

An optional `fn adjustUv(u: UvHookIn) -> vec2f` receives these fields together with `world`, `uv`, `time`, `user` and the declared parameters, attributes and instance data. It runs once per fragment before the stock colour, normal, ORM and emissive samples. They keep the input UV gradients. The surface and light functions still receive the original UV. This prototype requires one common primary placement and rejects alpha masks, independent placements and secondary material UVs. Geometry, shadows and silhouette stay unchanged.

[The portable relief shader](../../../examples/parallax-check/parallax.ts) uses one extra linear height texture and two vec4 parameters. It bounds the ray to twelve steps, refines the crossing, clamps to a padded atlas tile when requested and fades at distance, grazing angles and large footprints. It bypasses missing or 1×1 maps, collapsed charts and zero scale. [The two-camera check](../../../examples/parallax-check/main.ts) uses one material without camera writes.

A material can bend a mesh in `vertex` and use `dpdx`, `dpdy`, `fwidth` or gradient sampling to shade it in `surface`. WebGL 2 includes only the functions each shader stage calls. Common helpers must be legal in each stage that calls them. Derivatives and implicit-LOD sampling (`textureSample`, `textureSampleBias`) reached from `vertex` fail at scene creation with the hook name, line and column. Use `textureSampleLevel` when the vertex stage needs a texture. See the [animated mask and gradients test](../../../examples/hook-render-check/main.ts).

Camera and shadow culling account for the materials actually assigned to the instance, including overrides and subsequent `setMaterial` calls. An instance with multiple submeshes uses the largest of their displacements for its shared culling sphere. Other instances of the same mesh keep their own bounds.

- `VertexHookIn` holds `position`, `normal` and `tangent` in the mesh's own space after skinning, `uv`, the frame's `time` in seconds and the instance's `user` values. `VertexHookOut` returns the position, normal and tangent the mesh draws with, in the forward and shadow passes.
- `user` is three numbers per instance: `scene.setUser(h, a, b, c)`, `SpawnOptions.user` and `StaticInstanceDesc.user` set them (default 0, 0, 0), so instances sharing a mesh, a material and a draw can sway in their own direction or show their own damage. A static with `user` values is drawn instanced, never merged.
- `SurfaceHookIn` holds the surface before lighting: `base`, `alpha`, `normal`, `roughness`, `metallic`, `occlusion`, `emissive`, the world position `world`, `uv`, `time` and `user`. It runs before a mask's alpha test. It does not reach the shadow pass yet, so a masked caster's shadow uses the material's alpha.
- `params` is per material: `MaterialDesc.hookParams` gives the values (`{ wind: [1, 0, 0], strength: 0.3 }`, 0 where unset) and `scene.setHookParam(material, name, x, y?, z?, w?)` changes them for every instance and static drawn with the material, its shadow included. Materials that differ only in their values share pipelines and draws. A hook that declares no parameters has no `params` field.
- `attributes` come from the mesh: every mesh drawn with a material naming the hook must have them with the declared sizes, and `createScene`, `spawn` and `setMaterial` refuse one that does not, naming the attribute. A mesh may have attributes the hook does not read. The engine keeps each such hook's attributes in a vertex stream of their own, for every vertex of the scene's meshes of a layout that has a mesh with them (vertices × 4 bytes × the floats the hook reads), so a stream costs memory in proportion to all the scene's vertices of that layout.
- `instance` fields come from the instance: `SpawnOptions.fields`, `StaticInstanceDesc.fields`, `scene.setField(h, name, …)` and the bulk `scene.fields` view set them, so instances sharing a mesh, a material and a draw can each sway in their own direction, at their own phase and with their own wear. A hook's fields must be the first fields of every scene that registers it, in the same order and types, as its pipelines live for the engine's life: `createScene` refuses a scene whose layout does not start with them, naming the hook. A surface hook's attributes and field `vec4f`s share 6 varyings. A static with `fields` is drawn instanced, never merged.
- The source keeps to a portable subset of WGSL, so the same hook can run on WebGL 2. The subset leaves out `f16`, pointers, atomics, runtime-sized arrays, recursion, `discard`, `textureGather`, comparison and storage textures, 4 × 8 pack functions, `arrayLength`, and workgroup and subgroup operations. `createScene` reports a hook that leaves it, or that WebGPU's compiler refuses, at the hook's own line and column.
- Hooked materials draw with pipelines of their own, compiled while the scene loads. An engine has 341 combinations of hook (or definition) and material features for its life. Statics drawn with a vertex hook are never merged, and a scene with casting vertex hooks redraws its shadow maps every frame.
- On WebGL 2 a hook draws as on WebGPU: its vertex, surface and light functions, parameters, vertex attributes, instance fields, textures, user values and shadows; `createScene` refuses what it does not draw there yet, naming the hook. Portable hooks support per-axis instance scale (`SceneOptions.stretch`) and mirrored winding. The vertex function runs in mesh space before the stretch. Normals use the inverse transpose and the tangent sign includes the mirror parity. Unsupported combinations include hooks on additive or glass materials and meshes with morph targets or a secondary UV set. `createScene` and `spawn` refuse those, naming the material. A mesh's attribute values cannot be edited after the scene is built, and instance fields do not mix with per-axis instance scale (`SceneOptions.stretch`) yet.

### Custom material definitions

A definition is a whole vertex and fragment program (RFC 20, rung 2). It keeps the engine's instancing, batching, draw order, culling, lights, shadows and fog. A scene registers definitions in `SceneOptions.shaders`. A material names one in `MaterialDesc.shader`, with its values in `hookParams` and its textures in `hookTextures`:

```ts
import type { ShaderDesc } from 'zorzajs';

const glow: ShaderDesc = {
  name: 'glow', maxDisplacement: 0, castShadows: true, compat: 'omit',
  params: { tint: 'vec3f' }, varyings: { height: 'f32' },
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
    let world = toWorld(v.position);
    return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal), MaterialVaryings(v.position.y));
  }
  fn fragment(f: MaterialFragmentIn) -> vec4f {
    let lit = shade(f, MaterialSurface(f.params.tint, f.normal, 0.5, 0.0, 1.0, vec3f(0.0)));
    return vec4f(lit * (0.5 + 0.5 * f.varyings.height), 1.0);
  }`,
};
const scene = await engine.createScene({ ...content, materials: [{ name: 'pillar', shader: 'glow', hookParams: { tint: [1, 0.6, 0.2] } }] }, { shaders: [glow] });
```

| `ShaderDesc` field | Meaning |
| --- | --- |
| `name` | Unique in the engine among hooks and definitions for its life. A later scene may register it again only with the same description |
| `wgsl` | `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut` and `fn fragment(f: MaterialFragmentIn) -> vec4f`, with any helper functions, structs and constants. A masked definition also has `fn coverage(f: MaterialFragmentIn) -> f32` |
| `maxDisplacement` | Required: how far the vertex program moves a vertex from where the mesh puts it, in the mesh's units at scale 1 (0 when it does not). Culling bounds grow by it |
| `compat` | Required: `'omit'` or the name of a material hook (`SceneOptions.hooks`) that stands in for the definition where it cannot run, as on WebGL 2. Parameters that both declare must have one type |
| `blend` | Default `'opaque'`. `'mask'` draws where `coverage` is at least the material's `alphaCutoff` and discards the rest, in its shadow too. `'premultiplied'` blends the fragment's `(rgb · a, a)`, and its materials draw with the blended ones |
| `cull` | Default `'back'`. `'none'` draws both faces (`f.front`) |
| `castShadows` | Default `false`. For opaque and masked definitions: the shadow pass runs the vertex program with the light's view, and a masked definition's coverage |
| `fog` | Default `true`: in a scene with fog, the fragment's colour is fogged as the engine's materials' colour is |
| `varyings` | Default none. Values the vertex program hands the fragment program, interpolated, by name and type, 8 at most |
| `params`, `textures` | As `HookDesc.params` (12 floats, `f.params.<name>` and `v.params.<name>`) and `HookDesc.textures` (8, with `hookSampler`) |

- `MaterialVertexIn` holds the vertex's `position`, `normal` and `tangent` in the mesh's space after skinning, its `uv` (with the instance's UV transform applied), the frame's `time`, the instance's `user` values and `params`. `MaterialVertexOut` returns `clip`, the `world` position and `normal` the fragment is lit at, and `varyings`.
- `toWorld(local)`, `toWorldNormal(n)` and `toClip(world)` place a point the way the instance places the mesh. In the shadow pass, `toClip` is the light's.
- `MaterialFragmentIn` holds `world`, `normal` (facing the viewer), `view`, `front`, `time`, `user`, `tint` (the instance's tint, `Scene.setTint`), `params` and `varyings`. `shade(f, s)` lights a `MaterialSurface` (`base`, `normal`, `roughness`, `metallic`, `occlusion`, `emissive`) with the engine's lights, shadows, environment and ambient.
- A masked definition's `coverage` runs before its fragment program, on the same `f`, and the fragment is discarded where the coverage is below the material's `alphaCutoff` (default 0.5). The instance's tint applies only where the definition reads it: to cut and colour as the engine's mask materials do, multiply `f.tint.a` into the coverage and `f.tint.rgb` into the colour. In the shadow pass the coverage sees the light's fragment: `view` is its normal and `shade` returns `s.base`, so coverage that should cut the same holes in the shadow must not depend on either.
- A material that names a definition takes its blend and cull. It takes no engine textures or extensions. Materials of one definition share pipelines and draws. Values differ per material, and `user` values per instance. A masked definition's materials keep their own `alphaCutoff`.
- On WebGL 2 a definition's program does not run: `createScene` checks the definition as WebGPU does, then draws each material naming it with its `compat` stand-in. A material hook draws it with the definition's blend, cull and fog, and with the material's `hookParams` and `hookTextures` that the hook declares. `'omit'` draws nothing there: its fragments are discarded, so it leaves no colour, depth or shadow, though its draws are made, and the engine reports it once through `EngineOptions.onError`.
- Not yet supported: cull `'front'`, procedural geometry, attributes and instance fields, display-space fog, and definitions in scene edits.

A masked definition that dissolves its mesh, and its shadow with it, as a parameter rises:

```ts
const dissolve = {
  name: 'dissolve', blend: 'mask', castShadows: true, maxDisplacement: 0, compat: 'omit',
  params: { cut: 'f32' }, varyings: { uv: 'vec2f' },
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
    let world = toWorld(v.position);
    return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal), MaterialVaryings(v.uv));
  }
  fn fragment(f: MaterialFragmentIn) -> vec4f {
    return vec4f(shade(f, MaterialSurface(vec3f(0.8), f.normal, 0.5, 0.0, 1.0, vec3f(0.0))), 1.0);
  }
  fn coverage(f: MaterialFragmentIn) -> f32 {
    return fract(sin(dot(floor(f.varyings.uv * 32.0), vec2f(12.9898, 78.233))) * 43758.5453) - f.params.cut + 0.5;
  }`,
};
// scene.setHookParam(material, 'cut', t) dissolves it over time.
```

### Screen hooks

A screen hook distorts, grades or recolours the image in the existing output draw. A hook that reads depth runs as a draw of its own earlier in the frame instead (see [Depth in a screen hook](#depth-in-a-screen-hook)). Use the same [portable WGSL subset](#portable-shader-hooks) on WebGPU and WebGL 2. The engine translates it to GLSL ES on WebGL 2. Set `SceneOptions.screen` when creating the scene.

```ts
import type { ScreenHookDesc } from 'zorzajs';

const haze: ScreenHookDesc = {
  name: 'haze',
  params: { strength: 'f32' },
  wgsl: `fn distort(c: ScreenHookIn) -> vec2f {
    let wobble = sin(c.uv.y * 40.0 + c.time * 3.0) * c.params.strength;
    return c.uv + vec2f(wobble / c.size.x, 0.0);
  }`,
};
const scene = await engine.createScene(content, { screen: haze, screenParams: { strength: 2 } });
scene.setScreenParam('strength', 4);
```

| `ScreenHookDesc` field | Meaning |
| --- | --- |
| `name` | Unique among screen hooks in the engine for its life: a later scene may give it again only with the same source and parameters, and shares its pipeline |
| `wgsl` | Any of `fn distort(c: ScreenHookIn) -> vec2f`, `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f` and `fn display(c: ScreenHookIn, color: vec3f) -> vec3f`, with any helper functions, structs and constants |
| `depth` | Optional boolean, defaults to false. Enables [view depth and projection](#depth-in-a-screen-hook) and moves the hook before the temporal resolve, depth of field and bloom. A hook with depth cannot declare `display`. |
| `params` | Default none. Parameters the scene sets, by name and type (`'f32'`, `'vec2f'`, `'vec3f'` or `'vec4f'`), at most 16 floats with each parameter inside one `vec4f`. The hook reads them as `c.params.<name>` |

The output pass runs the declared functions of a hook without depth in this order.

1. `distort` returns the UV for the scene sample, its sharpening neighbourhood, depth of field and bloom. Vignette, grain and dither stay in place. Later hook functions still receive the original `c.uv`.
2. `grade` receives HDR colour after the bloom mix and returns it before vignette, exposure and tone mapping. With display-space fog (`fog.space: 'srgb'`), the forward pass already writes display colour, so `createScene` rejects a hook that declares `grade`.
3. `display` receives sRGB colour after tone mapping and the colour LUT. Grain and dither follow it.

`engine.frame` applies the hook to the whole canvas. With `engine.frameViews`, each canvas view runs it in its own output rectangle, sharing the scene's parameter values. A texture view copies scene-linear colour into the target after any requested temporal resolve. It skips lens effects, tone mapping and the screen hook.

`ScreenHookIn.uv` spans the current view from the top left. `size` is the view's output size in pixels. `pixel` is the pixel centre measured from the top left of the **canvas**, including any view offset. The hook also receives `time` in seconds and `params` when declared.

`sceneColorAt(uv)` samples the current view's scene colour with bilinear filtering, before the output pass mixes in depth of field and bloom. It returns straight colour on a transparent canvas.

The engine compiles the hook's output pipeline or program while the scene loads. Names used by the output shader are reserved. On WebGPU, `createScene` reports shader compilation errors relative to the hook source.

#### Depth in a screen hook

Set `screen.depth` to `true` for these three functions. A hook's depth flag, parameters and source form one pipeline identity. Canvas views read their own rectangle. Texture views skip this hook.

A hook with depth does not run in the output pass. It runs in a draw of its own at render size, after the forward pass and before the temporal resolve, depth of field and bloom. The draw writes the scene colour that those stages and the output pass then read. The hook's functions therefore mean something different from the order above.

- `grade` receives the scene radiance at render size, before the temporal resolve, depth of field, bloom, vignette, exposure and tone mapping.
- `distort` returns the UV at which that draw reads the scene, before the same stages. Depth of field and bloom are applied to the result and do not follow the moved UV.
- `uv` and `size` keep their meaning. `pixel` stays a position in output pixels from the top left of the canvas: the view's offset plus the render pixel's centre scaled to the output size.
- `createScene` rejects a hook with depth that declares `display`, because `display` runs on display colour after all of those stages.

With temporal antialiasing on, the hook sees the frame's jittered matrices and depth, and the temporal resolve accumulates its result with the rest of the scene. The draw reads a copy of the scene colour: one render target of the scene colour's size and format, counted in `stats.targetBytes`. It is made with the scene targets the first time a scene with such a hook draws, and stays with them, through resizes, until the engine or view is destroyed. Scenes and engines without a hook that reads depth allocate no copy and run no extra draw.

| Function | Contract |
| --- | --- |
| `sceneDepthAt(uv: vec2f) -> f32` | Read the nearest depth texel within the rendered rectangle, clamped to its edge. UV starts at the top left. The near plane is 1. Clear is 0. |
| `sceneWorldAt(uv: vec2f, depth: f32) -> vec3f` | Unproject using the current view's inverse view-projection. Check for clear before treating the result as geometry. |
| `sceneProject(world: vec3f) -> vec4f` | Return homogeneous screen coordinates. Reject `w <= 0`, then divide XYZ by W for top-left UV and reverse Z. Reject coordinates outside the unit cube before tracing a hit. |

Depth comes from the forward pass after depth-writing surfaces. Everything the forward pass composites without writing depth is already in the colour the hook reads: blended surfaces, particles and volumetric media. The hook takes that colour as belonging to the depth behind it. WebGPU uses single-sample depth directly or takes the nearest MSAA sample in the shared resolve. WebGL 2 blits depth to a separate texture and the context chooses the MSAA sample. Expect differences at silhouettes. Hooks without depth keep their original bindings and run in the output pass as before.

#### Water over an opaque bed

> [!WARNING]
> Screen-space water is experimental in 0.7.2. Its options, defaults and appearance may change in a minor release, and the limits below apply.

`createWaterScreen` is experimental. Supply an open bed, banks and opaque obstacles. The helper loads its shader on demand and returns both scene options. It uses the one available screen hook and requires scene-linear colour.

```ts
import { createWaterScreen } from 'zorzajs';

const river = await createWaterScreen({
  bounds: [-3, -18, 3, 10],
  height: 0.4,
  reach: 18,
  absorption: [0.58, 0.16, 0.09],
  sky: [0.32, 0.51, 0.74],
  foam: 0.12,
  slope: 0.035,
});
const scene = await engine.createScene(content, { ...river });
// Change height, ray length, refraction and normal-incidence reflectance together.
scene.setScreenParam('waterPlane', 0.5, 18, 0.65, 0.0204);
```

Bounds are minimum X, minimum Z, maximum X and maximum Z in world coordinates. The camera looks down onto a horizontal surface. The shader estimates optical thickness from the bed, applies RGB Beer–Lambert attenuation, tests the refracted point against foreground geometry and fades foam with vertical depth. Through water deeper than ln 1024 (6.93) over the smallest absorption coefficient, every channel keeps under 1/1024 of the bed's light, so the shader counts no longer path. The reflected ray is cut to its part in front of the camera, inside the view and within `reach`, and marched across the screen in at most 24 steps. They grow from the point of contact to a twelfth of the view's diagonal and fall in the same places at any `reach`. A crossing is bisected to a quarter of a pixel and counts as a hit when the ray lies behind the surface by no more than the depth that the ray and the surface change over that last interval. A ray that passes behind a nearer object, such as a post or an overhanging trunk, carries on past it to the surface it reflects. A surface narrower on screen than the step at its distance can be missed. Where the reflection's share of a pixel (the Fresnel term times the part not covered by foam) is under 1/32, as when looking steeply down at the default reflectance, the sky colour stands in for the march, which fades in up to 1/16. That moves a pixel by at most 0.034 of the difference between the reflected surface and the sky. The reflection fades towards the supplied linear sky colour at the screen edge and uses that colour for misses. `reach` only limits how far a ray looks: surfaces within it reflect the same at any value.

The four `vec4f` parameters are `shore` (bounds), `waterPlane` (see above), `extinction` (absorption per unit and foam width) and `environment` (sky RGB and wave slope). Zero slope gives a flat mirror normal. Zero foam disables the contact band. The default refraction strength is 0.65 and reflectance is 0.0204.

Use the [water control](../../../examples/water-check/main.ts) for the mirrored marker, perspective, bed slope, resolution and per-view tests, and [its temporal case](../../../examples/water-check/taa.ts) for water under temporal antialiasing at full and half render scale. It also draws one scene at the origin, at 1 km and at 10 km, and the three images agree to within 1% of their pixels. A mirror scene at `reach` 10 and 1000, and absorbing water at `reach` 0.05 and 1000, give identical images. A single depth layer cannot resolve an underwater camera, overlapping transparent surfaces, curved waterfall sheets or a hidden reflector. Output alpha is unchanged. For a reflection that must show objects outside the main view use a separate camera and a view texture.

The water is a [hook with depth](#depth-in-a-screen-hook), so it runs before the temporal resolve, depth of field and bloom, and those stages treat it as part of the scene. This has two limits:

- Blended surfaces, particles and volumetric media are drawn before the water and are part of the colour it reads. The water treats them as bed: it tints and refracts them as if they lay at the depth of the bed behind them.
- The water writes no depth. Depth of field therefore blurs the water surface by the depth of the bed under it, not by the depth of the surface.

### Scene edits

A scene created with `SceneOptions.editable` changes while it draws. `scene.edit()` opens a `SceneEdit`. You stage changes on it, and `commit()` queues the edit. The edit's uploads and program compiles run while frames go on, and the edit publishes whole between two frames. `commit()` resolves then, with an `EditReport` (`revision`, `removedStatics`, `released`, `retained`, `uploadBytes`, `slices`, `longestSliceMs`). Edits of a scene publish one after another, in the order committed. Both backends apply every field, and an edit not yet published leaves every frame drawing the scene as it was.

A prepared edit publishes at the next frame's publish point, before the frame's removals and draws. An application that draws on demand (an editor, a configurator) need not draw frames to get there. When no frame comes within 50 ms of the edit's prepare, the edit publishes by itself, still between two frames. `await edit.commit()` then resolves, and the next `engine.frame` draws the change. A game that draws at least every 50 ms publishes each edit at a frame, one edit a frame.

```ts
const scene = await engine.createScene(content, { editable: true });
const edit = scene.edit();
const texture = edit.addTextures([crateTexture], { group: 1 });
const material = edit.addMaterials([{ name: 'crate', baseColorTexture: texture }], { group: 1 });
const mesh = edit.addMeshes([crateMesh(material)], { group: 1 });
edit.addStatics([{ mesh, position: [4, 0, 2], group: 1 }]);
const report = await edit.commit();
// Later: the group's statics go, and what only it owned is freed.
const out = scene.edit();
out.releaseGroup(1);
await out.commit();
```

| `SceneEdit` member | Meaning |
| --- | --- |
| `addTextures`, `addMaterials`, `addMeshes` | `(descs, { group? }) => number`: the index of the first. Descriptions get `createScene`'s checks when staged; a material names textures, a mesh names materials, by the indices these return. A material an edit adds cannot use a hook or glass yet, and a mesh it adds cannot have morph targets, a secondary UV set or vertex attributes of its own |
| `addStatics(descs)` | Static placements (`EditStaticDesc`: `StaticInstanceDesc` with `group?` and `merge?`), each in its group (default 0). `merge: false` keeps a placement instanced, so its mesh's vertices can be updated |
| `removeStatics(group)` | Removes a group's statics; its assets stay |
| `replaceTexture(index, desc)`, `replaceMesh(index, desc)` | A new texture or mesh at the same index. A texture keeps its usage; a mesh keeps its name, layout, submesh count, materials and geometry features |
| `updateMesh(index, desc)` | New vertices for a mesh built with `buildMesh`'s `mutable: true`, built again with the mesh as its `ranges`: only the vertices whose bytes changed go up. Refused while a merged static places the mesh |
| `writeTextureRegion(index, region, data, layout?)` | Writes a rectangle of RGBA8 texels to an editable texture (`editable: true` on its description: RGBA8 at its image's size on every tier). The texels are copied when staged; writes apply in staging order |
| `claim(group, refs)`, `release(refs)`, `releaseGroup(group)` | Ownership: `claim` makes a group one more owner of existing assets (a texture two levels share); `release` frees assets nothing refers to; `releaseGroup` removes the group's statics and frees what only it owned and nothing uses (the rest becomes the scene's: `EditReport.retained`) |
| `commit(options?)`, `abort()`, `state` | `commit({ budgetMs? })` queues the edit or retries a failed one with the same indices; `abort()` gives it up unless it has published. On WebGPU the prepare's CPU work (the static chunks it plans and records, and those it records again when the material set grows) runs in slices of `budgetMs` (default 4), the task yielding between them so frames go on; a chunk is never cut, so one longer than the budget makes a longer slice. The report gives `slices` and `longestSliceMs`, timed from the end of the prepare's loading: decoding and uploading textures, compiling pipelines and writing materials and added meshes await the GPU and are not counted. On WebGL 2 statics are instances spawned at the publish point, so the prepare runs as one slice |

Indices are never reused: a released index stays dead, so a handle a game holds always names what it named. Assets a dynamic instance uses cannot be released until it is despawned. The release is refused, naming the instance count. The backend's limits are listed in [RFC 22](../../design/22-scene-editing.md#open-items), and every limit is refused by name when the edit is prepared.

### Points and lines

`SceneOptions.lines` lets a scene draw world-space points, independent segments and connected strips. `scene.createLines(desc, options)` adds a set and returns it live:

```ts
const scene = await engine.createScene(content, { lines: true });
const route = scene.createLines({ kind: 'strip', positions: [0, 0, 0, 4, 0, 0, 4, 0, 3], color: [1, 0.8, 0.2, 1], size: 3 });
const marks = scene.createLines({ kind: 'points', positions: waypoints, size: 8, round: false });
route.update({ kind: 'strip', positions: next, size: 3 }); // a new path
marks.visible = false;
```

| `LinesDesc` field | Default | Meaning |
| --- | --- | --- |
| `kind` | required | `'points'` (each vertex of the range), `'segments'` (pairs of them) or `'strip'` (each vertex joined to the next) |
| `positions` | required | `x, y, z` per vertex, in the set's model space |
| `indices` | none | Vertex indices of the draw; without them the vertices are taken in order |
| `first`, `count` | `0`, the rest | The draw range: entries of `indices`, or vertices |
| `colors` | none | Linear RGBA per vertex, multiplied by `color` |
| `color` | `[1, 1, 1, 1]` | Linear RGBA of the whole set |
| `size` | `1` | Point size or line width in output pixels, at any render scale |
| `round` | `true` | Points: round dots, or squares when false |
| `joins` | `true` | Strips: a round join at each inner vertex, so a wide strip has no notch where it turns |

`LineSetOptions` takes `world` (a column-major 4 × 4 model-to-world matrix, default identity), `label`, `fog` (`false` keeps the set clear of the scene's fog) and `pickable` (default `false`). A `LineSet` has `update(desc)`, `setWorld(matrix)`, `visible` and `destroy()`, and reports `pointCount` and `segmentCount` (a strip's joins count as points), a `handle` unique in the scene, `desc`, `world` and a `version` that each update bumps. Destroying the scene frees its sets.

- Sizes are in output pixels whatever the render scale, and an edge keeps the share of each pixel it covers, so a thin line keeps its weight.
- Sets test depth against the scene's surfaces. A set whose `color` and `colors` alphas are all 1 is opaque: it draws after the opaque and alpha-tested surfaces and writes depth. Any lower alpha makes it translucent: it draws premultiplied after the opaque sets, without writing depth, and before the blended surfaces. Turn `joins` off on a translucent strip, whose joins would blend twice.
- A segment that crosses the near plane draws only its part in front of the camera.
- `stats.drawCalls` counts a draw per visible set and shape.
- A pack's `lines(model)` gives each set of a glTF model's points and lines in the same description (see [Packs](packs.md)).
- Both backends draw the same marks, fog included. On WebGL 2's 8-bit profile the colours are written in the target's compressed range, as surfaces are.
- A bad description throws an `EngineError` that names the set and what is wrong, and an update that throws leaves the set as it was. `createLines` throws in a scene created without `SceneOptions.lines`.

A set created with `pickable: true` can be picked under a cursor:

```ts
const hit = createPrimitiveHit();
const view = { x: 0, y: 0, width: canvas.width, height: canvas.height };
const x = (event.offsetX * canvas.width) / canvas.clientWidth, y = (event.offsetY * canvas.height) / canvas.clientHeight;
if (scene.pickLines(camera, view, x, y, hit, 2)) select(hit.handle, hit.kind, hit.ordinal);
```

- The cursor and the viewport are in output pixels from the top left of what the camera draws into; convert pointer positions with the drawing buffer's size over the element's, so a DPR change keeps picks right. The camera must have been updated with the viewport's aspect.
- A point is hit within half its `size` of its centre (a square for `round: false`), a segment or strip within half its width of its centre line, plus `slop` output pixels. The render scale changes nothing. Of several within reach, the nearest to the camera wins.
- Only visible sets created pickable take part, as they are drawn now: an `update` or `setWorld` is picked at once, a destroyed set never. The hit gives the set's `handle`, `kind` (`'point'` or `'segment'`), the `ordinal` of the point or segment in the draw range, the world `point` and its `depth` and pixel `distance`. Picking allocates nothing while no set changes.
- `pickLines` throws in a scene created without `SceneOptions.lines` and returns false once the scene is destroyed.

## Volumetric media

> [!WARNING]
> Volumetric media are experimental and unqualified in 0.7.0. In measurements on the release machine the volume pass did not beat the slice stack it replaces, so by the release plan's rule volumes and their shadows, local lights, glass variant and packed density are held outside 0.7.0's supported features. The API draws on both backends and passes its checks, and it may change in a later minor release. A scene without `volumes` is unaffected. [Release status](../../development/status-0.7.0.md)

Declare oriented density boxes in `SceneOptions.volumes`. Each has a fixed `size` in texels, a `position`, a `halfSize` in metres, an optional `rotation` quaternion, and a `medium` with linear `scattering` albedo, `extinction` per metre and optional `anisotropy` and linear `emission`. Box indices follow declaration order. The initial `density` is optional and defaults to zero. A `detail` grid multiplies the box density with a tile whose `scale` and `scroll` can change between frames.

`scene.writeVolume(i, bytes)` replaces the full density. `scene.writeVolumeRegion(i, bytes, region)` writes a box of texels from a `Uint8Array`. The region has `x`, `y`, `z`, `width`, `height` and `depth`, and can specify `byteOffset`, `bytesPerRow` and `bytesPerSlice`. Extents and strides are checked before uploading. `setVolumePose(i, pose)` and `setVolumeMedium(i, medium)` update the box between frames.

The pass clips the march at opaque scene depth, lights it with the scene's ambient cube and the first directional light, and applies HDR scene fog as it accumulates scattering. When temporal antialiasing runs, each visible box blends with a clamped, reprojected sample from the previous frame. Set `receiveShadows: true` to sample cascaded shadows from the directional light. Set `localLights: true` to scatter light from the scene’s point and spot lights. This uses the light clusters on clustered WebGPU tiers and the flat light list elsewhere. Set `glass: true` on a volume to enable transport through refracting glass across the scene. The pass estimates how much smoke is in front of the pane and how much is behind it from the eye-depth interval. Rough glass blurs the opaque capture and samples the low-resolution volume at the refracted point. Set `volumeFade: true` on a blended scene material or a particle kind to sample transport between the viewer and each fragment. Alpha blending also contributes the light scattered in front of the fragment, while additive blending attenuates only the added light. `scene.volumeCaps` reports HDR compositing, shadow-map support, glass and fade support, and whether volumes composite before blended surfaces. Glass transport is available with exact glass and an HDR target, subject to the backend’s sampler budget. The [weather-map example](../../../examples/weather-map/index.html) combines cloud cover, ground mist and a docked control panel.

For narrow point or spot lights in deep fog, try `localLights: true, localLightSteps: 24` on that box. The optional integer `localLightSteps` (1–64) sets the number of local lighting samples over each visible ray. Each sample represents the midpoint of an equal interval. The renderer averages those intervals across the density steps they overlap. A ray that becomes opaque early can stop before spending the full budget. Raising this count improves narrow beams at the cost of more light evaluations. It leaves the density march, directional shadows, resolution and temporal filter unchanged.

Omit `localLightSteps` to retain the tier’s original cadence, which reuses a jittered density sample for several steps. A local light still has no volume shadow map. Very small lights can remain unresolved at the volume buffer’s half or quarter resolution.

### Shared atmosphere

`createAtmosphere` is an experimental producer for the existing volumetric pass. A single world-aligned density box spans ground fog and the cloud layer, so a ray crosses the base and top using one extinction coefficient and sun direction. The [two-front check](../../../examples/weather-check/fronts.ts) separates transmission, the sun and a moving flash into colour channels for measurement.

```ts
import { createAtmosphere } from 'zorzajs';

const weather = createAtmosphere({
  position: [0, 40, 0], halfSize: [100, 50, 100],
  size: { width: 48, height: 32, depth: 48 },
  medium: { scattering: [1, 0.98, 0.95], extinction: 0.06, anisotropy: 0.3 },
  cloudBase: 22, cloudTop: 80, fog: 0.06, detailSize: 36,
  coverage: 0.12, growth: 0.01, wind: [1.5, 0], acceleration: [-0.05, 0],
  fronts: [
    { center: [-50, 0], radius: 65, velocity: [2, 0], coverage: 0.8 },
    { center: [50, 0], radius: 65, velocity: [-2, 0], coverage: 0.9 },
  ],
  sun: { kind: 'directional', direction: [0.4, -1, 0], intensity: 4, castShadows: true },
  flash: { start: 25, duration: 0.3, velocity: [8, 0, 0],
    light: { kind: 'point', position: [18, 40, 0], range: 25, intensity: 600 } },
  localLightSteps: 24,
});
const scene = await engine.createScene({ ...content, lights: [...weather.lights, ...(content.lights ?? [])] },
  { volumes: [weather.volume] });

// Before engine.frame, including after a seek
weather.update(seconds, scene);
```

All horizontal pairs are XZ. Front centres move by `(wind + velocity) × t + acceleration × t² / 2` in metres. The acceleration is constant and nothing caps it, so the wind speed is `wind + acceleration × t` at any time: the values above give −178.5 m/s after an hour. Use it for a sequence of known length, and for a long session leave it at zero or wrap the time you pass to `update`. Coverage grows independently as `clamp(coverage + growth × t, 0, 1)`. Up to two circular fronts reduce the remaining clear fraction with a smooth radial falloff. Ground fog does not depend on coverage. Its density is `fog` at the bottom of the box and falls to zero at cloud base. Cloud density fades in and out over the bottom and top quarters of the layer. Positive `detailSize` adds two octaves of erosion carried by the wind. Wind, acceleration, growth, fog, coverage and detail all default to zero.

In this example, background coverage reaches 1 at 88 seconds and hides both fronts. Their circles leave the box by 168 seconds. At about 5,030 seconds the wind exceeds 250 m/s, moving the noise more than one grid cell per 60 Hz update. Double-precision drift can begin to merge adjacent grid coordinates at about 1.2 billion seconds.

`update(seconds, scene?, volumeIndex = 0, flashIndex = 1)` seeks directly from time zero and returns density bytes submitted. Omit the scene to compute the CPU field only. A destroyed scene receives nothing and counts zero bytes. Keep the sun first among directional lights and reserve the supplied point slot for the optional flash. The point intensity follows a squared sine pulse, zero outside the interval. Use separate volumes for local spray. The ordinary volume pass handles opaque depth, tier-dependent directional shadows and optional local light sampling. Check `scene.volumeCaps?.receiveShadows` for cascade support.

- Query `coverageAt(x, z)` for the continuous horizontal field or `densityAt(x, y, z)` for the shaped density inside the box. `transmittance(from, to, steps = 64)` clips the world segment to the volume and computes Beer–Lambert attenuation with 1–256 midpoint samples. These CPU queries exclude solid geometry, lighting, texture quantisation and temporal filtering.
- The grid is limited to 128 texels per axis and 262,144 cells total. The first update per scene uploads the entire R8 field, as does each field whose quantised density changed. A stationary field skips the transfer, and an update that repeats the time with no field in progress does no work. Treat the owned light and volume slots as exclusive.
- Without `budget`, the update that changes the time regenerates every cell on the CPU. With detail and two fronts in Node on an Apple M5 under load, that took about 7 ms for 64³ and 2.5 ms for 48 × 32 × 48. Set `budget` to a number of cells, or to `true` for 12,288, to bound that work. Each update then generates at most that many cells into a second buffer and replaces `volume.density` only when the field is complete, so a scene never receives a partial field. With `budget: true` one update took about 0.35 ms for 64³ and 0.45 ms for 48 × 32 × 48, excluding the upload. A field in progress is finished before a newer time starts, so under a steadily advancing time a field is published every `ceil(cells / budget)` updates. `fieldTime` reports the time of the published field, and `pendingCells` the cells left in the one in progress. At 60 updates per second with `budget: true`, the field trails the requested time by 0.35–0.7 s for 64³ and 0.08–0.17 s for 48 × 32 × 48. The flash and the CPU queries follow the requested time.
- The box clips all fog and cloud at its faces. This approximation uses one scattering medium and a fixed sun descriptor. Separate volumes retain the renderer's overlap and shadow limitations. The cloud coverage controls and flash are optional, and the engine allocates no weather resources without a volume.

## Camera and Orbit camera

### `Camera`

Readonly arrays: `position`, `target`, `up` (`Float32Array(3)`), `view`, `proj`, `viewProj`, `invViewProj` (`Float32Array(16)`), and `planes` (`Float32Array(24)`). Writable fields: `projection` (`'perspective' | 'orthographic'`, type `CameraProjection`), `fovY` (rad), `height` (m), `near` (m), `far` (m), and `aspect`. Perspective reads `fovY` and `near`, and ignores `height` and `far`.

Call `lookAt(camera, ex, ey, ez, tx, ty, tz)` to set the eye and target, and `updateCamera(camera, aspect)` if you need recomputed matrices before the next render (for example, for picking).

Set `camera.safeArea` to a `{ x, y, width, height }` rectangle in output pixels measured from the top left of this camera's view. The camera target projects to the rectangle's centre, keeping the view direction and scale. Update the rectangle with the layout when the view changes size. For picking or anchor projection before rendering, pass the output dimensions to `updateCamera(camera, width, height)`. Set `camera.safeArea = undefined` to restore the full view's centre.

`createCamera` and `frameBounds` reject a safe area whose `x`, `y`, `width` or `height` is negative or not finite. Neither the update nor `engine.frame` throws for it: each update clamps the rectangle into the view instead. A rectangle that ends a fraction past the view, as one computed from CSS pixels × `devicePixelRatio` can against a rounded canvas size, is cut at the view's edge. A rectangle left narrower or lower than one pixel, such as a zero width or one placed entirely outside the view, becomes one pixel at its near edge (its left or top edge, kept inside the view). The optical centre so stays inside the view and moves continuously as a panel closes. `updateCamera(camera, aspect)` has no output size to place the rectangle in and keeps the view centred.

`frameBounds(camera, bounds, { width, height, padding })` frames a box (`{ min, max }`) or a sphere (`{ center, radius }`) inside the padded safe area. Supply the view dimensions in output pixels. Padding defaults to zero. The function aims at the bounds centre along the existing view direction, adjusts perspective distance or orthographic height, and updates the matrices. For an orbit, copy `camera.target` into `orbit.target` and assign the returned value to `orbit.distance`.

`camera.safeArea` and `frameBounds` are available in 0.7.0. The limited measurement series covers only part of their planned performance comparisons. [0.7.0 performance qualification](../../development/release-notes-0.7.0.md#performance-qualification).

### Orthographic projection

`createCamera({ projection: 'orthographic', height: 20, near: 1, far: 200 })` shows a box `height` meters tall and `height × aspect` wide, from `near` to `far` along the view axis. The matrix is reverse-Z like the perspective one: `near` maps to depth 1 and `far` to 0, linearly. `projection` can change between frames. An orthographic camera needs `height > 0`, `near > 0` and a finite `far > near`. Other values throw `EngineError` from `createCamera` and from `updateCamera`.

- Culling has a real far plane (`planes[20..23]`), which the perspective camera lacks.
- Rays from `invViewProj` (`rayFromCss`, `rayFromPointer`, `ray.fromNdc`) start on the near plane under the pixel and all point along the view axis.
- Anchors beyond `far` hide (`A_VISIBLE` = 0), as they do in front of `near`.
- `applyOrbit` turns the orbit's `distance` into the zoom. It sets `height = 2 · distance · tan(fovY / 2)`, the height a perspective view shows at the target. It places the camera `(near + far) / 2` from the target, so zoom moves no geometry across a clipping plane. Pan and zoom to the cursor keep the grabbed point under the cursor.
- Lighting reads the view direction as the reversed view axis, and transparent draws, static blend chunks and particles sort along that axis.
- Fog depth is measured from the camera position. An orbit puts that position `(near + far) / 2` from the target, so lower the fog density or tighten `near` and `far` for a map view.
- Directional shadow cascades cover the camera's `[near, far]`, narrowed to the depths where static geometry can be in view, and do not fade out inside that range. They also reach receivers up to `height / 2` nearer than that geometry, such as things above it. The light's `shadow.distance` applies only to perspective.
- Depth of field is skipped, because it models a lens.

### Orbit camera

Exported from `zorzajs` (`src/scene/orbit.ts`).

| Function | Signature / Role |
| --- | --- |
| `createOrbit` | `(yaw = 0.6, pitch = 0.35, distance = 6, options?: OrbitOptions) => Orbit` |
| `attachOrbit` | `(orbit, element, keyTarget?) => () => void` (returns detach cleanup) |
| `updateOrbit` | `(orbit, dt) => boolean` (advances damping, inertia, and `focusOrbit`; returns `true` while moving) |
| `applyOrbit` | `(orbit, camera) => void` (writes pose into camera and syncs `fovY`; sets an orthographic camera's `height` and places it halfway through its depth range; remembers the camera, so `zoomToCursor` measures the cursor from where its last update showed the target, the safe area's centre) |
| `focusOrbit` | `(orbit, x, y, z, distance?, time?) => void` (frames target with easing time constant) |
| `stopOrbit` | `(orbit) => void` (cancels active momentum) |

Default `Orbit` fields: `yaw` (`0.6`), `pitch` (`0.35`), `distance` (`6`), `target` (origin), `minDistance`/`maxDistance` (`0.5`/`100`), `minPitch`/`maxPitch` (`-1.45`/`1.45`), `minYaw`/`maxYaw` (`±∞`), `minTarget`/`maxTarget` (`±∞`), `damping` (`0` s), `inertia` (`0` s), `enableRotate`/`enablePan`/`enableZoom` (`true`), `enableKeys` (`false`), `rotateSpeed` (`0.005`), `panSpeed` (`1`), `zoomSpeed` (`0.001`), `zoomToCursor` (`false`), and `fovY` (`50°`).

### Follow camera

Exported from `zorzajs` (`src/scene/follow-camera.ts`). A camera on an arm behind a moving target, looking at an anchor point on it. It reads the target's pose and writes `camera.position` and `camera.target`, and never feeds back into the simulation. Allocation-free per frame.

| Function | Signature / Role |
| --- | --- |
| `createFollowCamera` | `(options?: FollowCameraOptions) => FollowCamera`; a bad option throws `EngineError` |
| `updateFollowCamera` | `(follow, camera, pose, dt, obstruction?) => void`; `pose` is `x, y, z, qx, qy, qz, qw`, as `world.writePose` writes it |
| `resetFollowCamera` | `(follow) => void`; the next update places the camera without smoothing (after a cut or a teleport) |

`FollowCameraOptions`:

- `anchor` (`[0, 1, 0]`): the point looked at, relative to the target's origin.
- `offset` (`[0, 2, 6]`): the camera relative to the anchor.
- `turnWithTarget` (`false`): turn the anchor and offset with the target's heading about +y, so the camera stays behind a target that faces −z.
- `turnTime` (`0.25` s) and `recoverTime` (`0.35` s): time constants for swinging round and for growing back.
- `margin` (`0.2` m): the gap kept from an obstruction.

`FollowCamera` exposes `options`, `distance` (the arm length used last) and `heading` (radians).

Pass an `ObstructionQuery` and the arm shortens at once to the nearest obstruction, less the margin, so the target stays in sight. Once the way clears, the arm grows back with the time constant `recoverTime`, along the same curve at 30, 60 or 120 frames per second. The query has the type `(arm: Float64Array) => void`. `arm` holds the anchor x, y, z, the unit direction towards the camera and the distance to search. The query lowers `arm[6]` to the nearest obstruction's distance and leaves it alone when the way is clear. `zorzajs/physics` supplies one, [`cameraObstruction`](physics.md#camera-obstruction).

## Simulation helpers

Exported from `zorzajs` (`src/scene/body-bindings.ts`, `src/scene/simulation-update.ts`). Both build on `scene.syncBody` and `world.writePose`. They run the frame of the [manual loop](../../start/first-game.md#5-the-frame-loop) in fewer lines. A game that owns its loop can call each piece itself instead.

### Body bindings

`createBodyBindings(capacity = 64) => BodyBindings` records which body moves which dynamic instance. The table grows past `capacity` when needed.

| Member | Signature | Meaning |
| --- | --- | --- |
| `bind` | `(instance, body) => void` | Binds an instance to a body. Binding an instance again replaces its body. |
| `unbind` | `(instance) => boolean` | Removes the instance's binding; false when it had none |
| `bodyOf` | `(instance) => number` | The bound body, or 0 |
| `sync` | `(scene, world, interpolate = true) => number` | Copies every bound body's pose to its instance through `scene.syncBody` and returns the number copied. Drops each binding whose instance or body handle is dead, so a stale binding never moves a recycled slot. Allocation-free. |
| `count`, `clear` | `number`, `() => void` | Bindings held; remove them all |

### `createSimulationUpdate`

`createSimulationUpdate(options) => (dt, time) => void` returns an update callback for `engine.start` or `engine.frame`. Each frame it calls, in order:

1. `input.beginFrame()`
2. `update(dt, time)`, the game's logic before the step
3. `world.step(dt)`, which advances the fixed-step accumulator once
4. `bindings.sync(scene, world, interpolate)`
5. `afterStep(dt, time)`, where `world.events` holds this frame's events
6. `updateFollowCamera` for `follow`

The engine then draws. The callback allocates nothing per frame.

| Option | Type | Meaning |
| --- | --- | --- |
| `scene`, `world` | `Scene`, `World` from `zorzajs/physics` | Required |
| `input` | `Input` from `zorzajs/input` | Snapshotted first |
| `bindings` | `BodyBindings` | Bodies to copy after the step |
| `interpolate` | `boolean` (`true`) | Copy poses interpolated between fixed steps, or as of the last step |
| `update`, `afterStep` | `(dt, time) => void` | Game logic before and after the step. A body bound in `afterStep` is copied from the next frame on, so spawn its instance at the body's pose. |
| `follow` | `{ rig, camera, target, obstruction? }` | A follow camera moved last; `camera` is the one passed to `engine.start`. `target` is a body handle, or a function `(out: Float64Array) => boolean` that writes the target's pose; returning false leaves the camera where it is this frame. |

## Post and LUT helpers

`engine.post` fields and defaults are listed in [Post-processing and quality tiers](../../guides/post-processing-and-quality.md#enginepost-settings).

| Export | Signature |
| --- | --- |
| `createPostSettings` | `() => PostSettings` |
| `generateLut` | `(size, transform: (rgb: Float64Array) => void) => ColorLut` |
| `neutralLut`, `neutralStrip` | `(size = 32) => ColorLut`, `(size = 32) => { width, height, pixels }` |
| `lutFromStrip`, `lutFromImage` | `(pixels, w, h) => ColorLut`, `(bitmap: ImageBitmap) => ColorLut` |
| `sceneColorForDisplay` | `(out: Float64Array, srgb, toneMapper = 'neutral', exposure = 1) => Float64Array` |

## Anchors

| Export | Signature |
| --- | --- |
| `anchorOffset(anchors, anchor)` | `number` (`-1` if dead); index into `anchors.out` (`ANCHOR_FIELDS = 4`: `A_X`, `A_Y`, `A_DEPTH`, `A_VISIBLE`) |
| `isAnchorAlive(anchors, anchor)` | `boolean` |
| `createAnchorElements(anchors, capacity = 64, threshold = 0.1)` | `AnchorElements` |
| `bindAnchorElement(e, anchor, element)` | `number` (slot index) |
| `rebindAnchorElement(e, index, anchor)` | `void` |
| `applyAnchorElements(e)` | `number` (DOM style writes performed) |
