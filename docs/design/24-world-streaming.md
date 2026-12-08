# RFC 24: World streaming (`src/scene/streaming.ts`, `src/scene/stream-edits.ts`)

Plan row ["World streaming"](../development/plan-0.6.0.md) and milestone 9. A game describes regions of its world, each with detail levels it can load. Each frame the streamer decides which level each region should draw and loads it, within budgets. Each new level is swapped in between frames, so a region never shows a gap or two levels at once. Three pieces:

| Piece | Where | State |
| --- | --- | --- |
| Scheduler | `src/scene/streaming.ts` (`createWorldStreamer`, `distancePolicy`, `heightPolicy`) | Built, public in `zorzajs` |
| Scene side | `src/scene/stream-edits.ts` (`createEditStreamTarget`), `src/scene/stream-scene.ts` (`createSceneStreamTarget`) | Built on RFC 22's editor; streams into an editable engine scene on both backends (`test/render/stream-engine.test.ts`, `examples/stream-check`); public in `zorzajs` with the streamer ([World streaming](../reference/api/streaming.md)) |
| Pack levels | `src/asset/pack-reader.ts` (`packLevel`, `PackContent.textureSources`) | Built, public in `zorzajs` and `zorzajs/asset` |

## Scheduler

The streamer is generic in what a level is. The game supplies four things:
- the regions: a name, a world box, and a number of levels (0 is the finest);
- a policy: `(view) => level`, where −1 means none;
- a source: `load(region, level, signal)`, plus `uploadBytes(content)`;
- a target: `show(region, level, content, previous, signal)` and `hide(region, level, signal)`, each resolving once its step is published.

`update(camera, viewportHeight, dt)` runs once per frame and does the following:

1. **Views.** For each region it computes the inputs the policy sees:
   - `visible`: the box against all six frustum planes;
   - `distance`: to the box;
   - `height`: in output pixels, from the bounding sphere, as `lod.ts` computes it;
   - `approach`: the camera's velocity over the last step, projected toward the box centre;
   - the `drawn` and `pending` levels, for hysteresis.

   Two policies come with the streamer:
   - `distancePolicy(ranges, keep)` gives rings. A region keeps a level it holds until it is `keep` × that ring away, and it takes a finer level as soon as that level is in range.
   - `heightPolicy({ switchDown, switchUp, releaseBelow?, loadAbove? })` gives screen-space detail. The level follows the projected height, with a hysteresis band per transition as in `lod.ts`, and the region is released below `releaseBelow` pixels until it is back above `loadAbove`.
2. **Priority.** Regions are served in this order:
   1. visible regions that draw nothing;
   2. visible regions, by distance;
   3. regions the camera approaches, by time to reach;
   4. the rest, by distance.
3. **Cancel.** A step the policy no longer wants is given up:
   - a running load: its signal aborts, and a result that arrives anyway is dropped;
   - a loaded level waiting for its turn;
   - a swap or release not yet published: its signal aborts. If the target publishes it anyway, it counts as published.
4. **Budgets.** Three limits apply: loads at once, loads started per update, and bytes handed to the target per update. The first region of each update goes whatever its size, so a large region is never starved. `stats.worstUpdateBytes` records the most bytes handed over in one update. `stats.drawnBytes` and `stats.peakDrawnBytes` track the bytes of the levels drawn, as the source counts them.
5. **Failures.** A failed load or swap leaves the drawn level in place and is retried after a delay that doubles with each consecutive failure, up to a maximum. A release that fails waits the same way.

Coverage is guaranteed by construction: a region's drawn level changes only when the target publishes the step that replaces it. Time comes from `dt` and never from timers. `update` allocates nothing while the regions stay as they are (`test/scene/streaming-alloc-probe.ts`). Two V8 details keep it so:
- The streamer's clock is kept in a typed array, because a double in a variable that a closure writes is re-boxed on every write.
- Every action (cancel, abandon, load, show, hide) lives in one function too large for V8 to inline into `update`. The abort controllers, promises and callbacks those actions create would otherwise sit in `update`'s optimised code as references that die at the next collection. V8 then throws that code away, and the loop runs unoptimised, allocating about 9 bytes a region a frame, until it is compiled again. The test traces V8's inlining to check that nothing of the actions enters `update`.

## Scene side: RFC 22 edits

`createEditStreamTarget(editor)` stages each level as scene records with local indices (`StreamLevelContent`) and gives each level a fresh group id, counted up from `firstGroup`, which defaults to 2³⁰. All the steps handed over in one update go into one edit:

1. claims: each new level's group claims the shared textures it uses that the scene already holds;
2. releases: `releaseGroup` for every level being replaced or hidden;
3. additions: each new level's textures, materials (remapped with `mapMaterialTextures`), meshes and statics, under its own group.

Claims come before releases, so a room released in the same edit as its neighbour does not free the boundary texture the neighbour claims.

