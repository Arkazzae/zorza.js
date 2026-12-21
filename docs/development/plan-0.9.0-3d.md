# 3D features from 0.8.2 through 0.9.0

[Progress](status-0.9.0.md) · 0.8.2 has [shipped](release-notes-0.8.2.md). On 21 December 2026 the whole roadmap from 0.8.3 to 0.9.0 was set as the scope of this cycle.

Start with a door in a glTF scene. Load the artist's camera and lamp, pick the moving handle, rotate the door and change its finish. Save the scene and reopen it. The final check switches to a second camera during the interaction.

This plan combines the [Three.js r187, Babylon.js 9.38.0 and PlayCanvas 2.24.3 comparisons](../../bench/vendor-package.json) against the [0.8.1 development build](release-notes-0.8.1.md). Each version below is a proposed target. The [0.9.0 rendering plan](plan-0.9.0.md) keeps its existing scope and release checks.

## Priorities and releases

| Priority | Release decision |
| --- | --- |
| A | Required for the proposed version. Keep the release open if its acceptance check fails. |
| B | Target an optional feature in this version. Ship each passing feature independently. Record an explicit deferral and the failed check for any that miss 0.9.0. |
| B+ | Schedule first among optional features. Apply the same independent release and deferral rules as B. |
| C | Build a limited experiment by the indicated version. Publish evidence and a decision. A prototype carries no promise of a public API. |

These priorities apply to features. P0, P1 and P2 below are the existing [performance tooling milestones](plan-0.9.0-performance.md).

The Babylon.js comparison adds two requirements to the Three.js plan. Preserve authored visibility and return the source instance index when a player picks a copy. The three optional features from that comparison work together. Prefabs let a game reuse a room, variants change the finish on one door, and menu controls let the player choose it. Test each independently. The navigation experiment covers one character.

| Version | A · Required result | B+ and B · Independent additions |
| --- | --- | --- |
| 0.8.2 | Read authored scenes, cameras, punctual lights, node visibility and selected metadata. Report losses. | **B+** Measure imported instances for 0.8.3, **B** material variant mappings, JSON glTF with external resources and data URIs |
| 0.8.3 | Navigate groups and pick rigid nodes, imported copies and individual bulk instances. | **B+** Shared geometry for imported instances, **B** tag queries, scene prefabs, multiple hits and picking skinned or morphed triangles |
| 0.8.4 | Edit shared PBR values live. Keep separate occlusion maps. | Directional 2D animation blending, material variants, property animation, bump and AVIF import, material render states |
| 0.8.5 | Select, move, rotate and scale objects with visual guides. | 2D menu controls, automatic layout, UI localisation, camera controls, skeleton and normal helpers, decals and rounded boxes |
| 0.8.6 | Chain screen passes, combine water and contact lighting, outline a selection. | Video, texture arrays, 3D textures and target readback |
| 0.8.7 | Add screen-space reflections, GTAO and FXAA. | SSAO, SMAA, motion blur, SSGI and camera effects |
| 0.8.8 | Render sheen, anisotropy, iridescence and diffuse roughness. | Area lights, IES profiles, projectors and programmable GPU work |
| 0.8.9 | Save and reopen a scene including node visibility. Export a documented static glTF and GLB subset. | Restore object tags and chosen variants, more asset converters, 3D text and procedural geometry |
| 0.9.0 | Qualify the combined scene, profiler, upscaler, tracer, GPU baking, probes and Cluster LOD. | Qualify the five PlayCanvas additions, replay and visibility improvements independently. |

Keep 0.8.x changes additive. Existing calls, default images and assets must continue to work. Hold incompatible changes for an explicit 0.9.0 migration. Build optional tools outside the renderer's startup imports.

### PlayCanvas priorities

| Target | Priority | Feature | Acceptance check |
| --- | --- | --- | --- |
| 0.8.3 | B+ | Keep shared geometry on GLB import | One mesh and 125 transforms for `SimpleInstancing`. Picking still returns source index 62. |
| 0.8.3 | B | Find scene objects by tag | Removing a room clears its results even when a new object reuses a slot. |
| 0.8.4 | B | Blend locomotion from two input axes | A unit diagonal gives equal weights to forward and right. |
| 0.8.5 | B | Lay out menus automatically | A longer label or viewport resize preserves focus and updates hit areas. |
| 0.8.5 | B | Localise UI text | Switch Polish and English at runtime. Check plural forms and missing keys. |

## 0.8.2 · Import the authored scene

