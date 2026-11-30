# Zorza.js — architecture contract

> **In this repository so far:** core, the GPU layer, rendering with shadows, clustered lights and post-processing, the shaders, the scene helpers, asset packs and the glTF packer, animation, audio, input, instance lifecycle and attachments (§15), anchors for HTML interfaces (§16), the tools, the example pages and the benchmark suite (`bench/`). Physics (§12) has not landed yet, so the physics comparison in `bench/` measures only the other engines for now, and sections 16 (apart from its anchors) to 20 describe planned modules.

This file fixes the conventions every module must share and says how the parts fit. If code needs to deviate, change this file in the same change and say so.

## 1. Ground rules

- **Game-agnostic.** Nothing in this repository knows about a particular game, art source or scene. Content preparation that is specific to a game (decimating models, rigging, retopology) lives with that game; the engine's input is standard glTF. A feature belongs here only if a second, different game would use it unchanged.
- **Faster than the alternatives, measurably.** Every design choice is judged against the benchmark scenes in `bench/`, which run the same content in three.js, Babylon.js and PlayCanvas.
- **Zero dependencies.** No npm packages, runtime or dev. Node 24+ runs `.ts` directly; the browser gets type-stripped ES modules. Competing engines appear only inside `bench/`, which downloads them; they are never committed.
- **Erasable TypeScript only:** no `enum`, `namespace`, constructor parameter properties or decorators. Relative imports end in `.ts`.
- **WebGPU first, with a planned compatibility tier.** The renderer is designed for WebGPU and that is the only backend today. A reduced WebGL2 compatibility tier is planned for browsers without WebGPU: the same game code and packs, the core image (PBR, instancing, skinning, shadows, bloom), no features that need compute shaders, and no performance promises. Do not write WebGL code until that work is scheduled, but keep it possible: **the base path of every new feature must work without compute shaders** (compute may power an optional faster or richer variant), and shader declarations stay generated from the binding and struct tables rather than typed by hand.
- **Opaque canvas, with a transparent one planned.** The canvas is configured with `alphaMode: 'opaque'` (`src/gpu/gpu.ts`). A transparent canvas, for a scene composited over page content, is planned beside the compatibility tier and not scheduled. From the code, it takes: a scene colour with alpha, so `rgba16float` even where `rg11b10ufloat` is renderable (that format has no alpha channel), at twice the bytes per pixel; a main pass cleared to alpha 0 instead of `Scene.clearColor` at alpha 1 (the forward shaders already write coverage: alpha 1 from opaque and mask fragments, premultiplied colour and alpha from blended ones, blended with `one, one-minus-src-alpha` on both channels); an output pass that, instead of writing alpha 1, divides colour by alpha before exposure, tone mapping, sRGB encoding and the LUT (none of them is linear, so none can run on premultiplied colour), multiplies by alpha after them, scales grain and dither by alpha so an uncovered pixel stays exactly zero, and writes to a canvas configured `'premultiplied'`; bloom, which carries no alpha, then adds its glow as colour of alpha 0, brightening the page behind; auto exposure meters the bloom chain, where an uncovered pixel cannot be told from a black one, so it must take coverage from the scene colour and meter covered pixels only; and depth of field, whose half-resolution targets hold the circle of confusion and the blend weight in alpha, needs coverage carried beside them or stays off. The rule: an opaque canvas stays exactly as it is, with the same formats, the same pipelines and the same picture; the transparent configuration is chosen when the engine is created and costs only where it is chosen.
- **No allocation in the frame loop.** No object, array, closure or string creation per frame in steady state. Math writes into `out` arguments. State lives in typed arrays sized at load. Allocation is fine at load time and on resize.
- **No shader compilation after load.** Every pipeline is created with `createRenderPipelineAsync` before the first gameplay frame.
- **Fail at load, not in the frame.** Validate inputs when loading; the frame loop assumes valid data.
- Code and comments in English. Comments explain constraints and reasons, not what the next line does.
- Files are `lower-kebab-case.ts`. Tests are `test/<area>/<name>.test.ts`, run with `node --test`.

## 2. Conventions

| Topic | Convention |
| --- | --- |
| Units | metres, seconds, radians |
| Handedness | right-handed, **+Y up, −Z forward** (same as glTF, so assets need no conversion) |
| Matrices | column-major `Float32Array(16)`, column vectors, `mat4.mul(out, a, b)` computes `a · b` |
| Transforms on the GPU | instances: position + uniform scale and a unit quaternion (two `vec4`, 32 B); joints: 3×4 (three rows of `vec4`); uniform scale assumed for normals |
| Clip space | WebGPU NDC, z in `[0, 1]`, **reverse-Z** with an infinite far plane: near maps to 1, far to 0 |
| Depth | `depth32float`, cleared to 0, compare `greater-equal` |
| Winding | counter-clockwise front faces, back-face culling unless the material is double-sided |
| UV | glTF convention, origin top-left; no flip anywhere |
| Tangent space | MikkTSpace-compatible; `bitangent = sign · cross(normal, tangent)` |
| Normal maps | +Y (green up) as in glTF; shaders read `xy` and reconstruct `z` |
| Colour | shading in linear scene-referred HDR; base colour and emissive textures are sRGB; everything else linear |
| Quaternions | `[x, y, z, w]` |

## 3. Module map and ownership

```
zorza.js/
  src/
    core/      math, pools, clock, events, asserts, the handle shape
    gpu/       device, capabilities, resources, pipeline and bind-group caches
    render/    frame passes, materials, lights, draw lists, instancing, stats
    scene/     cameras, attachments (the flat transform hierarchy), the removal flush
    anim/      skeletons, clips, layers, state machine, IK, springs
    asset/     pack format + reader, streaming loader, texture upload
    physics/   3D rigid bodies, collision, constraints, queries (see §12)
    audio/     sounds, sprites, voices, buses, spatial audio, music, dialogue (see §13)
    input/     pointer, keyboard, ray picking
    fx/        particles, fire, light shafts
    ui/        anchors for HTML interfaces (world-anchored DOM), profiler overlay
    engine.ts  public entry point
  shaders/     WGSL as TypeScript modules (see §6)
  tools/       build.ts, serve.ts, shot.ts, pack.ts, typecheck.ts
  bench/       the same scenes built in this engine and in competing engines
  examples/    viewer/ and other test pages
  test/
```

Dependency direction: `core` ← `gpu` ← `render` ← `engine`; `asset`, `anim`, `physics`, `audio`, `input` depend on `core` only (plus `gpu` for uploads). `physics` and `audio` are usable on their own, without a renderer; `tools/` never imports browser-only modules, and `src/` never imports `node:` modules. The pack **format** module (`src/asset/pack-format.ts`) is pure and shared by the runtime reader and the Node writer; the clip compressor (`src/anim/compress.ts`, a load-time and packer module, never on the frame path) imports its quantisers so encoder and reader agree bit for bit. The rest of `anim` imports `asset` with `import type` only. `src/asset/pack-reader.ts` returns the renderer's content records, so it imports `src/render/content-types.ts` with `import type` only (erased at build, no runtime dependency). `src/scene/attachments.ts` and `lifecycle.ts` work on the renderer's dynamic set (they import `render/dynamic-draws.ts`) and read animation instances through a structural type; `src/ui/anchors.ts` depends on `core` only and reads the scene through structural types; `engine.ts` runs both.

## 4. Math (`src/core/math/`)

- Namespaced modules in the gl-matrix style: `vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, plus `aabb`, `ray`, `color`.
- Signature shape: `fn(out, a, b?) → out`. Nothing allocates except explicit `create()` helpers meant for load time.
- `mat4.perspectiveReverseZ(out, fovY, aspect, near)` is the only perspective projection the renderer uses (camera, spot and point-light shadows). Cascaded shadows use the reverse-Z orthographic projection `orthoReverseZ` in `src/render/shadow-math.ts` (near → 1, far → 0).
- Angles in radians, quaternions normalised by the caller unless the function name says otherwise.

## 5. GPU layer (`src/gpu/`)

`createGpu(canvas, options)` resolves to an object holding the `GPUDevice`, the canvas context, the presentation format, and a `caps` record derived from adapter features:

| Capability | Source feature | Used for |
| --- | --- | --- |
| `bc` | `texture-compression-bc` | BC7/BC5 textures |
| `astc` | `texture-compression-astc` | ASTC textures |
| `etc2` | `texture-compression-etc2` | fallback compressed format |
| `timestampQuery` | `timestamp-query` | per-pass GPU timings and dynamic resolution |
| `hdrCompact` | `rg11b10ufloat-renderable` | scene colour in `rg11b10ufloat` instead of `rgba16float` |
| `floatFilter` | `float32-filterable` | float lightmaps and probes without manual filtering |

Rules:
- Request every optional feature the adapter offers from the table; never require one.
- Pipelines and bind-group layouts go through a cache keyed by a stable string; creation is async and finishes before the first frame.
- Uncaptured GPU errors are reported through one engine-level error callback and counted in stats; they are never swallowed.
- **Ownership.** Every buffer, texture and query set is created through `src/gpu/resources.ts` into a memory scope that records it with the bytes it added (a test fails on `createBuffer`, `createTexture` or `createQuerySet` called anywhere else). The engine's scope holds what all scenes share: the frame and post uniforms, the environment cube, the 1×1 stand-ins and empty buffers a scene binds when it has no shadows, clusters, lightmaps or probes, the default material textures, the render targets, the bloom and depth-of-field chains, the colour LUT, the auto-exposure state and the timestamp queries. Each scene has a child scope, whose bytes also count in the engine's: its material textures and parameter buffer, mesh buffers, light list, shadow atlases, view and caster-order buffers, cluster buffers, lightmaps, joint buffers and static and dynamic instance buffers, storage that grew included. Shader modules, bind-group and pipeline layouts and pipelines stay in the engine's cache, shared by every scene. Samplers, views, bind groups and bundles have no `destroy()`: they are collected once nothing references them, and when a scene is released the renderer drops the references it held to the scene's bundles and last command buffer. Releasing a scope destroys what it still holds and takes exactly its bytes out of the counters (§10, teardown).

### Bind groups

| Group | Role | Changes |
| --- | --- | --- |
| 0 | **frame**: camera and time uniforms (incl. light-layer intensities), light list (storage, sized at scene build), shadow atlas (`texture_depth_2d_array`, one page per layer) + comparison sampler, environment cube, lightmap array, probe data (reserved), light-cluster grid and light-index list (storage, sized at scene build) | once per frame |
| 1 | **material**: parameter array (storage, one block per material, indexed by the instance's material slot), sampler, base colour, normal, ORM, emissive | per texture set |
| 2 | **draw**: instance records, transforms, joint matrices, draw order (all storage) | per draw list |

Per-draw data is looked up through `instance_index`: `drawOrder[instance_index]` is the instance record, and the record names its transform slot. There are no per-object uniform buffers. Materials that share a texture set share a group 1 bind group, so instances that differ only in factors draw together.

The binding tables live in `src/render/bindings.ts` (and `output-bindings.ts`); the same table produces the bind-group-layout entries and the WGSL declarations. Each stage uses at most 5 storage buffers, inside the default device limit of 8 (§14), so layouts never depend on requested limits.

### Vertex layouts

Exactly two layouts exist, so pipelines stay few.

| Layout | Stride | Attributes |
| --- | ---: | --- |
| `static` | 24 B | `position`: `unorm16x4` (xyz quantised to the mesh AABB, w = bitangent sign 0 or 1) · `normalTangent`: `snorm16x4` (octahedral normal xy, octahedral tangent xy) · `uv`: `unorm16x4` (uv0 xy quantised to the mesh UV range, uv1 xy = lightmap UV) |
| `skinned` | 32 B | the `static` attributes · `joints`: `uint8x4` · `weights`: `unorm8x4` |

Positions and uv0 are dequantised in the vertex shader with a per-mesh scale and offset carried in the instance record; for uv0 the record's scale and offset also hold the scale and offset of the material's texture transform (§8), composed with the mesh's when the record is written. Indices are `uint16` when the mesh has at most 65 535 vertices, else `uint32`.

### Instance data

Split by how often it changes, so per-frame uploads are proportional to what moved:

| Buffer | Per | Content | Uploaded |
| --- | --- | --- | --- |
| `instances` | drawn item (instance × submesh), 112 B | position dequantisation scale and offset, uv0 scale and offset, lightmap scale and offset, tint, transform slot, joint-buffer offset, material parameter slot, flags (bit 0 lightmap, bits 16–23 lightmap atlas), light-channel mask | at spawn (into a reused slot: only if a word changed), and when a tint or material changes (sorted runs, §15) |
| `transforms` | transform slot, 32 B | `(px, py, pz, scale)`, `(qx, qy, qz, qw)` — games write these floats directly | dirty slots only: a few single writes, one range, or sorted runs (§15) |
| `drawOrder` | visible item, 4 B | record index, in draw order | every frame, visible items only |

The renderer owns the exact byte layout in one place (`src/render/instance-layout.ts`) and the shader text is generated from the same constants. Static instances use the same layout with their own buffers (identity draw order); merged static geometry uses an identity transform. Transform slot 0 of the dynamic set is a null instance, never handed out and never visible: removed items point at it (§15).

## 6. Shaders (`shaders/`)

- Each shader is a TypeScript module exporting a WGSL string: `shaders/forward.wgsl.ts` with `export default /* wgsl */ \`…\``. Shared chunks are imported and interpolated. This keeps Node tests and the browser on the same files with no build magic.
- Struct layouts shared with TypeScript are generated from one set of constants, never typed twice.
- Variants are a closed list: `{static, skinned} × {opaque, mask, blend} × {back-face culled, double-sided}` — cull mode is pipeline state in WebGPU, so double-sided doubles the list to 12 base variants, all entry points of one shader module — × the material's **texture set** (which of the base colour, normal, ORM and emissive slots hold a texture; 16 sets, `forward-pipelines.ts`), plus depth-only versions for shadows. The texture set specialises the fragment stage through pipeline-overridable constants (`MAP_*`): a slot without a texture is not sampled, and without a normal map the shading normal is the interpolated one. Three more bits of the texture set (`UVX_NORMAL`, `UVX_ORM`, `UVX_EMISSIVE`; 128 sets) mark a normal, ORM or emissive texture that a texture transform places differently from the material's uv0 (§8). Their variants are compiled from a second module, `forward.placed`: the same text with the placement code spliced in, selected per slot by those three constants, which reads each slot's 2×3 transform from two more blocks per material in the material array. Only a scene with such a material creates that module and those variants; every other variant compiles the unchanged text (`test/render/texture-placement.test.ts`). The engine compiles the 12 base variants of the common glTF set (base colour, normal, ORM) at start-up, overlapping device setup and downloads; `createScene` compiles the variants its content can draw with (each material on each vertex layout of its meshes) while its textures upload, so every pipeline still exists before the first frame. The pipeline cache is frozen at the first frame. A scene built later still compiles the variants it adds while it loads (load work, awaited before `createScene` returns, never inside a frame); any other creation after the first frame is counted in `lateCompiles`, and the example pages fail on it. Optional behaviour is switched with uniform flags when that is cheap.
- Shadow depth variants (`shadow-pipelines.ts`, `shaders/shadow.wgsl.ts`): `{static, skinned} × {opaque, mask}`, 4 pipelines indexed through the forward variant number so the same draw lists replay into them. **Deviation:** shadow casters draw both faces whatever the material's cull mode, so single-sided thin geometry (a wall seen from behind, a ceiling plane) still blocks light; acne is handled by bias, not by culling. Opaque variants are vertex-only. One more pipeline clears a single tile of a page to depth 0 (a full-screen triangle under a scissor). Their layout is `[shadow view (one uniform mat4), material, draw]`, so groups 1 and 2 are the forward ones.

## 7. Rendering (`src/render/`)

The frame is a fixed list of pass modules. Each exports `init`, `resize`, `execute`. In order: animation on the CPU (clip sampling, layers, IK and springs, joint matrices written to one buffer); the shadow views (see Shadows); the main pass in HDR with MSAA (static chunk bundles, then dynamic instances, opaque and mask first, blended far to near; particles will draw here, §18), resolved to the scene colour texture; the post chain; and one full-screen output pass (see Post-processing).

