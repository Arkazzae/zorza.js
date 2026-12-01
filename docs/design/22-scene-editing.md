# RFC 22: Editing a built scene (`src/render/`, `src/engine.ts`)

**Status:** Planned (Decision 26). 5 pieces (`E0–E4`); Node CPU prototypes and 200-cycle fragmentation simulations measured.

## Contract

Opt-in via `SceneOptions.editable: true` (non-editable scenes remain 100% unchanged):

- Keeps references to source `MeshDesc` / `StaticInstanceDesc`; arena buffers add `COPY_DST`.
- **Staged, validated, atomic, serial commits:**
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
- Validation runs synchronously when staging (throws `EngineError`, mutates nothing). Indices reserve in staging order; commits execute serially in an engine-wide queue.
- Resulting GPU state and image must be **byte-for-byte / pixel-identical** to building a fresh scene from the post-edit content.

## 5-step commit lifecycle

1. `commit()` closes the edit and pushes it onto the serial queue.
2. Queue head computes the minimal diff.
3. **Async load phase:** compiles new pipelines via `createRenderPipelineAsync` and uploads/mips new textures (`lateCompiles` stays honest via a frame mark spanning `engine.frame`).
4. **Budgeted CPU slicing:** spreads merge/encode work across `MessageChannel` slices between frames (`budgetMs` default `4 ms`, timer fallback after `100 ms` idle, excluded from dynamic-resolution miss detection, tracked in `stats.cpuMs.edit`).
5. **Atomic inter-frame swap:** swaps buffers/bundles synchronously between frames, rewrites dynamic records for replaced meshes, invalidates shadow views intersecting old/new chunk boxes, and frees replaced GPU resources in the scene scope. Failure or `scene.destroy()` rolls back cleanly.

## Sub-allocators and limits

- **Paged mesh arena:** Pages per `(layout, indexFormat)` with best-fit coalescing free-lists (`new page = max(request, 256 KiB)`). Empty pages free immediately; no compaction in v1. Render bundles are never invalidated by arena growth.
- **`replaceMesh`:** Preserves index, name, layout, submesh count/materials, and geometry features (morph targets refused in v1); updates counts, format, quantization, bounds, live dynamic records (`rewriteUv0`), and shadow caster dirty flags.
- **Statics:** `StaticInstanceDesc.group` (default `0`) and `merge` (default `true`; `false` for replaceable large singletons). Edited chunks transition from shared static buffers to exact-sized chunk-owned buffers; only affected merge groups re-merge.
- **Materials & textures:** `replaceTexture` updates in place if size/format/mips match, else rebuilds referencing bind groups and chunks. `addMaterials` doubles parameter array capacity `N` on overflow (`O(log M)` full rebuilds).
- **v1 scope:** No removal of meshes, textures, or materials (subject to 1,024 bind-group, 65,536 geometry-row, and 2,880 feature-word engine limits).

## Prototype measurements (Node 26 fake WebGPU, i7-12700K)

- Shape A (instanced tiles + 14.6k-vert terrain), 10×10 → 30×30: fresh rebuild `12.46 ms` (`100.7 MiB` peak) vs commit `11.56 ms` (`+2.5 MiB` peak); add 30 instanced tiles `0.15 ms`.
- Shape B (unique merged patches): add 30 merged patches `9.89 ms`; add 2k-vert building `1.18 ms`; replace merged terrain `7.85 ms` (`0.24–0.56 µs/merged vert`); replace mesh under 500 dynamics `0.03 ms`.
- 200-cycle churn fragmentation: Shape B `4.00 MiB` peak / `2.57 MiB` live (`1.56×`, zero leak); Shape A `2.24–2.41` / `0.74 MiB`.

## Open items

- Calibrate default `budgetMs` (`2 / 4 / 8 ms`) under 60 Hz Chrome (`E4`) on both reference machines.
- Measure full chunk re-recording cost on Shape B in Chrome (`> 4 ms` → power-of-2 initial material capacity).
- Confirm Decision 13 pipeline compile impact during gameplay, plus future support for morph edits, resource removal, and making `editable` default.
