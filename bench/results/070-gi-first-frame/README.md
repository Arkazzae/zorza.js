# First serviced frame in the 512-ray GI room

These h3 runs use the existing diffuse GI fixture, installed Zorza at `07e7f046`, and the separately built pmndrs/gi `fd25b5a5f33990a3d883a68f2299e880760134a0` with Three.js `0.187.0`. Each state uses 702 probes, 512 rays per probe and a cap of 72 probe updates per animation frame. A newly launched Chromium process runs each sample. The clean WebGPU pairs use the production tarball and alternate launch order. This diagnostic leaves the formal Apple M5 gate open.

The timer starts just before applying the state change and includes the frame submission and queue fence. The first frame table retains all five state changes per launch. The 300-frame total counts 60 fenced frames for each change. The scene separately runs the untimed response and observation windows and checks the same receiver patches. Cold producer time includes construction and the initial bake for Zorza and starting and warming the GPU volume for DDGI.

The stage probe uses separate launches. It divides the first frame into applying the state, submitting work and waiting for the fence. Zorza further divides submission into transport solve, probe upload and render submission. Fence time includes the remaining submitted GPU work and the browser's completion notification. On WebGL 2 the extra diagnostic uses `gl.finish()` after the frame. The clean WebGL 2 check uses the installed fixture as shipped and collects ordinary pacing and solver-step timings. The pinned DDGI path requires WebGPU.

## Clean WebGPU pairs

All times are in milliseconds. Both pairs passed the existing image validator with the timed observation windows enabled and had no launch-health exclusions. Zorza passed 13/13 checks in both runs. The largest linear RGB error differences in the timed windows were 0.00198 in order A and 0.00165 in order B, below 0.005.

| Launch order | Engine | Red partition | Red shutter | Blue partition | Blue open | Red restored | Worst first | 300-frame total | Interval p99 | Cold producer |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A, Zorza then DDGI | Zorza | 7.8 | 8.4 | 8.4 | 8.5 | 7.7 | 8.5 | 1085.0 | 16.8 | 60.8 |
| A, Zorza then DDGI | DDGI | 3.9 | 3.5 | 3.8 | 3.6 | 3.6 | 3.9 | 1076.8 | 16.8 | 453.1 |
| B, DDGI then Zorza | DDGI | 3.5 | 3.5 | 3.5 | 3.5 | 3.4 | 3.5 | 1060.1 | 16.8 | 210.1 |
| B, DDGI then Zorza | Zorza | 7.9 | 7.9 | 8.2 | 8.8 | 7.9 | 8.8 | 1092.7 | 16.8 | 63.8 |

Chrome 158.0.8127.107 ran on the RDNA 4 hardware adapter through the same Xvfb and Vulkan setup for all WebGPU reports. In the clean Zorza launches, the untimed response check first saw a change at frame two in every state. All five transitions settled at frame two. Each first update traced 36,864 primary rays. The pinned DDGI activity report also shows 72 probes and 36,864 rays in its sampled update. Its separately sampled GPU update passes had a median of 0.284–0.285 ms.

## First-frame stage attribution

Across the ten first frames from the instrumented WebGPU runs, Zorza spent 4.9–5.6 ms in the synchronous CPU probe solve alone. DDGI spent 0.6–1.2 ms in the complete CPU submission stage and had comparable fence waits. The CPU solve accounts for the gap. Transform and light invalidation, upload and Zorza render submission are each at most 0.2 ms. Every first-frame timer equals invalidation plus submission plus fence wait in the raw reports.

| First-frame stage across all five transitions in both orders | Zorza WebGPU (ms) | DDGI WebGPU (ms) |
| --- | ---: | ---: |
| Scene invalidation | 0.0–0.2 | 0.0–0.1 |
| CPU submission | 5.1–5.9 | 0.6–1.2 |
| CPU probe solve inside submission | 4.9–5.6 | GPU update passes |
| Probe upload inside submission | 0.0–0.1 | — |
| Render submission inside submission | 0.1–0.2 | — |
| Fence and completion notification | 2.5–2.8 | 2.4–3.8 |

The profiled runs had capped interval p99 of 16.8 ms in all four launches. First-frame maxima were 8.5 and 8.4 ms for Zorza and 4.5 and 3.8 ms for DDGI. Their respective 300-frame totals were 1098.2 and 1073.2 ms, and 1080.9 and 1081.5 ms. Timed image validation and launch-health checks passed in both profiled pairs. The four independently captured Zorza WebGPU PNGs match byte for byte.

