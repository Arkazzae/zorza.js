# Zorza.js — architecture contract

> **In this repository so far:** core, the GPU layer, rendering with shadows, clustered lights and post-processing, the shaders, the scene helpers, asset packs and the glTF packer, animation, audio, input, instance lifecycle and attachments (§15), anchors for HTML interfaces (§16), the tools, the example pages and the benchmark suite (`bench/`). Physics (§12) has not landed yet, so the physics comparison in `bench/` measures only the other engines for now, and sections 16 (apart from its anchors) to 19 describe planned modules.

This file fixes the conventions every module must share and says how the parts fit. If code needs to deviate, change this file in the same change and say so.

## 1. Ground rules

- **Game-agnostic.** Nothing in this repository knows about a particular game, art source or scene. Content preparation that is specific to a game (decimating models, rigging, retopology) lives with that game; the engine's input is standard glTF. A feature belongs here only if a second, different game would use it unchanged.
- **Faster than the alternatives, measurably.** Every design choice is judged against the benchmark scenes in `bench/`, which run the same content in three.js, Babylon.js and PlayCanvas.
- **Zero dependencies.** No npm packages, runtime or dev. Node 24+ runs `.ts` directly; the browser gets type-stripped ES modules. Competing engines appear only inside `bench/`, which downloads them; they are never committed.
- **Erasable TypeScript only:** no `enum`, `namespace`, constructor parameter properties or decorators. Relative imports end in `.ts`.
- **WebGPU first, with a planned compatibility tier.** The renderer is designed for WebGPU and that is the only backend today. A reduced WebGL2 compatibility tier is planned for browsers without WebGPU: the same game code and packs, the core image (PBR, instancing, skinning, shadows, bloom), no features that need compute shaders, and no performance promises. Do not write WebGL code until that work is scheduled, but keep it possible: **the base path of every new feature must work without compute shaders** (compute may power an optional faster or richer variant), and shader declarations stay generated from the binding and struct tables rather than typed by hand.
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

Positions and uv0 are dequantised in the vertex shader with a per-mesh scale and offset carried in the instance record. Indices are `uint16` when the mesh has at most 65 535 vertices, else `uint32`.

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
- Variants are a closed list: `{static, skinned} × {opaque, mask, blend} × {back-face culled, double-sided}` — cull mode is pipeline state in WebGPU, so double-sided doubles the list to 12 base variants, all entry points of one shader module — × the material's **texture set** (which of the base colour, normal, ORM and emissive slots hold a texture; 16 sets, `forward-pipelines.ts`), plus depth-only versions for shadows. The texture set specialises the fragment stage through pipeline-overridable constants (`MAP_*`): a slot without a texture is not sampled, and without a normal map the shading normal is the interpolated one. The engine compiles the 12 base variants of the common glTF set (base colour, normal, ORM) at start-up, overlapping device setup and downloads; `createScene` compiles the variants its content can draw with (each material on each vertex layout of its meshes) while its textures upload, so every pipeline still exists before the first frame. The pipeline cache is frozen at the first frame. A scene built later still compiles the variants it adds while it loads (load work, awaited before `createScene` returns, never inside a frame); any other creation after the first frame is counted in `lateCompiles`, and the example pages fail on it. Optional behaviour is switched with uniform flags when that is cheap.
- Shadow depth variants (`shadow-pipelines.ts`, `shaders/shadow.wgsl.ts`): `{static, skinned} × {opaque, mask}`, 4 pipelines indexed through the forward variant number so the same draw lists replay into them. **Deviation:** shadow casters draw both faces whatever the material's cull mode, so single-sided thin geometry (a wall seen from behind, a ceiling plane) still blocks light; acne is handled by bias, not by culling. Opaque variants are vertex-only. One more pipeline clears a single tile of a page to depth 0 (a full-screen triangle under a scissor). Their layout is `[shadow view (one uniform mat4), material, draw]`, so groups 1 and 2 are the forward ones.

## 7. Rendering (`src/render/`)

The frame is a fixed list of pass modules. Each exports `init`, `resize`, `execute`. In order: animation on the CPU (clip sampling, layers, IK and springs, joint matrices written to one buffer); the shadow views (see Shadows); the main pass in HDR with MSAA (static chunk bundles, then dynamic instances, opaque and mask first, blended far to near; particles will draw here, §18), resolved to the scene colour texture; the post chain; and one full-screen output pass (see Post-processing).

