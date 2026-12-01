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

## Prototype measurements (Node 26 fake WebGPU, i7-12700K)

On Shape A (instanced tiles plus a 14.6k-vertex terrain), growing from 10×10 to 30×30 took `11.56 ms` (`+2.5 MiB` peak) via commit compared to `12.46 ms` (`100.7 MiB` peak) for a fresh rebuild, and adding 30 instanced tiles took `0.15 ms`.

On Shape B (unique merged patches), adding 30 merged patches took `9.89 ms`, adding a 2k-vertex building took `1.18 ms`, replacing the merged terrain took `7.85 ms` (`0.24–0.56 µs` per merged vertex), and replacing a mesh shared by 500 dynamics took `0.03 ms`.

Across 200 churn cycles, fragmentation peaked at `4.00 MiB` against `2.57 MiB` live (`1.56×`, zero leak) on Shape B, and `2.24–2.41 MiB` against `0.74 MiB` live on Shape A.

## Open items

- Calibrate the default `budgetMs` (`2 / 4 / 8 ms`) under 60 Hz Chrome (`E4`) on both reference machines.
- Measure full chunk re-recording cost on Shape B in Chrome; if it exceeds `4 ms`, switch to power-of-2 initial material capacity.
- Confirm Decision 13 pipeline compile impact during gameplay, and later revisit morph edits, resource removal, and making `editable` the default.
