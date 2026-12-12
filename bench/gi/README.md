# Diffuse GI acceptance room

The neutral receiver sits in the direct shadows of two small baffles. Its red and blue diffuse relays are outside the fixed orthographic camera. With exposure held at 1, the fixture opens the room, closes an 8 cm partition and then a shutter, moves the source, reopens the room, and restores the original arrangement. A neutral relay checks colour attribution. Baked, unlit, metallic and outside-grid patches check where the receiver applies GI. The independent midpoint quadrature checks both legs of a one-bounce Lambert path, including the partition. It has no engine or Three.js dependency.

## Installed candidate

From a clean candidate checkout with dependencies installed, build the local package and install it into an empty consumer:

```sh
work=$(mktemp -d)
node tools/build-package.ts --out "$work/package"
npm pack "$work/package" --pack-destination "$work" --quiet
npm install --prefix "$work/site" --no-save "$work"/zorzajs-*.tgz
node bench/gi/install-fixture.ts "$work/site"
node --test test/bench/gi-reference.test.ts
for backend in webgpu webgl2; do
  node tools/shot.ts --root "$work/site" --mode plain --size 384x288 \
    --page bench/gi/index.html --url-params "backend=$backend&mode=gi&timings=1" \
    --timing-health --frames 1 > "$work/$backend.json"
done
```

Set `mode=direct` for direct-only controls. Append `&limited=1` on WebGL 2 to remove float colour attachment support. To compare the direct-only state to the tag, copy `index.html`, `page.ts`, `rig.ts` and `reference.ts` into `bench/gi` in a scratch archive of `v0.6.0`, build `src`, `shaders`, `bench/gi` and `examples/lifecycle` with that revision's `tools/build.ts`, and capture both backends in direct mode.

The installed initialization fixture covers shader loading, both material creation orders and recovery after graphics loss. It reproduces both WebGPU cache failures on the predecessor. [Fixture and reproduction steps](initialization/README.md)

## Pinned DDGI comparison

