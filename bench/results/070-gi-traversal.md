# Diffuse GI traversal on h3

The workload is the installed 384 × 288 diffuse GI room at DPR 1. It closes the 8 cm partition and then the shutter, moves the source, reopens the room, and restores the original arrangement. Each engine traces 512 primary rays per probe and visits up to 72 probes per frame in a 13 × 6 × 9 grid. The service metric is the sum of 300 complete frames fenced on each engine's own GPU queue. The same 61–120 observation window checks reference error, leakage and convergence.

The current candidate is `2f65acec`, whose installed package reproduces SHA-256 `73cbff85842c8d0e58163d81c67fe5d52337e91201f96808364a4f46a30ef6a6`. The DDGI site uses `pmndrs/gi@fd25b5a5f33990a3d883a68f2299e880760134a0` and Three.js 0.187.0 with the fixture inputs verified unchanged since the site was built. h3 used Chrome 158.0.8127.107 under Xvfb with Vulkan/ANGLE flags on the AMD RDNA 4 hardware adapter. Each launch used a fresh Chrome profile. The shared h3 lock covered each measurement group. [DDGI build pins](070-gi-traversal/ddgi-pins.json)

## Baseline and bottleneck

Both baseline launches passed the matched-image and telemetry checks, including the timed pass. The largest paired reference-error difference was 0.00208 linear RGB across the two launches, below the 0.005 limit.

| Launch order | Zorza fenced service | DDGI fenced service | Gap | Zorza / DDGI worst first frame | Zorza / DDGI frame p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Zorza → DDGI | 1181.2 ms | 1066.4 ms | 114.8 ms | 11.4 / 3.8 ms | 16.8 / 16.8 ms |
| DDGI → Zorza | 1196.0 ms | 1071.2 ms | 124.8 ms | 10.6 / 3.9 ms | 16.8 / 16.8 ms |

Across the 50 Zorza diagnostic update steps in the first launch, the solve cost was 455.5 ms in total and 9.15 ms median. Renderer submission spent 1.5 ms in total uploading the probe ranges, measured before rendering. GPU-side work stays within the fenced metric. Zorza's receiver responded and settled by frame two in all five diagnostic transitions. [First pair](070-gi-traversal/eligibility-a.json) · [Reverse pair](070-gi-traversal/eligibility-b.json)

A separate Chromium CDP profile of the installed baseline room attributed 31.4% of GI JavaScript self time to slab tests, 32.0% to remaining BVH and triangle traversal and 16.8% to per-mesh ray setup. The capture covered navigation through the moving-room checks. Its timing samples are separate from the paired browser measurements. Node 26.13.0 attributed 34.7%, 32.6% and 13.8% to the same functions while solving the same five room transitions without the renderer. [Browser profile](070-gi-traversal/browser-profile.cpuprofile.gz) · [Node profile](070-gi-traversal/base.cpuprofile.gz)

## Scalar mesh traversals

Each incoming ray keeps the local transform in scalars and tests the root bounds before calling the BVH walk. The walk starts at that tested root and retains the original mesh, node and triangle order, slab divisions, ray distances and intersection rules. The producer uses the same probe and ray budgets, grid and output arrays.

Four fresh Node processes ran the pre-change and optimized code in ABBA order. After two full warmups each, they measured three complete motion sequences per process, for 300 timed updates per version. Median solve time was 8.106 → 6.604 ms (−18.5%) and p99 was 10.184 → 8.878 ms (−12.8%). Every irradiance buffer, distance moment and update record matched the independent baseline after initialization and all five transforms. The joint SHA-256 was `8aaab4d212ebbbf6bb2b5d014bebb94d050646aa1a528f397544734de030d285`. [Raw CPU results](070-gi-traversal/cpu-abba.jsonl)

The optimized installed tarball SHA-256 was `4ae23edd5ae14aa594b2270bd7a3968f45793dc93ff6353aee9b31bfa6e61717`. It improved on both baseline measurements. The two matched DDGI pairs split, with Zorza 21.7 ms ahead in the candidate-first pair and 82.9 ms behind in the reverse pair. The two optimized launches recorded 351.2 and 352.9 ms total CPU solve time across the separate set of diagnostic steps, despite a 99.0 ms spread in their fenced motion totals.

| Launch order | Zorza fenced service | DDGI fenced service | Zorza / DDGI worst first frame | Zorza / DDGI frame p99 |
| --- | ---: | ---: | ---: | ---: |
| Zorza → DDGI | 1047.4 ms | 1069.1 ms | 8.9 / 4.2 ms | 16.8 / 16.8 ms |
| DDGI → Zorza | 1146.4 ms | 1063.5 ms | 8.8 / 3.9 ms | 16.8 / 16.8 ms |