- Scene colour: `rg11b10ufloat` when `caps.hdrCompact`, else `rgba16float`. MSAA 4× on medium and above, 1× on low.
- Material model v1: metallic-roughness PBR (GGX), base colour, normal, ORM (R occlusion, G roughness, B metallic), emissive, alpha mode `opaque | mask | blend`, double-sided flag. Each texture may be placed by a texture transform (`KHR_texture_transform`): where a material's textures share one, it is in uv0 and costs nothing per frame; a normal, ORM or emissive texture placed differently from the material's uv0 is placed in the fragment shader of the variants compiled for it (§6, §8).
- Lights: point, spot and directional lights in a storage buffer sized at scene build (`SceneOptions.maxLights`), each tagged with a **light layer** index (0–7) and a **channel mask**; an instance's light mask selects the channels it receives. Baked lighting is stored per layer; the frame uniform carries one intensity per layer. The fragment shader walks local (point and spot) lights through `lightRange()`/`lightIndex()`, the flat list or a clustered grid (see Clustered lighting). Directional lights are stored with range 0, so the range test skips them in that walk, and are listed in `frame.directional` (up to three) for a loop of their own with no attenuation.
- Static geometry is grouped into **spatial chunks** (a uniform 3D grid, `SceneOptions.chunkSize`, default 16 m). Static meshes placed once are merged per chunk and material at scene build (and, unless `keepMergedSources`, not uploaded a second time); meshes placed several times are instanced, and so are meshes of more than `MERGE_MAX_VERTICES` (16 384) vertices, where one saved draw call is worth less than the load time of re-encoding their vertices (the bench load scene's first frame went from 1.37 s to 0.69–0.75 s, interleaved launches, same image). Each chunk records its own render bundles (opaque + mask, blend) and keeps an AABB; every frame the renderer culls chunk AABBs in one loop over typed arrays and executes only the visible chunks' bundles (blend chunks far to near), in one `executeBundles` call per set bit of their count, from preallocated arrays of 1, 2, 4, … bundles. Nothing depends on a known camera.
- Dynamic instances keep stable record and transform slots while they live (removal and reuse: §15). Per frame: dirty transforms and records are uploaded, opaque and mask items (kept sorted by state key, one segment per key, maintained as instances come and go) are culled by bounding sphere segment by segment: one loop per segment tests every plane and writes the draw order with no branch on the outcome (the plane results are combined through their sign bits, because instances scattered over the view pass and fail in no order a branch predictor can learn), and each segment with anything in view becomes one instanced draw; visible blended items are radix-sorted far to near. Measured on a desktop (Intel i7-12700K, NVIDIA RTX 4070 SUPER, Chrome 148 on Linux; viewer `scene=instances100k`, 42 046 of 100 000 instances in view, three interleaved launches each): the cull took 2.01–2.19 ms per frame with one comparison chain and a run merge per instance, and 0.89–1.26 ms per segment without the branch, with the same draw order, counts and image (the nine viewer scenes are pixel-identical before and after). The same loop under Node on that scene's motion costs 6.8–8.0 ns per instance wherever the camera points (42 %, 37 %, 33 %, 26 %, 8 % or all of the instances in view, or all of them behind the last plane), against 11.6–16.7 ns before. It loses in one measured case: when the first plane alone rejects every instance, the comparison chain stopped after one plane (5.5 ns) and the branch-free loop still tests five (6.8 ns). **Not measured on Apple silicon:** the form was chosen on x64 V8, where a conditional (`? 1 : 0`) and `Math.min` both compile to branches (16–17 ns per instance on the scattered set); compare both forms on the reference machine before relying on these figures there. The cull sphere, which the shadow views use too, is centred on the instance origin with radius (|c| + r) × the instance scale, where c is the centre of the mesh's box and r half its diagonal; the box is `MeshDesc.boundsMin/boundsMax` when given (a skinned mesh whose clips carry it out of its bind pose, §8), else the dequantisation box. The far-to-near sort of blended items is stable and the blend list is kept in slot and then submesh order, so items at one distance draw in that order whatever spawns and removals came before: one instance's submeshes, which always tie, in the mesh's submesh order, and two instances at one distance by slot. Before, removals from the middle of the list and appends at its end left that order to history: a fresh set drew an instance's geometry 1 then 2, the same scene after an unrelated removal and slot reuse 2 then 1. The list is sorted again in the next prepare only after it went out of that order (an item listed after a later slot's, a removal from its middle, a rebuild). A removed instance's items stay in the list ordered by the slot they belong to (the transform slot their records name, which a removal does not clear), so a slot reused by its own kind finds them in place and nothing is sorted. Under Node on 60 000 blended items (40 000 of 50 000 instances, half of them with two blended submeshes; Intel i7-12700K, Node 26, the desktop in use, load average 4.5–5.8, old and new builds alternating, five launches each), the blended part of the prepare took 1.13–1.21 ms before and 1.13–1.22 after with nothing spawned; 1.13–1.21 and 1.16–1.23 with 1 000 blended instances a frame removed and spawned again as their own kind in the next frame, after one sort while removed items were listed (the list was sorted in 2 of 260 frames); and 1.24–1.28 and 1.90–2.12 when they come back as the other kind, which sorts the list every frame. Instance, joint and record storage grows by reallocation only when spawning finds no free slot, item or joint range, never in the frame loop.
- Tone mapping: Khronos PBR Neutral by default, selectable (see Post-processing).

### Shadows

`shadow-maps.ts` (runtime), `shadow-math.ts` (pure, tested), `shadow-pipelines.ts`, `shaders/shadow.wgsl.ts` (casters, tile clear and copy), `shaders/shadow-sample.wgsl.ts` (lookups).

- **Views.** A shadowed spot light owns one view, a point light six (cube faces, each a perspective projection slightly wider than 90° so the filter kernel never leaves its tile), and the first shadowed directional light one per cascade. Views are assigned at scene build to the lights whose `LightDesc.castShadows` is set, in light order, up to the tier's `shadowCasters` spot/point lights and `shadowCascades` cascades, at most `MAX_SHADOW_VIEWS` (32). A light keeps its views for the scene's lifetime; `light.info.z` holds the first view + 1. `setLight` may turn its shadows off and on again but cannot give shadows to a light that had none at build, nor change a shadowed light's kind.
- **Atlas.** `depth32float`, a 2D array of square pages of side `knobs.shadowMapSize`; each view is a power-of-two tile (`ShadowDesc.resolution` × page side, default 1 for spots and cascades, 1/2 for cube faces) packed largest first in Morton order (`allocateAtlas`). Pages rather than one large texture because a render pass on a tile GPU loads and stores its whole attachment: a frame that updates one view touches one page. The frame uniform carries per view the world → atlas-page matrix (tile placement baked in), the tile's clamp rectangle and the page, texel size and biases.
- **Static cache.** A second atlas with the same layout holds static casters only. A view's static depth is re-rendered when the view moves (any light move, or `ShadowDesc.moveThreshold` metres; a cascade re-fit) and otherwise kept. Each chunk records **one** depth bundle (`recordShadowBundles`) that binds a single "current view" uniform; `copyBufferToBuffer` fills it from the view's slot before each cache pass, so one bundle per chunk serves every view (bundles bake their bind groups). Chunks are culled per view with `cullChunks` plus the light's range.
- **Per frame.** A view is updated only when its static depth changed, or a dynamic caster in its volume moved, appeared, disappeared, animated or is alpha-tested against another tint alpha (moves are compared against the last transform seen, so `setTransform` with unchanged values does not count; spawns, removals, visibility and tint-alpha changes bump `DynamicSet.epoch`; a spawn into a reused slot always counts as moved, and so do a caster that is shown and a mask caster given another tint alpha; written joints mark skinned casters). A view asks only the casters it keeps whether they changed, and otherwise compares their number, so every caster that enters a view is marked in the frame it enters: when one caster leaves a view and another enters it in the same frame with the count unchanged, the one that entered refreshes the view. Before shown casters were marked, a caster moved out of a view while a hidden one was shown in it, with equal counts, left the view as it was: it kept the shadow of the caster that had gone and lacked the shadow of the one shown (reproduced under Node on the commit that brought the shadow cache and on every later one tried); a mask caster given another tint alpha was missed the same way. A removed or hidden caster's bounding sphere is also tested against every view, and a view it touched is refreshed; more than 64 such casters in a frame, or one that also moved that frame, refresh every view. Since shown casters are marked, the spheres decide no case the tests or `examples/lifecycle` `mode=shadow` construct: with them switched off (`ShadowSystem.trackRemovals`) every case is still refreshed, and a Node run of 600 frames of one or two random changes refreshed exactly the 706 views whose casters changed, against 708 with them. Its page is then refreshed: the cached page is copied whole into the live page (`copyTextureToTexture`, which copies depth textures only as whole subresources, so whole array layers), and one pass loads it and draws the dynamic casters of every active view on the page, each culled to its view. A view that did not change redraws the caster list and draw order it built at its last update, which stay valid because none of its casters moved. The first design rewrote each tile with a full-screen triangle that loads the cached texel and writes `frag_depth`. In interleaved runs on the reference tile GPU it cost more than re-rendering the static casters (shadow pass 2.6 vs 0.4 ms in `scene=shadows`, 0.9 vs 0.3 ms in `scene=sun`, at 1080p), so the blit replaced it. Whether the blit beats re-rendering depends on how heavy the static casters are: it moves about 16 MB per refreshed page (copy, load, store) instead of rasterising them. Final design, same build, interleaved, 3 runs at 1080p (load average 5–7): GPU frame span cached vs `shadowcache=0` was 5.29 vs 5.10 ms (`scene=shadows`) and 3.98 vs 4.12 ms (`scene=sun`). That is within noise, so on these light static scenes the GPU saving is not established. Shadow draws per frame were 29 vs 119 and 4 vs 326, renderer CPU 0.090 vs 0.119 ms in `scene=sun`, and views that did not change encode no pass at all. `ShadowDesc.moveThreshold` 0.2 m on the moving key light of `scene=shadows` cut static re-renders over the run from 436 to 30 (hit rate 0.887 → 0.992). A per-view choice (re-render when a view's static casters are cheaper than a page copy) is a possible refinement. After 150 frames of motion in `scene=shadows`, and 900 in `scene=sun`, the image is bit-identical to rendering every view from scratch (`shadowcache=0`). Views of lights that contribute nothing or whose range misses the camera frustum are skipped. A view with nothing to do costs no GPU work and a few comparisons of CPU.
- **Casters** draw both faces with a slope-scaled bias towards far (negative under reverse-Z, `SHADOW_SLOPE_BIAS`). Static and spawned instances can opt out (`castShadows: false`); non-casting statics go to chunks of their own. Blended materials never cast; mask materials alpha-test. Each view culls the dynamic casters in the form of the opaque cull above: one loop per state segment with no branch on the outcome, a local light's range as one more sign (`sign-bits.ts` holds the scratch the two culls share), one draw per segment that kept anything, and a second pass over the kept casters, stopping at the first that changed, to decide whether the view is refreshed. Measured on a desktop in use (Intel i7-12700K, NVIDIA RTX 4070 SUPER, Chrome 148 on Linux, load average 3–6; `examples/lifecycle` `mode=churn&image=0`, 50 000 instances under a sun with three cascades, three alternating launches of the builds before and after): shadow preparation fell from 3.6–3.8 to 2.1 ms per frame, both where 2 000 instances are rewritten and where they are despawned and spawned, and engine CPU from 6.6–6.8 to 5.1–5.3 and from 7.1–7.3 to 5.5–5.7 ms, with the same draws and order in every view (300 frames against the old loop under Node) and the same image (`scene=shadows` and `scene=sun` pixel-identical). Under Node on such a field shadow preparation costs 7.9–8.2 ns per item and view for a cascade and 10.4 with a local light's range, against 13.7–13.8 and 18.2–18.4 before with the list in no spatial order and 10.2–10.5 and 10.1–10.2 with it in grid order; a local light over a list in spatial order is the one measured case that loses (10.3–10.4 ns). **Not measured on Apple silicon.**
- **Receivers** offset the lookup position by `normalBias` texels along the geometric normal and `depthBias` texels towards the light, scaled by the texel's world size at the receiver (constant per cascade, proportional to distance for spot and point lights). Filtering is a 5×5 tent-weighted PCF from 9 bilinear comparison taps (Castaño 2013) with `textureSampleCompareLevel` (the light loops are non-uniform control flow); taps are clamped to the tile.
- **Cascades.** Practical split scheme (`split` between uniform and logarithmic), `distance` from the camera, fitted to the bounding sphere of each camera slice (radius independent of camera rotation). The box centre is snapped in light space to a grid of 1/8 of its width, a whole number of texels: the texel grid never moves by a fraction of a texel, and the matrix stays bit-identical until the centre crosses a grid line, so cached static depth survives small camera moves. The box is widened by one grid cell so the slice always fits. The depth range extends back to the scene's static bounds along the light (+20 m), so casters between the light and the slice are inside it and survive near-plane culling. Cascades are chosen by view depth, the last `blend` fraction of each is cross-faded into the next, and the last fades out to unshadowed at `distance`.
- **Timing.** All shadow passes of a frame are timer slot 2 (first begin → last end); the slot's bit is set in `timer.frameMask` only on frames that encode a shadow pass.

### Clustered lighting

`cluster-grid.ts` (pure, tested against brute-force sphere sampling) and `cluster-lights.ts`.

- A fixed grid of 16 × 9 screen tiles × 24 logarithmic depth slices (0.5 m to the farthest light extent, the last slice open-ended for the infinite far plane). Fixed so the two buffers (group 0 bindings 8 and 9, captured by bundles) are sized once at scene build: per-cell (first, count) and the light-index list, the larger of 64 entries per light of capacity and 16 per cell (55 296 entries, 216 KiB, at the minimum: a few lights near the camera each cover most of the grid).
- Built on the CPU every frame with enough local lights (no compute shader: this is the base path §1 requires; a compute builder could only be an optional variant behind a knob, producing the same lists and so the same image), in one allocation-free pass over the lights: for each slice a light's sphere touches, the screen rectangle bounding its largest cross-section seen at the slice's two end depths (conservative, since x/z is monotonic in z), then a stable counting sort by cell. Lights stay in ascending index order inside a cell, so the clustered walk sums in the same order as the flat loop (the images are bit-identical). Bounds are padded so float differences between CPU and GPU never drop a light.
- Only the changed span of each buffer is uploaded (nothing when lights and camera are still). On overflow the frame shades with the flat loop, `clusterOverflow` counts the dropped pairs, and clusters are not tried again for 30 frames.
- A light is bounded by a sphere: its range for point lights, and for spot lights the smallest sphere around the cone (Wronski, "Cull that cone"), which holds every point where the spot term is nonzero, so the walks still agree exactly.
- The fragment finds its cell from `@builtin(position)`: tile = position · dims / `frame.viewport` (the rendered sub-rectangle, so dynamic resolution works unchanged), view depth = `near / position.z`.
- `SceneOptions.lightCulling` (also `Scene.lightCulling` at run time): `'flat'`, `'clustered'`, or `'auto'` (default), which clusters from `CLUSTER_THRESHOLD` local lights. The choice is a uniform branch, not a pipeline variant.
- Same build, interleaved, 1080p: `stress` (12 lights, two long spots, about 10k pairs) took 6.90 ms of GPU frame clustered vs 8.25 ms flat for a 0.056 ms build, and `instances100k` (13 lights of 60–400 m range, about 12k pairs) 12.30 vs 12.77 ms for 0.072 ms.
- Threshold, measured with `scene=lights500&lights=N` (GPU frame span, median of 2 runs on the shared reference laptop): flat vs clustered at 4/8/16/32/64/128 lights was 2.8/3.8/4.7/6.0/7.7/11.4 vs 2.8/2.9/2.4/2.9/3.1/2.7 ms at 1920×1080 and 3.1/3.5/5.0/7.1/11.2/21.0 vs 3.8/4.2/4.2/3.6/2.8/4.7 ms at 2560×1664. The curves cross between 4 and 8 lights at 1080p and between 8 and 16 at 1664p, so `CLUSTER_THRESHOLD` is 12. The CPU build costs 0.02–0.03 ms at that size and 0.21–0.26 ms for 500 moving lights. At 500 lights the clustered walk is 3.7 vs 33.4 ms at 1080p; at 1664p the flat loop could not render 300 frames in the run's time limit, clustered took 5.0 ms.

### Post-processing and internal resolution

After the main pass the post chain (`post-chain.ts`) runs: scene depth resolve and depth of field when depth of field is on, then bloom and auto exposure. The single full-screen output pass grades the result. A game controls everything through one plain record, `engine.post` (`PostSettings` in `post-settings.ts`). It writes fields at any time and the next frame applies them. Effects the tier's knobs do not allow are ignored.