Run from the candidate checkout with Three.js `0.187.0` and [pmndrs/gi at fd25b5a](https://github.com/pmndrs/gi/tree/fd25b5a5f33990a3d883a68f2299e880760134a0). Pin the source before building. All of these dependencies stay in the temporary benchmark workspace.

```sh
mkdir -p "$work/ddgi" "$work/comparison/bench/gi" "$work/comparison/examples/lifecycle"
curl -fLsS https://codeload.github.com/pmndrs/gi/tar.gz/fd25b5a5f33990a3d883a68f2299e880760134a0 |
  tar -xz --strip-components=1 -C "$work/ddgi"
(cd "$work/ddgi" && npx --yes pnpm@10.23.0 install --ignore-scripts --frozen-lockfile &&
  npx --yes pnpm@10.23.0 build)
node -p "require('$work/ddgi/node_modules/three/package.json').version"
mkdir -p "$work/comparison/node_modules/@pmndrs"
ln -s "$work/ddgi/packages/gi" "$work/comparison/node_modules/@pmndrs/gi"
ln -s "$work/ddgi/node_modules/three" "$work/comparison/node_modules/three"
cp bench/gi/{pmndrs.mjs,rig.ts,reference.ts,motion.ts,observation.ts} "$work/comparison/bench/gi/"
cp examples/lifecycle/harness.ts "$work/comparison/examples/lifecycle/"
sed 's#./pmndrs.mjs#./bench/gi/pmndrs.mjs#' bench/gi/pmndrs.html > "$work/comparison/index.html"
(cd "$work/comparison" && "$work/ddgi/node_modules/.bin/vite" build --base ./)
node tools/shot.ts --root "$work/comparison/dist" --mode plain --size 384x288 \
  --page index.html --url-params "response-frames=60" --timing-health --frames 1 > "$work/ddgi.json"
node bench/gi/compare.ts "$work/webgpu.json" "$work/ddgi.json"
```

The eligibility check requires both direct-only and sealed receiver patches to be at most 3 codes per sRGB channel, per-state linear RGB RMS error of at most 0.02 against the reference and between paired receiver patches, a difference of at most 0.005 between the two engines’ reference errors, and the same launch telemetry checks as the browser feature gates. Use the formal runner below for independent A/A calibration and clean counterbalanced runs. The Linux diagnostic below did not supply an eligible pair.

## Supplemental Linux hardware results

Candidate package `5351772` (`zorzajs@0.7.0-dev`), tagged direct controls `v0.6.0`, Chrome 158.0.8127.107, AMD RDNA4 hardware adapter, DPR 1, 384×288. Chromium ran headfully under Xvfb with `--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist`. Both installed paths passed 13 checks. The six no-GI raw canvas hashes, draw counts, pipeline counts and warmed byte snapshots matched the tag on each backend. The WebGL 2 limited-capability path still produced GI. Successive Zorza RGB patches responded and settled by frame two. Each whole grid update took ten frames and 162–170 ms wall time. The 8 cm partition cleared the opposite receiver to zero for both colours, and the shutter cleared both receiver patches to zero.

Both engines used 702 probes, 128 rays per probe and a cap of 72 probe updates per animation frame. The comparator disables recursive bounce, relocation and classification, prewarms twelve passes and renders without tone mapping. Zorza reports cold producer creation and initial bake together. The comparator's cold figure covers starting and warming the GPU DDGI volume, including GPU setup. Its second launch reported 193.1 ms cold, so this single-launch cost varied substantially. Its receiver timing excludes the separately tracked DDGI update passes.

| Quantity | Zorza WebGPU | Zorza WebGL 2 | pmndrs/gi WebGPU |
| --- | ---: | ---: | ---: |
| Cold producer/volume (ms) | 36.9 | 35.1 | 431.6 |
| Worst per-state linear RGB RMS | 0.01426 | 0.01418 | 0.00543 |
| Whole receiver GPU median, direct / GI (ms) | 0.024 / 0.040 | 0.033 / 0.050 | 0.057 / 0.078 |
| DDGI compute passes median (ms) | CPU producer | CPU producer | 0.166 |
| Capped animation interval p99, direct / GI (ms) | 16.8 / 16.8 | 16.8 / 16.8 | 17.6 / 17.3 |
| Field/technique resident bytes | 89,920 | 90,112 | 7,524,208 |

Candidate field uploads totalled 718,912 bytes including initialization, motion, and the neutral/restore checks. The slowest measured 72-probe CPU update took 5.6 ms, and submission took at most 0.2 ms. DDGI reported 9,589,320 bytes including its copied scene, acceleration data and textures. Its patches settled between frames 26 and 60 within the 60-frame observation window. Frame 60 is the observation limit. These runs differ in quality, execution model and warmup. The telemetry-checked Linux repeat also missed the quality limit for red open, red partition and red restored. Matched-quality M5 timing remains open. [Hardware reports and eligibility result](../results/070-gi-room)

The speedball showcase uses a coloured court and moving ball pool to expose bounce and motion. Its repository test concerns Sponza asset delivery. This room uses the same visual ideas with independently sampled receivers and a light path that can be mechanically sealed. [Speedball showcase source](https://github.com/norio/speedball-gi/tree/8fdacb41cf1d97c45ec941f807df70b6c1529f7d)

## Mac installed correctness

The `5351772` tarball passed all 13 room checks under Chrome 158.0.8127.36 on Apple M5, using the native Apple Metal WebGPU adapter and ANGLE Metal for WebGL 2. Both lanes had zero late pipeline compilations and zero GPU errors. The run used Chromium's new headless mode, default hardware options and DPR 1. Timed sections were disabled. [Mac hardware reports](../results/070-gi-room)

## Formal M5 collection

Use a clean candidate checkout with dependencies installed. On the Apple M5, finish any competing timing queue and connect AC before collection. Build the production tarball and pinned comparator before quiet launch monitoring begins.

```sh
bash bench/gi/prepare-formal.sh /path/to/new/gi-work
node bench/gi/formal.ts --work /path/to/new/gi-work --out /path/to/gi-results
```

The runner pins both built sites, the candidate revision, the host and the browser setup. It requires the same hardware adapter and browser flags throughout. Use `--rays 128|256|512` to select an agreed ray count before launch. The default is 128. Use a separate result directory for a different preset. Use `--quiet-wait` to extend the time allowed for a quiet opportunity before each launch.

The first candidate/comparator pair checks that the chosen preset is eligible. The full schedule has five A/B candidate calibration pairs, nine independent C/D candidate validation pairs, and nine candidate/comparator pairs including that first pair. Launch order alternates within each series. Each sample has an independent browser process and is checked for clean machine telemetry. Every pair must individually pass the room checks, and its per-state linear RGB RMS difference must fit the paired limit. This also applies to the rendered pixels from the timed scene. The archived reports contain the raw checks even when the pair is ineligible.

The dynamic workload runs all five room transitions after warmup. Each transition submits 60 capped frames. The timer includes geometry and light invalidation at the first frame, CPU tracing and probe uploads when needed, backend render submission, and completion of the GPU queue after each frame. This includes the comparator's submitted DDGI work. The queue fence measures complete service time while excluding time waiting for the next RAF. Capped frame interval p99, worst first-frame service time and wall time through each transition are recorded separately. After the 60 workload frames, a separate untimed validation window samples frames 61–120 of the same state on both engines. The quality estimate averages linear light over the window. It also checks drift between the two 30-frame halves and peak leakage at sealed patches. The diagnostic pass uses the same relative window. The timing window contains no readback. The raw report also retains the direct-only measurements and the diagnostic visible-response trace.

The shared five-percent-minimum paired sign gate calibrates each metric and checks the independent first five and all nine C/D pairs. A pass requires a paired improvement in total service time and no regression outside the validated margin in capped p99 or first-frame service time. An incomplete control or a quality or health failure yields no timing win. Repeat the command with the same inputs to resume a partial run. The runner retains completed pairs, including the first clean quality failure, and reruns the incomplete pair while keeping its earlier attempts. If the runner was interrupted and its browser children have exited, remove a stale `active.lock` before resuming.

A single 128-ray Linux hardware smoke exercised the new queue-fenced browser path with installed candidate `5351772` and the pinned comparator. Both completed the five motion transitions and returned the expected sealed pixels. The three red states missed the matched-quality band in both the diagnostic and timed samples, so the runner stopped before collecting controls or issuing a timing decision.

The same setup and runner completed a 256-ray pair on Linux with the corrected receiver from `2070940` and package source at `690495d`. Both launches cleared telemetry, and all six diagnostic states met paired quality. In the timed pass, the red partition receiver stayed sealed, but the difference in reference RMS was 0.00613, above the 0.005 limit. Total queue-fenced service across 300 frames was 1126 ms for Zorza and 1064 ms for DDGI, with p99 capped intervals of 16.8 ms on both and worst first-frame service of 9.6 and 9.1 ms respectively. The comparator traced 18,432 rays for 72 updated probes and reported 0.202 ms median DDGI compute. This single ineligible Linux pair supplies no M5 timing verdict. [256-ray hardware smoke](../results/070-gi-formal-smoke)

The original 256-ray comparison sampled diagnostic frame 60 and timed frame 61. The pinned DDGI red-partition near patch varied between 63.88 and 66.72 sRGB red in the last eight diagnostic frames, and timed frame 61 read 56.32. The sealed patch stayed zero. The fixture also marked the unchanged lamp dirty on every comparator transition. It now marks actual lamp changes and uses the common 61–120 observation window. The extended 256-ray repeat was clean on Linux. Its red-partition paired reference-error difference fell to 0.00074 diagnostic and 0.00017 timed. Peak sealed leakage passed, and the largest paired error difference across both passes was 0.00233. DDGI's diagnostic blue-open half-window drift was 0.00642, above the 0.005 convergence limit, so this pair also remains ineligible.

At 512 rays for both engines, the same settled-window check and launch telemetry accepted one Linux pair. The largest paired error differences were 0.00130 diagnostic and 0.00207 timed. DDGI's largest half-window drift was 0.00190, and Zorza's was zero. Zorza required 1493.9 ms of queue-fenced service across the 300 motion frames, compared with 1059.5 ms for DDGI. Capped p99 was 33.3 versus 16.8 ms, and worst first-frame service was 15.4 versus 3.8 ms. Zorza's longest CPU probe update was 17.8 ms, and DDGI traced 36,864 rays for 72 probes. This pair establishes matched image quality for the measured scene. It leaves M5 qualification open and gives no basis for changing the default ray preset. [512-ray hardware smoke](../results/070-gi-formal-smoke)

## CPU ray traversal follow-up

The engine-free room profile on h3 attributed 67% of its CPU samples to BVH node and triangle traversal and another 15% to per-mesh ray setup. The revised solver carries ray coordinates as scalars, rejects empty slab intervals without a per-node axis loop, and skips the matrix multiplication for translation-only meshes. It uses the original slab divisions and preserves the mesh, node and triangle visit order, ray origin, direction, count and update sequence.

Four Node 26.13.0 processes ran the pre-change and optimized code in ABBA order. After two full warmups per process, each process measured three complete sequences of the same room transitions. At 512 rays per probe and 72 probes per step, 300 timed updates per version showed a median of 11.91 → 9.37 ms, p99 of 14.67 → 11.75 ms and maximum of 15.01 → 11.96 ms. The two versions produced byte-identical irradiance, distance moments and update records after every step, including the initial solve and the five state changes. Parallel-ray, boundary-hit, rigid-transform and light-visibility tests also passed.

In one same-session h3 WebGPU diagnostic with independently installed tarballs, both builds passed all 13 room checks and the pinned DDGI quality and launch-health validator at 512 rays. Direct hashes, observed probe colours and motion observation windows were identical between Zorza builds. The optimized WebGL 2 package also passed all 13 room checks.

| Metric (ms) | Zorza before | Zorza optimized | Pinned DDGI |
| --- | ---: | ---: | ---: |
| Cold build and solve | 119.6 | 89.0 | 203.2 |
| Longest CPU probe update | 17.1 | 11.9 | GPU compute |
| Capped motion frame p99 | 33.3 | 16.8 | 16.8 |
| Total fenced service, 300 frames | 1514.8 | 1229.8 | 1073.8 |
| Worst first-frame service | 15.7 | 11.8 | 4.1 |

DDGI still completed the fenced workload 156 ms sooner and delivered its slowest first response frame 7.7 ms sooner. The Linux diagnostic is a single matched comparison. The M5 qualification remains open.

The installed optimized package at `a35ef1f` also passed all 13 room checks at 512 rays per probe on the M5, separately on WebGPU and WebGL 2. Both runs reported zero GPU errors and zero late compiles. These functional runs collected no paired performance verdict. [M5 WebGPU](../results/070-gi-room/mac-512-webgpu.json) · [M5 WebGL 2](../results/070-gi-room/mac-512-webgl2.json)

## Installed package after live-update changes

The h3 package check passed 22/22 on the renderer and package inputs at `1cc968e`, with Node 26.13.0 and Vite 8.4.0. WebGPU startup measured 374,218 B minified and 116,450 B Brotli. WebGL 2 measured 306,298 B minified and 98,845 B Brotli. Both passed the existing limits and tolerance. The preceding `6f78958` package passed 21/22 because WebGPU measured 117,005 B Brotli. Deferring direct-canvas shader composition brought startup within the limit. The tarball tested below had SHA-256 `73cbff85842c8d0e58163d81c67fe5d52337e91201f96808364a4f46a30ef6a6`.

A clean installation of that tarball passed all 13 room checks at 512 rays per probe on the RDNA 4 hardware adapter with Chrome 158.0.8127.107. Both backends reported zero GPU errors and late compiles. The maximum receiver error against the authored reference was 0.002581 on WebGPU and 0.002587 on WebGL 2. Steady direct and GI frame p99 were 16.8 ms on both backends. WebGPU motion measured 16.8 ms capped frame p99, 10.7 ms worst first-frame service and 1178.0 ms total fenced service. The WebGL 2 run collected steady pacing only. Each backend had one diagnostic launch, so the M5 paired timing qualification remains open. [WebGPU](../results/070-gi-room/h3-512-published-webgpu.json) · [WebGL 2](../results/070-gi-room/h3-512-published-webgl2.json) · [Live-update allocations](../results/070-gi-allocations.md)

## Installed release candidate at `3b0c44ee`

The Apple M5 room checks used the installed `zorzajs@0.7.0-dev` package at `3b0c44ee2ad24b514eb26f47e885dd662d7035ee`, built with Node 26.14.0. A fresh build matched the independently checked tarball byte for byte. Its SHA-256 is `07bdef6192b99ae045c0465cdd6f374f24ccd328fceeec3dc39137fae0cccf48`. The two launches used Chrome 158.0.8127.36 at 384 × 288, DPR 1 and 512 rays per probe. [Package and site pins](../results/070-gi-room/m5-3b0c44ee-installed/pins.json) · [Capture checksums](../results/070-gi-room/m5-3b0c44ee-installed/SHA256SUMS)

| Backend | Room checks | GPU errors | Late compiles | Foreign CPU cores | Idle GPU | Captures |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| WebGPU, Apple Metal | 13/13 | 0 | 0 | 1.37 | 20% | [JSON](../results/070-gi-room/m5-3b0c44ee-installed/webgpu.json) · [PNG](../results/070-gi-room/m5-3b0c44ee-installed/webgpu.png) |
| WebGL 2, ANGLE Metal | 13/13 | 0 | 0 | 0.87 | 16% | [JSON](../results/070-gi-room/m5-3b0c44ee-installed/webgl2.json) · [PNG](../results/070-gi-room/m5-3b0c44ee-installed/webgl2.png) |

These runs establish installed-package correctness. Both exceeded the strict timing limits: idle GPU use was above 10% in both, and the WebGPU run also used more than 1.0 foreign CPU core. Formal M5 collection is separate and remains open.

The same installed package and the pinned DDGI site completed one h3 `formal.ts --smoke` pair at 512 rays per probe. The runner accepted the pair with empty quality and telemetry issue lists. The largest paired linear RGB reference-error difference was 0.00187 in the diagnostic window and 0.00162 in the timed scene's validation window, both within the 0.005 limit. The Linux smoke covers one pair. [Runner report](../results/070-gi-formal-smoke/h3-3b0c44ee/report.json) · [Eligibility](../results/070-gi-formal-smoke/h3-3b0c44ee/eligibility.json) · [Raw launches and pins](../results/070-gi-formal-smoke/h3-3b0c44ee/raw.tar.gz) · [Checksums](../results/070-gi-formal-smoke/h3-3b0c44ee/SHA256SUMS)
