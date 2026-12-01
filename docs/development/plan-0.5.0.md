# Plan for 0.5.0: performance

Roadmap and release gate for the 0.5.0 performance release. Detailed baseline numbers, root-cause hypotheses, and new-scene specs live in [Plan 0.5.0: baseline and hypotheses](plan-0.5.0-baseline.md).

## Goal

Beat `three-webgpu`, `babylon-webgpu` (including `:snapshot=fast`), and `playcanvas-webgpu` (plus any faster parity-passing documented path such as three's `BatchedMesh`, and WebGL rows on M5 for CPU/uncapped/load) across every gated benchmark scene with identical visuals.

## Release gate

### Gated columns (10)
1. **Engine CPU:** capped mean (`sync + render`), with uncapped CPU minus `getCurrentTexture`/`queue.submit` beside it
2. **GPU busy:** union of GPU pass intervals (uncapped median; gated on M5 only when GPU-bound within 15%)
3. **Uncapped frame time:** `ms/frame` from rAF timestamps
4. **Hitches:** capped p99 engine CPU
5. **Allocation:** `B/frame` + GC count/time over 900 frames
6. **Retained heap:** net heap + ArrayBuffer growth over 900 frames (must also pass §11 bound)
7. **JS heap after build:** post-GC heap after scene construction
8. **Cold load:** navigation start to first finished GPU frame (≥ 9 cold launches)
9. **GPU memory:** WebGPU census of alive buffers + textures (excluding swapchain)
10. **Bundle size:** esbuild minified ESM (`es2022`), `gzip -9` and `brotli 11`

*(Draws, triangles, upload bytes, and pass counts print as non-gated audit columns.)*

### Hardware & resolutions
- **Linux desktop** (i7-12700K P-cores `taskset -c 0-15`, RTX 4070 SUPER, Chrome 158 via gamescope/Vulkan): `1920×1080` all columns; `3840×2160` GPU busy & uncapped frame time; `1280×720` for S9. Release run ≈ 12–16 h across two quiet nights (8 rows × 20 scenes × 9 reps).
- **Apple M5 laptop** (Chrome 158 headless): `2560×1664` and `1920×1080` all columns + WebGL rows.

### Statistical win rule
- Paired ratios per repetition: `r_i = competitor_i / zorza_i`.
- Noise margin `m = max(5%, p90(|r - 1|) of R1's zorza-aa1 row per column & scene)`, fixed once after R1 and validated on `zorza-aa2` (≥ 95% ties).
- **Release run (9 reps):** Win = `median(r) >= 1 + m` **and** `>= 8/9` reps have `r_i > 1` (`p ≈ 0.02`).
- **Dev A/B run (5 reps):** Win = `median(r) >= 1 + m` **and** `5/5` reps have `r_i > 1` (`p ≈ 0.03`).
- **Gate pass:** Win, or tie **at floor** (both uncapped `≤ 1.25 × null`, p99 at vsync with 0 dropped frames, alloc/GCs within `null` spread). Non-floor ties block like losses. Max 1 fixed 9-rep re-run per failing cell (replaces only on dirty cause or A/A failure).

### Visual parity gate
- Frames `60`, `180`, and `420` at 1080p (first frame for `load`), with Zorza `clearColor` set to black.
- Judged with quality suite `comparePictures` + `judge()` at tolerance `6.17 / 18.46` (`three` vs `babylon` must agree first).
- Effect-on fallbacks (after effect-off full-tolerance pass):
  - **Shadows:** `≥ 98%` shadow-mask agreement (`< 0.5` unshadowed luma) + full tolerance outside mask-edge tiles.
  - **Bloom:** added luma within 5% total and 10% across 4 rings around 8 emissive probes.
  - **DoF:** full tolerance in-focus + 10–90% step-edge blur width within 1 px.

### Physics gate
Equal correctness: configs passing `CANDIDATES` stacks + `disc-ccd` gated on mean step time in Node and Chrome; defaults table published alongside.

## Workstreams in order

### B: Bench fixes and measurement tools (before baseline)
- **B1:** Linux clean-launch probes (`nvidia-smi` 100 ms logging, dirty if SM clock `< 90%` working clock; `/proc/pressure/cpu`; concurrent `gamescope`; `--launch-when`; `--cpus 0-15`) + sustained 0.5 s GPU warm-up and `≥ 2 ms` reference burst (fixes the 0.019 ms GPU ref bug that dirtied 28/32 baseline launches).
- **B2:** GPU busy time (union of pass intervals), per-pass attachment records, wrapped `getCurrentTexture`/`queue.submit` timing.
- **B3:** Gate evaluator in report (`zorza-aa1`/`zorza-aa2`, fixed margins, paired sign test, floors, `test/bench/gate.test.ts`).
- **B4:** `bench/harness/census.ts` (WebGPU buffer/texture census, passes, draws/bundles, upload bytes).
- **B5:** Render look parity check (frames 60/180/420, black `clearColor`).
- **B6:** Competitor adapter audit (three `BatchedMesh`, Babylon `:snapshot=fast` always on, PlayCanvas light/specular parity to fix its 4/5 parity failures) + one-time vendor version pin.
- **B7:** Bundle sizes (gzip + brotli), 9-rep cold `load`, and `load:ktx2` variant.
- **B8:** `--zorza-tree name=path` for interleaved A/B optimization runs.
- **B9:** Route `skinned200` through `src/anim` (keep old FK as `skinned200:fk=1`).

### S: New benchmark scenes (S1–S15)
11 ready after B5 (`S1 shadows`, `S2 animblend`, `S3 materials`, `S4 blend`, `S6 post`, `S7 static10k:fog=1`, `S8 churn`, `S9 720p/low`, `S10 stream`, `S11 physics-render`, `S12 anchors`) + 4 gated on 0.4.0 features (`S5 particles`, `S13 glass`, `S14 aurora`, `S15 ambient`). Exact specs in [plan-0.5.0-baseline.md](plan-0.5.0-baseline.md#new-scenes-s1s15).

### R: Clean baselines
- **R1:** Linux baseline (`baseline-0.5.0-render`, 5 reps, `--strict`) — fixes A/A noise margins.
- **R2:** Apple M5 baseline (`2560×1664` and `1920×1080` + WebGL + physics).

### O: Optimizations (one piece per measured loss, verified via B8 5-rep A/B)
- **O1:** Fixed frame cost (HDR target & output pass overhead; direct-to-canvas only per Q2).
- **O2:** Opaque draw order (near-to-far static chunks and skinned meshes).
- **O3:** Fragment & interpolant cost (`static10k`, `skinned200`, `lights500`).
- **O4:** Skinned vertex path (`skinned200` GPU loss).
- **O5:** Cluster grid fit & CPU build (`lights500` GPU loss vs PlayCanvas: 28.9 vs 16.8 lights/fragment).
- **O6:** Transform upload path (`writeBuffer` vs mapped staging after Chrome 158 upload regression).
- **O7:** Dynamic instance culling (`instances100k` CPU).
- **O8:** Static culling granularity (`static10k` / `merge=0` +18% extra triangles).
- **O9:** Physics step (SoA solver, small-world, rays — after 0.4.0 P3 settling).
- **O10+:** Any additional losses revealed by R1/R2.

### F: Release run and publication
- **F1:** Linux 9-rep `--strict` release run (2 quiet nights).
- **F2:** Apple M5 9-rep release run.
- **F3:** `git add -f` final results and update `bench/README.md`, `README.md`, and baseline tables.

## Open questions for the owner

| # | Question | Recommendation |
| --- | --- | --- |
| Q1 | Gate physics on equal correctness or default settings? | Equal correctness (publish defaults alongside) |
| Q2 | Add direct-to-canvas SDR bypass when post-processing is off? | Measure O1 first; opt-in only if still needed after O2–O4 |
| Q3 | Do non-floor ties fail the gate? | Yes |
| Q4 | Include WebGL rows in the gate? | M5 only (CPU, uncapped, load) |
| Q5 | Freeze competitor versions for 0.5.0? | Pin once at B6 |
| Q6 | Reserve two quiet overnight desktop windows for F1? | Yes |
| Q7 | Add Workers / `SharedArrayBuffer` / WASM SIMD in 0.5.0? | No |
| Q8 | Install Nsight Graphics on Linux desktop? | Only if RenderDoc + Dawn shader dumps prove insufficient |
| Q9 | Keep `babylon-webgpu:snapshot=fast` in the gate? | Yes |
| Q10 | Particles scene: shared closed-form shader or stock paths? | Shared closed-form gated; stock paths as info row |
| Q11 | Measure real phones in 0.5.0? | No; use 720p `low` tier (S9) |
