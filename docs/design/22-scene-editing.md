# RFC 22: Editing a built scene (`src/render/`, `src/engine.ts`)

Planned under Decision 26 as 5 pieces (`E0–E4`), backed by Node CPU prototypes and 200-cycle fragmentation simulations.

## Contract

Runtime editing is opt-in via `SceneOptions.editable: true`, so non-editable scenes stay completely untouched. Editable scenes keep references to their source `MeshDesc` and `StaticInstanceDesc` data and create arena buffers with `COPY_DST`.

Edits are staged, validated, and committed atomically through a serial queue:

```ts
const edit = scene.edit();
edit.addMeshes(...);
edit.replaceMesh(index, meshDesc);
edit.addTextures(...);
edit.replaceTexture(index, textureDesc);
edit.addMaterials(...);
edit.addStatics(...);
edit.removeStatics(group);
const report = await edit.commit({ budgetMs: 4 });
```

Validation runs synchronously as you stage calls, throwing `EngineError` without mutating anything. Indices reserve in staging order, and commits run one at a time in an engine-wide queue. The resulting GPU state and rendered frame must be byte-for-byte and pixel-identical to building a fresh scene from the post-edit content.

## 5-step commit lifecycle

1. `commit()` seals the edit batch and pushes it onto the serial queue.
2. When it reaches the head of the queue, the engine computes the minimal diff.
3. During the async load phase, new pipelines compile via `createRenderPipelineAsync` and new textures upload and generate mips. A frame mark spanning `engine.frame` keeps `lateCompiles` honest.
4. CPU merge and encoding work slices across `MessageChannel` turns between frames (`budgetMs` defaults to `4 ms`, with a timer fallback after `100 ms` idle). This work is excluded from dynamic-resolution miss detection and reported in `stats.cpuMs.edit`.
5. Between frames, an atomic swap installs the new buffers and bundles synchronously, rewrites dynamic records for replaced meshes, invalidates shadow views intersecting old or new chunk boxes, and frees replaced GPU resources in the scene scope. Any failure or `scene.destroy()` rolls back cleanly.

## Sub-allocators and limits

The mesh arena allocates pages per `(layout, indexFormat)` using best-fit coalescing free-lists, with each new page sized to `max(request, 256 KiB)`. Empty pages free immediately and there is no compaction in v1; growing the arena never invalidates existing render bundles.

`replaceMesh` preserves the mesh index, name, layout, submesh count and materials, and geometry features (morph targets are refused in v1). It updates counts, index format, quantization, bounds, live dynamic records (`rewriteUv0`), and shadow caster dirty flags.

Static instances gain `StaticInstanceDesc.group` (default `0`) and `merge` (default `true`; set `false` for large singletons you expect to replace). Edited chunks move from shared static buffers to exact-sized chunk-owned buffers, and only affected merge groups re-merge.

`replaceTexture` updates in place whenever size, format, and mip count match; otherwise it rebuilds referencing bind groups and chunks. `addMaterials` doubles parameter array capacity `N` on overflow (`O(log M)` full rebuilds). Version 1 doesn't support removing meshes, textures, or materials, and remains bound by the engine limits of 1,024 bind groups, 65,536 geometry rows, and 2,880 feature words.

## Prototype measurements (Node 26 fake WebGPU)

On Shape A (instanced tiles plus a 14.6k-vertex terrain), growing from 10×10 to 30×30 took `11.56 ms` (`+2.5 MiB` peak) via commit compared to `12.46 ms` (`100.7 MiB` peak) for a fresh rebuild, and adding 30 instanced tiles took `0.15 ms`.

On Shape B (unique merged patches), adding 30 merged patches took `9.89 ms`, adding a 2k-vertex building took `1.18 ms`, replacing the merged terrain took `7.85 ms` (`0.24–0.56 µs` per merged vertex), and replacing a mesh shared by 500 dynamics took `0.03 ms`.

Across 200 churn cycles, fragmentation peaked at `4.00 MiB` against `2.57 MiB` live (`1.56×`, zero leak) on Shape B, and `2.24–2.41 MiB` against `0.74 MiB` live on Shape A.

## Ownership, release and the backend seam (0.6.0)

Plan row 41 extends v1 with explicit release. The CPU side lives in `src/scene/edits.ts` (staging and the engine queue), `src/scene/edit-ledger.ts` (references and ownership) and `src/scene/edit-plan.ts` (what the backend receives), with no documented public surface until a backend applies edits.