| Field | Default | Effect |
| --- | --- | --- |
| `toneMapper` | `'neutral'` | `'neutral'` (Khronos PBR Neutral), `'aces'` (Hill's ACES fit, as published: darker midtones than Neutral), `'agx'` (AgX base, minimal polynomial fit), `'none'` |
| `bloom`, `bloomRadius` | 0, 0.7 | energy-conserving mix towards the blurred scene (0 = no bloom passes at all); share of the wider blur levels |
| `lutStrength` | 1 | blend of the 3D colour LUT. The LUT is neutral and skipped until `engine.setColorLut(lut)`; helpers `generateLut`, `lutFromStrip`, `lutFromImage`, `neutralStrip` |
| `vignette`, `grain`, `grainSeed`, `dither` | 0, 0, −1, 1 | corner darkening; monochrome midtone grain (seed −1 advances every frame); triangular dither in 8-bit steps |
| `autoExposure`, `exposureCompensation`, `autoExposureMin`/`Max`, `adaptBrighter`/`Darker` | off, 0, −4/+4 EV, 3/1 per s | metered exposure multiplying `Scene.exposure` |
| `depthOfField`, `focusDistance`, `aperture`, `maxBlur` | off, 5 m, 0.05 m, 0.02 | thin-lens depth of field; `aperture` is the entrance-pupil diameter, so the blur grows as the field of view narrows; `maxBlur` is a fraction of the image height |
| `dynamicResolution`, `targetGpuMs`, `renderScale`, `sharpen` | off, 14, 1, 0.5 | hold the GPU budget by scaling the internal resolution; fixed scale when off; contrast-adaptive sharpening while upscaling |
| `debugRamp`, `passRepeat` | off, 1 | test aids: HDR ramps instead of the scene; encode the post passes N times (same image, except that auto exposure adapts once per repetition), so one execution's GPU cost is measurable on a busy machine (viewer `repeat=N&ab=passRepeat`) |

- **Off means off.** Every effect is a flag bit in the post chain's own uniform buffer (`PostStruct`), never a pipeline variant. A disabled effect runs no pass, and with every effect off the output is bit-identical to the output pass before the post chain existed. Defaults keep only tone mapping and dither, as before.
- **Bloom** (`bloom-pass.ts`, `shaders/bloom.wgsl.ts`): 13-tap downsamples (Jimenez 2014), the first one Karis-weighted per 2×2 box so sub-pixel highlights do not flicker, and 3×3 tent upsamples blended in place with the blend constant. Each level becomes `(1 − radius) · own + radius · wider`, so the level weights sum to one. The chain lives in canvas space at `canvas / bloomDivisor`, `bloomMips` levels deep, in the scene colour format. Only its first downsample reads the dynamic-resolution sub-rectangle.
- **Output pass order:** scene tap (bilinear, plus CAS sharpening in a reversible tone-mapped space when upscaled) → depth-of-field composite (premultiplied, 3×3 tent) → bloom mix → vignette → exposure (manual × automatic) → tone map → sRGB → LUT (display-referred, half-texel mapping) → grain → dither.
- **Auto exposure** (`post-exposure-pass.ts`) meters the smallest bloom level on a 16×16 centre-weighted grid as mean log2 luminance. It adapts on the GPU, in a 16-byte storage buffer written by one fragment invocation, so there is no readback.
- **Depth of field** (`post-dof-pass.ts`, tiers with `depthOfField`) runs at half canvas resolution: a prefilter (colour plus signed circle of confusion from the nearest of 2×2 depths), 16×16 tiles of foreground reach, and a golden-angle gather. The gather uses about 1.5·r² samples, capped by `dofSamples`. A sample counts only when its own disc covers the pixel, and a sample behind the centre is limited to the centre's blur, so blurred background never smears over in-focus foreground. With reverse-Z infinite-far depth `d = near / distance`, the shader computes `CoC = K · (1 − (focus / near) · d)`, which is finite for the sky.
- **Shared scene depth** (`targets.ts`): `targets.sceneDepthView`, a single-sample `depth32float` view, valid for the frame when `targets.sceneDepthValid`. With MSAA it is resolved by `post-depth-pass.ts`, keeping the **nearest** sample, not sample 0: an edge pixel's resolved colour contains the foreground, so its depth must too. Without MSAA it is the depth target itself. The main pass stores its depth only on frames that need it: the renderer sets `fpass.depth.depthStoreOp`. The depth target is created bindable only on tiers with `depthOfField`.
- **Dynamic resolution** (`post-dynres.ts`): targets are allocated once at `canvas × maxRenderScale`, and the scene is drawn into the top-left sub-rectangle. Every scene-space pass calls `setSceneViewport(pass, targets)`, the forward pass included, and every reader maps uvs through the post uniform's per-axis scale and clamps to the last rendered texel. Changing the scale therefore allocates nothing, creates no pipeline and invalidates no bind group. Measured against natively sized targets at 70 % on the stress scene (paired runs on a shared Apple M-series GPU), the sub-rectangle costs 0–0.7 ms more GPU time per frame. Part of that is the clear and resolve outside the rectangle, and part the output pass at full canvas size. A reallocation would instead cost an allocation hitch and bind-group rebuilds on every change, so the sub-rectangle stays. With timestamps, the controller reads the GPU frame span. Each readback is tagged with the scale its frame used, so stale samples are ignored. It models cost ∝ scale², aims at 0.9 × target, and holds anywhere in [0.8, 1] × target. Steps are 0.025, downward after 3 consecutive over-budget samples, upward after 30 under-budget ones, and a scale that was over budget stays blocked for a while. Without timestamps it watches the rate of missed display refreshes. A miss is a frame longer than 1.5 × max(target, refresh period), and the refresh period is assumed to be no slower than 60 Hz. It steps down 0.1 on sustained misses and probes 0.05 upward after 120 clean frames. A probe that fails is blocked for twice as long each time. The scale stays inside `[minRenderScale, maxRenderScale]`. With `dynamicResolution` off, `renderScale` (default 1) is used, capped at `maxRenderScale`, so the low tier renders at 85 % by design. The canvas, and any DOM UI over it, stay at native resolution.
- **Frame uniform:** `viewport` is the rendered sub-rectangle (fragment `position.xy` lies in it), `output` is the canvas, and `exposure.w` is the render scale. `post` mirrors bloom, dither and the tone mapper for reference; the output pass reads the post uniform instead.
- **GPU timer slots:** 0 main, 1 output, 2 shadows, 3 bloom and auto exposure, 4 depth of field, 5 depth resolve. A pass that does not run in a frame must not set its bit in `timer.frameMask`. Unwritten query slots resolve to zero or stale values, and the mask keeps them out of the pass times and the frame span.
- Stats: `renderScale`, `renderWidth`/`renderHeight`, `renderScaleMin`, `renderScaleChanges`; `gpuMs` and `gpuPassMean` have `bloom`, `dof`, `depth`.

### Quality tiers

`low | medium | high | ultra` select a plain record of knobs (MSAA samples, shadow map size, shadow casters, bloom mips, depth of field on/off, internal resolution range, texture size cap). Code reads knobs, never tier names.

Shadow knobs (**changed meaning**: `shadowMapSize` was the side of one atlas texture, it is now the side of an atlas page = one full-resolution view): low none; medium 512, 2 shadowed spot/point lights, 2 cascades; high 1024, 4 lights, 4 cascades; ultra 2048, 4 lights, 4 cascades. Each page costs `side² × 4` bytes twice (live and cache): 8 MiB per page on high, 32 MiB on ultra. Measured atlases: `scene=shadows` (3 spots + 1 point light, 5 pages) 40 MiB on high and 160 MiB on ultra; `scene=sun` (4 cascades) 32 MiB on high and 128 MiB on ultra; `ShadowDesc.resolution: 0.5` brings `scene=shadows` on high to 24 MiB.

Post knobs: low 4 bloom levels from quarter resolution, scale 0.6–0.85; medium 5 levels from half resolution, 0.7–1; high 6 levels, depth of field (up to 32 gather samples), 0.75–1; ultra 6 levels, depth of field (up to 64 samples), 0.85–1. Depth of field is off below high.

### Stats and the test harness

The engine keeps one preallocated stats record (`src/render/stats.ts`), updated every frame: CPU ms per system for the last frame (`cpuMs`) and as a mean over the last 240 frames (`cpuMean`: update, frame, transforms, cull, sort, drawList, encode, render, total — means, because `performance.now()` is coarsened to 0.1 ms in a page that is not cross-origin isolated), GPU ms per pass and frame span (when `timestampQuery`; passes overlap on tile GPUs, so `gpuMs.total` is first-begin to last-end), draw calls issued versus total (`staticDraws`/`staticDrawsTotal`, `chunksVisible`/`chunks`, `dynamicDraws`), triangles, instances (`dynamicVisible`/`dynamicInstances`, `dynamicMoved`), bytes uploaded this frame, texture, render-target and buffer bytes, pipeline count, pipelines and shader modules created after the first frame outside a scene build (`lateCompiles`), GPU error count, scene build time. Lighting adds the `cpuMs`/`cpuMean` splits `shadow` and `cluster`, `gpuMs.shadow` and the ring means `gpuPassMean` (one per pass); `shadowViews`, `shadowViewsUpdated`, `shadowStaticRenders` (cache misses this frame), `shadowDraws`, `shadowPasses`, since scene start `shadowCacheHits`/`shadowCacheMisses`/`shadowCacheHitRate` and `shadowViewsIdle`, `shadowBytes`; `clustered` (0/1), `clusterEntries`, `clusterOverflow`, `clusterUploadBytes`. On tile GPUs a single pass's begin/end timestamps include waiting on overlapping work (the trivial output pass reads several ms), so compare costs with the frame span (`gpuMsMean`) between runs, not with per-pass times. The instance lifecycle (§15) adds the split `lifecycle` (the removal flush, the attachment resolver and the anchor projection; part of `total`), `instancesAlive` (`dynamicInstances` counts the same, live instances), `instanceSlots`, `instanceSlotsFree`, `instancesSpawned` and `instancesRemoved` (this frame), `dynamicSortRebuilds` and `instanceGenerationWraps` (since scene start), `attachments`, `attachmentsVisited` (0 when nothing that parents a row moved), `attachmentsResolved`, `anchors` and `anchorsVisible`.

Every example page exposes it for automation:

```
globalThis.__zorza = { ready: boolean, error: string | null, frame: number, stats: { … } }
```

## 8. Assets

### Flow

```
game sources ──the game's own art pipeline──▶ prepared GLB ──tools/pack.ts──▶ pack (.bin) ──src/asset──▶ GPU
```

- A **prepared GLB** is plain glTF 2.0 that any viewer opens: geometry already at the triangle budget the game wants, real-world scale in metres, +Y up, textures at their final resolution (WebP or PNG), MikkTSpace tangents if normal maps were baked against them. How it was made is not the engine's concern.
- `tools/pack.ts` reads prepared GLBs (and later a scene description, lightmaps, skeletons and clips) and writes packs. It quantises vertices, builds tangents, optimises index order and never decodes images: encoded image bytes are stored as they are and the browser decodes them.

### Pack file (`.bin`, magic `ZRZ1`)

Little-endian. A fixed header, a JSON table of contents, then bulk sections in loading-priority order.

| Part | Content |
| --- | --- |
| Header (32 B) | magic `ZRZ1`, format version `u32`, TOC offset `u64` (always 32), TOC byte length `u32` (exact, padding excluded), flags `u32` (reserved, 0 in v1), CRC-32 of the TOC bytes `u32`, CRC-32 of header bytes 0–27 `u32` |
| TOC | UTF-8 JSON, zero-padded to the first section (a multiple of 8 bytes): sections (`name`, `kind`, `offset`, `length`, `rawLength`, `codec`, `crc32`), models, meshes, materials, textures, skeletons, clips, scene nodes, lights, probes |
| Sections | byte ranges aligned to 8 bytes at absolute, ascending offsets; each is raw or `deflate-raw` compressed; written in the order they should become usable; the file ends where the last section ends |

- Vertex and index sections are exactly the bytes the GPU buffers need (§5 layouts), so loading is decompress and `writeBuffer`. Index sections are padded to a multiple of 4 bytes (`writeBuffer` needs it); the TOC's `indexCount` is authoritative.
- A **model** is one prepared GLB (what a game spawns by name); it lists its meshes, materials, skeleton and clips. A pack **mesh** is one vertex section and one index section with absolute indices; its `submeshes` are the draw ranges, one per material, and its `parts` name the source primitives inside them so a game can hide one. Static geometry is baked into model space; skinned geometry stays in bind space. A group over 65 535 vertices is split into several meshes that share one quantisation box, so every mesh keeps `uint16` indices (§5) and seams stay exact.
- **Mesh bounds.** A pack mesh's `boundsMin`/`boundsMax` are the tight box of its vertices, which may be smaller than its quantisation box. For a skinned mesh whose skeleton has clips the packer (`tools/pack/pose-bounds.ts`) widens them to cover the bind pose, the skeleton's rest pose and every clip, each clip sampled through the runtime's own clip sampling, hierarchy and skinning code, from the sections as written, at every key time and 60 times a second. Each pose places the box of the vertices each joint moves (in bind space) under that joint's matrix; the box around those boxes holds every vertex, since a skinned vertex is a weighted mean of its joints' images of it. Between two samples a third pose in the middle measures how far each corner's path leaves the straight line, and the corner is grown by a third of that. The reader gives the renderer the box around these bounds and the dequantisation box, as `MeshDesc.boundsMin/boundsMax`, where the bounds leave the dequantisation box by more than half a step of the position grid; otherwise it gives none and the renderer culls with the dequantisation box (§7). A model's bounds stay the box of its meshes' vertices as packed (for a skinned mesh the bind pose, which for node animation is the rest pose), and submesh bounds those of the bind pose. In five of seven real animated models vertices left the sphere culled with before, by up to 1.44 m; the new radii are 1.00 to 1.76 times the old ones. **Limits.** The box covers each clip played alone: layering one clip over another reached 1.07 m outside it and a half-way blend 0.38 m in the measured files, inside the cull sphere in every measured case, which is not a guarantee. Joints moved from code (IK, look-at, springs) are unknown when packing. A game that needs more widens `MeshDesc.boundsMin/boundsMax` per mesh before `createScene` (both or neither; given, they replace the dequantisation box in the cull sphere, so they must hold it); there is no per-instance widening.
- An **instanced node** (`EXT_mesh_gpu_instancing`) is expanded when packing (`tools/pack/instancing.ts`). Every instance becomes one more placement of the node's mesh, baked into model space with node world · T · R · S (an accessor the node leaves out is the identity), exactly as if the file had one node per instance; the mesh is not drawn again at the node itself, and the node's children are not multiplied. Each instance is a part of its own, named as the node's part would be with `[k]` after the name, k from 0: `<node>[k]`, or `<node>[k]#p` per primitive when the mesh has several. An instance whose triangles all collapse leaves no part. The pack format has no notion of instancing, so the geometry is repeated, and `--stats` prints what that costs (§9). Packing fails, naming the file and the node, on a skinned node with the extension; on accessors the extension does not allow (translation and scale must be float `VEC3`, rotation a `VEC4` of floats, normalised bytes or normalised shorts, all with one count, and a node must have at least one); on an attribute name the extension does not define; on a zero quaternion or a non-finite value; and when the instances of one model expand to more than 2^26 vertices, counted from the file's vertex counts before the copies are made. Custom per-instance attributes (names starting with `_`) are not packed, with one warning per file; their count must still agree with the others. A node with the extension and no mesh is ignored with a warning. In a model with node animation (below), the instances of a node under an animated node follow that node's joint. On a real scene of 33 models exported from three.js, 10 required the extension and were rejected before; all 33 pack now, and the ten hold 2 100 instances of 83 nodes, which account for 637 kB of their packs (4 %).
- `uv.zw` (lightmap UV) is plain `unorm16` over [0, 1]; the instance's lightmap scale and offset place it in the atlas. Only position and uv0 carry a per-mesh dequantisation range.
- Textures are encoded images, stored once per pack by content hash and tagged with their usages (base colour and emissive are sRGB, normal and ORM data linear). Materials record which image and channel feeds occlusion (R), roughness (G) and metallic (B), and whether one image holds all three.
- **Texture transforms** (`KHR_texture_transform`; `src/asset/texture-transform.ts`, shared by the packer, the reader and the tests). The TOC keeps each texture's transform as the file gives it: uv' = T(offset) · R(rotation) · S(scale) · uv about the UV origin, with the rotation u' = cos·u + sin·v, v' = −sin·u + cos·v that three.js, Babylon.js, the extension's own example and the Khronos `TextureTransformTest` model agree on (the extension's GLSL, read column by column, has the other sign on the sines and contradicts that example). uv0 carries the placement of the material's first textured slot (base colour, then normal, ORM, emissive). Shadow depth alpha-tests base colour with uv0 from the same instance record, so a transformed mask texture casts the shadow it shows. That placement is applied ahead of the frame, in two steps:
  - **When packing**, what a scale and an offset cannot express is written into the uv0 of every part drawn with the material (`TocMaterial.uvBake`): a rotation, a mirror on a material with a normal map (tangents the packer generates must mirror too), and TEXCOORD_1 as the material's UV set (copied into uv0; uv1 stays the lightmap set). The bake divides the larger scale out, so the written UVs span about what the file's did. Tangents the packer generates come from the written UVs; the file's tangents are kept as given, which is how three.js and Babylon.js light a transformed normal map that has them (on `TextureTransformMultiTest`'s normal row the two agree with each other, and turning the file's tangents with the UVs put Zorza at mean 22–23, local 45–52 from both), and how the Khronos sample renderer's shader reads (its `main` branch, not run). Parts are copies per node, so other materials of the same mesh keep their UVs.
  - **At load**, the remaining scale and offset are composed with the mesh's uv0 range into the instance record of every submesh drawn with the material (`foldUv` in `instance-layout.ts`), for static, merged and spawned instances alike: one multiply-add per record written, nothing per frame, no shader change. The record is per submesh, so one mesh drawn with materials that tile differently, and a material given at spawn, each get their own placement; folding into the mesh's stored range instead would force a mesh's materials onto one placement and give every part the grid of the most tiled one.
  A normal, ORM or emissive texture placed differently from uv0 gets at load the 2×3 map from uv0 to its own UV (`MaterialDesc.normalUv`, `ormUv`, `emissiveUv`), and a normal map the turn and handedness of its tangent frame, in two more material blocks (§6); only this is done per pixel. The turn is that of the normal map's whole map from the stored uv0, and it is nil unless that map rotates or mirrors. It applies to the vertex tangents whether the packer generated them or the file gave them: for generated ones it is what Babylon.js does (three.js does not turn), for the file's ones neither reference does, and the packer warns, naming the part and the material. A material without a transform packs to the same bytes as before and draws with the same variant and the same image. Refused, and never silently: textures of one material on different UV sets (a warning naming the material when packing and again at load; all are sampled with the set of uv0), a part without the UV set its material's textures use (a warning naming the part and the material; the part shows one texel), a rotation with a zero scale (a warning), a texCoord above 1 (packing fails, naming the material). A material whose UVs were written for its transform cannot replace a material packed without that transform on a mesh, nor the reverse (`createScene` and `spawn` fail, naming both). A pack written before the packer baked anything shows its scales, offsets and mirrors; named at load, a rotation in it is shown without, TEXCOORD_1 is sampled as TEXCOORD_0, and a mirrored normal map is lit as if unmirrored. The 16-bit uv0 grid spans the mesh's UV range, and a transform's scale multiplies the error a texture sees: at most range · scale · texture size / 131 070 texels per axis. `--stats` prints the largest such error per model, and past half a texel, where the transform is what took it there, the packer warns, naming the material.
  On a real scene of 33 models exported from three.js, 63 materials in 17 models have a transform (73 texture references: 47 base colour, 20 normal, 6 emissive; one more is on an `EXT_materials_bump` texture the packer ignores). All are scales and offsets, or mirrors on materials without a normal map, so no pack changes a byte: 60 materials are placed by the instance record alone, and 3 (base colour as authored, normal map tiled twice) by the fragment shader. The largest uv0 error a transform raised is 0.475 texel (256-texel normal map strips tiled 108 times along U; 214 times gives 0.439), so the grid holds wherever tiling multiplies the error. The largest through a transform, 2.08 and 1.39 texels on two road textures (scales 0.83 and 0.56), is lower than the 2.50 texels the same mesh's untransformed textures have: their UVs run over 320 units, as before this change. Drawn under the quality suite's camera and lights, four of those models changed in 458 tiles of 32×32 pixels, and 448 of them came nearer three.js's picture; the mirrored headlight textures of a tractor (folded as a negative scale, 220 pixels in view) went from a mean of 20.9 to 1.2 from it.
  In the quality suite (§11; i7-12700K, RTX 4070 SUPER, Chrome 158 on Linux) `TextureTransformTest` went from differs to agrees (mean 0.50 and 2.34, local 1.13 and 5.13 from three.js and Babylon.js), and Zorza's figures moved on no other model. (Babylon.js's picture of `CompareIor` took two values over four full runs, three.js–Babylon.js local 13.77 and 23.88, so that model's verdict alternates between differs and reference disagreement whatever Zorza draws.) `TextureTransformMultiTest` still differs, on two rows whose untransformed sample tile differs as much as the transformed ones: unlit (shaded as PBR; mean 110–116, local 130–143 on all three tiles) and metal/rough (mean 39–44, local 49–59: the specular term that `bench/README.md` lists as not equalised). The transformed tiles of the base colour, emission and normal rows agree with both references (at most mean 3.4, local 4.2), as their sample tiles do.
  What the fragment shader's placement costs was not resolved by measurement. On `scene=placement&layers=24` (24 blended layers across the whole 1920×1080 view, all with the material that places its normal, ORM and emissive textures on their own; `placed=0` draws the same textures and factors on the default variants; same machine, launches alternating) three series gave a mean GPU frame span of 7.25–7.43 ms placed against 7.12–7.30 ms unplaced (three pairs, 1-minute load average 3.4–6.7), then 3.10–3.92 against 3.12–3.92 ms (three pairs, 3.4–6.6), then medians of 2.38–4.86 against 2.05–6.01 ms (four pairs in alternating order, 3.1–6.2), with engine CPU of 0.09–0.15 against 0.08–0.20 ms. No difference between placed and unplaced is larger than the spread inside its series, and the same launch took from 2 to 7 ms from one series to the next on this desktop in use. Such materials draw with pipelines of their own, so they share no draw with otherwise equal materials (9 static draws against 5 in that scene).
