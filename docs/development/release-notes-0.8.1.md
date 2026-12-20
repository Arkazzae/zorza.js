# Zorza.js 0.8.1 release notes

Zorza.js 0.8.1 adds cached 2D groups, masks, filters and editable paths. Both renderers can draw on demand. If you compare physics snapshots, review the [replay changes](#physics-and-replays) before upgrading.

[Implementation and checks](status-0.8.1.md) · [Previous release](release-notes-0.8.0.md)

## Canvas and frame scheduling

Both engines support [`onResize` and `createRenderLoop`](../reference/api/engine.md#viewport-and-on-demand-rendering). A single `invalidate()` schedules a still and enables redraws on resize. Switch to continuous updates with `start()` and pause with `stop()`.

## 2D

Use `fitCameraOnResize` to keep a board in view, or `onResize` for custom layout. You can omit the output object for an occasional call to `screenToWorld` or `worldToScreen`. Use `textureFromCanvas` to turn a drawing into a texture.

Tiled sprites now wrap at texel centers even for large panels and narrow atlas regions. Path edits validate their own indices before overwriting a reserved mesh. Simple solid fills can triangulate in one pass.

Cached layers update when hook parameters, secondary textures or the target change. Filters can recover after a failed compilation. Full-size masks and some single filters can present directly over a transparent clear.

A color matrix or displacement filter can reuse the previous source image when a group of solid rectangles moves by whole pixels. The filter still runs at the new positions. A failed submission leaves map changes pending for the next update.

On WebGPU, a blur or a filter chain reuses the two surfaces of the layer. This saves one RGBA8 image. A 512 × 256 layer saves 512 KiB. WebGL 2 keeps its intermediate surface so a failed update can leave the previous result intact.

Use [sprite groups](../reference/api/2d.md#sprite-groups) to move a set of sprites together. For a panel whose contents rarely change, use `addCachedGroup`. Moving its display sprite reuses the panel texture.

For a soft shadow or a cropped panel, create a layer with `createGroupLayer`. Apply filters with `filterGroup` and mask the result with `createLayerMask`. These [offscreen effects](../reference/api/2d.md#cached-panels-masks-and-filters) and cached panels require an engine created with `transparent: true`.

Use `createPath2D` for curves, fills and strokes. Pass the tessellated geometry to `createMesh`. To deform a textured grid, change its vertices with `projectQuad` or `updateRope`. Import these helpers from `zorzajs/2d`.

Grids from `createMeshGrid` now store positions and UVs in separate ranges of the same buffer. Editing both before a draw takes one upload. Call `changed` for each range you edit. Transferring the buffer to a worker detaches both views.

On WebGL 2, eligible batches of sprites with different textures can move together without another vertex upload. If an upload fails, the next draw resends the affected data. Cached panels refresh after text atlas changes and sprite removal.

On WebGPU, a batch of sprites with nearest filtering selects one of 16 textures in at most four comparisons. On WebGL 2, changing one bitmap glyph can update just its 16-byte atlas rectangle. This applies when the glyph stays in place and the whole batch uses one nearest-filtered texture with normal blending.

## Lighting and geometry

- Each GI worker reads probe hits from its own cache slots. Lightmap samples align with texel centres even with zero padding.
- Cluster LOD handles uneven triangle trees and checks every candidate at a shared vertex.
- When a replacement level needs memory held by a cancelled read, the stream waits for that read to finish. Make custom readers respond promptly to cancellation.

## Rendering and scene edits

Use [`screenToPlane`](../guides/picking-and-lines.md#pick-a-point-on-a-plane) from `zorzajs/input` to pick a point on a floor or wall. Pass a reusable output array when dragging.

- Split views leave uncovered pixels transparent when the engine uses `transparent: true`. Preparing views tracks changes to the canvas size and texture bindings.
- Stationary portals at native resolution can follow moving objects in the source view with less trailing. The [portal check](../../examples/flight-trail-check/panel.ts) compares both fixed and instanced panels with the source image and checks the foreground separately.
- WebGL 2 releases incomplete view and history buffers after allocation failures. WebGPU can retry at the previous size. A failed temporal frame clears the camera jitter before reuse.
- WebGPU resolves multisampled depth for temporal antialiasing even with depth of field off. Static materials with vertex hooks refresh their history even when the displacement bound is zero.
- Soft particles still require high or ultra quality. Volume fading also works with soft particles off.
- WebGL 2 prepares material variants for mirrored and stretched instances. Shader translation handles integer vector division and floating point remainder.
- Attaching a child with `keepWorld` uses the latest parent pose. Reused instances receive fresh user data and texture bindings. Picking visits each static instance once.
- Distant edits to blocks of 3D instances can skip the unchanged transforms between them. The renderer still combines nearby edits and dense runs to limit GPU calls.
- With multiple cameras, [frame statistics](../reference/stats.md#draws-geometry-and-memory) include uploads, visible items and culled items from every view. A transform uploaded once counts once.
- `instance.scale.set` reads each axis once. Fractional scale changes reuse a scratch buffer. Updating the ambient light keeps error reporting separate from the calculations shared by scenes.

## Physics and replays

Disabling a joint drive, limit or spring clears its stored impulse. Continuous collision detection respects body filters and joint exclusions. Shape casts return fresh contact points and recognise contact at the start of a sweep.

Contact slots start each use with fresh event and impulse data. Rolling resistance works when some rotation axes are locked. Sliders report reaction force and cone joints report torque. Joint break checks use peaks across the full step.

In 2D, contact points and rotation inputs go directly into reusable storage. The new allocation tests cover stacks of boxes, resting circles and writing 2,000 body poses into an output array.

Saved replay hashes for `joint-hinge`, `joint-mechanisms` and `snapshot` change because they include joint reactions. If you compare full snapshots, review the force and torque fields before updating your recordings.

## Animation and asset loading

- Constant step channels round-trip through clip compression. Spring chains follow instance scale, including changes while the chain is moving.
- Two-bone IK blends the end rotation by weight and reads the pose left by earlier procedural operations.
- Draco decoding respects seams and visited faces during prediction by vertex degree.

## Input, sound and text

- Disabling or blocking a look controller releases its drag. Replays restore the initial timestamp, including zero. Indexed gamepad bindings accept positive half-axes such as `PadLY+@0`.
- Seeking a paused stream updates the position used at resume. Invalid seeks leave the position intact.
- `MusicPlayer.define` rejects a single sound combined with an intro or loop. An intro and loop must be supplied together. Stem indices follow the active track.
- Dynamic fonts fall back to text metrics when the browser returns `NaN` for font ascent or descent.