- **Ownership.** The initial content, the default material 0 included, belongs to the scene, and so does anything an edit adds without a group. An asset added with `{ group }` belongs to that group. `claim(group, refs)` adds the group as one more owner, and the scene stays an owner of what it owned, so no group release frees the scene's content. `removeStatics(group)` removes statics only.
- **Releasing a group.** `releaseGroup(group)` removes the group's statics and takes the group off every owner list. It frees each asset that the change leaves without an owner and without a reference. An asset that another group's static, a remaining mesh or material, or a dynamic instance still uses is retained, belongs to the scene from then on, and is listed in the commit's report.
- **Releasing assets.** `release({ meshes, textures, materials })` frees assets whoever owns them, and is refused while anything outside the release refers to one.
- **Order within an edit.** Removing or releasing a group must come before adding to it. An asset the edit itself adds cannot be released in that edit.
- **Indices.** Indices are never reused. A released index, or one reserved by an edit that was aborted, stays dead. A failed edit keeps its reservations, so `commit()` retries it with the same indices, filling holes below a later edit's indices if one has published since; `abort()` gives them up.
- **Cancellation.** `abort()` also cancels a committed edit at any point before it publishes, for a request streaming no longer wants. Its commit rejects. A prepared edit is discarded at once, and a prepare that is still running is discarded when it settles. The queue moves on without waiting for it. An edit queued after it that refers to its indices fails at the head of the queue and names it.
- **Dynamic references.** The game's references come from the dynamic set, counting live handles and each item's material and skipping the slots spawned for statics. They are counted when the edit reaches the head of the queue and again at the publish point. If a mesh or material due for release is taken up in between, the edit is discarded and its commit fails.
- **Vertex updates.** `updateMesh(index, desc)` updates a mutable mesh's vertices in place. Build the mesh with `buildMesh`'s `mutable: true`, then build it again with `ranges: mesh` and the new values.
  - The update keeps everything `replaceMesh` keeps, plus the vertex count, the triangles (index bytes), the box and the `uv0` range. Other changes are refused with a pointer to `replaceMesh`.
  - The plan's `updateMeshes` lists the runs of vertices whose bytes differ from the published mesh, and the backend uploads only those. Seam copies and the generated normals and tangents around a moved vertex are among them, because the rebuild recomputes them.
  - An update is refused while a merged static places the mesh, since merging bakes the vertices. Place such a mesh with `merge: false`.
  - Bounds stay the pinned box, so culling and shadow bounds hold. The backend marks static shadow casters of the mesh dirty.
- **Rectangles written to textures.** `writeTextureRegion(index, { x, y, width, height }, data, layout?)` follows the 2D API's convention: rows are tightly packed by default, and `layout.offset` and `layout.bytesPerRow` are in bytes.
  - It writes to a texture created with `editable: true` and an RGBA8 usage; normal textures are excluded.
  - Bounds and the source layout are checked when the write is staged, and the texels are copied then, so the caller can reuse its array.
  - The plan lists writes in staging order, so a later write wins where two overlap. A replacement of the texture drops the writes staged before it.
  - An editable texture keeps its size on every quality tier: the tier's `textureMaxSize` does not shrink it, so written texel coordinates are the image's own.
  - `prepareEdit` only stages the texels (for example in a staging buffer). The live texture changes in `publishEdit`: the rectangle is uploaded and only the mip texels it reaches are redrawn (`src/gpu/mip-regions.ts`, `refreshMipRegion`). That work is queued ahead of the next frame's draws, so no frame sees half of it, and a failed, discarded or aborted edit leaves the previous image untouched.
- **Backend seam.** The backend's side is `prepareEdit(scene, plan)` (the load phase, in a child scope of the scene), `publishEdit` (synchronous, between frames) and `discardEdit` (safe after the scene was released). The engine calls `publishEdits(queue)` once per frame before flushing removals. Plans name statics by content index, never by draw position.
  - The engine side is wired (`src/engine.ts`, `RenderBackend` in `src/render/backend.ts`). Each staged description gets `createScene`'s checks at the call (`src/render/edit-checks.ts`, `SceneEditorOptions.checks`). A scene created with `SceneOptions.editable` gets an editor on the engine's one queue, and `Scene.edit()` opens its edits. The game's references come from `countDynamicReferences` over the scene's dynamic set, leaving out the slots `spawnStatics` filled (`DynamicSet.staticSlot`). `RenderBackend.textureSize(scene, index)` gives a texture's uploaded size for region writes. `prepareEdit` resolves a `PreparedEdit` whose `uploadBytes` the engine reports as `EditReport.uploadBytes`.
  - The appliers land in slices. `src/render/edit-apply.ts` is the CPU side both share (which plan fields a backend applies, what a plan adds, the bytes an upload writes). `src/render/edit-webgpu.ts` is WebGPU's; WebGL 2's is in `src/render/gl/`. A backend refuses, in `prepareEdit` and by name, a plan with a field it does not apply yet, so that commit fails before any GPU work. What a prepare makes goes into a child scope of the scene's, which the scene's adopts at the publish point (`adoptScope`) and a discard releases. `Scene.edit()` stays out of the API reference until both apply the fields streaming needs.

