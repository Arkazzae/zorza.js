# Plan for 0.5.0: performance

Roadmap and release gate for the 0.5.0 performance release. Baseline numbers, root-cause hypotheses, and new-scene specs live in [Plan 0.5.0: baseline and hypotheses](plan-0.5.0-baseline.md).

## Goal

Beat `three-webgpu`, `babylon-webgpu` (including `:snapshot=fast`), and `playcanvas-webgpu` across every gated benchmark scene with identical visuals, along with any faster parity-passing documented path such as three's `BatchedMesh`, plus WebGL rows on Apple M5 for CPU, uncapped frame time, and cold load.

## Release gate

### Gated columns (10)

| # | Column | Definition |
| ---: | --- | --- |
| 1 | Engine CPU | Capped mean (`sync + render`), with uncapped CPU minus `getCurrentTexture`/`queue.submit` beside it |
| 2 | GPU busy | Union of GPU pass intervals (uncapped median; gated on M5 only when GPU-bound within 15%) |
| 3 | Uncapped frame time | `ms/frame` from `requestAnimationFrame` timestamps |
| 4 | Hitches | Capped p99 engine CPU |
| 5 | Allocation | `B/frame` plus GC count and time over 900 frames |
| 6 | Retained heap | Net heap plus ArrayBuffer growth over 900 frames (must also pass §11 bound) |
| 7 | JS heap after build | Post-GC heap after scene construction |
| 8 | Cold load | Navigation start to first finished GPU frame (≥ 9 cold launches) |
| 9 | GPU memory | WebGPU census of alive buffers and textures (excluding swapchain) |
| 10 | Bundle size | esbuild minified ESM (`es2022`), `gzip -9` and `brotli 11` |

Draws, triangles, upload bytes, and pass counts print alongside as non-gated audit columns.

### Hardware and resolutions

The Linux desktop machine (i7-12700K pinned to P-cores via `taskset -c 0-15`, RTX 4070 SUPER, Chrome 158 through gamescope/Vulkan) gates all columns at `1920×1080`, GPU busy and uncapped frame time at `3840×2160`, and `1280×720` for S9. A full release run (8 rows × 20 scenes × 9 reps) takes roughly 12–16 hours across two quiet nights.

The Apple M5 laptop (Chrome 158 headless) gates all columns plus WebGL rows at `2560×1664` and `1920×1080`.

### Statistical win rule

Each repetition computes the paired ratio `r_i = competitor_i / zorza_i`. The noise margin `m = max(5%, p90(|r - 1|) of R1's zorza-aa1 row per column & scene)` gets fixed once after R1 and validated on `zorza-aa2` (requiring at least 95% ties).

In a 9-rep release run, a win requires `median(r) >= 1 + m` and at least `8/9` reps with `r_i > 1` (`p ≈ 0.02`). In a 5-rep dev A/B run, a win requires `median(r) >= 1 + m` and `5/5` reps with `r_i > 1` (`p ≈ 0.03`).

A cell passes the gate if it wins or ties **at floor** (both uncapped `≤ 1.25 × null`, p99 at vsync with 0 dropped frames, and allocations/GCs within the `null` spread). Non-floor ties fail the gate just like losses. Each failing cell gets at most one fixed 9-rep re-run, replacing the original only when a dirty cause or A/A failure is confirmed.

### Visual parity gate

Frames `60`, `180`, and `420` at 1080p (and the first frame for `load`), with Zorza's `clearColor` set to black, are judged with the quality suite's `comparePictures` and `judge()` at tolerance `6.17 / 18.46` (`three` and `babylon` must agree first).

For scenes with post or shadow effects enabled, the effect-off version must first pass full tolerance, after which the effect-on version uses targeted checks: shadows must reach at least `98%` shadow-mask agreement (`< 0.5` unshadowed luma) plus full tolerance outside mask-edge tiles; bloom must match added luma within 5% overall and 10% across 4 rings around 8 emissive probes; and depth of field must pass full tolerance in focus and match 10–90% step-edge blur width within 1 px.