- Skeleton sections hold the root transform, inverse bind matrices and rest TRS of joints ordered parents-first; clip sections hold the glTF sampled tracks with shared time arrays. Byte layouts: `skeletonSectionLayout` and `clipSectionLayout` in `src/asset/pack-format.ts`. Each clip names its `encoding`: `sampled-f32` (the tracks as they are) or `reduced-q16` (keyframe-reduced within a model-space tolerance, rotations in 48 bits, translations and scales in 16 bits per component; `reducedClipSectionLayout`), chosen per section.
- **Node animation** (`tools/pack/rigid.ts`). A model whose clips move plain nodes (a wheel, a loader arm) has no skin, so the packer gives it a skeleton made from those nodes, named `nodes`. Joint 0, `(root)`, never moves. Every animated node with a static mesh at or below it is a joint named after the node (`node<i>` when it has no name), and so is every never-animated node above one that has a transform of its own, because the runtime composes joints as parent · T · R · S and each transform on the path must be a joint's; nodes that are exactly identity are left out. All geometry is baked into model space at the rest pose, as static geometry is, and each vertex follows one joint with full weight: that of its node when clips move the node, else that of the node's nearest animated ancestor, else the root. A joint's inverse bind matrix is the inverse of its rest transform, so identity joint matrices draw the rest pose. The model is one skinned mesh (split at 65 535 vertices like any other) and its clips are ordinary joint clips. Packing fails on a skin together with animated mesh nodes in one model, an animated node that is itself instanced, more than 256 joints (the root included), a zero rest scale on a joint or above it, and a joint's matrix that shears. `--no-node-animation` (§9) packs such a model at its rest pose as static geometry.
- The runtime does not distinguish a skeleton made from nodes from a skin: the model is spawned and animated like a character, and its joints carry the glTF node names, so an attachment (§15) can follow a wheel or a bucket found by name (`jointIndex` in `src/anim/skeleton.ts`). Two limits. Culling covers the parts' motion only as far as each clip played alone takes them (Mesh bounds above; parts move up to 4.5 m from rest in the measured files), not blends, layers or joints moved from code. Normals assume uniformly scaled joint matrices (§2), so a node that turns below a non-uniformly scaled ancestor is placed exactly and shaded approximately while turned; the packer warns. On a real scene of 33 models exported from three.js, 7 have node animation (39 clips, 4 to 65 joints); followed through every clip and compared point by point with the file's own node hierarchy, the largest position error is 0.10 mm, below the rest-pose quantisation bound in every file, and their packs grow by 3 to 19 %.
- **Several clips on one skeleton.** A file may give each object an animation of its own (InterpolationTest has nine, one per cube), which a viewer plays together. They are clips of the one skeleton, and sampling a clip writes its base pose (the rest pose with its constant channels folded in) into every joint, so clips sampled one after another into one pose leave only the last. They play together as layers of one graph (`src/anim/graph.ts`): the first clip is the base layer, and every other is an override layer whose mask is `clipMask(skeleton, clip)` (`src/anim/clip.ts`), 1 on the joints the clip moves (an animated channel, or a constant one away from the rest pose) and 0 elsewhere. Each layer samples its clip into a pose of its own and replaces only the joints its mask selects; the masks are computed at load, and the per-frame path is the graph's ordinary one. Masks are per joint, so where two clips animate one joint the later layer sets all of it, including a path only the earlier clip animates; three.js, which binds every animated property separately, would combine the two. The quality suite's Zorza adapter plays its models' clips this way.
- Every section carries a CRC-32 of its stored bytes; the reader checks it by default.
- The TOC is small JSON on purpose: flexible, debuggable, parsed once. Bulk data never goes through JSON.
- **No HTTP range requests.** Restrictive hosts may honour `Range` only for audio and video, so every other file comes back whole with status 200, and `Content-Range` is not readable from an opaque-origin frame. The TOC is therefore at the front, and the reader has two modes: a complete `ArrayBuffer`, and a sequential `ReadableStream` that parses the TOC from the first bytes and hands out each section as soon as its bytes have arrived.
- Progressive loading comes from section order inside a pack and from splitting a game into several packs (room, characters, background props) fetched in priority order. Keep each pack at or below 16 MiB.
- Packs use the `.bin` extension: some hosts serve and package only a fixed list of file extensions, answering an unknown one with 404 or leaving it out, and `.bin` is on such lists.
- Decompression uses the built-in `DecompressionStream('deflate-raw')`.

## 9. Tools (`tools/`)

| Command | Contract |
| --- | --- |
| `node tools/build.ts [--watch]` | Type-strips `src/`, `shaders/`, `examples/` into `dist/`, rewriting `.ts` specifiers to `.js`. |
| `node tools/serve.ts [--port 4180] [--mode opaque\|origin\|plain]` | Serves `dist/`. `opaque` (a strict sandbox: opaque origin, restrictive CSP, `no-store`, `Range` only for media) and `origin` (a sandbox on a dedicated origin) wrap the page in a shell iframe (§14); `plain` serves it directly. |
| `node tools/shot.ts --page <path> --out <png> [--frames 300] [--mode opaque] [--size 1920x1080] [--dpr 1]` | Runs headless Chrome on the real GPU, waits for `__zorza.ready`, lets the page run the given number of frames, saves a screenshot and prints one JSON object: frame-time percentiles, the page's `__zorza.stats`, JS heap growth over the run, console errors. Exits non-zero on page error. |
| `node tools/pack.ts <prepared.glb…> --out <file.bin> [--stats] [--order priority\|input] [--no-node-animation]` | Builds a pack (see §8). `--out-dir <dir> --group <name> <glb…> [--group …]` writes one pack per asset group; `--inspect <file.bin>` prints the TOC summary and verifies every section's length and checksum. Warns when a pack exceeds 16 MiB. `--stats` reports each model and mesh as built. For a mesh with expanded `EXT_mesh_gpu_instancing` nodes it also prints how many instances of how many nodes became how many parts, and what they add: triangles, vertices, vertex and index bytes before compression with their share of the mesh's, and TOC bytes. For a model with node animation it prints how the skeleton was made (animated nodes, transformed nodes above them, the root) and how many vertices follow a moving joint. For a model with texture transforms it prints how many materials were placed by the instance record, by baking into the UVs and by the fragment shader, how many are not shown as the file asks, and the largest uv0 error through a transform. `--no-node-animation` packs models whose clips move plain nodes at their rest pose as static geometry, for scenery, with a warning per model. |
| `node tools/typecheck.ts` | Optional: runs a TypeScript compiler found on the machine in `--noEmit` mode; skips with a notice when none is found. |
| `node tools/check-architecture.ts [--root <dir>] [--exceptions]` | Reads the sources and fails, naming file, line and rule, on: an import between modules that its table does not allow (the table encodes §3), a runtime import where the table allows `import type` only, a cycle of runtime imports between files or of the table itself, a `node:` import in `src/`, `shaders/` or `examples/`, a package outside `bench/`, a browser-only global in `tools/` or in a module `tools/` reaches, TypeScript that type stripping cannot erase or a decorator, a relative import that does not end in `.ts`, and, in the code it lists as deterministic (§12: `src/physics/`, and `src/asset/pack-format.ts`, whose quantisers the packer and every reader share), Math functions other than `sqrt` and those ECMA-262 specifies exactly, `**`, `Date`, `performance` and `crypto`. Runtime imports are what survives Node's type stripping. `--exceptions` lists the edges the table accepts beyond or against §3, each with its reason. |

## 10. Public API shape

Small and explicit. Indicative; `src/engine.ts` owns the final names (listed below):

```
const engine = await createEngine(canvas, { tier })
const pack   = await engine.loadPack(url, onProgress)
const scene  = engine.createScene(pack)        // static world recorded into bundles
const actor  = scene.spawn('character')        // dynamic or skinned instance
engine.start(dt => { game.update(dt) })        // or engine.render(scene) from the game's own loop
```

Games never touch `GPUDevice` directly. Anything a game needs per frame is a method that writes into engine-owned typed arrays.

Current surface of `src/engine.ts`:

```
createEngine(canvas, { tier?, fixedDt?, timestamps?, onError?, gpu? }) → Engine
Engine: stats, knobs, caps, clock, post (PostSettings, §7), setColorLut(ColorLut | null),
        createScene(content, options?), createCamera(fovY?, near?),
        resize(cssW, cssH, dpr), frame(scene, camera, now, update?), start(scene, camera, update?, after?), stop(), destroy(), destroyed
Post:   createPostSettings(), generateLut(size, fn), lutFromStrip(pixels, w, h), lutFromImage(bitmap), neutralLut(size?), neutralStrip(size?)
SceneOptions: dynamicCapacity, maxInstances, jointCapacity, maxLights, mergeStatics, chunkSize, keepMergedSources, lightCulling ('auto' | 'flat' | 'clustered')
Scene:  spawn(mesh | name, { materials?, tint?, lightMask?, jointOffset?, visible?, castShadows? }) → handle (§15)
        despawn(h) → bool, isAlive(h), handleEpoch(h) → epoch | −1, isAliveSince(h, epoch),
        slotOf(h) → slot | −1, instancesAlive, maxInstances, generationLimit
        setTransform(h, px, py, pz, qx, qy, qz, qw, s), setPosition(h, x, y, z),
        transforms (8 floats per slot) + markMoved(firstSlot, count),
        setTint(h, r, g, b, a), setVisible(h, bool),
        setLayerIntensity(layer, v), setLight(i, LightDesc), setLightPosition(i, x, y, z), setLightDirection(i, x, y, z),
        lightCulling,
        allocateJoints(n) → first, freeJoints(first, n), joints (12 floats per joint) + markJoints(first, n),
        attach(child, parent, { offset?, keepWorld?, joint?: { source, index }, onParentRemoved?: 'remove' | 'detach' }) → bool,
        detach(child) → bool, setAttachmentOffset(child, offset) → bool, parentOf(child) → handle | 0,
        anchors, addAnchor(x, y, z), addInstanceAnchor(h, x, y, z), setAnchorPosition(a, x, y, z), removeAnchor(a),
        exposure, envIntensity, clearColor (linear RGB background, default (0.012, 0.010, 0.009)), meshIndex(name), internal, attachments,
        destroy(), destroyed
Anchors (§16): ANCHOR_FIELDS, A_X, A_Y, A_DEPTH, A_VISIBLE, anchorOffset(anchors, a), isAnchorAlive(anchors, a),
        createAnchorElements(anchors, capacity?, threshold?), bindAnchorElement(e, a, element), rebindAnchorElement(e, i, a),
        applyAnchorElements(e) → style writes
Handles: DEFAULT_MAX_INSTANCES, MAX_ATTACH_DEPTH
Animation (src/anim): AnimWorld.remove(inst), get(id), version; AnimInstance.id (a handle), alive, version; JointSink.freeJoints?
Content: pack-reader's Pack.content() and placeModel() produce SceneContent (src/render/content-types.ts)
Lights: LightDesc.kind 'point' | 'spot' | 'directional', castShadows?, shadow?: ShadowDesc { resolution, normalBias, depthBias,
        near, moveThreshold (spot/point); cascades, distance, split, blend (directional) }; StaticInstanceDesc.castShadows?
```

**Teardown: one call each.** `scene.destroy()` releases what the scene owns (§5, ownership) and nothing shared. Afterwards the texture, render-target and buffer bytes in `stats` equal their values before `createScene`, to the byte, when the engine allocated nothing of its own in between (frames allocate the render targets on the first frame and on resize, and the bloom and depth-of-field chains when those are switched on); a scene built later compiles only the variants its own content adds (§6). Every handle of a destroyed scene is dead: queries and writes are no-ops with the dead-handle answer (`isAlive` false, `slotOf` −1, `despawn` false, empty `joints` and `transforms`); `spawn`, `allocateJoints`, `addAnchor`, `addInstanceAnchor`, `meshIndex`, `internal`, `attachments`, and `engine.frame` or `start` with the scene throw an `EngineError` at the call; the Scene object keeps no reference to what the scene held. Destroyed inside the update of a frame that renders it, that frame ends when the update returns: nothing is encoded and the canvas keeps the previous image. The `start` loop stops before its next frame when its scene is destroyed. `engine.destroy()` stops the loop, destroys the scenes still alive, releases the engine's scope, removes its device listener, unconfigures the canvas and destroys the `GPUDevice`; afterwards `createScene` rejects, `frame` and `start` throw, `stop`, `resize`, `setColorLut` and `createCamera` do nothing that reaches the GPU, the byte counters read 0, and nothing of the engine is reachable through the Engine or Scene objects a game still holds. A scene build that fails part-way, or that `engine.destroy()` interrupts, releases what it created. A second call of either does nothing. The engine holds every scene it created until one of the two calls, so a scene a game forgets stays in the counters. Verified under Node against a fake device that keeps a census of every buffer, texture and query set and throws on any use of a destroyed object or device (`test/render/teardown.test.ts`), and in Chrome 148 on an NVIDIA RTX 4070 SUPER with `examples/lifecycle` `mode=teardown`: 367 scenes with every kind of scene-owned object built, drawn and destroyed in one run, counters back to the byte after each, 36 pipelines and 0 late compiles throughout, every cycle's last frame identical to the first's, JS heap growth 0.69 MB over a run of 123 cycles and 0.80 MB over one of 361 (under Node, the heap stays between 8.8 and 9.0 MiB from cycle 400 to cycle 3 200, with no trend).

## 11. Verification rules

- Pure logic (math, pack round-trips, animation sampling, sorting) has `node --test` tests.
- GPU code is verified in a real browser through `tools/shot.ts`: no console or GPU validation errors, a screenshot for review, and numbers checked against the reference budgets below.
- Screenshots and other run outputs go to `.shots/`, which is not committed.
- A change is done when its tests pass, the shot run is clean, and the heap does not grow across a 300-frame run.
- `node tools/check-architecture.ts` passes (the contribution workflow runs it beside the tests, the type check and the build). An import it rejects is fixed in the code, or recorded in its table with the reason in the same change, never allowed silently.
- A rendering or material feature is done when the reference models for it agree. `node tools/bench.ts --suite quality` (`bench/README.md`, *Quality suite*) packs public glTF test models, each chosen for one feature (`bench/quality/models.ts`), draws them in Zorza and in two reference engines under the same camera, lights and tone mapping, and compares the pictures pixel by pixel against a tolerance read from the references' own differences. Done means: every model listed for the feature has the verdict `agrees` against both references, and no model that agreed before the change has stopped agreeing. The report marks an agreement `*` when the packer or the pack reader warned about the file; such a model counts only once each warning has been read and does not concern the feature (a warning that the feature was ignored means the picture merely fails to show the omission). A feature with no model in the list gets one first. A model on which the two references disagree with each other decides nothing; say so in the change instead of counting it. The verdict is about the picture: a model can differ for a reason other than the feature it is listed under, and the change says which it is.

Reference budgets for a small, mostly static scene:

| Budget | High tier | Low tier |
| --- | ---: | ---: |
| Reference device | Apple M5 laptop, 2560×1664 | integrated GPU from about 2019, 1080p |
| Frame rate | 60 fps | 60 fps at a reduced internal resolution |
| GPU time per frame | ≤ 8 ms | ≤ 14 ms |
| JavaScript time per frame | ≤ 2 ms | ≤ 3 ms |
| Draw calls, main pass | ≤ 120 | ≤ 120 |
| Draw calls, shadows | ≤ 40 | 0 (blob shadows) |
| Triangles in view | ≤ 600 k | ≤ 300 k |
| Texture memory | ≤ 256 MB | ≤ 96 MB |
| Download before the first playable frame | ≤ 20 MB | ≤ 12 MB |
| Download in total | ≤ 60 MB | ≤ 35 MB |
| JavaScript allocations per frame in steady state | 0 | 0 |
| Shader compilation after loading | none | none |

## 12. Physics (`src/physics/`)

A complete 3D rigid-body engine, in the class of matter.js for 2D but for three dimensions, written for games: stable stacking, fast small objects, and results that replay identically.