## WebGL 2

The clean installation passed all 13 controls with zero GPU errors and late compilations. Cold producer time was 60.0 ms, steady GI p99 was 16.8 ms and the first probe solve took 4.6–4.9 ms. All five visual responses settled at frame two.

The separate `gl.finish()` diagnostic also passed 13/13 controls. The five first services, in order, measured 5.0, 5.1, 5.0, 5.5 and 5.3 ms. CPU probe solve contributed 4.7–5.4 ms. The 300-frame total was 340.8 ms, interval p99 was 16.8 ms and cold producer time was 60.3 ms. The WebGL 2 completion figures use the synchronous `gl.finish()` call and describe that backend only. The independent clean and diagnostic PNGs and all six direct-only hashes matched byte for byte.

## CPU prototype screens

Each screen uses the engine-free room fixture. Four independent Node 26.13.0 processes run in baseline, prototype, prototype, baseline order. Each process warms with two full room sequences and times three more. Each timed sequence updates all 702 probes for each state at 512 rays per probe and a cap of 72 probes per step. The first-step metric takes the highest of the five transitions in each sequence. The initial solve column is the sum of ten budgeted updates in the starting room, in an already warmed Node process. It covers the equivalent initial solve work before measuring the live transitions.

The incident-light prototype checks nonreflective surfaces before normal and light calculations, skips identity normal rotation, and reuses the squared light range. Its median worst first step improved from 4.714 to 4.615 ms. The median of 50 transition steps improved from 292.98 to 287.83 ms, or 1.8%. Its initial ten steps improved from 51.64 to 50.82 ms. The tested update records and probe buffers were byte-identical across baseline and prototype. All ten GI and room reference tests passed.

The separate origin-reuse prototype computes each mesh-local origin once per probe and uses it for all 512 primary rays. It keeps traversal and transform arithmetic in the same order within each ray and leaves shadow rays on their usual path. In its own baseline pair, the median worst first step went from 4.956 to 4.949 ms. The 50 transition steps went from 306.24 to 304.85 ms, and the ten initial steps from 54.06 to 54.01 ms. All ten tests passed and the probe and update hash matched the baseline.

Both screens preserve the number and order of probes and rays. The better result saved about a tenth of a millisecond on the first update. The deficit in worst first-frame service was 4.6–5.3 ms in the clean WebGPU pairs. Both patches are retained as evidence from the CPU screens.

## Reproduction and raw reports

Follow the [installed fixture and pinned build instructions](../../gi/README.md) at `07e7f046`. The installed tarball SHA-256 was `8a4e134067629293516bae96390d51f06000aa822969564e30aba71ccd670ba0`. The clean comparator entry bundle SHA-256 was `06aef3ab3d31f26c249aa34b3f25b1b028a899a065c95685ace33a99551ee549`. The clean Zorza URL parameters were `backend=webgpu&mode=gi&timings=1&formal=1&rays=512`. The clean DDGI parameters were `response-frames=60&formal=1&rays=512`.

For the profile, apply `stage-probe.patch` from the archive in a scratch source checkout and rebuild the fixture against the same installed package. Add `stage-profile=1` to both URLs when rebuilding both sites from source. The profiled h3 DDGI launch applied the equivalent timestamp patch to a copy of the clean bundle. The archive includes the script and the uninstrumented hash. For the WebGL 2 profile, pass `backend=webgl2&mode=gi&timings=1&formal=1&rays=512&stage-profile=1&gl-finish=1`. Run each launch or paired group under the shared h3 `flock --close "$HOME/zorza-bench/bench.lock"` with its workspace, browser profile and caches on `/srv/storage`.

The raw archive `h3-evidence.tar.gz` contains independent browser reports and PNGs, timed image and launch-health results, and the engine-free timing samples and test results. For the CPU screens, extract `screen.mjs`, place it next to three scratch checkout directories named `repo`, `candidate` and `origins`, and apply the `incident-light.patch` and `origin-reuse.patch` changes to their corresponding checkouts. Run each sequence with `node screen.mjs <checkout-name> 3` in the orders described above. Use `node --test test/gi/*.test.ts test/bench/gi-reference.test.ts` in each prototype checkout.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-gi-first-frame/`, including `h3-evidence.tar.gz`.
