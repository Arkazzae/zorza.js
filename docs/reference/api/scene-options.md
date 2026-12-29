# Scene options API

The options of `engine.createScene(content, options)` and the scene's fog, exported from `zorzajs`.

## `SceneOptions`

| Field | Default | Meaning |
| --- | --- | --- |
| `dynamicCapacity` | `1024` | Initial dynamic instance capacity (grows on demand) |
| `maxInstances` | `max(65535, dynamicCapacity)` | Max live instances; sets `generationLimit`. On WebGL 2 statics are instances too (each instanced static one, each chunk's merged mesh of a material one): they take slots above this maximum where its handle split has room and count against it otherwise (the default 65 535 has none, so `scene.maxInstances` reports 65 535 less the statics). Where that would leave less than half of the maximum, the handle takes more slot bits and the whole maximum stays |
| `jointCapacity` | `1024` | Initial joint matrix capacity |
| `maxLights` | `max(64, initial light count)` | Maximum light slots |
| `shadowCasters` | the tier's (2 or 4) | Spot and point lights that may have shadows ([memory](../../guides/lights-and-shadows.md#shadows)) |
| `mergeStatics`, `chunkSize`, `keepMergedSources` | `true`, `16`, `false` | Static chunk merging, chunk edge (m), retain merged meshes for spawning. On WebGL 2 each merged mesh is drawn as one instance, culled by its own bounds; an editable scene does not merge there |
| `cutoff` | off | `{ size?: { hideBelow, showAbove }, distance?: { hideBeyond, showWithin }, fade? }` (`CutoffDesc`): camera views leave out what is small or far. See [Cutoffs](#cutoffs) |
| `clusterVisibility` | none | Per-view occlusion for cluster instances. See [Cluster LOD](cluster-lod.md) |
| `irradianceGrid` | none | One probe grid or a weighted set of indirect light. See [Global illumination](gi.md) |
| `lightCulling` | `'auto'` | `'auto'` (clustered ≥ 12 local lights), `'flat'`, or `'clustered'`. WebGL 2 `'auto'` also wants `maxLights` named, or content lights, of 12 or more |
| `fog` | none | `{ space?, color?, density? }` enables fog variants and live `scene.fog` |
| `ambient` | off | `{ sky?, ground?, intensity?, direction? }` (`AmbientDesc`): first values of `scene.ambient` (defaults `[1, 1, 1]`, `[1, 1, 1]`, `0`, `[0, 1, 0]`); a negative or non-finite value or a zero direction fails naming the field |
| `environment` | `engine.defaultEnvironment` | A live `Environment` from this engine. `scene.envIntensity` scales diffuse and specular light from it |
| `particles` | none | `ParticleKinds` enables `scene.particles` |
| `volumes` | none | Density boxes (`VolumeDesc`), a list or a record by name. See [Volumetric media](volumes-and-atmosphere.md#volumetric-media). Experimental |
| `reserveVolumes` | `false` | Glass and `volumeFade` materials read volumes [added while the scene runs](volumes-and-atmosphere.md#adding-a-volume-while-the-scene-runs) |
| `materialPairs` | `'all'` | `'all'`, or a list of `[mesh, material]` pairs, each by index or name, that limits which programs the scene makes. See [Programs per material](#programs-per-material) |
| `stretch` | none | Set `stretch: true` on individual meshes or pass `true` here to enable per-axis scale and mirrors on dynamic instances of the meshes given to `createScene`. A mesh that a scene edit adds takes one scale for all axes. Use `'static'` for per-axis placement at load time with uniform-scale spawns. This lets fixed scenes skip unused variants on both backends. Editable scenes retain the full variant set. |
| `groups` | `false` | `true` loads [groups and tags](scene.md#groups-and-tags) with the scene. |
| `lines` | `false` | `true` makes what points and lines draw with (WebGPU pipelines, WebGL 2 programs) while the scene loads and enables `scene.createLines`. See [Points and lines](scene.md#points-and-lines) |
| `lineHooks` | none | Names of `hooks` whose `fn vertex` the sets of `createLines` may use. Needs `lines`. See [Point and line hooks](shaders-and-hooks.md#point-and-line-hooks) |
| `pickUv` | `true` | `false` keeps no uv0 in the picking copies, and `MeshHit.uv` is 0, 0. From 0.9.0. See [Mesh picking](scene.md#mesh-picking) |
| `hooks` | none | `HookDesc[]`: portable shader hooks the scene's materials may name (`MaterialDesc.hook`). See [Portable shader hooks](shaders-and-hooks.md#portable-shader-hooks) |
| `shaders` | none | `ShaderDesc[]`: custom material definitions the scene's materials may name (`MaterialDesc.shader`). See [Custom material definitions](shaders-and-hooks.md#custom-material-definitions). WebGL 2 draws each with its `compat` stand-in |
| `hookShared` | none | `{ textures?, values? }` that every hook of the scene shares. From 0.9.0. See [Portable shader hooks](shaders-and-hooks.md#portable-shader-hooks) |
| `screen` | none | One [screen hook](shaders-and-hooks.md#screen-hooks) (`ScreenHookDesc`), or from 0.9.0 a [list of screen passes](shaders-and-hooks.md#screen-pass-lists) (`ScreenPassDesc[]`), on WebGPU and WebGL 2 |
| `screenParams` | none | Values of the screen hook's parameters by name: a number for an `f32`, 2–4 numbers for a vector; 0 where unset. Change them with `scene.screen.params` |
| `editable` | `false` | `true` keeps what scene edits need and enables `scene.edit()`. See [Scene edits](scene.md#scene-edits). A scene that is never edited draws as it would without the option |
| `instanceFields` | none | Named floats every instance carries beyond `user`, in order: `{ name: 'f32' \| 'vec2f' \| 'vec3f' \| 'vec4f' \| { type, default? } }`, the last one an `InstanceFieldDesc`, 16 floats at most, each field inside one `vec4f`. `AddOptions.params`, statics and `object.params` set them, and [hooks](shaders-and-hooks.md#portable-shader-hooks) read them, on both backends. With `stretch` too, each instance takes one more `vec4` on the GPU for its ratios |

Capacity options accept whole numbers. `maxInstances` must be positive, and the initial capacities may be zero. Unknown quality tiers and light-culling modes throw an `EngineError`.

## Programs per material

A scene draws a material with one program for each kind of mesh: static or skinned, with or without vertex colours, morph targets and a second UV set. By default (`'all'`) every material gets a program for every kind the content has, so any mesh takes any material. In one game 57 materials on four kinds of meshes made 228 programs, of which 52 drew.

With a list the scene makes programs only for what it places: every mesh's own materials, the material overrides of its statics, and the pairs you name. So `[]` means "only what is placed". Name a pair for a material that you give to a mesh later, with `add`, `setMaterial`, `selectVariant` or a prefab.

```ts
const scene = await engine.createScene(content, { materialPairs: [['crate', 'soot'], ['man', 'wet']] });
```

A program belongs to a material and a kind of mesh, so another mesh of the same kind takes the material too. A pair without a program throws at the call, which names the mesh, the material, the kind and the pair to add. Nothing is compiled late. A name that two meshes or two materials share is refused; use the index.

In an editable scene an edit makes programs for the own materials of the meshes it adds, the overrides of the statics it places, and the pairs that `SceneEdit.materialPairs` names. A material that an edit adds gets none until a mesh, a static or a pair asks for it.

A second visit to a page takes its programs from the browser's cache. To measure what the option saves at a first visit, use a new browser profile. On Linux, also clear the graphics driver's shader cache.

## Cutoffs

```ts
const scene = await engine.createScene(content, {
  cutoff: {
    size: { hideBelow: 4, showAbove: 6 },          // height in output pixels
    distance: { hideBeyond: 120, showWithin: 110 }, // world units
  },
});
```

Give `size`, `distance` or both. Each pair needs a gap: `hideBelow < showAbove` and `showWithin < hideBeyond`. Between the two numbers an object stays as it was, so it does not flicker at the limit. Every camera keeps its own state, and a new object starts visible.

Size is the height a bounding sphere projects to in output pixels of the view, so dynamic resolution and the render scale do not change what is drawn. Distance runs from the camera to the sphere.

### Fading instead of popping

From 0.9.0, `fade: true` makes each pair the two ends of a fade. A part is whole at `showAbove` or `showWithin`, gone at `hideBelow` or `hideBeyond`, and between them loses its pixels by an ordered dither. The pattern is fixed to the screen, so it holds still under temporal antialiasing. There is no gap to stop flicker, since there is no step.

The fade is measured for each drawn mesh, from the sphere around its box. Shadows do not fade, because shadow views are not cut. It does not reach the materials of `SceneOptions.shaders`, so `createScene` refuses the two together.

Cutoffs apply to camera views only. Shadow views and picking still see hidden objects. A dynamic instance is judged alone, by its cull sphere.

On WebGL 2 so is a static instance (a chunk's merged mesh is one instance). That is work for the CPU, [about 1.3 ms a frame](../../development/measurement-tracks.md#cutoffs-and-their-fade-2026-12-29) for 100,000 statics on a desktop processor. On WebGPU statics are drawn by chunk, so a chunk is hidden only when the sphere around its whole box is past the threshold; the two backends therefore hide statics at different points. A removed or hidden instance is in neither `stats.visibleItems` nor `stats.culled`.

## Fog

`FogDesc.space` selects when the scene mixes exponential-squared fog. The default `'hdr'` uses scene-linear RGB and mixes before exposure and tone mapping. Use `'srgb'` to match the fog order of three.js `WebGLRenderer`; it turns off bloom and auto exposure ([Match three.js fog](../../guides/fog.md#match-threejs-fog)). Supply the displayed RGB components in `[0, 1]`.

```ts
const scene = await engine.createScene(content, {
  fog: { space: 'srgb', color: [0.8, 0.9, 0.96], density: 0.02 },
});
```

In `'srgb'`, the renderer applies manual exposure, tone mapping and sRGB conversion to each fragment, then mixes the fog and blends transparent layers. `MaterialDesc.fog: false` exempts a material from fog. Bloom and automatic exposure operate on HDR scenes. Use `scene.clearColor` in scene-linear RGB in either mode.

The scene's fog space is set at creation. Write `scene.fog.color` and `scene.fog.density` to update the next frame. Density is per meter along the camera's view axis, measured from the camera position under either projection, and defaults to zero. The default HDR fog color is the default clear color. The default sRGB fog color uses that clear color with Neutral tone mapping and exposure 1.
