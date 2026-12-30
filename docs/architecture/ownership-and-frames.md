# Proposal for resource ownership and frame boundaries

Keep the public entry points and the [module map](../../ARCHITECTURE.md#3-module-map-and-ownership). Change where the engine checks ownership, commits work and advances time. The aim is to make the answer to three questions clear in the code of each operation.

1. Who can still use the resource?
2. Which writes are visible if this operation fails?
3. Which frame or simulation step owns this event?

This is a migration proposal. The first section describes the current implementation. Later sections describe work that can land independently.

## Changes already in the engine

- The engine checks its set of live scenes before advancing the clock. A call to `start` during an update affects the next frame. The submitted frame keeps its own callback.
- [Camera views](../../src/engine-views.ts) own their canvas projection and label updates. [Particle setup](../../src/fx/scene-particles.ts) chooses the backend only for scenes that declare emitters. Once a backend returns a scene, later setup failures use one cleanup path in [the engine](../../src/engine.ts).
- [Scene edits](../../src/scene/edits.ts) check live resource conflicts again before publication. [Subtree restore](../../src/snapshot/restore.ts) records shared material writes separately from objects to remove.
- Releasing a scene clears temporal references, including the direct output saved by the WebGPU upscaler. The standard test command and all four CI shards enable the garbage collector needed by the [retention tests](../../test/render/destroyed-scene-record-retained.test.ts).

## Assign one owner to each lifetime

Keep private resources next to the code that releases them. A table of borrowed references needs a way to forget a single owner while the table itself stays alive.

| Owner | Owns | When it ends |
| --- | --- | --- |
| Engine | Canvas, backend, clock, active loop, set of scenes | Stop scheduling. Destroy scenes, then release the backend. |
| Scene | GPU memory scope, editor, views, frame hooks | Refuse work, cancel pending reads, detach from output and history, then release memory. |
| View or temporal pass | Its projection, valid raster rectangle and history | Clear camera and scene references, including any saved direct path. |
| Streamed pack | Decoded sections, pending reads and derived caches | Settle pending readers and remove every cache entry that refers to a released section. |
| Physics world | Collider storage and shape identities | Reuse a shape slot only after both live colliders and restorable history have released it. |
| Audio instance | Voices, pending loads and decoded buffers | Invalidate unfinished loads before freeing buffers and disconnecting nodes. |

Use the existing generation checks for recycled handles. Carry the generation across any call into game code, including iteration over a caller-provided iterable. A freed slot can already have a different owner when that call returns. For asynchronous work, capture the owner at the start and check that it is still live before publishing the result.

### Next change for physics history

Byte snapshots can be copied without consulting the world. The world cannot tell when the last copy disappears. Keep the existing restore contract for those snapshots. If the cost of long rollback histories warrants an API change, add an opt-in bounded history with explicit eviction. Each entry would hold a list of referenced shape IDs. Evicting the oldest entry would release its references. Test by alternating two branches with different shapes, restoring both, then evicting one and checking that the other still restores.

## Give each mutation a commit point

Use the sequence in [RFC 22](../design/22-scene-editing.md) for operations that cross a resource boundary.

| Phase | Allowed work | On failure |
| --- | --- | --- |
| Prepare | Validate all names and formats. Allocate private resources. Record the source version. | Free the private resources and settle the caller's promise. |
| Recheck | Check owners, current holders and capacity just before publication. | Drop the prepared result. Leave the old resources usable. |
| Publish | Swap the prepared references synchronously. Keep this phase free of awaits and user callbacks. | Move any operation that can fail back into preparation. |
| Retire | Release superseded resources after the last consumer lets go. Deliver callbacks once. | Report cleanup errors separately from the commit result. |

Some APIs have to write through live setters. For those, record the old value of every successful write and undo changes in reverse order on failure. Discard that history on success. A later `remove()` only tears down what the operation created.

Start with snapshot cameras and scene construction. Inject one failure after each stage. After every failure, compare the pre-existing scene, pending requests and resource counters against their values before the call. A second attempt at the same capacity should work.

## Separate frame time from simulation time

A display frame can have zero, one or several simulation steps. Keep distinct storage for transitions seen by the UI this frame and transitions waiting for the first simulation step.

| Stage | Reads | Writes |
| --- | --- | --- |
| Begin frame | Device events or a recording, ordered by arrival | Current positions, press origins and frame transitions |
| Update UI once | Frame transitions, active canvas scene | Focus, captured pointer, menu actions and consumed controls |
| Begin each tick | Pending simulation transitions | One tick's edge flags, then clear the pending flags |
| Simulate | Tick inputs and fixed duration | Ordered contacts, markers and transforms |
| Submit | One scene and camera selection, the current raster bounds | Output picture, view history and the matching callback |

Only the visible canvas scene receives ordinary pointer events. Rendering into a texture has no effect on input ownership. Keep colour output dimensions separate from the valid depth rectangle, including after an upscaler runs.

For a new recording format, preserve the pre-existing control state before applying the first event. Compare what the game reads, including held duration, button transitions and pointer slots. Keep older recordings in the regression suite.

## Roll out in small changes

1. **Finish the resource boundaries.** In each optional module, identify the code that owns references across frames or awaits. Add a release test keeping the engine or pack alive. Track JS reachability with weak references and GPU usage with the existing byte counters.
2. **Make failure paths reversible.** Start with loaders and live scene mutations. Cover cancellation after preparation, a conflicting user action before publication and a subsequent successful retry.
3. **Compare equivalent runs.** Exercise one long step and several shorter steps, forward and reverse animation, and both orders of visibility changes and user pauses. Compare events as well as final transforms. State explicitly where a step limit permits time to be dropped.
4. **Preserve the cost model.** Keep optional modules behind their current entry points. Run the package checks for both backends and the allocation probes before moving logic into a frame path. Keep the start and first-frame budgets at or below their current values.

No new runtime dependency or global event dispatcher is needed. The existing typed arrays, scene scopes, versioned data and module-specific hooks cover these roles. Only extract a shared helper when two call sites have identical ownership and failure semantics.