| Plan field | WebGPU | WebGL 2 |
| --- | --- | --- |
| `addTextures`, `release.textures` | applied | refused |
| `addMaterials`, `release.materials` | applied; past the room, which counts live materials, the set grows | refused |
| `addMeshes`, `release.meshes` | applied: no morph targets, secondary UV set or vertex attributes of its own | refused |
| `updateMeshes` | applied: the changed runs, written at the publish point | refused |
| `replaceMeshes` | refused | refused |
| `addStatics`, `removeStatics` | applied: no per-axis scale or glass; a glass static of the build is not removed | refused |
| `writeTextures` | applied: at the publish point, mips refreshed | refused |
| `replaceTextures` | applied: the groups and chunks recorded again | refused |

## Open items

- The rest of the appliers, in this order, which is the order `createEditStreamTarget` stages a level in. Each slice is gated on the bytes it writes and its peak memory against a fresh build of the same content, which is also the oracle for what is drawn.
  - Materials, growth. An editable scene's material set has room for max(64, 2 × its materials) (`EDITABLE_MATERIALS`; createMaterialSet's `capacity`), and an added material takes a slot in it on WebGPU: its blocks and entries are written (`writeMaterialSlots`), a group is made only for a new full key, and nothing else moves. Content indices are never reused but slots are: a released material's slot is free for the edits after it, the lowest free slot is taken first, and `SceneCore.materialSlot` maps content indices to slots. The engine translates at spawn, `setMaterial`, `setTextureTransform`, `setHookParam` and the game's reference count, and the backend translates a plan's meshes and statics once, at prepare, so every material index the renderer holds is a slot. A spawn whose `materials` name one an edit added copies its options. After an edit that releases materials publishes, no released instance slot keeps its items for a later spawn (`forgetReleasedItems`): the slot of a material they drew with may go to another. So are groups: one no live material draws with is free for later edits, whose new groups take the lowest such index first, so the 1,024 texture sets the sort key holds count live groups, and an edit that would need more is refused by name. An edit whose live materials need more slots than the room grows the set to max(2N, the slots needed) (`src/render/edit-grow.ts`). Prepare makes the new parameter buffer and makes every group a live material draws with again on it, under the same index and full key (`MaterialSet.keys`); it then records every chunk's bundles again (forward, blend and depth) from the draw lists the world keeps (`StaticWorld.casterLists`, `blendLists`) and what each chunk was recorded with. No chunk is planned or merged again and no mesh byte moves. Publish widens the tables to the new stride from what frames left in them, so a texture transform set while the edit waited is kept. It uploads the whole buffer, which `uploadBytes` counts, swaps the groups into the arrays every draw binds from and frees the old buffer. A failed edit frees the buffer it made. The bundles are recorded in prepare, on the main thread, at a cost that scales with the scene's static draws; it has not been measured on a large scene. An added material that is glass, names a hook, or would change the scene's parameter regions or shadow groups is refused by name; so is one that would change how an existing material draws.
  - Meshes (E0, E2). An editable scene's arena buffers take COPY_DST and are page 0 of its pools (`arena-pages.ts`); an added mesh is written into a vertex and an index range of them (a new page when none fits) and its rows draw from that page by `vertexSlot` and `indexSlot`. The arena keeps the build's merged meshes after the content's, so an added mesh takes an arena index of its own: `SceneCore.meshArena` maps content indices to arena ones at spawn, meshIndex and the game's reference count, and the backend translates its plans. A released added mesh gives its ranges back, and a page it leaves empty is destroyed at the publish point; a mesh of the build keeps its bytes in page 0. Its arena index and geometry rows are free for the edits after it, as are the entries of the merged meshes a chunk recorded again had (`placeInArena`, `ArenaFree`): an added mesh takes a free index and the smallest free run of rows that holds its submeshes, so the arena's entries and the 65,536 rows the sort key holds count live meshes. The build's entries are not taken again. After an edit that releases meshes, no released instance slot keeps its items, and a reused index's spawn bucket is forgotten (`forgetMesh`). Still to do: morph targets, secondary UV sets and vertex attributes (with the hook streams sized to the arena's rows), and replacements, which rewrite live dynamic records.
  - Vertex updates. An update keeps the mesh's vertex count, triangles, submeshes and quantisation box (the ledger's checks), so its rows, bounds and the mesh info records copy stay; only the changed runs go up (`src/render/edit-updates.ts`). Prepare finds where each run lives: the mesh's page and first vertex, its secondary UV stream on page 0, and the stream of every hook that reads a changed vertex attribute. It counts the bytes in `uploadBytes`. Publish writes them between frames, keeps the description in the edit state for later merges, and has every shadow view draw its casters again; the engine copies the mesh again for picking (`updatePickMesh`). A static is merged unless placed with `merge: false`, and the ledger refuses an update of a mesh a merged static places; a placement with `merge: false` stays instanced however often its mesh is placed (`staysInstanced`), so a mutable mesh is placed that way or drawn as dynamic instances. A mesh the build merged everywhere and never uploaded is refused by name.
  - Statics (E3). On WebGPU an edit touches the chunks of the statics it adds or removes and those holding a placement of a mesh whose count of placements crosses 1 (`static-edits.ts`); each is planned alone with the scene's counts and recorded again with `buildStaticWorld` on its statics alone, so it owns its buffers, bind group and bundles, and is put at its index (a new cell takes the next index). Its merged meshes go into the arena's pages, and so does a mesh the build merged everywhere once a placement makes it instanced. Statics can name meshes and materials the same edit adds. The test compares every chunk by cell with a fresh build of the live content (box, draws, triangles, shadow casting). Still to do: every shadow view's static depth is redrawn after an edit that touches chunks, where the design invalidates only the views a touched chunk's old or new box reaches; the build's shared static buffers stay until the scene goes; per-axis scale, glass statics and the per-bundle comparison of the equivalence test.
  - Region writes. An editable texture is RGBA8 at its image's size on every tier, past the tier's texture limit up to the device's (`decodeTextures`), and one given block-compressed levels is refused, at createScene and in an edit. A rectangle goes up with `queue.writeTexture`, rows tightly packed, so a 32 × 32 patch is 4096 bytes with no alignment added; the mip texels it changed are drawn again under a scissor per level (`refreshMipRegion`), in one submission (`src/render/edit-writes.ts`). A rectangle written to a texture the same edit adds goes in its prepare, as nothing samples that texture yet. The others go at the publish point in the order staged, so the last submitted frame sampled the old texels and the next samples the new, and a failed or aborted edit writes nothing to a live texture. The texture and the groups that bind it stay. `uploadBytes` counts the base-level bytes; the mip work is counted apart, as the texels drawn again per level (`PreparedWrites.mipTexels`).
  - Texture replacements. A replacement is uploaded as an added texture is and put at its index at the publish point, the old texture freed. Every group a live material draws with is made again on the textures as the edit leaves them, under the same index, and every chunk's bundles are recorded again, as for a growing set (`growMaterialGroups` at the set's own count, `encodeChunksAgain`); the parameter buffer stays. A rectangle written after the replacement goes into the new texture, in the prepare. Making again only the groups that bind a replaced texture is left for when replacements are measured to matter.
