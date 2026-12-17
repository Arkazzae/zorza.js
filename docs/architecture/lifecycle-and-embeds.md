# Lifecycle, attachments, and restrictive embeds (§14 & §15)

Contracts for opaque-origin embed safety (`src/gpu/`, `tools/serve.ts`) and dynamic instance lifecycle (`src/core/handle.ts`, `src/render/dynamic-draws.ts`, `src/scene/`).

## Restrictive embeds (§14)

Measured on Chrome 158 and tested locally with `node tools/serve.ts --mode opaque` (and `--mode origin`):

1. Keep `GPUDevice`, command submission, and `copyExternalImageToTexture` on the main thread (`blob:` workers aren't secure contexts and lack WebGPU, WebCodecs, `crypto.subtle`, and OPFS).
2. Bootstrap workers through one helper: try `new Worker(fileURL, { type: 'module' })`, and on `SecurityError` fall back to a classic `blob:` worker calling `import(absUrl)`.
3. Use workers only for non-GPU work (fetch, decompress, decode, sim) over `postMessage` and transferables (no `SharedArrayBuffer` or WASM threads).
4. Request the adapter's real limits at device creation (default WebGPU limits are far lower: 8192 vs. 16384 2D texture, 256 MiB vs. 4 GiB buffer).
5. Never fetch the same URL twice; cache loaded data in memory (`Cache-Control: no-store` prevents HTTP cache reuse, and storage APIs are blocked).
6. Fetch whole files and stream sequentially with no custom request headers (avoids CORS preflights; `Range` is ignored outside `audio/*` and `video/*`).
7. Resolve all URLs relative to `import.meta.url` (the base path may hold a per-launch key).
8. Never use `eval`, `new Function`, `import(blob:)`, or `fetch(blob:)`; ship audio worklets as static files (strict CSP).
9. Compress `.bin` sections with `deflate-raw` (`DecompressionStream`) rather than relying on HTTP `Content-Encoding`.
10. Create `AudioContext` lazily, handle `suspended`, and resume on the first user gesture.
11. Avoid long main-thread stalls during load (embed hosts may revoke file access after ~60 s of silence).
12. Treat pointer lock, clipboard, and wake lock as optional (`createLook` degrades to drag automatically).
13. Average timings over many frames (`performance.now()` coarsens to 0.1 ms, GPU timestamps to 65.5 µs).

## Instance lifecycle and attachments (§15)

### Handles and epochs (`src/core/handle.ts`)

Handles are non-negative V8 SMIs (`< 2³⁰`) packing slot in the low bits and a non-zero generation in the high bits (`0` is never live). `handleSplit` chooses the split from max capacity: the default scene cap (`65,535`) gives 16 slot / 14 gen bits (`generationLimit = 16,383`, ~4.5 min of continuous single-slot reuse at 60 Hz); `131,071` gives `8,191`; `1,048,575` gives `1,023`. Anchors and animation use 16/14, audio voices 10/21, and physics 13/17. Each slot also tracks a full 32-bit unwrapping counter so `handleEpoch(h)` and `isAliveSince(h, epoch)` stay exact across `2³¹ - 1` reuses (~1.1 years at 60 Hz).

### Flush, slot reuse, and sorted draw list (`src/scene/lifecycle.ts`, `src/render/dynamic-draws.ts`)

`despawn(h)` kills the handle in O(1) and queues its slot. One flush point per frame (after `update`, before attachments and GPU uploads) cascades attachment policies, points removed items at null slot 0, and pushes slots onto FIFO per-signature free queues (16 B per slot in `slotInfo`, linked item chains with zero fragmentation).

The sorted dynamic draw list stays maintained in place as one segment per state key. Re-keying shifts one item per subsequent segment; full rebuilds run only when moves exceed rebuild cost, after buffer growth, or when holes exceed 25%. The keys end with class 3, engine glass last: `casterSegs` and `glassSeg` mark where those begin, `listItem` moves them when it makes a segment below them, and a rebuild recounts them (§20, piece G1). Statics with the engine's glass are spawned into the set at scene build and take its first slots, under handles no game holds. When more than 64 transforms or records are dirty, uploads send one contiguous range if ≥ 25% dense, else sorted runs absorbing gaps up to 8 transforms or 2 records (cutting 2,000 scattered spawns from `9.3 MB` to `0.74 MB`). Joint matrices use a coalescing first-fit free list (`allocateJoints`/`freeJoints`), and `AnimWorld.remove` is O(1).

### Attachments (`src/scene/attachments.ts`)

Attachments live in flat depth-sorted segments up to `MAX_ATTACH_DEPTH = 8` (cycles and deeper chains throw `EngineError`). Idle frames skip the pass in O(1) via parent move counters, bulk range bounds, and animation world versions (`stats.attachmentsVisited === 0`). Chains compose in `Float64` so rounding to `Float32` happens once. Joint parents compose `parentSlot · model[joint] · offset` (RMS scale if non-uniform). Children of stretched meshes must also be listed in `SceneOptions.stretch`; 11-float offsets preserve exact axis lengths and mirror parity while dropping oblique shear (`stats.attachmentsSheared`).

### In-place material swap (`Scene.setMaterial`)

`scene.setMaterial(h, material, submesh?)` updates variant, bind group, blend flag, state key, material slot, and composed `uv0` words without touching the handle, slot, transform, morphs, attachments, or anchors. Validation (material/submesh bounds, UV bake fit, pipeline existence) completes before mutating anything. Shadow views mark dirty on `opaque ↔ mask`, `mask ↔ mask`, and `solid ↔ blend/additive` transitions (`opaque → opaque` and `blend → blend` refresh nothing). Glass (key class 3) counts as a non-caster: transitions are told by old and new key class, so `opaque/mask → glass` is recorded like hiding, `glass → opaque/mask` marks the caster, and `glass ↔ glass/blend` marks nothing. Statics are excluded. Measured in Node (1 submesh): `83–89 ns` key change, `49–56 ns` same key, `10 ns` unchanged; heap ≤ `3.6 KB` over 200 × 10k swaps.

### Measured lifecycle benchmarks (`#measured-1`)

On macOS laptop clean runs (50k live instances, 2k churn/frame), no-shadow churn/bound measured `0.953` and `0.951` (despawn `43–53 ns`, spawn `400–442 ns`, flush `103 ns`), and shadowed runs measured `1.049`, `0.908`, and `0.809`. On desktop Linux, once branchless culling dropped the static baseline from `2.66 ms` to `1.91 ms`, churn/bound nudged from `0.976` to `1.015` (headroom shrank from `0.53 ms` to `0.38 ms`; whether that test bound keeps 20% relative headroom is an open owner decision). Incremental blend-list merge under churn measured `0.984–1.009` (median `0.997`) vs. `1.050–1.071` for full sorts; 10k moving attachments took `0.43–0.47 ms` (0 allocs); 50k churn over 600 frames had 0 heap growth, 0 GCs, and 0 pixel diff against a fresh scene.

## What the engine does inside a sandboxed host

The engine keeps `GPUDevice`, texture copies, and command submission on the main thread, as rule 1 above requires. Its shaders compile from strings bundled with the package before frame one, so it needs no `eval`, no `new Function` and no shader fetch. The guide for game authors is [Running in restrictive embeds](../guides/restrictive-embeds.md).