The [quality suite](../../bench/quality/README.md) supplies a common camera and lighting to all engines. Test the imported records separately. A successful pack can still lose the camera.

1. **A** Add a two-scene GLB fixture to [packer tests](../../test/pack/). Include a named hinge, duplicate display names, a lamp, a camera, an `extras` tag and a hidden object. Record every omitted camera, scene and unsupported extension with its source index or name. Reject unsupported required extensions.
2. **A** Preserve scene selection, source node IDs, parent transforms, perspective and orthographic cameras, `KHR_lights_punctual` and allowlisted `extras`. Keep the default static bake. Make live objects opt-in. Preserve source projection and light parameters when the runtime needs a different range or far plane.
3. **A** Store optional scene metadata separately from joint selection. Validate it in the [reader](../../src/asset/pack-toc-check.ts). Keep the [ZRZ1](../reference/pack-format.md) header and existing pack path. Avoid transforming vertices twice when restoring hierarchy.
4. **A** Carry `KHR_node_visibility` through packing and scene creation. Keep hidden geometry available when visibility changes. Test that a hidden node stays out of the first frame and picking, then becomes visible and pickable when enabled. Cover a hidden parent, a visible sibling and a file with no visibility extension.
5. **B** Preserve `KHR_materials_variants` names, primitive mappings, default bindings and materials used only by variants. Reject invalid indices. This is the import half of the 0.8.4 feature. Keep reporting partial support until selection and reset work.
6. **B** Generalise the [benchmark converter](../../bench/quality/glb-from-gltf.ts) behind an explicit resolver for `.gltf` files, relative buffers, images and data URIs. Bound decoded bytes and handle missing files and cancellation. Keep `loadGlb` working as before.
7. **B+ · Preparation for 0.8.3.** Measure the [current expansion of instanced meshes](../../src/pack/instancing.ts) on `SimpleInstancing` and variants with 1, 8, 125 and 1,000 translations. Record vertex, index and transform bytes separately from file size, packing time and frame cost. For 125 copies the 0.8.1 buffers totalled 81,000 bytes. PlayCanvas used 8,720 bytes including matrices. Treat these as fixture measurements. Choose the import path using Zorza's own results.

**Accept** when `MultiUVTest` and `TransmissionTest` each expose their camera. Verify the fixture through CLI, browser and worker packing. Select both scenes separately and compare world transforms, lamp type, cone angles, camera projection and tags. Test an unsupported required extension and the same optional one. Load the [legacy fixtures](../../test/asset/legacy-pack.test.ts).

## 0.8.3 · Find, instance and pick objects

Use the IDs from 0.8.2. They exist only in content packed with `authored: true` and placed with `addAuthoredModel`. Keep the hierarchy optional so a field of instanced grass needs no object per blade.

1. **A** Add groups with ordered children, traversal, lookup by name and ID, and application metadata. Link instances, model nodes, cameras and lights. Define duplicate names, cycle rejection, detach and removal. Keep game IDs independent of renderer slots.
2. **A** Extend [triangle picking](../../src/scene/mesh-picking.ts) for rigid parts stored as joints. Retain part-to-node mappings and transform each ray into the current part pose. Return block identity and local index for [`addMany`](../../src/scene/many.ts). Keep closest-hit queries allocation-free.
3. **A** Preserve the source node and local `EXT_mesh_gpu_instancing` index when the [packer](../../src/pack/instancing.ts) expands copies into parts. Resolve hits through the part mapping even if triangles are reordered. For `SimpleInstancing`, aim at copy 62 of 125 and verify index 62. The 0.8.1 test returned triangle 744 with no copy index. Keep this test separate from the `addMany` case.
4. **B+ · Shared geometry.** Add an opt-in pack path for `EXT_mesh_gpu_instancing` that keeps one mesh and the source transforms. Retain the expanded path for existing packs and unsupported transforms. Compare both paths on the 0.8.2 fixtures. Check non-uniform and mirrored scales, bounds, culling, shadows and the same source hit on WebGPU and WebGL 2. Require fewer geometry and transform bytes for 125 copies. Report upload and frame costs separately.
5. **B · Tag queries.** Support adding and removing tags on scene objects and finding matches for any or all requested tags. Keep tags independent of display names and renderer slots. Tag two objects `interactable` and only one `door`. Verify two matches for either tag and one for both. Repeat after changing a tag, removing a subtree, unloading a region and reusing a slot.
6. **B** Treat a reusable subtree as a prefab. Spawn copies with fresh object IDs, shared geometry and textures, independent transforms, skeletons and animation state, and their own lights and cameras. Remove one copy and its attachments together. Verify the other copy keeps its pose, lamp and active camera. Check the skeletons and clip clocks on two copies of `RiggedSimple`.
7. **B** Return sorted hits in caller-owned storage with an overflow signal. For deforming meshes, retain CPU pose data on request. Apply morph weights before skinning and refit conservative bounds.