### Physics gate

Physics is gated on equal correctness: configurations that pass the `CANDIDATES` stacks and `disc-ccd` are compared on mean step time in Node and Chrome, with the default-settings table published alongside.

## Workstreams in order

### B: Bench fixes and measurement tools (before baseline)

| Step | Scope |
| --- | --- |
| `B1` | Linux clean-launch probes (`nvidia-smi` 100 ms logging, dirty if SM clock `< 90%` working clock; `/proc/pressure/cpu`; concurrent `gamescope`; `--launch-when`; `--cpus 0-15`), plus a sustained 0.5 s GPU warm-up and `≥ 2 ms` reference burst to fix the 0.019 ms ref bug that dirtied 28/32 baseline launches |
| `B2` | GPU busy time (union of pass intervals), per-pass attachment records, wrapped `getCurrentTexture`/`queue.submit` timing |
| `B3` | Gate evaluator in report (`zorza-aa1`/`zorza-aa2`, fixed margins, paired sign test, floors, `test/bench/gate.test.ts`) |
| `B4` | `bench/harness/census.ts` (WebGPU buffer/texture census, passes, draws/bundles, upload bytes) |
| `B5` | Render look parity check (frames 60/180/420, black `clearColor`) |
| `B6` | Competitor adapter audit (three `BatchedMesh`, Babylon `:snapshot=fast` always on, PlayCanvas light/specular parity to fix its 4/5 parity failures) plus one-time vendor version pin |
| `B7` | Bundle sizes (gzip + brotli), 9-rep cold `load`, and `load:ktx2` variant |
| `B8` | `--zorza-tree name=path` for interleaved A/B optimization runs |
| `B9` | Route `skinned200` through `src/anim` (keeping old FK as `skinned200:fk=1`) |

### S: New benchmark scenes (S1–S15)

Eleven scenes are ready right after B5 (`S1 shadows`, `S2 animblend`, `S3 materials`, `S4 blend`, `S6 post`, `S7 static10k:fog=1`, `S8 churn`, `S9 720p/low`, `S10 stream`, `S11 physics-render`, `S12 anchors`), plus four gated on 0.4.0 features (`S5 particles`, `S13 glass`, `S14 aurora`, `S15 ambient`). Full specs are in [plan-0.5.0-baseline.md](plan-0.5.0-baseline.md#new-scenes-s1s15).

### R: Clean baselines

- `R1`: Linux baseline (`baseline-0.5.0-render`, 5 reps, `--strict`), which locks in the A/A noise margins.
- `R2`: Apple M5 baseline (`2560×1664` and `1920×1080`, plus WebGL and physics).

### O: Optimizations

Each measured loss gets its own piece, verified via B8 5-rep interleaved A/B runs:

| Step | Target |
| --- | --- |
| `O1` | Fixed frame cost (HDR target and output pass overhead; direct-to-canvas only per Q2) |
| `O2` | Opaque draw order (near-to-far static chunks and skinned meshes) |
| `O3` | Fragment and interpolant cost (`static10k`, `skinned200`, `lights500`) |
| `O4` | Skinned vertex path (`skinned200` GPU loss) |
| `O5` | Cluster grid fit and CPU build (`lights500` GPU loss vs PlayCanvas: 28.9 vs 16.8 lights/fragment) |
| `O6` | Transform upload path (`writeBuffer` vs mapped staging after Chrome 158 upload regression) |
| `O7` | Dynamic instance culling (`instances100k` CPU) |
| `O8` | Static culling granularity (`static10k` / `merge=0` +18% extra triangles) |
| `O9` | Physics step (SoA solver, small-world overhead, and rays, after 0.4.0 P3 settles) |
| `O10+` | Any remaining losses surfaced by R1 or R2 |

### F: Release run and publication

`F1` runs the 9-rep `--strict` Linux release suite across two quiet nights, `F2` runs the 9-rep Apple M5 release suite, and `F3` commits the final results (`git add -f`) and updates `bench/README.md`, `README.md`, and the baseline tables.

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