- The off-proof (`test/render/off-proof.test.ts`): on the recording fake WebGPU (`test/render/gpu-log.ts`), an editable scene never edited makes the calls a scene without the option makes, with the same contents, but for its room for edits (the material parameter buffer and the frame uniform's material stride). Before a slice that changes how scenes are built lands, `node test/render/off-proof-diff.ts <before> <after>` compares the log of a scene without the option between the two checkouts, and it must not change.
- Each backend's applier tests check the engine's side of the publish path too, as `test/render/edit-textures.test.ts` does on WebGPU: an edit publishes on the next `engine.frame` after its prepare resolves and not before, `scene.destroy()` with a prepared edit frees what it made, and the report's `uploadBytes` equals what the prepare uploaded.
- Slicing a commit's CPU work between frames within `budgetMs` (E1): prepares run as one task today.
- Editable textures (`editable: true`) keep their size on every tier; until region writes are applied, an edit that adds one is refused by name.

## Rejected for the appliers

- **Building the edited scene afresh in prepare and swapping it in at publish**, even as a first step. It would pass the equivalence tests and miss the reason for editing: a rebuild holds two scenes at peak (100.7 MiB against 66.5 MiB in the measured shape), uploads the whole content again, which the streamer would count against its per-update budget on every level, and gives the WebGL 2 applier no table changes to reuse. The appliers instead run the build's functions (`planStatics`, `createMeshArena`, `buildStaticWorld`, `recordShadowBundles`) on what a plan touches, as the commit measurements above did; a fresh build is only the tests' oracle.
- A material an edit adds cannot name a portable hook yet: the scene's registered hooks are resolved at build only. Device-dependent checks (a texture's size for the tier, a block format the device lacks) wait for the backend's prepare.
- Export `SceneEdit`, `EditReport` and the commit options from the package entry, with the API reference, once an applier publishes.

- Calibrate the default `budgetMs` (`2 / 4 / 8 ms`) under 60 Hz Chrome (`E4`) on both desktop and laptop hardware.
- Measure full chunk re-recording cost on Shape B in Chrome; if it exceeds `4 ms`, switch to power-of-2 initial material capacity.
- Confirm Decision 13 pipeline compile impact during gameplay, and later revisit morph edits, resource removal, and making `editable` the default.