**Accept** when `--node` leaves the door pickable at rest and after rotation. Hit `BoxAnimated` at 40% of its first clip. Repeat after reparenting, hiding, slot reuse and streaming. Check a bulk index after shrinking the active range. For B, compare `RiggedSimple` and `AnimatedMorphCube` against posed triangles. Report retained bytes and query time separately.

## 0.8.4 · Edit materials and blend character animations

Build on [live material objects](../../src/scene/material-object.ts) and [material tracks](../../src/anim/material-tracks.ts).

- **A** Update base colour, emissive colour, `metallic` and `roughness` through shared material handles. Upload only dirty records. Keep per-instance tint independent. Signal shading changes to temporal history, and to progressive accumulation once R2 adds it.
- **A** Preserve a separate AO map during import. Combine compatible channels into ORM during packing; [`prepare-orm`](../../tools/pack/prepare-orm.ts) already does this offline for compatible PNG images. Keep a separate binding for mismatched UVs or samplers. Report an unsupported combination before drawing.
- **B** Use the 0.8.2 mappings and [per-instance material bindings](../guides/scenes-and-instances.md) to list, select and reset a finish. On two ordinary instances, select `Blue` on one and verify `Base → Cobalt → Base` after reset. The other instance must stay on `Base`. Repeat with prefabs if available. Prepare all used pipelines before the switch. The stored mappings are per glTF part, while `setMaterial` works per submesh, which groups parts by default material. Parts with different mappings must be able to switch apart.
- **B** Bind typed tracks to named camera, light, object and material fields at load. For `KHR_animation_pointer`, animate `roughnessFactor` linearly from 0.125 to 0.875. Verify 0.5 at the midpoint and retain the existing UV transform tests.
- **B · Directional 2D blending.** Extend the [animation graph](../../src/anim/graph.ts) with a motion driven by two float parameters. Keep `blend1d` and explicit weights working. Use idle and four directions. At rest idle has weight 1. At full speed on a forward-right diagonal both clips have weight 0.5. Sweep across the rear direction and back through zero. Check continuity, normalised weights, root motion and a single footstep per marker.
- **B** Add `EXT_materials_bump` and `EXT_texture_avif` with explicit decode or fallback checks. Prepare optional depth, blending, stencil, clipping planes, alpha hashing and wireframe variants before use.

**Accept** when a shared finish changes on two objects in both views while an unrelated material and each tint remain intact. Test a separate AO texture with different UVs. Check that the next idle frame uploads no material changes. Verify shadows and depth for every enabled coverage mode.

## 0.8.5 · Manipulate a scene and build menus

Build on 0.8.3 selection and the [input and line APIs](../guides/picking-and-lines.md).

