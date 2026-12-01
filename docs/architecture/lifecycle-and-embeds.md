# Lifecycle, attachments, and restrictive embeds (§14 & §15)

Deep-dive contracts for opaque-origin embed safety (`src/gpu/`, `tools/serve.ts`) and dynamic instance lifecycle (`src/core/handle.ts`, `src/render/dynamic-draws.ts`, `src/scene/`).

---

## Restrictive embeds (§14)

Measured on Chrome 158 (Apple M5) and tested locally with `node tools/serve.ts --mode opaque` (and `--mode origin`):

1. `GPUDevice`, all command submission, and `copyExternalImageToTexture` stay on the main thread (`blob:` workers are not secure contexts and lack WebGPU, WebCodecs, `crypto.subtle`, and OPFS).
2. Worker bootstrap helper: try `new Worker(fileURL, { type: 'module' })`, and on `SecurityError` fall back to a classic `blob:` worker that calls `import(absoluteUrl)`.
3. Workers run only non-GPU work (fetch, decompress, decode, sim) and communicate via `postMessage` + transferables (no `SharedArrayBuffer`, no WASM threads).
4. Request adapter limits at device creation (default WebGPU limits are far lower: 8192 vs 16384 2D texture, 256 MiB vs 4 GiB buffer).
5. Never fetch the same URL twice; keep loaded data in memory (`Cache-Control: no-store` means no HTTP cache reuse, and no localStorage/IndexedDB exists).
6. Fetch whole files and stream sequentially; send no custom request headers (avoids CORS preflight; `Range` is ignored outside `audio/*` and `video/*`).
7. Build all asset URLs relative to `import.meta.url` (base path may carry a per-launch token).
8. No `eval`, `new Function`, `import(blob:)`, or `fetch(blob:)`; ship audio worklets as static files (strict CSP).
9. Compress `.bin` sections with `deflate-raw` (`DecompressionStream`); never rely on HTTP `Content-Encoding`.
10. Create `AudioContext` lazily, handle `suspended`, resume on first user gesture.
11. Avoid long main-thread load stalls (embed hosts may revoke file access after ~60 s of silence).
12. Treat pointer lock, clipboard, and wake lock as optional (`createLook` falls back to drag automatically).
13. Average timings over many frames (`performance.now()` coarsened to 0.1 ms, GPU timestamps to 65.5 µs).

---

## Instance lifecycle and attachments (§15)

### Handles and epochs (`src/core/handle.ts`)

- Non-negative V8 SMI (`< 2³⁰`), slot in low bits, non-zero generation in high bits; `0` is never live.
- `handleSplit` chooses bit counts from max capacity:
  - Scene default (`65,535`): 16 slot / 14 gen bits → `generationLimit = 16,383` (~4.5 min continuous single-slot reuse at 60 Hz).
  - `131,071`: 13 gen bits → `8,191`. `1,048,575`: 10 gen bits → `1,023`.
  - Anchors & anim: 16/14; audio voices: 10/21; physics: 13/17.
- Slots keep a full 32-bit unwrapping generation counter: `handleEpoch(h)` returns the wrap count (`-1` if dead), and `isAliveSince(h, epoch)` stays exact up to `2³¹ - 1` reuses (~1.1 years at 60 Hz).

### Flush, slot reuse, and sorted draw list (`src/scene/lifecycle.ts`, `src/render/dynamic-draws.ts`)

- `despawn(h)` kills the handle in O(1) and queues the slot.
- **Single flush point per frame** (after game `update`, before attachments and GPU uploads): cascades attachment removal policies, points removed items at null slot 0, and pushes slots onto FIFO per-signature free queues (16 B per slot in `slotInfo`, linked item chains with zero fragmentation).
- **In-place sorted draw list:** Maintained as one segment per state key. Re-keying shifts one item per subsequent segment; full sort rebuilds run only when moves exceed rebuild cost, after buffer growth, or when holes exceed 25%. Keys end with class 3, engine glass last; `casterSegs` and `glassSeg` mark where they begin, moved by `listItem` when it makes a segment below them and recounted by a rebuild (§20, piece G1).
- **Spawned statics:** Statics with the engine's glass are spawned into the set at scene build and take its first slots, under handles no game holds (none before G3).
- **Dirty upload coalescing:** When > 64 transforms or records are dirty, uploads one contiguous span if ≥ 25% dense; otherwise uploads sorted runs absorbing gaps ≤ 8 transforms or ≤ 2 records (reduced 2,000 scattered spawns from `9.3 MB` to `0.74 MB` uploaded).
- **Joint allocator:** First-fit free list with coalescing and identity reset (`allocateJoints` / `freeJoints`). `AnimWorld.remove` is O(1).

### Attachments (`src/scene/attachments.ts`)

- Flat depth-sorted segments up to `MAX_ATTACH_DEPTH = 8` (cycles and deeper chains throw `EngineError`).
- Constant-time idle check via parent move counter + bulk range bounds + animation world version (`stats.attachmentsVisited === 0` when nothing moved).
- World composition runs in `Float64` so rounding to `Float32` occurs once.
- **Joint attachments:** `parentSlot · model[joint] · offset` (RMS scale approximation if joint has non-uniform scale).
- **Stretched attachments:** Child of a stretched mesh must also be listed in `SceneOptions.stretch`; 11-float offsets propagate exact axis lengths and mirror parity, dropping shear (counted in `stats.attachmentsSheared`).

### In-place material swap (`Scene.setMaterial`)

`scene.setMaterial(h, material, submesh?)` updates variant, bind group, blend flag, state key, material slot, and composed `uv0` words in place without changing handle, slot, transform, morph weights, attachments, or anchors:

- Validates material index, submesh index, UV bake compatibility, and pipeline existence before mutating anything.
- Re-lists items across segments/blend list, updates slot signature, and marks affected shadow views on `opaque ↔ mask`, `mask ↔ mask`, and `solid ↔ blend/additive` transitions (`opaque → opaque` and `blend → blend` refresh no shadow views). Glass (key class 3) counts as a non-caster: transitions are told by old and new key class, so `opaque/mask → glass` is recorded like hiding, `glass → opaque/mask` marks the caster, and `glass ↔ glass/blend` marks nothing.
- Statics are excluded (merged into render bundles at build).
- Measured (Node, i7-12700K, 1 submesh): `83–89 ns` key change, `49–56 ns` same key, `10 ns` unchanged; heap ≤ `3.6 KB` over 200 × 10k swaps.

### Measured lifecycle benchmarks (`#measured-1`)

- **Apple M5 clean runs** (50k live instances, 2k churn/frame): no-shadow churn/bound `0.953`, `0.951` (despawn `43–53 ns`, spawn `400–442 ns`, flush `103 ns`); shadowed `1.049`, `0.908`, `0.809`.
- **Linux desktop (i7-12700K + RTX 4070 SUPER):** After branchless culling cut the static baseline from `2.66 ms` to `1.91 ms`, churn/bound rose from `0.976` to `1.015` (headroom shrank from `0.53 ms` to `0.38 ms`). *Open owner decision: whether the churn test bound should retain 20% relative headroom as baseline frames speed up.*
- **Blended churn:** Incremental blend-list merge `0.984–1.009` (median `0.997`) vs full sort `1.050–1.071`.
- **10k moving attachments (Node):** `0.43–0.47 ms`, 0 allocs.
- **50k churn (600 frames):** 0 heap growth, 0 GCs, 0 pixel diff vs fresh scene.