**Batching.** The edit queue publishes at most one edit per frame: the next edit's prepare starts only after the previous one publishes. Batching therefore removes the cap of one swap per frame. Only one batch is in flight at a time, and steps asked for meanwhile wait for the next batch. This keeps every batch staged against the published scene, never against an edit that may still be given up. The cost is coarser cancellation:
- giving up one step aborts its whole batch, and the batch's other steps go again in the next one;
- a batch that fails fails each of its steps.

RFC 22 could instead pipeline the queue, preparing the next edit while the previous one waits to publish. That would be considered only if batch restaging shows up as a measured problem.

**Shared textures.** A level gives each texture a key (`textureKeys`). The first level to add a key owns that texture; later levels claim it. The texture stays while any level using it is drawn and goes with the last. A key added earlier in the same batch is claimed within that edit. `packLevel` makes the keys from the image's content hash, its use, colour space and mipmapping, so equal keys mean the same texture in any pack. Since `content()` loads block-compressed variants (row 46), the key also names the loaded representation, a variant's block format or the image's MIME type. A region loaded where the device samples a variant therefore never shares with one loaded as the image, and an editable texture, which loads its image, never shares with the variant made from that image. Meshes and materials belong to their level.

**Upload bytes.** `target.uploadBytes(content)` is what a source hands the streamer as `uploadBytes`: the level's mesh data (vertices, indices, attributes, morph deltas) and its textures, less those whose key a level in the scene already brought. A texture counts at `textureBytes`, which `packLevel` gives per texture: a variant's levels, or an image's texels (RGBA8, R and G only for a normal map) with the mip chain the engine generates. Without them, compressed levels and decoded images count by their size and an encoded image by its encoded length.

**The game's instances.** Dynamic instances spawned from a level's meshes or materials hold them. `beforeRelease(region, level)` runs once per step, when its release is first staged, so the game can despawn them first. `onKept` reports a release whose step then failed or was given up. Assets retained anyway become scene-owned (RFC 22). The target then:
- lists them in `retained`;
- removes their textures from the shared keys;
- frees them all together with `releaseRetained()` once nothing uses them.

**Indices.** RFC 22 never reuses indices, so a long session leaves dead indices behind. On the ledger side each dead index costs a null entry and zeroed reference counts, plus the `countLive` arrays, which are sized to the highest index and built twice per releasing edit. On the backend side, the WebGPU applier gives a live material a slot from a free list (`SceneCore.materialSlot`), and a new texture set (bind group) the index of one no live material uses, so the material room and the 1,024 texture-set limit count live entries, and a material index ever used costs its index-to-slot entry, 4 bytes. Arena mesh indices and geometry rows get the same treatment: a released level's meshes, and the merged meshes of the chunks it left, give theirs to the levels after it, so the 65,536-row limit counts live meshes (`test/render/edit-meshes.test.ts` loads and releases a hundred levels within the first one's entries). A churn of 300 load/evict cycles returns the scene to its baseline (`test/scene/stream-edits.test.ts`).

## Pack levels

`packLevel(pack, placements)` loads the models of `placements` through `content()`, places their static meshes as `placeModel` does, and keys every texture as described above. With row 46's loading of variants it passes through `content()`'s `compression` and `editable` options, so a level loads the block-compressed variants the device samples. Skinned meshes are not placed; the game spawns them itself. A model with selected nodes (plan row 47) is one of them: the game spawns its placement in `onShown`, with an `AnimInstance`, and despawns it and removes the instance in `beforeRelease`, so an eviction leaves that placement's node handles reading nothing (`nodeWorldPose` false) and a return makes a new placement. `test/scene/stream-nodes.test.ts` and `examples/stream-nodes-check` check it on both backends.

## Open items

- **Upload bytes.** Report the bytes each edit's prepare actually wrote (`EditReport.uploadBytes`, promised by the backend) next to the target's estimate (`uploadBytes`). Budget on the measured figure when it is available.
- **Fixtures on hardware.** The outdoor grid runs on WebGPU (`examples/stream-check`, measured in `docs/development/gpu-testing.md`). The camera flies across a 6 × 6 grid of packed tiles, back and away. The check covers every frame and keeps the BC7 border texture every tile shares once. It records peak memory, the largest upload, the p99 frame interval and the resident counts on the way out and back, and the scene returns to its build once the camera leaves. Still to run:
  With `levels=2` the grid check swaps every tile between a fine and a coarse level by distance, and checks coverage through every swap and the shared border's index and texture object through every eviction. It runs on WebGL 2 too (`backend=webgl2`), where the scene keeps the capacity its vertex, index and table buffers grew to: the check then holds the bytes after a second round to those after the first. The rooms check (`examples/rooms-check`) walks a corridor of two-level rooms on both backends: it delays the fine levels, cancels one on turning back, fails one load and has it tried again, and teleports out during loads whose late results it drops, with a door texture shared across every room boundary.