| Area | Contract |
| --- | --- |
| Stepping | Fixed timestep with substeps; `world.step(dt)` accumulates. State in typed arrays, no allocation in steady state. |
| Determinism | The same inputs give bit-identical state on every machine and browser: the step path uses only `+ − × ÷` and `Math.sqrt` (no `Math.sin`, `cos`, `pow`, `exp` or other functions whose results may differ between JS engines), and every loop has a fixed order. A state hash function exists for tests and for comparing replays of the same inputs. |
| Bodies | Dynamic, kinematic, static. Mass and inertia from shape and density, damping, gravity scale, sleeping by island, optional continuous collision for small fast bodies. |
| Shapes | Sphere, box, capsule, cylinder, convex hull, compound, plus static plane, triangle mesh and heightfield. Rounded variants through a margin radius. |
| Collision | Broad phase on a dynamic AABB tree, narrow phase with persistent manifolds (up to four points) and feature ids for warm starting. Category, mask and group filtering. Sensors. |
| Solver | Sequential impulses with warm starting and soft constraints; friction with rolling and spinning resistance, restitution with a velocity threshold. A stack of 20 thin cylinders must stay still. |
| Joints | Fixed, ball, hinge and slider with limits and motors, distance, spring, cone-twist. |
| Queries | Ray cast, shape cast, overlap tests, closest point. Contact begin, persist and end events with impulses, delivered through a preallocated queue. |
| Planar mode | Bodies can be locked to a plane (one translation axis and two rotation axes), so 2D games run on the same solver. |
| Rendering | The module never draws. It writes transforms into caller-provided arrays and can emit debug line lists. |

Units and handedness follow §2. The module depends on `src/core/` only.

## 13. Audio (`src/audio/`)

A complete audio engine on the Web Audio API: everything a library such as Howler offers, plus the mixing a game needs.

| Area | Contract |
| --- | --- |
| Lifecycle | Context created lazily, unlocked on the first user gesture, suspended when the page is hidden or silent. Master volume and mute, with a separate multiplier the host application sets (for example a per-user game volume). |
| Loading | A sound lists its sources by format; the engine picks one the browser can decode. Decoded buffers for short sounds, streamed media elements for long music and ambience. Preload with progress, cache by URL, unload. |
| Sprites | Named regions of one file with offset, duration and loop flag. |
| Voices | Pooled playback instances addressed by numeric handle: volume, rate, detune, pan, loop with loop points, seek, pause, resume, stop, sample-accurate fades, scheduled start. |
| Variation | Round-robin or random choice among variants, pitch and volume jitter, per-sound instance limits with a steal policy, retrigger cooldown, a global voice cap with priorities. |
| Buses | Master, music, ambience, effects, voice, interface. Each has gain, mute, optional filter, compressor and reverb send. Ducking: one bus lowers others with attack and release. |
| Spatial | Listener driven by the camera; per-voice position with distance model, rolloff and cone; HRTF or equal-power panning per sound. |
| Music | Crossfades, intro-then-loop tracks, layered stems. |
| Dialogue | A line queue with priorities and interruption rules, a subtitle callback, automatic ducking, and a per-line loudness envelope the animation system samples for mouth movement. |
| Reverb | Convolution with an impulse response generated in code. |

- The module needs nothing from the host page and does not fetch files on its own initiative: the game passes URLs and a volume multiplier.
- Which clips ship is the game's decision; the engine loads only what it is given.
- Logic that does not need a real audio device (sprite maths, voice allocation and stealing, fade and ducking curves, queue rules, format choice) is tested under `node --test` against a mocked context. Signal-level behaviour is verified in the browser by rendering through an `OfflineAudioContext` and measuring the result.

## 14. Running in restrictive embeds

Games are often embedded in a sandboxed iframe with an opaque origin. In such a frame there is no storage, workers can only be started from `blob:` URLs and are not secure contexts, range requests may not be honoured, and the host sets a strict CSP. `tools/serve.ts --mode opaque` reproduces such a frame for testing, and `--mode origin` a sandbox on a dedicated origin. The engine runs anywhere WebGPU does; these rules keep it working inside a restrictive frame. They were measured in Chrome 158 on an Apple M5, where WebGPU itself, BC, ASTC and ETC2 textures, `rg11b10ufloat` rendering and `timestamp-query` all worked on the main thread. Treat improvements in a host as optional and detect them at run time; deployed hosts lag behind.

| Rule | Reason |
| --- | --- |
| The GPU device, all command submission and `copyExternalImageToTexture` stay on the main thread. | A worker can only be started from a `blob:` URL there, and such a worker is not a secure context: no WebGPU, WebCodecs, `crypto.subtle` or OPFS. |
| Start workers through one helper: try `new Worker(fileURL, { type: 'module' })`, and on `SecurityError` fall back to a classic blob bootstrap that `import()`s the absolute module URL. | File-URL workers throw in an opaque-origin frame, and module blob workers never start. |
| Workers do fetching, decompression, WASM, image decoding and simulation only, and talk through `postMessage` with transferables. | No `SharedArrayBuffer` and no WASM threads in any mode. |
| Request the adapter's limits when creating the device. | Default device limits are far below the adapter's (2D texture 8192 vs 16384, buffer 256 MiB vs 4 GiB). |
| Never fetch the same URL twice; cache in memory for the session. Keep downloads small. | No HTTP cache reuse and no browser storage; every launch downloads everything. |
| Fetch whole files and stream them. Send no custom request headers. | `Range` is honoured only for audio and video; a preflighted request is rejected. |
| Build every URL from `import.meta.url` or a relative path. | The base path may contain a per-launch key. |
| No `eval`, `new Function`, `import(blob:)` or `fetch(blob:)`. Read a `Blob` with its own methods. Audio worklet processors are shipped files. | The frame's CSP. |
| Precompress pack sections with deflate; do not rely on `Content-Encoding`, Brotli or zstd. | The server sends files uncompressed and the browser has no Brotli or zstd streams. |
| Create the `AudioContext` early, handle `suspended`, resume on the first input. | It is running after the launch click in Chrome, but that is not guaranteed elsewhere. |
| Finish loading without long main-thread stalls. | A host may revoke access to the page's files soon after the embedding page stops hearing from it (60 s in the measured host). |
| Treat pointer lock, the clipboard and wake lock as optional; fullscreen and gamepads may work. | A sandbox without the matching permissions blocks them. |
| Average timings over many frames. | `performance.now()` is 0.1 ms and GPU timestamps are quantised to 65.5 µs. |

---

# Planned modules

Sections 16–20 are design contracts for modules that do not exist yet (except the anchors of §16, which have landed, as has §15: both describe what was built). They are written against the renderer described in §5–§7 and will be corrected, in this file, by whoever implements them. Each passed one admission test: at least two unrelated kinds of game would use it unchanged (named in each section). None of them may require compute shaders on its base path (§1).

Owner decisions (2026-11-30):

| # | Decision | Outcome | Status |
| --- | --- | --- | --- |
| 1 | Does the engine ship a font? | No font file in the repository. Text works out of the box through default CSS font stacks (a system interface stack and a system monospace stack); games name their own stack or load a font file. | Recommended; the owner asked what other engines do and had not confirmed |
| 2 | Where do glyph images come from? | The browser rasterises them (2D canvas) into an atlas. An own font parser and rasteriser is a later option. | Decided |
| 3 | Where are labels attached to world positions drawn? | In the UI pass: always sharp, drawn over the scene. Text that is part of the scene (depth-tested, lit) is a later addition. | Decided |
| 4 | Screen-reader support for engine-drawn UI | None. Known gap. | Decided |
| 5 | How free are games to write their own shaders? | Fully, on the condition that performance stays first: a ladder of five rungs from hook functions to raw WebGPU access, each naming the guarantees it gives up, with custom materials as the one mechanism and hooks as templates on top of it (§20). Replaces the earlier plan of surface functions. | Decided |
| 6 | Glass | Real refraction of what is behind it, not an alpha-blend stand-in. It reads the opaque scene colour as custom materials do (§20, frame slots). | Decided |
| 7 | Networking and multiplayer | Not part of Zorza's specification. | Decided |
| 8 | Transparent canvas | Planned beside the WebGL2 compatibility tier, not scheduled (§1). | Decided |
| 9 | Positioning | The engine's focus is games; web projects are a secondary use. No editor. | Decided |

## 15. Instance lifecycle and attachments (`src/core/handle.ts`, `src/render/dynamic-draws.ts`, `src/scene/`, `src/anim/`)

Landed. Used unchanged by: a board game (pieces come and go, a piece follows a hand), a shooter (projectiles, a weapon in a hand), a farming or building game (plants, cargo under a vehicle). Test page: `examples/lifecycle/` (`mode=demo|churn|shadow|anchors`).

### Handles and removal

