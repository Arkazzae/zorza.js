# Four UV sets and per-texture samplers

Experiment for the 0.9.0 plan row [Four UV sets and per-texture samplers](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

What does a mesh with vertex colours and a lightmap cost against the two-set layout, in bytes, vertex fetch and texture
bindings? Should [decision 15](../../architecture/decisions.md) ("Third per-vertex stream: not planned") change?

Base commit: `10c74d44`. Code: `examples/four-uv-sets-experiment/`. Nothing is in `src/` or in the package exports.

## Set-up

Linux 6.18, 20 threads, Node 26.15, Chrome 158, NVIDIA RTX 4070 SUPER under gamescope. Other builds ran at the same
time (load average 13 to 31), so **every time below is preliminary**. No phone, Apple or AMD hardware.

```sh
node --test test/examples/four-uv-sets-experiment.test.ts
node tools/build.ts
node tools/shot.ts --page examples/four-uv-sets-experiment/index.html \
  --url-params "backend=webgpu" --frames 1 --timeout 240
```

`backend=webgl2` selects the other backend, and `topology=points` or `topology=clipped` draws points. The GPU flags are those of
[GPU testing](../gpu-testing.md); WebGPU runs added `--enable-webgpu-developer-features` for unquantised timestamps.

## What the engine does today

The premise of decision 15 has moved: a second vertex buffer already exists. `uv.zw` holds a lightmap UV
(`TEXCOORD_1`) **or** an RGBA8 colour. A material that samples both `TEXCOORD_0` and `TEXCOORD_1` gets a second
buffer of `float32x2`, 8 bytes, at location 5. Decision 22 and [assets and packs](../../architecture/assets-and-packs.md)
mention only `uv.zw`.

Measured on generated GLBs through `buildPack` and `Pack.content()` (asserted in the test file):

| File | Kept | Message |
| --- | --- | --- |
| A texture on `TEXCOORD_2`, or 3 through `KHR_texture_transform.texCoord` | Refused | `materials[0] ('m') baseColorTexture: uses TEXCOORD_2; packs store uv0 and uv1 only` |
| `TEXCOORD_2` and 3 present, not sampled | Dropped | `meshes[0].primitives[0] ('q') attribute TEXCOORD_2 is ignored` |
| Every texture on set 1 | Set 1 baked into `uv0`; set 1 also in `uv.zw` | none |
| Sets 0 and 1 mixed | Second buffer, 8 B per vertex | none |
| Sets 0 and 1 mixed, coat on set 1 | Second buffer; coat map left out at load | `clearcoatTexture samples the second UV set, which the coat does not read yet; left out` |
| `COLOR_0` and `TEXCOORD_1` | Colour; no lightmap | `TEXCOORD_1 of 'q' is not kept as lightmap UV: COLOR_0 takes that slot in this mesh, which therefore cannot take a lightmap` |
| `COLOR_0` and a texture on set 1 | Colour and the second buffer (works, 32 B) | the same warning |
| Textures with different samplers | All sampled like the first textured slot | `normalTexture asks for a sampler of its own (…) and is sampled like baseColorTexture (…): one sampler serves a material's textures` |

In code, `buildMesh` refuses colours with lightmap UVs (`they share uv.zw, so a mesh has one or the other`), and
`createScene` refuses a lightmap on a static whose mesh has vertex colours. So the plan's own case, colour plus
lightmap on one mesh, cannot be drawn at all.

A mesh with the second buffer also loses features today: static merging (`static-merge.ts`), cluster LOD
(`cluster-lod.ts`), hooks (`hook-streams.ts`, `forward-variants.ts`), adding or replacing it in a scene edit
(`edit-webgpu.ts`) and impostor quads (`impostor-checks.ts`).

## Bytes per vertex

Static meshes; a skinned mesh adds 8 bytes in every column. "Extra stream" keeps the 24-byte record and puts what
`uv.zw` cannot hold into a second buffer, a UV set as `unorm16x2` and a colour as `unorm8x4`. "One stream" appends the
same 4-byte items to the record. A lightmap "of its own" is a set besides those the materials sample.

| Mesh | Today | Extra stream | One stream | Attributes |
| --- | ---: | ---: | ---: | ---: |
| Two sets, one sampled by nothing but the lightmap or baked into `uv0` | 24 | 24 + 0 | 24 | 3 |
| Two sets, both sampled by a material | 24 + 8 | 24 + 0 | 24 | 3 |
| Two sampled sets and colour | 24 + 8 | 24 + 4 | 28 | 4 |
| Two sets, one of them the lightmap, and colour | impossible | 24 + 4 | 28 | 4 |
| Two sets, colour and a lightmap of its own | impossible | 24 + 8 | 32 | 5 |
| Four sets, one of them the lightmap, and colour | impossible | 24 + 12 | 36 | 6 |
| Four sets, colour and a lightmap of its own | impossible | 24 + 16 | 40 | 7 |

The quantised second set would halve today's 8 extra bytes, at the price of a range per set in the mesh constants.
The 24 + 0 row for two sampled sets assumes the lightmap is not a third set. Seven attributes, plus two for skinning
and four for a hook, are 13 of the 16 that WebGPU allows by default and WebGL 2 reported here.

The engine asks for no more than the default `maxVertexAttributes` (16), `maxVertexBuffers` (8),
`maxSampledTexturesPerShaderStage` (16) or `maxSamplersPerShaderStage` (16): `src/gpu/gpu.ts` raises none of them.
This adapter offered 30, 8, 48 and 16. Hook streams and the second UV buffer share buffer slot 1, so an extra stream
needs slot 2.

## Vertex fetch

One grid of 1,050,625 vertices, 8 instances, a 4 × 4 target. The vertex shader adds every attribute into one varying,
so each case passes the same amount on. Cases of the same data drew the same pixel in both candidate layouts. Times
are GPU milliseconds of one run: the WebGPU median and the WebGL 2 25th percentile (WebGL 2 medians were two to three
times higher on the loaded host).

| Case | Triangles, WebGPU | Triangles, WebGL 2 | Points, WebGPU | Points, WebGL 2 |
| --- | ---: | ---: | ---: | ---: |
| Two sets, 24 | 1.50 | 4.55 | 3.13 | 3.12 |
| Two sets mixed, 24 + 8 (today) | 1.50 | 4.47 | 3.13 | 3.12 |
| Colour and lightmap, 24 + 4 | 1.50 | 4.56 | 3.13 | 3.12 |
| Colour and lightmap, 28 | 1.50 | 4.55 | 3.13 | 3.12 |
| Four sets, colour, lightmap, 24 + 12 | 1.61 | 4.88 | 3.13 | 3.12 |
| Four sets, colour, lightmap, 36 | 1.65 | 5.00 | 3.13 | 3.12 |
| Position only, record of 24, 28 or 36 | 1.50 | 4.55 | 3.13 | 3.12 |

- With triangles, up to 32 B per vertex costs nothing measurable. 36 B costs about 10 per cent more in one stream and
  7 per cent more as 24 + 12.
- The points cases (`topology=points`) did not separate any layout, position only included, so something other than
  vertex fetch sets their pace. They say nothing about fetch cost. The same holds for points outside the view
  (`topology=clipped`).
- An earlier form of the page passed each attribute on in a varying of its own, and its point times rose with the
  number of attributes. With one varying they do not, so that cost was the varyings.
- A position-only pass did not slow down with a wider record, so the usual argument for a split stream was not observed
  here. Tile-based phone GPUs may differ and were not measured.

## Texture and sampler binding pressure

Counted by the engine's own `forwardFragmentSamplers` and binding tables. "Maps" is base colour, ORM, normal and
emissive; lightmap, shadows and image-based lighting are always declared by a lit program. The four KHR lobes are not
on the base commit: their rows use branch `worktree-agent-ae09f79110c5db1c5` at `b73f82c5` and must be checked again
after the merge. Separate AO is reserved and not built; it would add one to each row.

| WebGL 2 units, custom environment | Without grid | With irradiance grid |
| --- | ---: | ---: |
| Maps | 11 | 12 |
| Maps, coat | 14 | 15 |
| Maps, coat, specular | 16 | 17 |
| Maps, lobes (branch) | 17 | 18 |
| Maps, coat, lobes (branch) | 20 | 21 |
| Maps, coat, specular, lobes (branch) | 22 | 23 |

The studio environment takes one less. The grid is not fitted: it stays off, or fails by name, where it does not fit.
What `fitGlMaterials` takes off "maps, coat" (with lobes where marked) with a custom environment:

| Units | Base | With lobes (branch) |
| ---: | --- | --- |
| 16 | nothing | three lobe detail maps and the coat normal map |
| 13 | the coat normal map | those, the coat and iridescence |
| 8 | the coat, normal, ORM and emissive maps | every lobe, the coat, normal, ORM and emissive maps |

On WebGPU, textures and samplers have separate limits. A lit stage declares 5 textures for the frame, 4 maps, 3 for
the coat, 2 for specular, 2 for glass and 6 for the lobes: 18 for maps, coat and lobes, above the default 16, which
the lobes' own fit handles. The irradiance grid adds none: it reads a storage buffer.

Per-texture samplers:

- **WebGL 2: no extra units.** Sampler state is bound to a texture unit, and every map already has its own.
- **WebGPU: one binding per distinct sampler, and they fit the default 16.** Today a lit material stage uses 3
  (shadow, environment, material), up to 5 with a hook and glass. The 16-texture limit leaves at most 11 material and
  hook maps beside the frame's 5 textures, so one sampler per map is at most about 14. The cost is elsewhere: each
  arrangement of samplers is another bind group layout, shader text and pipeline.

## How often it matters

The repository pins 42 Khronos sample models for its quality suite. None were downloaded on this host, so their
`.gltf` descriptors (JSON only, 0.8 MB) were fetched at the pinned commit. They are feature tests, not game content.

| Among 42 models, 322 materials, 384 primitives | Count |
| --- | ---: |
| Models with `TEXCOORD_2` or above | 0 |
| Materials that sample sets 0 and 1 both | 2 (`MultiUVTest`, `MorphStressTest`) |
| Materials with textures whose samplers differ | 0 |
| Primitives with `COLOR_0` | 2 (`BoxVertexColors`, `VertexColorTest`) |
| Primitives with `COLOR_0` and `TEXCOORD_1` | 0 |

No game file that needs more was found or supplied. The survey was a throwaway script and is not in the repository;
nor are the script that ran the lobes-branch rows and the one that printed the irradiance grid column.

## The offline remap

`remap.ts` is a glTF-to-glTF function on JSON alone, so it needs no engine change. For materials that share
primitives (variants included) it replaces a set that is an affine copy of another by a `KHR_texture_transform`, then
renames what is left to sets 0 and 1. It refuses by name three or more distinct sets, a shear, a normal map that
would turn or mirror against its tangents, a transform that a clip moves, and a missing set. It does not merge sets
that are Draco-compressed or moved by a morph target.

Renaming a set onto `TEXCOORD_1` displaces an unsampled `TEXCOORD_1`, which a pack would have kept as the lightmap
set; the report lists it as dropped. meshopt-compressed files were not tried. No such step existed before:
`tools/pack` holds only `prepare-orm.ts`, which refuses UV sets above 1.

The tests show a file the packer refuses (`TEXCOORD_2`) packing with its values intact, and a duplicate set losing
its 8-byte buffer. It cannot help with colour plus lightmap, with three distinct sets or with samplers. It was not run
on a file exported by a modelling tool.

## What failed or was not done

- The WebGL 2 medians were unusable under load, and no run was repeated on a quiet machine.
- No case found the point where vertex fetch, apart from triangle set-up, sets the pace.
- The vertex page measures raw pipelines, not engine frames.
- Candidate layouts were not built into the pack format, the arenas, static merging, cluster LOD or either renderer.
- Phones, Apple GPUs and Safari were not measured.

## Decision proposal

**Keep decision 15, and adopt the remap later as an optional offline tool** (beside `tools/pack/prepare-orm.ts`),
when a real file needs it. Do not add UV sets 2 and 3, and do not add per-texture samplers.

- No pinned sample uses a third set or mixed samplers.
- The remap answers files that use two of their sets, without any byte or binding in the runtime.
- A wider layout would touch the pack format, both renderers, shadows, TAA, merging, LOD and edits.

Decision 15's own condition, exact per-vertex data on lightmapped meshes, is met only by colour plus lightmap, which
is impossible today. If a game needs it, extend the decision then, for that pair alone: 4 more bytes (28 B), in an
extra buffer bound only for such meshes. At 28 B the measurements here show no difference between that and one wider record,
so choose by what the engine's merging and LOD can carry. Also amend the decision's wording: a second buffer for the
other UV set has shipped.