- **A** Add rectangle selection and a transform gizmo with local and world axes, snapping and cancel. Give the active drag precedence over orbit input. Expose one before-and-after transform per completed drag for undo and redo.
- **A** Draw grid, axes, bounds, camera frusta and light cones in the selected view. Reuse these guides in the frame inspector that [P1](plan-0.9.0-performance.md#p1-inspect-a-frame-and-test-a-cause) adds. Keep helpers outside normal scene picking, shadows and exports.
- **B** Build an optional menu using [2D drawing](../guides/2d.md) and [input contexts](../guides/input.md). Limit the first set to a button, a choice list, a slider and focus navigation. Test mouse, touch, keyboard and gamepad. Change a value while the menu owns input, cancel it and confirm the player and camera stayed still. Restore gameplay input on close. Test with plain values even if material variants are deferred.
- **B · Automatic layout.** Arrange [2D groups and text](../reference/api/2d.md) in rows and columns with padding, gaps and alignment. Recalculate affected bounds and pointer targets after resizing, changing a label or hiding a control. Rotate the viewport with a focused button and replace a short label with a longer one. Check focus, hit areas and overlap using plain strings.
- **B · UI localisation.** Resolve text keys from application-supplied catalogues. Support live locale changes, plural selection, a fallback locale and a visible key for missing translations. Verify `Graj` and `Play`, then `1 klucz`, `2 klucze`, `5 kluczy`, `12 kluczy` and `22 klucze`. Test string lookup independently of layout. When both ship, switch language with the menu open and keep the same control focused.
- **B** Add skeletons, vertex normals, angle-filtered edges, flight, map and arcball controls. Add projected decals and rounded boxes to the geometry tools.

**Accept** when the same drag selects the correct instance in perspective, orthographic and split-screen views. Test pointer cancellation, a mirrored parent and a resize. Undo must restore the starting pose. Detaching twice must leave no active listeners or GPU resources.

## 0.8.6 · Combine effects and manage targets

Follow [RFC 20](../design/20-custom-shaders.md). Use the per-view coordinates and lifetimes from M1. Keep the existing single `screen` hook working.

Decided 21 December 2026:

- The one-hook `screen` form stays and becomes a list of one.
- A pass runs before the temporal resolve, after it or after the output pass.
- Chain passes run in canvas views. A texture view may opt in.

- **A** Prepare ordered passes with named inputs, outputs, size, format, stage and `compat`. Reject cycles and illegal simultaneous reads and writes at load. Reuse scratch targets only when lifetimes do not overlap. Keep history separate per view.
- **A** Run water and [contact lighting](../reference/api/materials.md#interior-lighting) together before reconstruction. Add a selected-object mask and draw its outline at output resolution. Use the same selection IDs as the manipulator. Keep helpers and outlines out of temporal history.
- **B** Add frame-driven video uploads, typed 3D and array textures, and bounded asynchronous readback. Test pause, seek, odd row pitches, layer updates, cancellation and destruction during readback.

**Accept** when the door outline stays aligned through a camera cut and resize while water and contact lighting remain visible. Compare an identity chain with the [existing screen example](../../examples/screen-stack-check/). Run a portal and the main view in both orders where independent. Release every temporary target on replacement and failure.

## 0.8.7 · Add screen effects and cameras

Use the pass API from 0.8.6. Prepare depth, normals and motion only for consumers that need them. The engine writes no normals today.

Decided 21 December 2026:

- SSR and ambient occlusion read a second set of forward outputs: surface, and ambient radiance including environment specular. They are prepared only when a consumer is on, and are built after the 0.8.8 lobes.
- GTAO darkens ambient light only, never direct light.
- The existing `contactLighting` pass is the SSAO candidate to evaluate, not to rebuild.

- **A** Implement SSR with a defined miss fallback to environment or probe reflections. Keep the water reflection path independently selectable. Add GTAO with a radius in world units. Offer FXAA for a view running without temporal antialiasing.
- **B** Evaluate SSAO as a lower-cost AO option and SMAA as an alternative to FXAA. Add motion blur using valid velocities. Test SSGI separately from [diffuse GI](../reference/api/gi.md) to avoid counting the same light twice.
- **B** Add a texture background, a six-face camera for dynamic environment updates and a stereo camera pair. Exclude the reflective object from its own capture and isolate the histories of each eye.

**Accept** when the [SSR checks](../../examples/ssr-check/) exercise the public API on supported profiles. That API is not in the engine: commit `427055bc` took it out of 0.6.0, so restore it with the feature. Check off-screen misses, moving occluders, mirrored surfaces, clear depth, glass, alpha coverage and camera cuts. Compare occlusion on a flat wall and at a corner. Record full-frame cost and target bytes per effect and in combination. Report unsupported formats explicitly.

## 0.8.8 · Extend lighting and materials

Use the material update path from 0.8.4. Keep optional variants outside the ordinary metallic-roughness path.

Decided 21 December 2026:

- The KHR lobes share one feature bit and one lazily loaded module. A factor of 0 turns a lobe off. Clearcoat is the template.
- The material feature word is first widened to two words, as a refactor that keeps stock shader texts and program keys byte-identical. Separate AO, alpha hashing and clipping take bits from the second word.
- The seven extensions from the Three.js comparison are sheen, anisotropy, iridescence, diffuse roughness, bump, AVIF and the animation pointer.
- The two from the Babylon.js comparison are node visibility and material variants.

- **A** Add `KHR_materials_sheen`, `KHR_materials_anisotropy`, `KHR_materials_iridescence` and `KHR_materials_diffuse_roughness`. Implement each through parser, pack, reader, descriptor and both renderers. Test factors, texture channels and colour spaces independently. Update the [support table](../reference/gltf-support.md) only after verification.
- **B** Add rectangular area lighting, IES spot profiles and projected textures independently. Document shadow support per light. Measure light-list and sampler costs in a mixed scene.
- **B** Extend the 0.8.6 resource model with a WebGPU compute pass over declared buffers. Validate the [binding limits and compatibility path](../design/20-custom-shaders.md#hard-budgets) during preparation. Compare a particle update against a deterministic CPU implementation.

**Accept** each PBR extension on an isolated fixture and combined materials under direct light and HDR illumination. Include cloth, brushed metal, thin films and matte surfaces. Verify tangent orientation, reflected transforms, normal maps and a disabled feature. Record the status of the seven extensions from the Three.js comparison and the two selected from the Babylon.js comparison, including any deferred B items.

## 0.8.9 · Save scenes and exchange assets

Use source IDs from 0.8.2, object IDs from 0.8.3 and material overrides from 0.8.4. Keep scene saving independent of a visual editor.

- **A** Save a versioned JSON snapshot of the hierarchy or a subtree, asset references, camera, lights, local visibility, selected metadata and material overrides. Restore parent links by ID. Test a hidden child after restoring and toggling its parent. Exclude GPU resources, listeners, transient selections and executable code.
- **A** Export static triangle meshes to `.gltf` with buffers and to self-contained `.glb`. Include transforms, texture references, base PBR, cameras and punctual lights. Report every omitted feature. Keep snapshots authoritative for game-specific state.
- **B** If variant selection ships, store each instance's choice by stable asset and variant identity. Restore two doors with different finishes and reset only one. Report missing choices and use the authored default. Keep the static exporter limited to the active finish and report omitted alternatives.
- **B** When tag queries ship, save the tags on each object and rebuild the lookup on restore. Check that loading the same room twice creates distinct matches and deleting one copy removes only its results.
- **B** Add separate offline import and export modules for OBJ, PLY and STL. Prioritise OpenEXR input for environments. Convert SVG paths and supplied TTF glyph outlines to [extruded geometry](../reference/api/content-and-geometry.md#drawn-outlines-and-extrusion). Keep fonts application-supplied.

**Accept** when the saved door reopens with the same parent, pose, visibility, finish, tag, camera and lamp. Reimport the GLB with Zorza and the pinned Three.js and Babylon.js loaders. Check the JSON variant with an independent reader. Compare world bounds, transforms and material values within recorded encoding tolerances. Reject missing assets and cycles with the offending ID.

## 0.9.0 · Integrate and qualify

Start the existing rendering work alongside the 0.8.x releases. The dates of those releases do not determine when a renderer experiment may begin. Use the [rendering plan](plan-0.9.0.md#delivery-order) for dependencies and the [tooling checks](plan-0.9.0-performance.md#release-checks) for promotion.

| Work window | A · Existing milestones | Independent work |
| --- | --- | --- |
| 0.8.2–0.8.3 | Freeze M0 controls. Start P0 trace attribution, M1 view state and R1 ray checks. | Save baseline import and picking results. |
| 0.8.4–0.8.5 | Finish P0 before optimisation. Begin P1 inspectors, U1 reconstruction, C1 cluster tests and R2 after their prerequisites. | Test V1 visibility against the flat loop. |
| 0.8.6–0.8.7 | Connect P1 to selection and passes. Integrate U2 histories, scale changes and material reactions after U1. | Trial V2 indirect draws and Hi-Z after V1. |
| 0.8.8–0.8.9 | Check R2 progressive tracing, GPU lightmaps and probes. Rehearse M2 with P1, U2, R2 and C1. | Qualify P2 individually. Trial V3 only after V2 and C1. |
| 0.9.0 | Run M2 with the supported combinations and publish measured limits. | Include V2 only if it passes the visibility and cost checks. |

**A · Combined test.** Load the saved door scene at half resolution. Check hidden objects stay hidden and that selecting an imported copy returns its source index. Move the door, change its emissive surface, turn through the doorway and cut the portal camera. The first exposed frame must contain the room. Keep unrelated view histories intact. Check that the progressive preview resets on a scene edit and reproduces a fresh first sample.

**B · Game example.** When prefabs, variants and menu controls pass, spawn two copies of a room. Use the menu to change the finish of one door, save and reload, then remove the other room. Check the surviving door, camera, lamp and input focus.

**B+ and B · PlayCanvas checks.** Report each of the [five additions](#playcanvas-priorities) separately. With the available features enabled, find the tagged door, move towards it diagonally, change the language while the menu is open and check the new layout. Pick the same imported copy before and after reload. Repeat the A test with optional features disabled.

Repeat the interaction on WebGL 2 with the existing TAA or spatial path and CPU or worker GI. Load GPU-baked lightmaps on both backends. Verify the [M2 criteria](plan-0.9.0.md#proposed-acceptance-criteria) on the original tracks as well. A failed visibility trial must leave the ordinary draw path usable.

## C · Experiments and decisions by 0.9.0

| Target | Experiment | Evidence to collect before expanding scope |
| --- | --- | --- |
| 0.8.4 | Four UV sets and per-texture samplers | Compare a mesh with vertex colours and a lightmap against the two-set layout. Measure bytes and binding pressure. Revisit decision 15 before changing the vertex stream. |
| 0.8.5 | CSS 3D elements | Compare nested transforms, clipping and pointer targeting with existing HTML labels. Keep DOM code outside workers. |
| 0.8.6 | A typed shader graph for use cases covered by Three.js TSL | Compile one graph to the portable hook subset. Compare output and pipeline count against a handwritten hook on both backends. |
| 0.8.7 | Route finding for one NPC | Load a prepared navigation mesh with two routes. Use A* to find a corridor and feed waypoints to the [character controller](../../src/physics/character.ts). Close one door and recompute. Close both and report an unreachable goal. Measure query time and memory. Keep mesh generation and crowd simulation separate. |
| 0.8.7 | WebXR sessions for VR and AR | Test stereo views, controller and hand poses, session loss and return to the ordinary camera on hardware. Record unsupported devices. |
| 0.8.8 | Gaussian splatting | Import one bounded splat scene. Measure loading, sorting, opacity, depth against triangles, peak bytes and frame time. |
| 0.8.8 | GPU meshlet selection and a hybrid visibility buffer | Compare with Cluster LOD at matched error. Check masks, motion and overflow. Test separately from the V2 indirect path. |
| 0.8.9 | NURBS and Marching Cubes | Verify patch seams, normals, closed surfaces and bounded mesh generation. |
| 0.8.9 | FBX and USD family import, USDZ export | Trial explicit subsets as offline glTF converters. Check units, axes, hierarchy, materials and omission reports on independent files. |
| 0.9.0 | Visual editor scope | Demonstrate select, transform, undo, redo and reload in a standalone example. A full editor would require revisiting [decision 9](../architecture/decisions.md). |

## Revisit after 0.9.0

Defer the other Babylon.js proposals. These include interactive panels on 3D surfaces, complete glTF behaviour graphs, navigation mesh generation, crowd avoidance, animation retargeting, baked animation textures, order-independent transparency, full OpenPBR, floating origin and 3D Tiles. Revisit each with a game that needs it and a way to measure its cost. Keep the visual editor outside the current engine scope.

## Release checks for each version

- Keep default packs byte-identical unless the model uses the new feature.
- Keep [the engine contract](../../ARCHITECTURE.md#1-ground-rules). Use independent TypeScript implementations, zero runtime dependencies and no WebAssembly. Keep third-party implementations in benchmarks. Exercise public features in two unrelated games, for example a puzzle and a driving game.
- Run the [source and package checks](setup-and-testing.md) for affected entries. Compare disabled features against the previous release. Preserve [startup](../../tools/start-ceiling.json) and [first-frame limits](../../tools/first-frame-ceiling.json) for 2D and 3D. Require no extra pass, persistent allocation or steady-state frame allocation when unused.
- Verify affected pages on WebGPU and WebGL 2 with zero GPU errors, zero late compiles and flat heap over 300 frames. Apply the [quality checks](benchmarks-and-quality.md#merge-gate-for-rendering-changes) to rendering changes. Record the fallback for every unsupported combination.
- Publish results by feature with the commit, backend, fixture, pass or deferral, evidence and known limits. Include proposed API changes in the reference only when implemented. Record any migration separately.

## First implementation changes

1. Reproduce the camera omission, a hidden node and optional versus required light behaviour in [glTF tests](../../test/pack/glb.test.ts). Add a pack inspection assertion independent of rendered pixels.
2. Extend [the pack report](../../src/pack/report.ts) and [GLB parser](../../src/pack/glb.ts) with named loss diagnostics. Verify that legacy packs still open and that existing geometry bytes remain unchanged.
3. Add the scene metadata reader and writer, then expose scene selection in the CLI and browser packer. Add a door fixture beside [the selected-node tests](../../test/pack/selected-nodes.test.ts). Reuse it for each subsequent release.