- **One handle shape** (`src/core/handle.ts`): a non-negative integer below 2^30 (a small integer in V8 on every platform, so passing or storing one never allocates), the slot index in the low bits and a generation (never 0) above them; 0 is never a live handle. The 30 bits are split by the most slots an owner will need (`handleSplit`). A scene takes it from `SceneOptions.maxInstances` (default: the larger of 65 535 and `dynamicCapacity`; spawning beyond it fails): 65 535 instances leave 14 generation bits, 131 071 leave 13, 1 048 575 leave 10. Anchors and animation instances use 16 and 14 bits, audio voices 10 and 21.
- **The limit.** A slot's handles repeat after `scene.generationLimit` reuses of that slot: 16 383 by default, 8 191 at 131 071 instances, 1 023 at 1 048 575. A handle kept across that many reuses of its slot names whatever lives there then. Free slots are reused oldest first within each kind of mesh, so a slot waits behind every free slot of its kind; at the default, a slot reused every frame comes round after about 4.5 minutes at 60 Hz. `stats.instanceGenerationWraps` counts the wraps. A game that keeps handles of removable things for longer than that should drop them when it removes them, or check them with `isAlive` more often than the wrap period. A stale handle that is checked before then never matches.
- **Epochs** (for handles kept longer). A slot counts its generations without wrapping, in the 32-bit word that already holds its generation; the handle carries the count modulo `generationLimit`, and the quotient is the handle's epoch. `scene.handleEpoch(h)`, taken while the instance lives, returns that epoch (a small integer; −1 for a dead handle), and `scene.isAliveSince(h, epoch)` is `isAlive` plus one comparison: false once the handle names a later instance after a wrap. No allocation and no extra storage; the game stores two numbers instead of one. The pair is exact until one slot has been spawned into 2^31 − 1 times (about 1.1 years of one reuse per frame at 60 Hz). Then its count starts again in epoch 0 where the handle's generation goes on, so the handle sequence keeps its period across the restart (restarting the count at 1 could have given the next instance its predecessor's handle). Anchors and animation instances keep plain handles.
- Every call that takes a handle compares it with its slot's current handle (O(1)); a dead handle makes the call a no-op (`isAlive`, `slotOf` → −1). `transforms` and `markMoved` are indexed by slot (`slotOf(handle)`); a fresh scene hands out consecutive slots from 1.
- `despawn(handle)` kills the handle at once and queues its slot (O(1), allocation-free). **The flush** (`src/scene/lifecycle.ts`) is the frame's one removal point: `engine.frame` runs it after the game's update, before the attachment resolver and every upload. Per queued slot it applies the attachment policies (which may queue more slots; the same loop takes them), points the instance's items at the null slot (so the cull loops skip them with the visibility test they already make) and puts the slot, still holding its items, into the free pool.
- **Reuse before growth.** A spawn takes the oldest free slot whose items were made for the same mesh and materials (a singly linked queue per signature). A slot spawned with its mesh's own materials matches on the mesh alone, without reading its records; the items keep their place in the sorted list, and only record words that changed are uploaded. Otherwise it takes a free slot of another kind and re-keys its items. A slot's lifecycle state (generation, queue link, kind, release epoch) is one 16-byte entry (`slotInfo`), so a spawn or a release touches one cache line for it. An instance's items are a chain, not a range, so any free item serves any spawn and item storage cannot fragment (ranges of mixed lengths did: their imbalance is a random walk). Storage grows only when no slot or item is free.
- **The sorted list** (a change from the lazy rebuild planned here): opaque and mask items are kept in one segment per state key. Re-keyed and new items move in or out one at a time, one move per later segment; removed items stay in place as holes until reused. A rewrite in place that gives an item another key (`rewriteDynamic` with other materials) moves it the same way and files the slot under those materials; while no spawn or rewrite of the set has named materials (`DynamicSet.overrides`), a rewrite cannot change a key and does not look for one. A full rebuild happens only when a frame's moves would cost more than one, after storage grows, or when holes exceed a quarter of the list. Why: with mixed kinds, some spawns miss their kind's free slots in almost every frame, so a lazy rebuild would re-sort all 62 500 items every churned frame; that cost was estimated, not measured on its own, to exceed the bound's 20 % headroom.
- **Uploads under churn.** More than 64 dirty transforms, and all dirty records, go up as one range when they fill a quarter of their span, otherwise sorted into runs that absorb gaps of up to 8 transforms or 2 records. Measured in Chrome on the reference machine: about 150 ns per `writeBuffer` call against 0.1–1 ns per byte. 2 000 scattered spawns uploaded 9.3 MB per frame as one min–max range; as runs, 0.74 MB in about 3 050 calls.
- **Across modules.** Joint ranges go back to a first-fit allocator with a free list (`scene.freeJoints`): neighbours merge, a range at the top lowers it, a reused range is reset to identity and uploaded, and freeing twice is ignored. `AnimWorld.remove(instance)` takes the instance out of the update in O(1), gives joints the world allocated back through `JointSink.freeJoints`, and stops its id from resolving (`world.get(id)` → null). The removed object is inert and never reused. Instance ids have the handle shape. Shadows: see §7, Shadows (removals bump `epoch`, a reused slot and a shown caster count as moved, removed casters' spheres are tested per view). Physics bodies and audio voices keep their own lifetimes; the game removes them.

### Deviations from the plan above

- **Sorted list:** kept in place, one segment per state key, instead of rebuilt lazily after removals and spawns (above).
- **Removal point:** `isAlive` is false from the `despawn` call on; the instance is removed from what is drawn, and its attachments follow their policies, at the frame's flush.
- **Anchor offsets:** an instance anchor's offset is in the instance's local space, so it turns and scales with the instance.
- **Joint parents and the animation world:** the parent of a joint attachment is the skinned scene instance, so despawning it applies the policy; `AnimWorld.remove` alone stops the joint from moving, and its children keep following the scene instance with the last pose.

### Attachments

- One row per attached child (`src/scene/attachments.ts`): child slot, parent slot, optionally a joint of the `AnimInstance` that skins the parent, a local offset (px, py, pz, uniform scale, rotation), the policy and the depth. Rows sit in one segment per depth, parents first; `MAX_ATTACH_DEPTH` is 8, and attaching fails beyond it or on a cycle. Attaching an instance that has children re-files its subtree.
- **The resolver** runs once per frame after the flush (so after the game's update, animation and physics) and before uploads. **Constant check:** moves of parent slots are counted where they are marked (`markDirty`), a bulk `markMoved` range is tested against the bounds of the parent slots, and each animation world keeps a version counter. When none of them changed, the resolver returns without visiting a row (`attachmentsVisited` 0). Otherwise one pass recomputes a row when its parent slot is dirty or in the bulk range, its joint source's version changed, or its offset changed. It writes the child's transform into `scene.transforms` and marks it moved. Each row keeps its child's world transform in double precision, and chains compose from that, so rounding to float happens once.
- **Joint parents:** world = parent slot transform · `AnimInstance.model[joint]` · offset, where `model` holds the model-space 3×4 matrices that skinning uses before the inverse bind. Position goes through the full joint matrix; rotation comes from its normalised columns, and the uniform scale is their RMS length (a joint with non-uniform scale is approximated). The parent is the scene instance: its despawn applies the policy. After `AnimWorld.remove`, the rows keep the last pose and still follow the instance's slot.
- `detach` brings the child's world transform up to date from its current ancestry, then drops the row (rows below keep following the child). On a parent's removal each row follows its policy: `'remove'` (default) despawns the child, so chains cascade within the flush; `'detach'` detaches it in place. No rows are left behind.

### Measured

Apple M5 (4 performance and 6 efficiency cores). The machine was shared with other work during most runs (load average 5–59, stated per run below), so timings vary from run to run; comparisons are interleaved within one run. Browser numbers: `tools/shot.ts` in the strict sandbox, Chrome 158. Node numbers: `npm test`.

**The cost bound.** `mode=churn` runs three variants on one 50 000-instance scene in rotating blocks of 24 frames: no change; a full rewrite of 2 000 random instances (`rewriteDynamic`: everything a spawn writes — per-instance state, sort keys, every record word, uploads — plus a new transform; the unavoidable cost of new data); and churn (2 000 despawned, 2 000 spawned and placed). Engine CPU is update + lifecycle + render, and the bound is churn ≤ 1.2 × no change + (rewrite − no change). On a shared machine the main thread's speed moves 2–5× from block to block, so the measurement is paired. Every frame is padded with a busy wait to the same main-thread time, so the CPU's clock state is the same for every variant. Each block starts and ends with a fixed reference loop, and a round of three blocks counts only when its blocks ran within 10 % of the same speed. The result is the median of the counted rounds' churn/bound ratios. A launch is clean when other processes used at most 0.5 cores during it (`ps`, as `tools/bench.ts` judges). Clean launches at 1080p, load average 8–14:

| Scene | Rounds counted | No change | Rewrite | Churn | Median churn / bound |
| --- | ---: | ---: | ---: | ---: | ---: |
| No shadows (`sun=0`) | 25 of 50 | 4.09 ms | 5.13 | 5.98 | 0.953 |
| No shadows | 21 of 50 | 3.49 | 5.28 | 5.73 | 0.951 |
| Sun with 3 shadow cascades | 9 of 50 | 7.12 | 13.82 | 16.90 | **1.049** |
| Sun with shadows | 10 of 50 | 10.22 | 20.90 | 21.32 | 0.908 |
| Sun with shadows | 12 of 50 | 8.19 | 18.55 | 17.17 | 0.809 |

Per operation, from the same clean launches (each loop timed separately; ns per instance):

| | No shadows | With shadows |
| --- | ---: | ---: |
| `despawn` | 43–53 | 64–74 |
| `spawn` (slot reuse, writes) | 400–442 | 584–604 |
| full rewrite of the same data in place | 272–347 | 594–605 |
| flush, per removed instance | 103 | 184–198 |
| placement (`setTransform`) | 55–60 | 87–117 |

So the bound holds in every clean launch without shadows and in two of three with shadows. A spawn costs about what writing the same data in place costs. What only the lifecycle does — a despawn and the flush — comes to 150–270 ns per instance, 0.3–0.55 ms for 2 000, against a headroom of 0.7–2 ms. The launch over the bound lost its margin in render (shadow caster culling +0.9 ms, dynamic cull +0.7 ms over rewrite). Both variants run that same work on the same data; in the next clean launch the same difference had the opposite sign. With 9–12 counted rounds per shadow launch and per-round ratios spanning 0.54–1.98, this measurement cannot resolve a few per cent with shadows on this machine. Rerun on a quiet machine: `node tools/shot.ts --page examples/lifecycle/index.html --url-params "mode=churn&image=0&sun=0" --timeout 400` (and without `sun=0`). Earlier measurements against a rewrite of transform and tint only (2 of about 20 fields a spawn writes) failed on a quiet machine at 1.17–1.20.

**After the cull loop lost its branch (§7), on another machine.** Intel i7-12700K with an NVIDIA RTX 4070 SUPER, Chrome 148 on Linux, the desktop in use (so no launch was clean), `mode=churn&sun=0&image=0`, the builds before and after that change in consecutive launches: no change 2.66 → 1.91 ms, rewrite 3.62 → 2.94, churn 4.00 → 3.39, the cull inside them 2.06 → 1.15 ms (1.89 → 1.01 in the churned frames, so the holes cost nothing extra), and per operation the same within noise (despawn 59 → 63 ns, spawn 350 → 375, flush 108 → 110). The bound went from met to missed, median churn / bound 0.976 → 1.015 (and 0.962 → 1.007, 0.984 → 1.018 with shadows, in the `tools/shot.ts` runs, where the image still equals a fresh scene): its headroom is 20 % of the no-change frame, which fell from 0.53 to 0.38 ms, below the 0.39–0.45 ms that 2 000 despawns and spawns cost beyond a rewrite. Every variant is faster in absolute time; whether the bound should keep a headroom that shrinks when the base gets cheaper is an open owner decision.

| What | Result |
| --- | --- |
| Steady churn, 50 000 instances, 2 000 out and 2 000 in per frame for 600 frames (Node, `churn-probe.ts`; the churned field plus 2 000 to 10 000 attachments with moving parents and 5 000 anchors) | no array or buffer grew after warm-up; 17–33 B/frame of heap and 0 GCs over 600 frames (0 over 3 000); 2 000 000 stale handles up to generation 68 all rejected; draw list equal to a fresh set's; 0 sorted-list rebuilds |
| Same in Chrome | nothing grew after warm-up (array lengths and GPU buffer bytes); 1 560 000 stale handles rejected, and writes through 200 of them changed nothing; the image equals a fresh scene holding the final instances (0 pixels differ at 1920×1080, and at 3840×2160 in the run above) |
| `despawn`, flush per instance (fastest of 40 rounds, Node) | 16 / 38 ns with 10 000 instances live, 25 / 101 ns with 200 000 (no step loops over the scene; the rise is presumably cache misses on larger arrays, not profiled) |
| 10 000 attachments, every parent moving (Node) | min 0.43 ms, median 0.47 ms; allocation-free (in the probe above) |
| Attachment accuracy against 4×4 matrices composed in doubles | below 1e-5 m through 8-level chains and joint parents at unit scale; `detach` keeps the world transform within 1e-6 |
| Shadows (`mode=shadow`, static cache on: 23 hits, 1 miss) | after a caster is despawned, and after a caster is despawned while another spawns in the same view in the same frame, the image equals a scene without it (0 pixels differ, dpr 1 and 2); the floor where its shadow fell goes from luma 78 to 127. After a caster moves out of the light's reach while a hidden one is shown in the same view in the same frame, the image equals the scene holding the survivors (0 pixels differ at dpr 1; 19 277 with the engine from before shown casters were marked; NVIDIA RTX 4070 SUPER, Chrome 148 on Linux) |
| Skinned instances (`mode=demo`, test `joints.test.ts`) | walkers despawned and removed from the animation world every 8 s: joint buffer, joints in use and world size constant; 20 000 add/remove steps in Node: no growth |

## 16. Text and user interface (`src/text/`, `src/ui/`)

**Priority (owner, 2026-11-30): not needed yet.** The first games build their interface from ordinary HTML over the canvas, which is sharper, scales with the page, takes text input natively and is visible to assistive technology; the engine draws the scene. What games need from the engine now is only the small **anchor helper** described at the end of this section. The engine-drawn interface below stays a planned, optional module for games that must keep everything inside the canvas.

Used unchanged by: a board game (buttons, counters, dialogs), a shooter (HUD, settings and rebinding screens), a programming or strategy game (lists, panels, a multi-line editor).

### Where it draws

- One **UI pass** after the output pass, straight into the canvas, at the canvas's native resolution. It never renders into the dynamic-resolution sub-rectangle and is not tone-mapped. Colours are display-referred sRGB with premultiplied alpha.
- The whole interface is one instanced-quad pipeline with its own small layout (it does not use the forward bind groups). A quad instance carries its rectangle, texture rectangle, colours, corner radius, border, kind (solid, rounded, glyph, image, nine-slice) and the index of a **clip rectangle** evaluated in the fragment shader, so scrolling containers do not break batches. An unchanged interface costs one draw call per atlas page and no JavaScript.

### Text

- **Fonts** are named by a CSS font stack or loaded from bytes the game provides. Loading a font from bytes inside a sandboxed, opaque-origin frame is to be verified before relying on it; a 2D canvas drawing text with system fonts is confirmed to work there.
- **Glyph atlas:** glyphs are rasterised by the browser at exact device-pixel sizes into an 8-bit coverage atlas (shelf-packed pages, grown by adding pages), keyed by font, size and device-pixel ratio. Rasterising happens when text is set, never in the steady-state frame; `preload(characters)` warms the atlas at load. A signed-distance variant generated at load serves text that is scaled or drawn at many sizes.
- **Segmentation and layout:** text is split into grapheme clusters (`Intl.Segmenter`), advances come from the browser's text metrics, lines break at spaces, hyphens and between CJK characters, with alignment, wrapping width, ellipsis and tab stops. **First version: left-to-right scripts without complex shaping.** Right-to-left text and scripts that need shaping are out of scope and must fail visibly, not silently misrender.
- **No strings in the frame loop.** A *text run* is laid out once when its string is set. Values that change every frame use preallocated runs: `setNumber(value, decimals)` and `setCodes(codes, count)` rewrite glyphs in place without creating a string.

### Interface tree

- **Retained, flat, dirty-tracked.** Nodes live in structure-of-arrays storage addressed by handles (§15). Building or changing the tree may allocate; a frame in which nothing changed does no layout and uploads nothing. A change re-lays out only the affected subtree and re-uploads only its quads.
- **Layout:** rows and columns with gap, padding, grow and shrink, alignment; absolute placement with anchors; scroll containers; sizes in CSS pixels multiplied by the device-pixel ratio and a UI scale; safe-area insets.
- **Styling** is plain data records (colours, radii, borders, fonts, spacing). The engine ships one neutral default theme and no game-specific look.
- **Widgets:** panel, label, image, button, toggle, slider, progress bar, tabs, tooltip, modal, virtualised list, single-line text field, and a **multi-line text editor** (caret, selection, scrolling, undo and redo, optional line-number gutter, only visible lines drawn). The editor colours ranges through a **tokeniser callback the game supplies**; no language knowledge lives in the engine.
- **World-anchored labels** (decision 3): a node can follow the projection of a world position or of an instance, with distance fade and screen-edge clamping. They are drawn in the UI pass and are therefore not hidden by scene geometry; a game that needs occlusion tests it itself.

### Input

- The interface takes pointer, keyboard and gamepad input from `src/input` and uses its claim mechanism: while the pointer is over a node that accepts input, or a widget has focus, gameplay actions do not fire. Hit testing walks nodes in reverse paint order. Focus moves with Tab, arrow keys and the gamepad.
- **Text entry bridge:** typing, composition (IME), on-screen keyboards and clipboard go through one hidden native text field that the engine positions at the caret. Everything visible is drawn by the engine; without this bridge mobile keyboards, composition and paste do not work. Clipboard writes may be refused by the embedding page and must degrade to an in-memory clipboard.

### Anchors for HTML interfaces (landed)

A game that builds its interface in HTML still has to pin elements to things in the scene (a name over a character, a marker over a tile). `src/ui/anchors.ts` provides that and nothing else:

- An anchor is a world position, or an instance (§15) with an offset in the instance's local space, which is scaled and rotated with it. Anchor handles have the handle shape: `scene.addAnchor(x, y, z)`, `scene.addInstanceAnchor(handle, x, y, z)`, `setAnchorPosition`, `removeAnchor`.
- `engine.frame` projects every anchor once per frame, after `renderFrame` has made the camera final, in one loop into `scene.anchors.out` (`ANCHOR_FIELDS` floats each): CSS-pixel x and y from the canvas's top-left corner, view depth, and a visibility flag (in front of the near plane and inside the viewport). It allocates nothing and touches no DOM. The CSS size is the one passed to `engine.resize`; positions do not depend on the device-pixel ratio or the internal render scale, since the rendered image always fills the canvas. An anchor on a removed instance is invisible from the next projection on.
- Applying the result is the game's job. `createAnchorElements` / `bindAnchorElement` / `applyAnchorElements` is the optional helper: it puts an element's top-left corner on the point with `transform: translate3d(…)` and writes only when a value moved by more than `threshold` (0.1 CSS px by default) or the visibility changed, so a still frame makes no style writes.
- Anchored elements are drawn by the browser over the canvas, so they are not hidden by scene geometry; a game that wants occlusion tests it itself (for example with a ray from `src/input`).
- Measured: within 0.25 CSS px of a reference projection written from the camera's definition, at device-pixel ratios 1, 1.5 and 2 (Node), and within 0.0001 CSS px in the browser at ratios 1 and 2 with render scale 1 and 0.7. Label elements sit within 0.1 CSS px of their projected points. Points lie within 0.43 CSS px of the centroids of rendered markers at all four combinations. 5 000 anchors project in 0.11 ms (median, Node).

### Verification

Layout, line breaking, text editing and focus logic are pure and tested under `node --test` with an injected glyph measurer. Rendering is checked with `tools/shot.ts`; typing, composition and paste are checked with real browser events through the DevTools protocol. Stats: nodes, dirty nodes, quads, draw calls, atlas bytes, glyphs rasterised this frame.

## 17. Atmosphere: sky, fog and a moving sun (`src/render/`)

Used unchanged by: an outdoor shooter, a driving game with day and night, a farming or city-building game with seasons.

- One plain record on the scene, `atmosphere`: sun direction, colour and intensity (it drives the first directional light), sky parameters, fog parameters.
- **Sky** is a pass that fills pixels left at far depth (0 under reverse-Z) from an analytic model evaluated per pixel; it costs nothing where geometry covers the screen. A scene may replace the analytic model with its own background function (the `background` hook of §20); the sky pass, the fog colour and the environment cube then all evaluate that function, so they still match.
- **Fog** (distance and height) is evaluated in the forward fragment shader from the fragment's own depth, because a scene-depth texture exists only on tiers with depth of field (§7). It takes its colour from the sky model so the horizon matches.
- **Ambient light** follows the sky: the environment cube is re-rendered from the sky model when the sun has moved past a threshold, one face per frame, never all at once.
- **The sun moves in steps.** A continuously moving sun would re-fit the shadow cascades and invalidate the static shadow cache every frame (§7). The sun direction is therefore quantised to a step the game chooses; each step costs one refresh of the static cascade depth, and frames between steps cost nothing extra.
- **Baked lightmaps cannot follow the sun.** A game that wants both bakes a few sun positions into separate light layers and cross-fades their intensities, or uses no lightmaps outdoors.

## 18. Particles (`src/fx/`)

Used unchanged by: a board game (sparks, dust in a light beam), a shooter (muzzle flash, smoke, impacts), an outdoor game (rain, snow).

- **Base path, no compute and no per-frame simulation on the CPU:** a particle is a spawn record (time, seed, start position, start velocity, emitter). The vertex shader computes where it is now in closed form (velocity, acceleration, drag approximation, turbulence from the seed) and reads size and colour over life from a small curve texture. Emitters append spawn records to a ring buffer, so only new particles are uploaded, and a particle that is alive costs no JavaScript.
- **Volume emitters** fill a box that follows the camera with particles that wrap around its edges (precipitation, floating dust) with no uploads at all.
- Billboards facing the camera or aligned to velocity; mesh particles later. Additive and premultiplied blending need no sorting; sorted alpha blending is per emitter.
- Drawn in the main pass after opaque geometry, in HDR, inside the dynamic-resolution sub-rectangle, with fog applied. Soft fading against scene depth is available only on tiers that have a scene-depth texture.
- Collision is limited to a ground plane or height in the base path. Stateful simulation (collisions with the world, attraction) is an optional compute variant behind a knob.
- An emitter may shade its billboards with an `unlit` hook (§20) instead of the curve texture; the closed-form motion stays the engine's.
- Emitter handles follow §15. Stats: live particles, spawned this frame, bytes uploaded, draw calls.

## 19. Vertex deformation (`src/render/`, `shaders/`)

Used unchanged by: an indoor game (flags, hanging cloth, flames), a driving game (roadside trees), a farming game (plants).

- A **deformer** is a named WGSL function applied in the vertex shader after skinning, in the forward and the shadow passes alike. The engine provides a few (sway by height with a per-instance phase, travelling wave); a game may register its own. A deformer is the `vertex` hook of §20 and has its signature.
- Pipelines are a closed list created before the first frame (§1), so deformers are **registered before the scene is built**. A material names a deformer and its parameters, which live in the deformer's own parameter array in group 1, indexed by the material slot as the engine's parameter block is (§20: a material with a deformer is a definition composed of the engine's surface and the hook, with pipelines of its own).
- A deformer declares its **maximum displacement**. Culling bounds are padded by it. Static meshes that use a deformer are not merged, and shadow views containing deformed casters are treated as containing moving casters, so cached static depth stays correct. Deformed geometry does not cast shadows unless the material asks for it.
- Deformers read time from the frame uniform, so deterministic screenshot runs stay reproducible.

## 20. Custom shaders (`src/render/`, `shaders/`)

Owner decision 5: games get full freedom to write their own shaders, on the condition that performance stays first. The freedom is a **ladder**: each rung down gives more freedom and names the engine guarantees it gives up. Rung 2, a whole custom material, is the one mechanism and is built first; rung 1 is a set of templates that generate rung-2 definitions. This replaces the earlier, narrower plan of surface functions.

| Rung | Used unchanged by |
| --- | --- |
| 1 hook | an open-world adventure (terrain blending two tiled texture sets, a painted sky), a stylised platformer (a toon ramp), a farming game (crops swaying, heat haze over the fields) |
| 2 material | a shooter (energy shields, a dissolve on death that casts the right shadow), a city builder (zone overlays coloured per district), a racing game (tyre marks and light trails as procedural ribbons) |
| 3 pass | a racing game (rear-view mirror), a real-time strategy game (minimap from above), a tactics or puzzle game (outline of the selection) |
| 4 compute | a sandbox (falling-sand simulation), a strategy game (flocking of thousands of units), a shooter (particles colliding with the world) |
| 5 raw | no game by design: it exists so that a technique no rung expresses yet never blocks a game |

### The ladder

| Rung | The game writes | The engine still does | Given up |
| --- | --- | --- | --- |
| 1 hook | one function with a fixed signature, spliced into an engine shader | instancing, culling, sorting, lighting where the hook does not replace it, shadows, fog, MSAA, post-processing, on every tier | nothing; the function's own cost is the game's, and it must stay inside the translatable subset |
| 2 material | vertex and fragment code, its own declared resources, blend, depth and cull state from a closed set, optionally the coverage code of its shadows | compiles it at scene build, culls, sorts, instances, submits, casts its shadows, applies fog, post-processing and tone mapping; its lighting, shadow lookups and fog are callable | the compatibility tier; the quality suite's judgement (no reference engine draws the same thing) |
| 3 pass | targets sized by rule, full-screen code over scene colour and depth, the scene from another camera, at fixed places | allocation, sizing under dynamic resolution, order, timing | the compatibility tier; the pass's cost is the game's, shown on its own |
| 4 compute | compute code over its own buffers, at fixed places | dispatch at the slot, timing | the compatibility tier (§1, below) |
| 5 raw | WebGPU commands at a slot, with the device | nothing | every guarantee: allocation-free frames, `lateCompiles`, validation, the picture |

### Performance rules

Hard rules of this contract, each with its check:

1. **Nothing registered, nothing changed.** With no definition registered, the text of every shader module, the pipeline count and the picture are those of the engine without this feature. Checked by a Node test that hashes the generated WGSL of every module against a fixture taken before the feature, by `stats.pipelines` on the nine viewer scenes, and by comparing their images (0 pixels differ).
2. **Compiled at load.** Definitions are registered before the first frame; a registration after it throws an `EngineError` naming the definition. A definition's pipelines are compiled by the `createScene` that first uses it and awaited before it returns, as the engine's own variants are (§6). `lateCompiles` stays 0, and the example pages fail otherwise.
3. **The engine's own materials never pass through generic machinery.** No branch, binding or indirection is added to their shaders or pipeline layouts: groups 0–2 keep their tables, and the engine's forward and shadow modules are generated exactly as before (rule 1's hashes). A hook that reproduces the engine's surface is a separate definition with pipelines of its own; it never turns the engine's path into a generic one.
4. **Custom materials keep batching.** Their items carry state keys and live in the segments of §7 and §15, read per-instance data through `instance_index` like everything else, and get no per-object uniform buffers. Checked by a test page on which N instances of one definition, with different parameters and user words, are one draw call per segment (`stats.dynamicDraws`).
5. **Custom passes are paid for visibly.** Each pass and each compute dispatch has its own GPU timer slot and stats entry, and the pipelines of custom definitions are counted on their own (Statistics, below).
6. **Every rung lands measured.** Each rung lands with a scene in `bench/` that does the same effect in three.js and Babylon.js the way their users would (named in the plan below), and with before/after figures on the existing scenes (interleaved launches, as in §15) showing that the default path did not slow down.

### Registration

`engine.shaders` registers definitions. Each call validates synchronously, generates the WGSL text, creates the shader modules and throws an `EngineError` naming the definition and the field (`shader material 'terrain': texture 'splat' is declared 2d, got cube`). Compilation reports, with line numbers, are awaited by the next `createScene` at the latest (`shaderChecks`, §6); pipelines are compiled at scene build.

```
engine.shaders.hook(def)       // rung 1: one function of kind 'unlit' | 'surface' | 'light' | 'vertex' | 'background' | 'screen'
engine.shaders.material(def)   // rung 2 with vertex and fragment code; rung 1 with { hooks: { surface, light, vertex } } or { hooks: { unlit, vertex } }
engine.shaders.pass(def)       // rung 3
engine.shaders.compute(def)    // rung 4
engine.shaders.raw(def)        // rung 5
```

- **When.** From engine creation until the first `engine.frame`, when the registry is frozen with the pipeline cache. Definitions are code, not content: a game registers every one it will use, and a scene built later compiles those it uses while it loads.
- **Composition.** A rung-1 material is a definition that names hooks instead of giving code; a kind it leaves out is the engine's own (its texture fetch, its GGX response, no deformation). Each hook declares its own parameters and textures, and a material using the definition gives values for all of them. `background` and `screen` hooks belong to no material: a scene enables them.
- **Use.** Content uses definitions, written in full or composed of hooks: a `MaterialDesc` may name one (`shader: 'terrain'`) with values for its parameters and its textures by declared name, and resolves at scene build to a bind group, a parameter slot and a pipeline like an engine material. Passes, screen hooks and the background hook change a scene's frame, so a scene enables them (`SceneOptions.passes`, `screen`, `background`).
- **Checked at registration:** unique names; states from the closed sets; declared tables (field types of `struct-layout.ts`, names that are neither WGSL nor GLSL ES 3.0 reserved words); resource counts within the limits below; required functions (a fragment function; a coverage function for a mask definition that casts; `maxDisplacement`, 0 allowed, whenever there is vertex code); rung-1 code inside the subset; a `compat` field on every rung 2–5 definition.
- **Checked at scene build:** every material that names a definition names a registered one, gives each declared texture with the declared dimension and colour space, and is used only on meshes of a layout the definition lists; engine materials are never used on procedural meshes.

### Bindings

| Group | Engine materials | Custom definitions |
| --- | --- | --- |
| 0 frame | as §5 | the same layout and bind group |
| 1 material | as §5 | the definition's own: its parameter arrays (`array<Params>`, one block per material using the definition, indexed by the instance's material word: one array for a definition written in full, one per hook for a composed one, the engine's own block where it keeps the engine's surface), then its globals, textures, samplers and buffers |
| 2 draw | as §5 | the same layout, so the static world's and the dynamic set's bind groups serve both |
| 3 targets | not in the layout | only in definitions that read `opaqueColor`, `sceneDepth` or a pass target; rebuilt on resize and never recorded into a bundle |

- **Declarations are generated.** A definition lists its resources as rows in the form of `bindings.ts` (name, kind, dimension, sample type, visibility) and its parameters, globals and varyings as `defineStruct` field lists. The same tables produce the bind-group-layout entries, the WGSL declarations and, for rung 1, the GLSL ones. Nobody types a declaration by hand.
- **Limits** (WebGPU defaults, so layouts never depend on requested limits, §5). The engine uses at most 5 storage buffers per stage (vertex: probes, instances, transforms, joints and draw order; fragment: lights, probes, cluster grid and cluster lights). A definition written in full adds its parameter array (visible to both stages) and at most 2 declared buffers, so neither stage exceeds 8; a composed one adds at most 2 parameter arrays to a stage (surface and light hooks in the fragment stage, the vertex hook's in the vertex stage) and no buffers. Sampled textures: group 0 uses 3 and group 3 at most 3 of 16, so a definition declares at most 10. Samplers: groups 0 and 3 use 3, a definition at most 8. One optional uniform block of globals per definition, written by the game and uploaded when marked. Rung-1 definitions declare at most 8 textures and no storage buffers, which the WebGL2 tier can bind (16 texture units at its minimum, some of them the engine's).
- **Textures** are either given by the scene's materials, as engine textures are, or **data textures** the scene owns: created at a declared size and format, written by the game through an engine-owned typed array and `markTexture(firstRow, rows)`, and uploaded at the frame's upload point. They are a rung-1 hook's tables (`textureLoad`), since the compatibility tier has textures but no storage buffers. A filtered float texture is `rgba16float`: 32-bit float textures filter only where `caps.floatFilter` holds.
- **Sharing.** Materials of the same definition that bind the same textures, samplers and override values share a group-1 bind group, and their parameters differ only by slot, so they draw together, exactly as engine materials that share a texture set do. A group-1 bind group belongs to one definition (or to one engine texture set), so the bind group decides the pipeline (Pipelines, below). Engine and custom bind groups share the dynamic sort key's 10-bit range: 1 024 per scene, the limit spawning already checks.
- **User words.** The instance record's three spare words become the instance's user words: three floats a custom shader reads as `user` (`SpawnOptions.user`, `StaticInstanceDesc.user`, `scene.setUser(h, a, b, c)`). The record stays 112 B, and engine shaders never read them. Writing them marks the record for upload, as a tint does, and for a casting instance bumps `DynamicSet.epoch`, as a tint-alpha change does. Merged statics carry them in their merge key, as tint. Larger per-instance data lives in a declared buffer or data texture that the shader indexes by a user word or by the instance's slot; the game writes it through an engine-owned typed array and `markBuffer(first, count)`, uploaded like transforms.
- **Accessors, not layouts.** The instance record, the transforms, the frame uniform and the bind-group layout become a public contract only through what the engine generates: the structs below and the functions `toWorld`, `toClip`, `context`, `shade`, `shadowAt`, `applyFog`, `sceneColor`, `sceneDepth`, `opaqueColorAt`, `toneMap` and `linearToSrgb`. Custom code never names `instances`, `transforms`, `frame` or any binding of groups 0, 2 and 3, so the engine may change every layout behind them.

### Vertex input

- **The two layouts.** On `static` and `skinned` meshes the generated entry point fetches, dequantises and skins exactly as the engine does and hands the result to the definition's vertex function. uv1 is the lightmap UV of engine materials; a custom definition may read it as two 16-bit channels of its own (an id, a weight), which packs and procedural meshes already carry.
- **Procedural geometry.** A mesh may have `layout: 'none'`: an index list and bounds, no vertices, made in code and never found in a pack. Its indices live in the index arena, so `encodeDraws` and the draw lists are unchanged; the vertex function receives `vertexIndex` (the index plus the base vertex, as WGSL defines it for indexed draws) and reads its data from declared buffers: trail samples, ribbon points, star lists, sprite corners. It is never merged.
- **No third vertex buffer layout.** A layout per custom vertex format would multiply each definition's pipelines, and every layout must be understood by the packer, the mesh arena and the static merge (§5, §8). Per-vertex data beyond the two layouts is either derived (an id in uv1 that indexes a table: recolouring a district rewrites one table entry instead of its vertices) or pulled from a buffer by `vertexIndex`. One optional 4-byte stream per vertex (glTF `COLOR_0` or a custom attribute), held in a storage buffer parallel to the arena and read through `vertexIndex`, is a later step that waits for a game that needs it; meshes that carry it would not be merged.
- §5's "exactly two layouts exist, so pipelines stay few" therefore keeps holding for vertex buffers; procedural geometry adds pipelines only to definitions that list it.

### Pipelines

- **Engine materials** are unchanged: at most `{static, skinned} × {opaque, mask, blend} × {culled, double-sided} × 16 texture sets` = 192 forward pipelines, of which the 12 of the common texture set are compiled at start-up and the rest by the scenes that need them; 4 shadow depth pipelines and the tile clear; output, mip generation (4, one per texture format), bloom (3), auto exposure, depth of field (3) and depth resolve, as the tier allows.
- **A custom definition** fixes its blend, depth and cull state, so it compiles one forward pipeline for each layout it is used on in a scene and each combination of its declared boolean override constants used there (at most 8 combinations per definition; a hook composed with the engine's own surface counts the texture sets its materials use instead), plus a depth pipeline for each when it casts. A definition composed of hooks compiles like any other. A full-screen pass compiles 1 pipeline, a camera pass none (it replays the scene's own pipelines and bundles), an instance pass that of its material. Screen hooks give the output pass a pipeline of their own (one per distinct set of enabled hooks, beside the engine's, which stays compiled), and a background hook gives the sky pass of §17 one.
- **So a scene compiles** P(engine content) + Σ over the definitions d it uses of L(d) × O(d) × (1 + casts(d)) + passes + the hooked output and sky pipelines, with L(d) the layouts and O(d) the override combinations (or texture sets) it is used with.
- **Cap:** 256 custom forward pipelines per engine, and as many depth pipelines. It bounds load time and will be revised once the compile time of one pipeline is measured on the reference machines (step 1).
- **Indices.** Custom pipelines take indices from 192 up in the arrays the draw lists index, forward and depth alike, so the shadow replay of §7 is unchanged. The item variant array of the dynamic set widens from 8 to 16 bits. The state key (`sort.ts`: class 2 bits, pipeline 4, bind group 10, geometry 16) keeps its layout: the pipeline field holds the engine's 12 base variants, and three free codes take custom items by layout (12 static, 13 skinned, 14 procedural). Since a bind group belongs to one definition, (code, bind group) decides the full pipeline, as (base variant, bind group) decides the texture set now. Engine keys do not change.
- **A plausible scene**, an open-world adventure on the high tier with shadows. Engine content on the common texture set and two others: 12 + 2 forward pipelines, 5 shadow, 13 output, mip and post, and §17's sky: 33. Its own look as 10 definitions: terrain (a `surface` hook over two tiled texture sets, casting: 1 + 1 depth); foliage (the engine's surface with a `vertex` hook, masked, double-sided, on two texture sets, casting: 2 + 2); grass cards (rung 2, procedural, not casting: 1); water (rung 2, premultiplied: 1); fire and a portal swirl (`unlit`, additive: 2); spell trails (rung 2, procedural, additive: 1); a dissolve on skinned characters (rung 2, mask, casting: 1 + 1); an energy shield (1); a mirror reading a camera pass's target (1, the camera pass itself none). That is 11 forward and 4 depth pipelines, plus 1 for the background hook's sky and 1 for the output pass with a heat-haze `distort` hook: 50 pipelines in all; the 11 custom forward pipelines count against the cap of 256.

### Blending, depth and sorting

| Blend | Depth | Order | Shadows |
| --- | --- | --- | --- |
| `opaque` | test, write | by state key | when the definition casts, from its vertex code |
| `mask` | test, write | by state key | when it casts: its coverage function, compared with the material's `cutoff` parameter, decides in the main pass and the depth pass alike |
| `premultiplied` | test or no test, never write | far to near, in the one list with the engine's blended items | never |

Cull mode is `back`, `front` (an inverted hull) or `none`.

- **One blend state.** `premultiplied` is `(one, one-minus-src-alpha)` on colour and alpha, the engine's blend state. A fragment returns the radiance it adds and the fraction of what is behind that it hides. Additive blending is the same state with alpha 0, and an emitting smoke is both at once, so additive needs no pipeline state of its own and sorts correctly against glass and smoke in the one list. Factors that read destination alpha are excluded: `rg11b10ufloat` has none.
- **No per-material tone mapping.** Tone mapping is one later pass over the HDR scene colour, so a material cannot opt out of it; a glow that must stay saturated is given more radiance.
- **Non-casting solids.** Opaque and mask items of a definition that does not cast take state-key class 3, which sorts after mask: the main pass draws every solid segment as before, and the dynamic shadow loops stop at the first class-3 segment instead of testing anything per segment. Static chunks record their depth bundles without class-3 items. Blended items never cast, as now.
- **Moving vertices.** A definition with vertex code declares `maxDisplacement` (metres in model space, scaled by the instance). Culling bounds are padded by it, and §19's rules apply as written: statics that use it are not merged, and when the definition is `animated` (its vertex or coverage code reads time), views holding its casters count as holding moving casters. A coverage function that reads user words (a dissolve) refreshes the views through the epoch bump above.
- **Group 3 and bundles.** Items whose definition reads group 3 are never recorded into a bundle. Their statics are spawned into the dynamic set at build and drawn from the per-frame path, so a resize rebuilds bind groups and re-records nothing.

### Function signatures

The engine generates these structs; their fields are the contract, their layouts are not. `Params`, `Globals` and `Varyings` are generated from the definition's tables; in a definition composed of hooks, each hook's `p` is its own parameter struct.

```wgsl
struct InstanceView {
  position: vec3f, scale: f32, rotation: vec4f,  // world placement, unit quaternion
  tint: vec4f, user: vec3f,
  slot: u32,       // transform slot: stable while the instance lives; an index or a seed
  material: u32,   // slot in the definition's parameter array
}
struct VertexIn {
  local: vec3f, normal: vec3f, tangent: vec4f,   // model space after skinning; zero on procedural meshes
  uv0: vec2f, uv1: vec2f, vertexIndex: u32, instance: InstanceView,
}
struct FragmentContext {
  world: vec3f, view: vec3f,                     // view: unit, surface → camera
  local: vec3f,                                  // model-space position: procedural patterns that stay on the object
  normal: vec3f, tangent: vec4f,                 // interpolated; the normal faces the viewer
  uv0: vec2f, uv1: vec2f,
  screenUv: vec2f,                               // [0, 1] over the rendered sub-rectangle, origin top left
  viewDepth: f32, front: bool, time: f32,
  tint: vec4f, user: vec3f, material: u32, slot: u32,
}
struct Surface {
  base: vec3f, alpha: f32, normal: vec3f,        // shading normal, world space, unit
  roughness: f32, metallic: f32, occlusion: f32, emissive: vec3f,
}
struct LightSample {
  direction: vec3f,   // unit, surface → light
  radiance: vec3f,    // colour × intensity × attenuation × spot × layer intensity × shadow
  shadow: f32,        // the shadow factor alone, already in radiance
  kind: u32,          // LIGHT_POINT, LIGHT_SPOT or LIGHT_DIRECTIONAL
}
struct Radiance { color: vec3f, alpha: f32 }    // premultiplied: color is added, alpha hides what is behind
struct Deformed { local: vec3f, normal: vec3f, tangent: vec3f }
struct ScreenContext { uv: vec2f, pixel: vec2f, time: f32, aspect: f32 }   // canvas space, origin top left
```

| Hook | Function | Where it runs | It may not |
| --- | --- | --- | --- |
| `unlit` | `fn unlit(c: FragmentContext, p: Params) -> Radiance` | fragment; the engine skips its light loops, then applies fog and the mask test or blending | discard (it returns alpha; `mask` discards below the material's cutoff) |
| `surface` | `fn surface(c: FragmentContext, p: Params) -> Surface` | fragment, in place of the engine's texture fetch and in uniform control flow; the engine clamps roughness and widens it by specular antialiasing, as for its own materials, then lights the surface | discard |
| `light` | `fn respond(s: Surface, c: FragmentContext, l: LightSample) -> vec3f`, the radiance reflected towards the viewer; optionally `fn ambient(s: Surface, c: FragmentContext, irradiance: vec3f, reflection: vec3f) -> vec3f` | inside both light loops, for each light in range whose channel matches, in place of the GGX term; the walk, the clusters and the shadow lookups stay the engine's. `backLit: true` also passes lights with N·L ≤ 0 (wrap lighting, a soft terminator), which then cost their shadow lookups too | sample with an implicit level or take derivatives (the loops are non-uniform control flow); read other lights |
| `vertex` | `fn deform(v: VertexIn, p: Params) -> Deformed` | vertex, after skinning, in the forward and depth passes alike (§19) | sample with an implicit level; change anything but its three fields |
| `background` | `fn background(dir: vec3f, time: f32, p: Params) -> vec3f`, radiance along a unit world direction | the sky pass of §17 for pixels at far depth, the fog colour, and the environment cube when it is re-rendered | depend on screen position, depth or scene colour (the cube and the fog would no longer match the sky) |
| `screen` | stage `distort`: `fn distort(c: ScreenContext, p: Params) -> vec2f`, the uv to sample the scene at; stage `hdr`: `fn grade(c: ScreenContext, hdr: vec3f, p: Params) -> vec3f`; stage `display`: `fn display(c: ScreenContext, srgb: vec3f, p: Params) -> vec3f` | fused into the output pass: `distort` before every tap (scene, depth of field and bloom move together), `hdr` after the bloom mix and before vignette and exposure, `display` after the LUT and before grain and dither. Hooks of one stage run in registration order; none adds a pass | anything but return its value |

- A mask definition that casts gives `fn coverage(c: FragmentContext, p: Params) -> f32`, which the main pass's mask test and the depth pass both call; in the depth pass the view-dependent fields (`view`, `screenUv`, `viewDepth`) are those of the light's view.
- Screen hooks read `sceneColor(uv) -> vec3f` (HDR, bilinear, clamped to the rendered sub-rectangle), the targets of passes they name, and, when declared, `sceneDepth(uv) -> f32` in metres. `depth: 'optional'` gives depth where the tier has it and sets the override constant `HAS_SCENE_DEPTH` false elsewhere (chosen when the pipeline is created, never per pixel); `depth: 'required'` turns on what depth of field pays for on every tier that runs the hook (the main pass stores its depth, and under MSAA the nearest-sample resolve runs), and the stats attribute that cost to the hook. A screen hook's parameters are one uniform block, bound into the output group only when a hook is enabled.
- **Rung 2** code is WGSL around two functions: `fn vertex(v: VertexIn, p: Params) -> Varyings` (it sets `clip`; it may call `toWorld(v.instance, local)` and `toClip(world)`) and `fn fragment(f: Varyings, i: InstanceView, front: bool, p: Params) -> Radiance`. `Varyings` has at most 10 locations; the wrapper uses the rest of the 16 to carry the `InstanceView` to the fragment stage flat. The fragment builds a `FragmentContext` with `context(…)` to call the engine's lighting `shade(s, c) -> vec3f`, its shadow lookup `shadowAt(world, normal, light) -> f32` or `applyFog(r, world) -> Radiance`; the wrapper applies fog by itself unless the definition says `fog: false`. Exposure, bloom, tone mapping and the LUT need nothing: the scene colour is HDR and graded later, so returned radiance gets all of them. `discard` is allowed; a casting mask definition's coverage function must still say what its shadow is.

### The translatable subset (rung 1)

Rung-1 functions are written in a subset of WGSL that translates to GLSL ES 3.0 construct by construct, for the planned WebGL2 tier. A pure validator (`src/render/wgsl-subset.ts`, tested under Node) checks it at registration on every tier, so a hook that works on WebGPU cannot fail on the compatibility tier.

- **Types:** `bool`, `i32`, `u32`, `f32`, vectors of them, `matCxRf` with C and R from 2 to 4, arrays of these of constant length, structs of these declared in the hook. No `f16`, pointers, atomics or runtime-sized arrays.
- **Declarations:** `fn` with value parameters (no recursion), `let`, function-scope `var`, `const`. No module-scope `var`, `override`, bindings, attributes or entry points; resources are the declared ones.
- **Statements:** `if`/`else`, `for`, `while`, `loop` with `break` and `continue` (no `continuing`), `switch` on integer constants, `return`. No `discard`: alpha goes through the return value.
- **Built-ins:** those with a direct GLSL ES 3.0 counterpart: the numeric and geometric functions (`abs` to `trunc`, `atan2`, `inverseSqrt`, `select`), `bitcast` between 32-bit types, `pack2x16float`, `pack2x16unorm`, `pack2x16snorm` and their unpacking, derivatives (`dpdx`, `dpdy`, `fwidth`) in uniform control flow, and `textureSample`, `textureSampleLevel`, `textureSampleGrad`, `textureLoad` and `textureDimensions` on declared textures, each always with the sampler its table row names (GLSL ES binds a sampler to a texture unit). Not allowed, for want of a counterpart: `textureGather`, comparison sampling, storage textures, 4×8 packing, `arrayLength`, workgroup and subgroup operations.
- **Divergences the translator handles:** float `%` becomes `x − y · trunc(x / y)` (GLSL's `mod` floors); `round` becomes `roundEven`; `fma` is written out; window y is flipped in the generated context, which is why hooks get `screenUv` and no built-in positions. Integer division or remainder by zero is defined in WGSL and not in GLSL; the validator cannot prove its absence, so it is the author's rule.
- **Names** may not be WGSL or GLSL ES 3.0 reserved words (`input`, `output`, `sample`, `texture`, `smooth`, …).

### Frame slots

The pass list of §7 with the slots added, in frame order:

| Place | Runs there | Readable | Writes |
| --- | --- | --- | --- |
| `beforeShadows` | compute, raw | its own buffers | buffers that casters' vertex code reads this frame |
| shadows | (engine) | | |
| `beforeScene` | camera, full-screen and instance passes, compute, raw | targets written earlier this frame; last frame's contents of its own targets | its targets, which main-pass materials may read |
| main pass, part A | (engine) opaque, mask, non-casting solids, the sky | | |
| `opaqueColor` | (engine, only on frames that need it) | | the resolved colour of part A |
| main pass, part B | (engine) blended items, refractive ones included | `opaqueColor`; scene depth as a read-only attachment (multisampled under MSAA) where the depth target is readable | |
| `afterScene` | full-screen and instance passes in HDR, compute, raw | the resolved scene colour (rendered sub-rectangle); scene depth where the tier has it or the pass requires it | its targets, or the scene colour itself |
| post chain, output | (engine) depth of field, bloom, exposure; the output pass with the screen hooks fused in | | |
| `overlay` | full-screen or instanced draws into the canvas, display-referred and blended (§16's interface pass also runs here) | its own and other targets | the canvas |

- **The main pass split.** The main pass is one MSAA pass that resolves into the scene colour and discards its samples (§7). A material that shows what is behind it (refraction, the engine's glass of decision 6, lensing) needs the colour of the opaque part first. Only on frames where such an item survives culling (a flag set by the cull, like `needsDepth`), part A stores its MSAA colour and depth and resolves into `opaqueColor`, and part B loads them, draws the blended list and resolves into the scene colour; other frames keep the single pass. On a tile GPU that is a whole-attachment store and load of MSAA colour and depth: at 1920×1080 with 4× MSAA, 2.07 M pixels × (16 B of colour in `rg11b10ufloat` + 16 B of depth) × 2 ≈ 133 MB per frame, 199 MB with `rgba16float` (§7, Shadows, records that one 16 MB page copy was a cost worth avoiding there). The alternatives are part B single-sampled over the resolved colour (blended edges lose MSAA, and part B needs a resolved depth) or last frame's colour (a frame late under motion). **To be measured** before step 4: GPU frame span with and without the split, on the reference tile GPU (Apple M5) and the desktop, on a scene with one refractive object; the owner then chooses between the split and the single-sampled continuation. Refractive items see opaque surfaces only, not blended ones behind them.
- **Depth on a tier without it.** `depth: 'optional'` runs without it (override constant false). `depth: 'required'` turns on the depth store and, under MSAA, the nearest-sample resolve on every tier that runs the pass; the stats attribute that cost to the pass. Reading the resolved scene colour at `afterScene` costs nothing more than the pass itself: the main pass resolves into it anyway.
- **Writing the scene colour at `afterScene`** goes to a second scene-colour texture, allocated only when such a pass is enabled; the post chain and the output pass keep a bind group for each of the two textures and use the one the last writer wrote, so enabling or disabling the pass from one frame to the next allocates nothing.
- **Targets** are sized by rule: `{ relativeTo: 'render', scale }` is allocated at canvas × `maxRenderScale` × scale and drawn into the sub-rectangle, as the scene targets are, so dynamic resolution keeps working without a reallocation; `{ relativeTo: 'canvas', scale }` is reallocated on resize; fixed pixels never change. Formats from a closed list: the scene colour format, `rgba16float`, `rgba8unorm`, `rg16float`, `r8unorm`, each with an optional depth.
- **Camera passes** render the scene from a camera the game sets each frame into a target of the main pass's colour format and sample count, so they replay the static chunk bundles and the scene's pipelines unchanged. Bundles bake group 0, so the frame uniform is filled for each view by `copyBufferToBuffer` from a per-view copy before its pass, the trick the static shadow cache uses (§7). Each camera pass has its own cull, draw order buffer and draw lists, sized at scene build, as a shadow view has. It uses the main view's shadow maps (cascades are fitted to the main camera, so ground beyond their distance from it is unshadowed) and the flat light walk (clusters are built for the main camera). Projections are perspective reverse-Z (§4), because the forward shader derives view depth as `near / z`; a minimap from above is a long lens from high up. A planar mirror makes the mirror plane its oblique near plane, which also removes the mirror and what lies behind it.
- **Instance passes** draw a list of instance handles the game gives (`setInstances(handles, count)`), culled with the main camera, with one material definition, into the pass target: a selection mask for an outline, an id buffer for picking.

### Compute (rung 4) and §1

Every WebGPU device runs compute, so a game may dispatch its own at `beforeShadows`, `beforeScene` and `afterScene`, over buffers it declares and shares by name with the materials that read them. §1's rule, that the base path of every feature works without compute, binds the engine's features; a game's compute pass is the game's own feature. The contract asks only that the game says what happens without it: every rung 2–5 definition carries `compat`, the name of a rung-1 definition to use on the compatibility tier or `'omit'`, which draws or runs nothing there. Registration without it fails on every tier, so a game tested on WebGPU learns of the gap on WebGPU, not from a player.

### Raw access (rung 5)

`engine.shaders.raw({ name, slot, init(device), encode(encoder, frame), destroy(), compat })` hands over the `GPUDevice` at registration and, at the named slot, the frame's command encoder (between passes, never inside one) with a read-only record of the frame's targets. No guarantee holds: the engine does not count its pipelines in `lateCompiles`, does not see its allocations and cannot vouch for the picture; its validation errors still reach the error callback and `gpuErrors` (§5). `stats.rawPasses` counts the registered ones and `stats.rawUsed` is 1 on every frame one ran, so every report shows it. It is the stated exception to §10's "games never touch `GPUDevice` directly".

### Lifetime

- Definitions, their shader modules and their pipelines belong to the engine (the pipeline cache) and are shared by every scene until the engine is destroyed.
- What comes from content and options belongs to the scene: parameter arrays, globals, declared buffers and data textures with their typed arrays, the textures of its materials, group-1 and group-3 bind groups, pass targets and the second scene colour, per-pass draw lists and order buffers, the frame-uniform copies of camera passes. `scene.destroy()` (being built separately) releases them with the scene's other GPU objects. GPU timer slots of passes stay with the engine, sized for the most passes any scene enabled.
- `engine.destroy()` calls each raw definition's `destroy()` before the device goes; what a raw definition allocated is its own to release.

### Statistics and the test harness

Added to the stats record (preallocated; names fixed at scene build): `customDefinitions`; `customPipelines` (forward and depth pipelines of custom definitions, also counted in `pipelines`); `customDraws` and `customTriangles` (main pass); `opaqueColor` (1 on frames that split the main pass); `screenHooks`; per enabled pass `passNames`, `passGpuMs` and `passGpuMean`; `computeDispatches`; `rawPasses` and `rawUsed`. Timer slots grow at scene build to cover the scene's passes. `examples/shaders/` exercises every rung (`rung=1…5`) and exposes `__zorza` as every page does; the shot run fails on `lateCompiles` as before.

### What the other engines' designs cost, and how this one avoids it

Zorza learns from their architecture and does not inherit it. References are to the vendored three.js 0.187.0 and Babylon.js 9.38.0 (`bench/.vendor/`).

- **Shaders compiled at first use.** three.js compiles a material's program when an object first draws (`renderBufferDirect` → `setProgram` → `getProgram`, `src/renderers/WebGLRenderer.js` lines 1206 and 2569), and its WebGPU renderer creates the pipeline synchronously at first render unless the game calls `compileAsync` (`src/renderers/webgpu/utils/WebGPUPipelineUtils.js` line 262). Babylon's `ShaderMaterial` creates its effect in `isReady` (`Materials/shaderMaterial.pure.js` line 769), which the mesh checks as it renders, skipping the draw until the effect is ready (`Meshes/mesh.pure.js` line 2553). Here: compiled by `createScene`, frozen at the first frame (rule 2).
- **Custom materials that lose what the engine did.** three.js `ShaderMaterial` defaults to `fog = false` and `lights = false` (`src/materials/ShaderMaterial.js` lines 186 and 195); tone mapping and colour space are chunks the fragment shader must include itself, as the engine's own do (`#include <tonemapping_fragment>`, `src/renderers/shaders/ShaderLib/meshphysical.glsl.js` line 228); instancing is the `instanceMatrix` product of `ShaderChunk/project_vertex.glsl.js` line 12, which a custom vertex shader must repeat; a displaced object casts its undisplaced shadow unless it carries a `customDepthMaterial` (`src/renderers/webgl/WebGLShadowMap.js` line 435). Babylon's `ShaderMaterial` sets `#define INSTANCES` and `#define FOG` (`shaderMaterial.pure.js` lines 591 and 711), and the shader must include the instance and fog chunks itself. Here: the generated wrapper does instancing, fog, the mask rule and the depth pass, and tone mapping is a later pass, so none can be forgotten.
- **Shaders tied to one backend's language, patched as text.** three.js `onBeforeCompile` hands the shader text to string replacement (`WebGLRenderer.js` line 2272), keyed by the callback's source text (`src/materials/Material.js` line 544); `ShaderMaterial` is GLSL for the WebGL renderer, and the WebGPU renderer wants node materials instead. Babylon material plugins inject code at named points or by regular expression (`_injectCustomCode`, `Materials/materialPluginManager.pure.js` line 288), declare themselves GLSL-only unless they override `isCompatible` (`Materials/materialPluginBase.pure.js` line 32), and GLSL on WebGPU loads glslang and Tint as WebAssembly (`Engines/webgpuEngine.pure.js` line 510). Here: hooks are functions with fixed signatures, not text patches, in one language, WGSL, with a subset that translates construct by construct for the one other tier.
- **Ad hoc pass composition.** three.js `EffectComposer` runs every pass as a full-screen pass between two ping-pong targets (`examples/jsm/postprocessing/EffectComposer.js` lines 136 and 237); `OutlinePass` re-renders the scene with override materials (`OutlinePass.js` lines 331 and 345), and `Reflector` renders the scene again from its own `onBeforeRender` (`examples/jsm/objects/Reflector.js` line 116). Babylon gives each `PostProcess` render targets of its own (`PostProcesses/postProcess.pure.js` line 523). Here: screen hooks are fused into the existing output pass, so they add no pass; passes run at named slots with targets sized by rule; camera passes replay the scene's bundles.

### What §5, §6 and §10 will say as each rung lands

Nothing is implemented, so those sections are not edited now.

- **Rung 2.** §5: group 1 is the material group of the item's definition, the engine's or a custom one; group 3 exists only in pipelines that read targets and is never in a bundle; the record's spare words are user words; procedural geometry next to the two vertex layouts. §6: the closed list gains the pipelines of registered definitions, by the arithmetic above, with declarations generated from their tables. §10: `engine.shaders`, `MaterialDesc.shader`, `SpawnOptions.user`, `scene.setUser`, `SceneOptions.passes`, `screen`, `background`.
- **Rung 1.** §6: the hook templates and the subset; §17 and §19 point at them.
- **Rung 3.** §7: the slots in the pass list, the main pass split and a timer slot per pass.
- **Rung 4.** §1: a game's compute is its own feature and names its `compat`.
- **Rung 5.** §10: "Games never touch `GPUDevice` directly" becomes the default, followed by "except through raw access (§20), which the statistics report".

### Plan

Each step stands alone and leaves the engine shippable.

| Step | Adds | Touches | Proven by |
| --- | --- | --- | --- |
| 0 | Fixtures and room only: hashes of every generated module; pipeline counts and images of the viewer scenes; the item variant array widened to 16 bits; key codes 12–14 and class 3 reserved; the caster loops bounded by a segment count that equals `segCount` | `dynamic-draws.ts`, `sort.ts`, `shadow-maps.ts`, tests | images and counts unchanged; before/after figures on the bench frame scenes |
| 1 | Rung 2 on `static` and `skinned`: registration, tables, generated declarations and accessors, user words, materials that name definitions, segments and bundles, the blend list, depth pipelines and coverage, class 3 | new `shader-registry.ts` and `shader-codegen.ts`; `materials.ts`, `forward-pipelines.ts`, `shadow-pipelines.ts`, `static-world.ts`, `static-merge.ts`, `dynamic-draws.ts`, `engine.ts` | Node tests of validation and generation; `examples/shaders/`: one draw per segment, the shadow of a displaced caster and of a dissolving one equal to a reference mesh's; compile time per pipeline measured; bench scene `custom` (10 000 instances on 3 definitions with per-material parameters and user words, half of them premultiplied) against three.js `ShaderMaterial` on `InstancedMesh` with instanced attributes and Babylon `ShaderMaterial` with instance buffers |
| 2 | Procedural geometry, declared buffers, data textures and globals with engine-owned typed arrays | `meshes.ts`, `draw-list.ts` (buffer table only), codegen | bench scene `ribbons` (5 000 trails of 32 samples rewritten every frame) against three.js `BufferGeometry` updates and Babylon updatable meshes |
| 3 | Rung 1: the subset validator and the GLSL translator; the `unlit`, `surface`, `light`, `vertex` (the deformers of §19), `background` (with §17's sky pass) and `screen` (output pass) templates | `wgsl-subset.ts`, templates in `shaders/`, `output-pass.ts` | a `surface` hook that reproduces the engine's texture fetch draws the quality suite's models pixel-identical to the engine material; a toon `light` hook; bench scene `hooks` (a lit field with a toon ramp and a screen distortion) against three.js `onBeforeCompile` with a composer `ShaderPass` and a Babylon material plugin with a `PostProcess` |
| 4 | `opaqueColor` and the main pass split, shared with the engine's glass | `forward-pass.ts`, `renderer.ts`, `targets.ts` | the measurement above; a refraction test page; bench scene `refraction` against three.js transmission and a Babylon refraction texture |
| 5 | Rung 3: slots, targets by rule, full-screen, camera, instance and overlay passes, per-pass timer slots and stats | `renderer.ts`, `post-chain.ts`, `output-pass.ts`, new `custom-passes.ts` (after the per-view pattern of `shadow-maps.ts`) | mirror, minimap and selection outline on the test page; bench scene `passes` against three.js `Reflector`, `WebGLRenderTarget` and `OutlinePass` and Babylon `MirrorTexture`, `RenderTargetTexture` and `HighlightLayer` |
| 6 | Rung 4 | `renderer.ts`, the registry | bench scene `compute` (GPU flocking) against three.js compute nodes and Babylon `ComputeShader` |
| 7 | Rung 5 | the registry, `engine.ts`, stats | a test page that encodes through raw access and reports `rawUsed` |

### Open

- The compile time of one custom pipeline on the reference machines, which sets the cap (measured in step 1).
- The main pass split against its alternatives (measured before step 4; the owner decides).
- What `backLit` costs with many shadowed lights, since back-facing lights then look up their shadows (measured in step 3 on `lights500` with a wrap-lighting hook).
- The per-vertex stream: added when a game needs vertex data that neither uv1 nor a table can carry.
