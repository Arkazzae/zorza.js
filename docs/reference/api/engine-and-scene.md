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

When the shot changes, call `engine.cut()` before resuming `frame`, even when reusing the same camera. Helper constants and coordinate utilities exported from `zorzajs`: `CANVAS` (`-1`, default destination), `DEFAULT_VISIBILITY` (`1`), `ALL_VISIBILITY` (`0xffffffff`), `toOutputPixels(out, cssX, cssY, cssW, cssH, canvasW, canvasH)`, and `viewAt(views, plan, x, y)` (returns the view index under output pixel `(x, y)` or `-1`). See the [picking and lines guide](../../guides/picking-and-lines.md#picking-across-multiple-views).

### Backends

`createEngine(canvas, { backend })` defaults to `'auto'`: it tries WebGPU first, including a software adapter, then falls back to WebGL 2 if WebGPU fails before it takes the canvas. `'webgpu'` and `'webgl2'` force one renderer, and `engine.backend` tells which one started. A forced backend either starts or throws an error that gives the reason. A canvas keeps the first context type it is given, so to retry with a different backend, create a new canvas.

The WebGL 2 renderer supports most 3D features, with specific limits compared to WebGPU:

- **Materials & geometry.** Draws metallic-roughness and unlit materials (opaque, alpha-tested, blended, and additive) with base colour, normal, ORM, and emissive textures (base colour animated via `setTextureTransform`, non-base slots on secondary UV sets), `KHR_materials_specular`, vertex colours, and `MaterialDesc.glass` (refraction, roughness blur, and dispersion; without `EXT_color_buffer_float` glass falls back to blended without refraction). Supports static and skinned meshes, morph targets, per-axis and mirrored instance scale, and [points and lines](#points-and-lines).
- **Lighting & shadows.** Supports point, spot, and directional lights with layers, channels, and shadow maps (spot, point, and cascaded directional from the same atlas layout, without a static shadow cache so views redraw whole on change), baked lightmaps (`SceneContent.lightmaps`), hemisphere ambient light, and the studio or custom environment (`createEnvironment` requires `EXT_color_buffer_float` and throws without it).
- **Post-processing, fog, and particles.** Renders at tier `renderScale` or frame-time-driven dynamic resolution. Supports depth of field, bloom, and auto exposure (when `EXT_color_buffer_float` is present; otherwise reported once via `onError`), plus CAS sharpening, exposure, tone mapping, 3D LUTs (`setColorLut`), vignette, grain, dither, and debug ramp. Without `EXT_color_buffer_float` the scene target is 8-bit with reversible range compression (slightly shifting blended veils and saturating bright overlapping additives sooner). Fog (`SceneOptions.fog`) works on surfaces and lines (display-space `srgb` requires `EXT_color_buffer_float`). Particles (`SceneOptions.particles`) draw after blended surfaces with soft fading where depth is kept.
- **Limits & rejections.** `createScene` rejects unsupported features and names the material or option and backend. Per-scene tables (instances, joints, materials, lights) are stored as 1,024-texel-wide textures up to `MAX_TEXTURE_SIZE` rows. The joint table uses 3 texels per joint and doubles on growth; `allocateJoints` throws and keeps existing joints if growth would exceed that limit.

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
| `hooks` | none | `HookDesc[]`: portable shader hooks the scene's materials may name (`MaterialDesc.hook`). See [Portable shader hooks](shaders-and-hooks.md#portable-shader-hooks) |
| `shaders` | none | `ShaderDesc[]`: custom material definitions the scene's materials may name (`MaterialDesc.shader`). See [Custom material definitions](shaders-and-hooks.md#custom-material-definitions). WebGL 2 draws each with its `compat` stand-in |
| `screen` | none | One [screen hook](shaders-and-hooks.md#screen-hooks) (`ScreenHookDesc`) for the scene's canvas output on WebGPU and WebGL 2 |
| `screenParams` | none | Values of the screen hook's parameters by name: a number for an `f32`, 2–4 numbers for a vector; 0 where unset. Change them with `setScreenParam` |
| `editable` | `false` | `true` keeps what scene edits need and enables `scene.edit()`. See [Scene edits](#scene-edits). A scene that is never edited draws as it would without the option |
| `instanceFields` | none | Named floats every instance carries beyond `user`, in order: `{ name: 'f32' \| 'vec2f' \| 'vec3f' \| 'vec4f' \| { type, default? } }`, 16 floats at most, each field inside one `vec4f`. Spawns, statics and `setField` set them, and [hooks](shaders-and-hooks.md#portable-shader-hooks) read them, on both backends. Not yet with `stretch` |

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
| `setUser` | `(h, a, b, c)` | Three values [portable shader hooks](shaders-and-hooks.md#portable-shader-hooks) read as `user`; the shadows the instance casts follow a change |
| `setField` | `(h, name, x, y?, z?, w?)` | Sets an instance field (`SceneOptions.instanceFields`): `x` for an `f32` up to `x, y, z, w` for a `vec4f`. Uploaded once when a float changed; allocation-free; a stale handle does nothing. `EngineError` on an undeclared name or a missing or non-finite number |
| `fields`, `fieldStride`, `fieldOffset(name)`, `markFields` | `Float32Array`, `number`, `(name) => number`, `(first, count) => void` | Bulk instance fields: `fieldStride` floats per slot, field `name` at `fields[slot * fieldStride + fieldOffset(name)]` (`-1` for an undeclared name). Write, then `markFields`; re-read `fields` after spawns. Empty in a scene without fields |
| `setUvTransform` | `(h, su, sv, ou, ov) => void` | Per-instance UV scale/offset (use with `spriteCell()`); applies after the material's placement, before it on a material whose first textured slot is animated |
| `setHookParam` | `(material, name, x, y?, z?, w?) => void` | Sets a parameter of the material's [hook](shaders-and-hooks.md#portable-shader-hooks) (`HookDesc.params`) for everything drawn with the material, its shadow included; an unchanged value writes nothing; allocation-free. Throws `EngineError` on an undeclared name or a missing or non-finite number |
| `setScreenParam` | `(name, x, y?, z?, w?) => void` | Sets a parameter of the scene's [screen hook](shaders-and-hooks.md#screen-hooks) (`ScreenHookDesc.params`) for the next frame; an unchanged value writes nothing; allocation-free. Throws `EngineError` when the scene has no screen hook, on an undeclared name or a missing or non-finite number |
| `setTextureTransform` | `(material, slot, offsetU, offsetV, rotation, scaleU, scaleV) => void` | Moves a material's texture slot (`TextureSlot`: `'baseColor' \| 'normal' \| 'orm' \| 'emissive' \| 'specular' \| 'transmission' \| 'thickness'`) for every instance and static drawn with it: its whole `KHR_texture_transform` from the mesh UVs. The slot must be in `MaterialDesc.animatedUv`, else `EngineError`; one upload of the changed parameter blocks per frame; unchanged values write nothing; allocation-free. [Animating a material](../../guides/materials.md#animating-a-material) |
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
| `meshIndex(name)`, `destroy()`, `destroyed` | utilities | Look up mesh index; release scene scope. Related exports: `DEFAULT_MAX_INSTANCES` (`65535`), `parseRgbe(buf)` (decodes Radiance `.hdr` into an `RgbeImage` for `engine.createEnvironment`), and `nodeWorldPose(scene, handle, animSource, joint, out, offset?)` (writes a skeleton joint's world pose `[px, py, pz, scale, qx, qy, qz, qw]` into `out`) |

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
- `MeshHit` (`createMeshHit()`, cleared manually with `resetMeshHit(hit)`) holds `handle` (the dynamic instance, or `0`), `staticIndex` (its index in `SceneContent.statics`, or `-1`), `mesh`, `submesh`, `triangle` (its indices start at `firstIndex + 3 × triangle` of the submesh), `t` (distance along the ray), `point`, `normal` (unit, the front side of the triangle in the world, mirrors included) and `uv` (uv0 at the hit, before the instance's UV transform). A miss resets it to `t = Infinity` and `mesh = -1`.
- Instances are placed as they are drawn, with per-axis scale and mirrors (`SceneOptions.stretch`). A pick reads the transforms as they are now, so it sees `setTransform`, `setVisible` and `despawn` at once. Attached children are where the last frame put them.
- Both sides of every triangle count, whatever the material culls. Hidden instances and hits behind the ray origin do not.
- The test runs on the CPU, so it gives the same answer on every backend, and allocates nothing. It visits every instance of the listed meshes, and walks each one's hierarchy, nearest boxes first, so it tests only the few triangles near the ray even on a large mesh.

### GPU completion and pacing

`await engine.prepareFrameQueue?.()` loads an experimental two-slot queue once. Use it with an application-owned loop. `Engine.start` keeps its normal animation-frame scheduling. `queue.trySubmit(() => engine.frame(scene, camera, now), signal)` draws synchronously when a slot is free. A null result means the draw did not run. Wait for one of the outstanding promises before trying again. A completion measures GPU work submitted so far. Display refresh and presentation latency are separate.

A promise resolves to `complete`, `cancelled`, `destroyed`, `lost` or `unavailable`. Aborting a wait still leaves submitted work in the queue until its fence passes. Stop submitting in hidden tabs and on pause. Resume on the next visible animation frame. A missing fence disables the queue and ordinary animation frames remain available. On device loss recreate the engine. Destruction closes all outstanding waits.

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
const hit = createPrimitiveHit(); // clear manually with resetPrimitiveHit(hit)
const view = { x: 0, y: 0, width: canvas.width, height: canvas.height };
const x = (event.offsetX * canvas.width) / canvas.clientWidth, y = (event.offsetY * canvas.height) / canvas.clientHeight;
if (scene.pickLines(camera, view, x, y, hit, 2)) select(hit.handle, hit.kind, hit.ordinal);
```

- The cursor and the viewport are in output pixels from the top left of what the camera draws into; convert pointer positions with the drawing buffer's size over the element's, so a DPR change keeps picks right. The camera must have been updated with the viewport's aspect.
- A point is hit within half its `size` of its centre (a square for `round: false`), a segment or strip within half its width of its centre line, plus `slop` output pixels. The render scale changes nothing. Of several within reach, the nearest to the camera wins.
- Only visible sets created pickable take part, as they are drawn now: an `update` or `setWorld` is picked at once, a destroyed set never. The hit gives the set's `handle`, `kind` (`'point'` or `'segment'`), the `ordinal` of the point or segment in the draw range, the world `point` and its `depth` and pixel `distance`. Picking allocates nothing while no set changes.
- `pickLines` throws in a scene created without `SceneOptions.lines` and returns false once the scene is destroyed.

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
| `createAnchors(capacity = 64)` | `Anchors` (standalone anchor store for 2D or custom projection) |
| `addWorldAnchor(anchors, x, y, z)` | `number` (anchor handle for a fixed world point) |
| `projectAnchors2D(anchors, camera, width, height)` | Projects `anchors` with a 2D camera into CSS pixel coordinates |
| `anchorOffset(anchors, anchor)` | `number` (`-1` if dead); index into `anchors.out` (`ANCHOR_FIELDS = 4`: `A_X`, `A_Y`, `A_DEPTH`, `A_VISIBLE`) |
| `isAnchorAlive(anchors, anchor)` | `boolean` |
| `createAnchorElements(anchors, capacity = 64, threshold = 0.1)` | `AnchorElements` |
| `bindAnchorElement(e, anchor, element)` | `number` (slot index) |
| `rebindAnchorElement(e, index, anchor)` | `void` |
| `applyAnchorElements(e)` | `number` (DOM style writes performed) |