Both optimized launches passed the matched reference and timed-image checks and had clean launch telemetry. Their median CPU solve steps were 6.95 and 6.85 ms. Their diagnostic upload submission costs were 1.8 and 2.1 ms across all steps. The first launch's cold producer build and solve was 67.7 ms, compared with 89.8 and 86.4 ms at baseline. The comparator's independent first-pair steady sampling measured a 0.283 ms median DDGI compute pass. [First pair](070-gi-traversal/eligibility-c.json) · [Reverse pair](070-gi-traversal/eligibility-d.json)

### Timing by transition

Cells give the min–max fenced service sum for the 60 frames of each transition, then the min–max first-frame service, all in ms. DDGI ranges pool the four adjacent comparisons. The reports also include per-transition wall times.

| Motion state | Current Zorza total / first | Scalar traversal total / first | Pinned DDGI total / first |
| --- | ---: | ---: | ---: |
| Red partition | 246.0–250.4 / 10.5–11.2 | 202.1–247.1 / 8.6–8.7 | 209.0–214.7 / 3.3–3.6 |
| Red shutter | 229.7–241.4 / 10.1–10.7 | 227.9–243.0 / 8.7–8.9 | 211.1–213.3 / 3.6–3.9 |
| Blue partition | 228.6–247.3 / 10.5–10.8 | 204.2–228.6 / 8.6–8.7 | 213.7–217.0 / 3.7–3.9 |
| Blue open | 228.2–258.3 / 10.6–10.8 | 209.4–212.5 / 8.4 | 212.7–214.6 / 3.6–4.2 |
| Red restored | 218.3–229.0 / 10.2–11.4 | 203.8–215.2 / 8.7–8.8 | 212.8–217.1 / 3.5–3.6 |

A standalone screen also evaluated rejecting disjoint entry and exit slabs before narrowing the interval. Its pooled median was 6.759 → 6.526 ms and p99 was 9.159 → 8.981 ms, with identical buffers and update records. The result is a CPU-only observation. [Slab screen](070-gi-traversal/cpu-slabs.jsonl)

### Installed correctness

All independently installed Zorza launches passed 13 checks with zero late compiles and GPU errors on WebGPU and WebGL 2. Baseline and optimized runs produced byte-identical whole-canvas red-open snapshots within each backend. Direct hashes, diagnostic and timed receiver observations, and the per-step probe ranges, ray counts and sampled pixels also matched. All five transitions responded and settled by frame two. WebGL 2 median CPU solve time was 7.95 → 6.55 ms, and its steady GI frame p99 was 16.8 ms for both. [WebGPU baseline](070-gi-traversal/baseline-b.png) · [WebGPU optimized](070-gi-traversal/next-a.png) · [WebGL 2 baseline](070-gi-traversal/baseline-gl.png) · [WebGL 2 optimized](070-gi-traversal/next-gl.png)

The focused producer and independent reference suite passed 10/10. An additional deterministic differential check compared 16,384 closest-hit and any-hit queries with mixed translations, rotations, coincident triangle ties and parallel axes. Hit status, distance, mesh, triangle and front-facing flag all matched. TypeScript typechecking passed. The global architecture audit encountered the pre-existing release runner import from `tools/qualify-070.ts` to `bench/render2d/stock-comparison.ts`.

## M5 qualification

After integrating the approved producer change, use a clean checkout pinned to its integrated commit on Apple M5, with AC connected and the timing queue drained. Keep the newly prepared sites and result directory outside the checkout. Use the same two paths when resuming the same revision.

```sh
npm ci
m5_gi_root=$(mktemp -d)
bash bench/gi/prepare-formal.sh "$m5_gi_root/prepared"
node bench/gi/formal.ts --work "$m5_gi_root/prepared" --out "$m5_gi_root/results" --rays 512 --quiet-wait 900
```

The runner validates host, power, browser, adapter, source revision and build pins. It alternates launch order and requires the calibration and held-out control series, both room image checks, and clean telemetry on each accepted launch. The decision evaluates total fenced service and independent capped p99 and first-frame gates. This h3 collection did not run that schedule. [Formal collection and resume rules](../gi/README.md#formal-m5-collection)

The M5 image-matched diagnostic at the preceding producer reported foreign CPU use above the strict threshold. [Earlier diagnostic and raw reports](../../docs/development/plan-0.7.0-gi.md#m5-comparison-at-512-rays)