- Scene colour: `rg11b10ufloat` when `caps.hdrCompact`, else `rgba16float`. MSAA 4× on medium and above, 1× on low.
- Material model v1: metallic-roughness PBR (GGX), base colour, normal, ORM (R occlusion, G roughness, B metallic), emissive, alpha mode `opaque | mask | blend`, double-sided flag.
- Lights: point, spot and directional lights in a storage buffer sized at scene build (`SceneOptions.maxLights`), each tagged with a **light layer** index (0–7) and a **channel mask**; an instance's light mask selects the channels it receives. Baked lighting is stored per layer; the frame uniform carries one intensity per layer. The fragment shader walks local (point and spot) lights through `lightRange()`/`lightIndex()`, the flat list or a clustered grid (see Clustered lighting). Directional lights are stored with range 0, so the range test skips them in that walk, and are listed in `frame.directional` (up to three) for a loop of their own with no attenuation.
- Static geometry is grouped into **spatial chunks** (a uniform 3D grid, `SceneOptions.chunkSize`, default 16 m). Static meshes placed once are merged per chunk and material at scene build (and, unless `keepMergedSources`, not uploaded a second time); meshes placed several times are instanced, and so are meshes of more than `MERGE_MAX_VERTICES` (16 384) vertices, where one saved draw call is worth less than the load time of re-encoding their vertices (the bench load scene's first frame went from 1.37 s to 0.69–0.75 s, interleaved launches, same image). Each chunk records its own render bundles (opaque + mask, blend) and keeps an AABB; every frame the renderer culls chunk AABBs in one loop over typed arrays and executes only the visible chunks' bundles (blend chunks far to near), in one `executeBundles` call per set bit of their count, from preallocated arrays of 1, 2, 4, … bundles. Nothing depends on a known camera.
- Dynamic instances keep stable record and transform slots while they live (removal and reuse: §15). Per frame: dirty transforms and records are uploaded, opaque and mask items (kept sorted by state key, one segment per key, maintained as instances come and go) are culled by bounding sphere segment by segment: one loop per segment tests every plane and writes the draw order with no branch on the outcome (the plane results are combined through their sign bits, because instances scattered over the view pass and fail in no order a branch predictor can learn), and each segment with anything in view becomes one instanced draw; visible blended items are radix-sorted far to near. Measured on a desktop (Intel i7-12700K, NVIDIA RTX 4070 SUPER, Chrome 148 on Linux; viewer `scene=instances100k`, 42 046 of 100 000 instances in view, three interleaved launches each): the cull took 2.01–2.19 ms per frame with one comparison chain and a run merge per instance, and 0.89–1.26 ms per segment without the branch, with the same draw order, counts and image (the nine viewer scenes are pixel-identical before and after). The same loop under Node on that scene's motion costs 6.8–8.0 ns per instance wherever the camera points (42 %, 37 %, 33 %, 26 %, 8 % or all of the instances in view, or all of them behind the last plane), against 11.6–16.7 ns before. It loses in one measured case: when the first plane alone rejects every instance, the comparison chain stopped after one plane (5.5 ns) and the branch-free loop still tests five (6.8 ns). **Not measured on Apple silicon:** the form was chosen on x64 V8, where a conditional (`? 1 : 0`) and `Math.min` both compile to branches (16–17 ns per instance on the scattered set); compare both forms on the reference machine before relying on these figures there. Instance, joint and record storage grows by reallocation only when spawning finds no free slot, item or joint range, never in the frame loop.
- Tone mapping: Khronos PBR Neutral by default, selectable (see Post-processing).

### Shadows

`shadow-maps.ts` (runtime), `shadow-math.ts` (pure, tested), `shadow-pipelines.ts`, `shaders/shadow.wgsl.ts` (casters, tile clear and copy), `shaders/shadow-sample.wgsl.ts` (lookups).

- **Views.** A shadowed spot light owns one view, a point light six (cube faces, each a perspective projection slightly wider than 90° so the filter kernel never leaves its tile), and the first shadowed directional light one per cascade. Views are assigned at scene build to the lights whose `LightDesc.castShadows` is set, in light order, up to the tier's `shadowCasters` spot/point lights and `shadowCascades` cascades, at most `MAX_SHADOW_VIEWS` (32). A light keeps its views for the scene's lifetime; `light.info.z` holds the first view + 1. `setLight` may turn its shadows off and on again but cannot give shadows to a light that had none at build, nor change a shadowed light's kind.
- **Atlas.** `depth32float`, a 2D array of square pages of side `knobs.shadowMapSize`; each view is a power-of-two tile (`ShadowDesc.resolution` × page side, default 1 for spots and cascades, 1/2 for cube faces) packed largest first in Morton order (`allocateAtlas`). Pages rather than one large texture because a render pass on a tile GPU loads and stores its whole attachment: a frame that updates one view touches one page. The frame uniform carries per view the world → atlas-page matrix (tile placement baked in), the tile's clamp rectangle and the page, texel size and biases.
- **Static cache.** A second atlas with the same layout holds static casters only. A view's static depth is re-rendered when the view moves (any light move, or `ShadowDesc.moveThreshold` metres; a cascade re-fit) and otherwise kept. Each chunk records **one** depth bundle (`recordShadowBundles`) that binds a single "current view" uniform; `copyBufferToBuffer` fills it from the view's slot before each cache pass, so one bundle per chunk serves every view (bundles bake their bind groups). Chunks are culled per view with `cullChunks` plus the light's range.
- **Per frame.** A view is updated only when its static depth changed, or a dynamic caster in its volume moved, appeared, disappeared or animated (moves are compared against the last transform seen, so `setTransform` with unchanged values does not count; spawns, removals, visibility and tint-alpha changes bump `DynamicSet.epoch`; a spawn into a reused slot always counts as moved; written joints mark skinned casters). A removed or hidden caster's bounding sphere is tested against every view, and a view it touched is refreshed even when another caster took its place in the view's list in the same frame (despawned or hidden while another one is shown), so the count alone would not change; more than 64 such casters in a frame, or one that also moved that frame, refresh every view. Its page is then refreshed: the cached page is copied whole into the live page (`copyTextureToTexture`, which copies depth textures only as whole subresources, so whole array layers), and one pass loads it and draws the dynamic casters of every active view on the page, each culled to its view. A view that did not change redraws the caster list and draw order it built at its last update, which stay valid because none of its casters moved. The first design rewrote each tile with a full-screen triangle that loads the cached texel and writes `frag_depth`. In interleaved runs on the reference tile GPU it cost more than re-rendering the static casters (shadow pass 2.6 vs 0.4 ms in `scene=shadows`, 0.9 vs 0.3 ms in `scene=sun`, at 1080p), so the blit replaced it. Whether the blit beats re-rendering depends on how heavy the static casters are: it moves about 16 MB per refreshed page (copy, load, store) instead of rasterising them. Final design, same build, interleaved, 3 runs at 1080p (load average 5–7): GPU frame span cached vs `shadowcache=0` was 5.29 vs 5.10 ms (`scene=shadows`) and 3.98 vs 4.12 ms (`scene=sun`). That is within noise, so on these light static scenes the GPU saving is not established. Shadow draws per frame were 29 vs 119 and 4 vs 326, renderer CPU 0.090 vs 0.119 ms in `scene=sun`, and views that did not change encode no pass at all. `ShadowDesc.moveThreshold` 0.2 m on the moving key light of `scene=shadows` cut static re-renders over the run from 436 to 30 (hit rate 0.887 → 0.992). A per-view choice (re-render when a view's static casters are cheaper than a page copy) is a possible refinement. After 150 frames of motion in `scene=shadows`, and 900 in `scene=sun`, the image is bit-identical to rendering every view from scratch (`shadowcache=0`). Views of lights that contribute nothing or whose range misses the camera frustum are skipped. A view with nothing to do costs no GPU work and a few comparisons of CPU.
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
- An **instanced node** (`EXT_mesh_gpu_instancing`) is expanded when packing (`tools/pack/instancing.ts`). Every instance becomes one more placement of the node's mesh, baked into model space with node world · T · R · S (an accessor the node leaves out is the identity), exactly as if the file had one node per instance; the mesh is not drawn again at the node itself, and the node's children are not multiplied. Each instance is a part of its own, named as the node's part would be with `[k]` after the name, k from 0: `<node>[k]`, or `<node>[k]#p` per primitive when the mesh has several. An instance whose triangles all collapse leaves no part. The pack format has no notion of instancing, so the geometry is repeated, and `--stats` prints what that costs (§9). Packing fails, naming the file and the node, on a skinned node with the extension; on accessors the extension does not allow (translation and scale must be float `VEC3`, rotation a `VEC4` of floats, normalised bytes or normalised shorts, all with one count, and a node must have at least one); on an attribute name the extension does not define; on a zero quaternion or a non-finite value; and when the instances of one model expand to more than 2^26 vertices, counted from the file's vertex counts before the copies are made. Custom per-instance attributes (names starting with `_`) are not packed, with one warning per file; their count must still agree with the others. A node with the extension and no mesh is ignored with a warning. In a model with node animation (below), the instances of a node under an animated node follow that node's joint. On a real scene of 33 models exported from three.js, 10 required the extension and were rejected before; all 33 pack now, and the ten hold 2 100 instances of 83 nodes, which account for 637 kB of their packs (4 %).
- `uv.zw` (lightmap UV) is plain `unorm16` over [0, 1]; the instance's lightmap scale and offset place it in the atlas. Only position and uv0 carry a per-mesh dequantisation range.
- Textures are encoded images, stored once per pack by content hash and tagged with their usages (base colour and emissive are sRGB, normal and ORM data linear). Materials record which image and channel feeds occlusion (R), roughness (G) and metallic (B), and whether one image holds all three.
- Skeleton sections hold the root transform, inverse bind matrices and rest TRS of joints ordered parents-first; clip sections hold the glTF sampled tracks with shared time arrays. Byte layouts: `skeletonSectionLayout` and `clipSectionLayout` in `src/asset/pack-format.ts`. Each clip names its `encoding`: `sampled-f32` (the tracks as they are) or `reduced-q16` (keyframe-reduced within a model-space tolerance, rotations in 48 bits, translations and scales in 16 bits per component; `reducedClipSectionLayout`), chosen per section.
- **Node animation** (`tools/pack/rigid.ts`). A model whose clips move plain nodes (a wheel, a loader arm) has no skin, so the packer gives it a skeleton made from those nodes, named `nodes`. Joint 0, `(root)`, never moves. Every animated node with a static mesh at or below it is a joint named after the node (`node<i>` when it has no name), and so is every never-animated node above one that has a transform of its own, because the runtime composes joints as parent · T · R · S and each transform on the path must be a joint's; nodes that are exactly identity are left out. All geometry is baked into model space at the rest pose, as static geometry is, and each vertex follows one joint with full weight: that of its node when clips move the node, else that of the node's nearest animated ancestor, else the root. A joint's inverse bind matrix is the inverse of its rest transform, so identity joint matrices draw the rest pose. The model is one skinned mesh (split at 65 535 vertices like any other) and its clips are ordinary joint clips. Packing fails on a skin together with animated mesh nodes in one model, an animated node that is itself instanced, more than 256 joints (the root included), a zero rest scale on a joint or above it, and a joint's matrix that shears. `--no-node-animation` (§9) packs such a model at its rest pose as static geometry.
- The runtime does not distinguish a skeleton made from nodes from a skin: the model is spawned and animated like a character, and its joints carry the glTF node names, so an attachment (§15) can follow a wheel or a bucket found by name (`jointIndex` in `src/anim/skeleton.ts`). Two limits. Culling uses the rest-pose bounds although parts move (by up to 4.5 m in the measured files). Normals assume uniformly scaled joint matrices (§2), so a node that turns below a non-uniformly scaled ancestor is placed exactly and shaded approximately while turned; the packer warns. On a real scene of 33 models exported from three.js, 7 have node animation (39 clips, 4 to 65 joints); followed through every clip and compared point by point with the file's own node hierarchy, the largest position error is 0.10 mm, below the rest-pose quantisation bound in every file, and their packs grow by 3 to 19 %.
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
| `node tools/pack.ts <prepared.glb…> --out <file.bin> [--stats] [--order priority\|input] [--no-node-animation]` | Builds a pack (see §8). `--out-dir <dir> --group <name> <glb…> [--group …]` writes one pack per asset group; `--inspect <file.bin>` prints the TOC summary and verifies every section's length and checksum. Warns when a pack exceeds 16 MiB. `--stats` reports each model and mesh as built. For a mesh with expanded `EXT_mesh_gpu_instancing` nodes it also prints how many instances of how many nodes became how many parts, and what they add: triangles, vertices, vertex and index bytes before compression with their share of the mesh's, and TOC bytes. For a model with node animation it prints how the skeleton was made (animated nodes, transformed nodes above them, the root) and how many vertices follow a moving joint. `--no-node-animation` packs models whose clips move plain nodes at their rest pose as static geometry, for scenery, with a warning per model. |
| `node tools/typecheck.ts` | Optional: runs a TypeScript compiler found on the machine in `--noEmit` mode; skips with a notice when none is found. |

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
        resize(cssW, cssH, dpr), frame(scene, camera, now, update?), start(scene, camera, update?, after?), stop()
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
        exposure, envIntensity, clearColor (linear RGB background, default (0.012, 0.010, 0.009)), meshIndex(name), internal, attachments
Anchors (§16): ANCHOR_FIELDS, A_X, A_Y, A_DEPTH, A_VISIBLE, anchorOffset(anchors, a), isAnchorAlive(anchors, a),
        createAnchorElements(anchors, capacity?, threshold?), bindAnchorElement(e, a, element), rebindAnchorElement(e, i, a),
        applyAnchorElements(e) → style writes
Handles: DEFAULT_MAX_INSTANCES, MAX_ATTACH_DEPTH
Animation (src/anim): AnimWorld.remove(inst), get(id), version; AnimInstance.id (a handle), alive, version; JointSink.freeJoints?
Content: pack-reader's Pack.content() and placeModel() produce SceneContent (src/render/content-types.ts)
Lights: LightDesc.kind 'point' | 'spot' | 'directional', castShadows?, shadow?: ShadowDesc { resolution, normalBias, depthBias,
        near, moveThreshold (spot/point); cascades, distance, split, blend (directional) }; StaticInstanceDesc.castShadows?
```

## 11. Verification rules

- Pure logic (math, pack round-trips, animation sampling, sorting) has `node --test` tests.
- GPU code is verified in a real browser through `tools/shot.ts`: no console or GPU validation errors, a screenshot for review, and numbers checked against the reference budgets below.
- Screenshots and other run outputs go to `.shots/`, which is not committed.
- A change is done when its tests pass, the shot run is clean, and the heap does not grow across a 300-frame run.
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
| Determinism | The same inputs give bit-identical state on every machine and browser: the step path uses only `+ − × ÷` and `Math.sqrt` (no `Math.sin`, `cos`, `pow`, `exp` or other functions whose results may differ between JS engines), and every loop has a fixed order. A state hash function exists for tests and for network checks. |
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

Sections 16–19 are design contracts for modules that do not exist yet (except the anchors of §16, which have landed, as has §15: both describe what was built). They are written against the renderer described in §5–§7 and will be corrected, in this file, by whoever implements them. Each passed one admission test: at least two unrelated kinds of game would use it unchanged (named in each section). None of them may require compute shaders on its base path (§1).

Owner decisions (2026-11-30):

| # | Decision | Outcome | Status |
| --- | --- | --- | --- |
| 1 | Does the engine ship a font? | No font file in the repository. Text works out of the box through default CSS font stacks (a system interface stack and a system monospace stack); games name their own stack or load a font file. | Recommended; the owner asked what other engines do and had not confirmed |
| 2 | Where do glyph images come from? | The browser rasterises them (2D canvas) into an atlas. An own font parser and rasteriser is a later option. | Decided |
| 3 | Where are labels attached to world positions drawn? | In the UI pass: always sharp, drawn over the scene. Text that is part of the scene (depth-tested, lit) is a later addition. | Decided |
| 4 | Screen-reader support for engine-drawn UI | None. Known gap. | Decided |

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
- **Across modules.** Joint ranges go back to a first-fit allocator with a free list (`scene.freeJoints`): neighbours merge, a range at the top lowers it, a reused range is reset to identity and uploaded, and freeing twice is ignored. `AnimWorld.remove(instance)` takes the instance out of the update in O(1), gives joints the world allocated back through `JointSink.freeJoints`, and stops its id from resolving (`world.get(id)` → null). The removed object is inert and never reused. Instance ids have the handle shape. Shadows: see §7, Shadows (removals bump `epoch`, a reused slot counts as moved, removed casters' spheres are tested per view). Physics bodies and audio voices keep their own lifetimes; the game removes them.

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
| Shadows (`mode=shadow`, static cache on: 23 hits, 1 miss) | after a caster is despawned, and after a caster is despawned while another spawns in the same view in the same frame, the image equals a scene without it (0 pixels differ, dpr 1 and 2); the floor where its shadow fell goes from luma 78 to 127 |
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
- **Sky** is a pass that fills pixels left at far depth (0 under reverse-Z) from an analytic model evaluated per pixel; it costs nothing where geometry covers the screen.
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
- Emitter handles follow §15. Stats: live particles, spawned this frame, bytes uploaded, draw calls.

## 19. Vertex deformation (`src/render/`, `shaders/`)

Used unchanged by: an indoor game (flags, hanging cloth, flames), a driving game (roadside trees), a farming game (plants).

- A **deformer** is a named WGSL function applied in the vertex shader after skinning, in the forward and the shadow passes alike. The engine provides a few (sway by height with a per-instance phase, travelling wave); a game may register its own.
- Pipelines are a closed list created before the first frame (§1), so deformers are **registered before the scene is built**. A material names a deformer and its parameters, which live in the material parameter block.
- A deformer declares its **maximum displacement**. Culling bounds are padded by it. Static meshes that use a deformer are not merged, and shadow views containing deformed casters are treated as containing moving casters, so cached static depth stays correct. Deformed geometry does not cast shadows unless the material asks for it.
- Deformers read time from the frame uniform, so deterministic screenshot runs stay reproducible.
