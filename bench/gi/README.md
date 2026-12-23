# Diffuse GI acceptance room

See the [0.8.0 GI reference](../../docs/reference/api/gi.md) for the public producer and the [3D verification record](../../docs/development/cluster-gi-0.8.0.md#gi) for the directional sky, lightmaps, probe updates and cluster proxy checks.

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

Candidate package `77644de` (`zorzajs@0.7.0-dev`), tagged direct controls `v0.6.0`, Chrome 158.0.8127.107, AMD RDNA4 hardware adapter, DPR 1, 384×288. Chromium ran headfully under Xvfb with `--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist`. Both installed paths passed 13 checks. The six no-GI raw canvas hashes, draw counts, pipeline counts and warmed byte snapshots matched the tag on each backend. The WebGL 2 limited-capability path still produced GI. Successive Zorza RGB patches responded and settled by frame two. Each whole grid update took ten frames and 162–170 ms wall time. The 8 cm partition cleared the opposite receiver to zero for both colours, and the shutter cleared both receiver patches to zero.

Both engines used 702 probes, 128 rays per probe and a cap of 72 probe updates per animation frame. The comparator disables recursive bounce, relocation and classification, prewarms twelve passes and renders without tone mapping. Zorza reports cold producer creation and initial bake together. The comparator's cold figure covers starting and warming the GPU DDGI volume, including GPU setup. Its second launch reported 193.1 ms cold, so this single-launch cost varied substantially. Its receiver timing excludes the separately tracked DDGI update passes.

| Quantity | Zorza WebGPU | Zorza WebGL 2 | pmndrs/gi WebGPU |
| --- | ---: | ---: | ---: |
| Cold producer/volume (ms) | 36.9 | 35.1 | 431.6 |
| Worst per-state linear RGB RMS | 0.01426 | 0.01418 | 0.00543 |
| Whole receiver GPU median, direct / GI (ms) | 0.024 / 0.040 | 0.033 / 0.050 | 0.057 / 0.078 |
| DDGI compute passes median (ms) | CPU producer | CPU producer | 0.166 |
| Capped animation interval p99, direct / GI (ms) | 16.8 / 16.8 | 16.8 / 16.8 | 17.6 / 17.3 |
| Field/technique resident bytes | 89,920 | 90,112 | 7,524,208 |

Candidate field uploads totalled 718,912 bytes including initialization, motion, and the neutral/restore checks. The slowest measured 72-probe CPU update took 5.6 ms, and submission took at most 0.2 ms. DDGI reported 9,589,320 bytes including its copied scene, acceleration data and textures. Its patches settled between frames 26 and 60 within the 60-frame observation window. Frame 60 is the observation limit. These runs differ in quality, execution model and warmup. The telemetry-checked Linux repeat also missed the quality limit for red open, red partition and red restored. Matched-quality M5 timing remains open.

The speedball showcase uses a coloured court and moving ball pool to expose bounce and motion. Its repository test concerns Sponza asset delivery. This room uses the same visual ideas with independently sampled receivers and a light path that can be mechanically sealed. [Speedball showcase source](https://github.com/norio/speedball-gi/tree/8fdacb41cf1d97c45ec941f807df70b6c1529f7d)

## Mac installed correctness

The `77644de` tarball passed all 13 room checks under Chrome 158.0.8127.36 on Apple M5, using the native Apple Metal WebGPU adapter and ANGLE Metal for WebGL 2. Both lanes had zero late pipeline compilations and zero GPU errors. The run used Chromium's new headless mode, default hardware options and DPR 1. Timed sections were disabled.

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

A single 128-ray Linux hardware smoke exercised the new queue-fenced browser path with installed candidate `77644de` and the pinned comparator. Both completed the five motion transitions and returned the expected sealed pixels. The three red states missed the matched-quality band in both the diagnostic and timed samples, so the runner stopped before collecting controls or issuing a timing decision.

The same setup and runner completed a 256-ray pair on Linux with the corrected receiver from `6c234ed` and package source at `57f6c85`. Both launches cleared telemetry, and all six diagnostic states met paired quality. In the timed pass, the red partition receiver stayed sealed, but the difference in reference RMS was 0.00613, above the 0.005 limit. Total queue-fenced service across 300 frames was 1126 ms for Zorza and 1064 ms for DDGI, with p99 capped intervals of 16.8 ms on both and worst first-frame service of 9.6 and 9.1 ms respectively. The comparator traced 18,432 rays for 72 updated probes and reported 0.202 ms median DDGI compute. This single ineligible Linux pair supplies no M5 timing verdict.

The original 256-ray comparison sampled diagnostic frame 60 and timed frame 61. The pinned DDGI red-partition near patch varied between 63.88 and 66.72 sRGB red in the last eight diagnostic frames, and timed frame 61 read 56.32. The sealed patch stayed zero. The fixture also marked the unchanged lamp dirty on every comparator transition. It now marks actual lamp changes and uses the common 61–120 observation window. The extended 256-ray repeat was clean on Linux. Its red-partition paired reference-error difference fell to 0.00074 diagnostic and 0.00017 timed. Peak sealed leakage passed, and the largest paired error difference across both passes was 0.00233. DDGI's diagnostic blue-open half-window drift was 0.00642, above the 0.005 convergence limit, so this pair also remains ineligible.

At 512 rays for both engines, the same settled-window check and launch telemetry accepted one Linux pair. The largest paired error differences were 0.00130 diagnostic and 0.00207 timed. DDGI's largest half-window drift was 0.00190, and Zorza's was zero. Zorza required 1493.9 ms of queue-fenced service across the 300 motion frames, compared with 1059.5 ms for DDGI. Capped p99 was 33.3 versus 16.8 ms, and worst first-frame service was 15.4 versus 3.8 ms. Zorza's longest CPU probe update was 17.8 ms, and DDGI traced 36,864 rays for 72 probes. This pair establishes matched image quality for the measured scene. It leaves M5 qualification open and gives no basis for changing the default ray preset.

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

The installed optimized package at `9104443` also passed all 13 room checks at 512 rays per probe on the M5, separately on WebGPU and WebGL 2. Both runs reported zero GPU errors and zero late compiles. These functional runs collected no paired performance verdict.

## Installed package after live-update changes

The h3 package check passed 22/22 on the renderer and package inputs at `c7d7074`, with Node 26.13.0 and Vite 8.4.0. WebGPU startup measured 374,218 B minified and 116,450 B Brotli. WebGL 2 measured 306,298 B minified and 98,845 B Brotli. Both passed the existing limits and tolerance. The preceding `eb9a7f2` package passed 21/22 because WebGPU measured 117,005 B Brotli. Deferring direct-canvas shader composition brought startup within the limit. The tarball tested below had SHA-256 `73cbff85842c8d0e58163d81c67fe5d52337e91201f96808364a4f46a30ef6a6`.

A clean installation of that tarball passed all 13 room checks at 512 rays per probe on the RDNA 4 hardware adapter with Chrome 158.0.8127.107. Both backends reported zero GPU errors and late compiles. The maximum receiver error against the authored reference was 0.002581 on WebGPU and 0.002587 on WebGL 2. Steady direct and GI frame p99 were 16.8 ms on both backends. WebGPU motion measured 16.8 ms capped frame p99, 10.7 ms worst first-frame service and 1178.0 ms total fenced service. The WebGL 2 run collected steady pacing only. Each backend had one diagnostic launch, so the M5 paired timing qualification remains open. [Live-update allocations](../results/070-gi-allocations.md)

## Installed release candidate at `07e7f046`

The Apple M5 room checks used the installed `zorzajs@0.7.0-dev` package at `07e7f046e690b33d7061aa61c2e3838aaf5e73c2`, built with Node 26.14.0. A fresh build matched the independently checked tarball byte for byte. Its SHA-256 is `07bdef6192b99ae045c0465cdd6f374f24ccd328fceeec3dc39137fae0cccf48`. The two launches used Chrome 158.0.8127.36 at 384 × 288, DPR 1 and 512 rays per probe.

| Backend | Room checks | GPU errors | Late compiles | Foreign CPU cores | Idle GPU | Captures |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| WebGPU, Apple Metal | 13/13 | 0 | 0 | 1.37 | 20% | `m5-3b0c44ee-installed/webgpu.json` · `m5-3b0c44ee-installed/webgpu.png` |
| WebGL 2, ANGLE Metal | 13/13 | 0 | 0 | 0.87 | 16% | `m5-3b0c44ee-installed/webgl2.json` · `m5-3b0c44ee-installed/webgl2.png` |

These runs establish installed-package correctness. Both exceeded the strict timing limits: idle GPU use was above 10% in both, and the WebGPU run also used more than 1.0 foreign CPU core. Formal M5 collection is separate and remains open.

The same installed package and the pinned DDGI site completed one h3 `formal.ts --smoke` pair at 512 rays per probe. The runner accepted the pair with empty quality and telemetry issue lists. The largest paired linear RGB reference-error difference was 0.00187 in the diagnostic window and 0.00162 in the timed scene's validation window, both within the 0.005 limit. The Linux smoke covers one pair.

The raw files behind this page are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-gi-formal-smoke/` and `bench/results/070-gi-room/`.

## Weighted grids and reusable bakes

The 0.7.1 experiment uses the [same producer and receiver](../../docs/reference/api/gi.md) for a precomputed field and a changing room. From the repository root, run the round trip in memory or pass a fresh output filename to also verify disk I/O. Browser checks need the built pages.

```sh
node bench/gi/bake-room.ts
node --test test/render/gi-bake.test.ts test/render/irradiance-grid*.test.ts
node tools/build.ts
node tools/gpu-pass.ts --only gi-room,gi-receiver,gi-receiver-limited,gi-crossing,gi-response --frames 3
```

[The offline helper](bake.ts) writes a standalone ZGIB v2 file outside the public pack. Its 84-byte little-endian header holds the four-byte magic, version and header length (two u16), XYZ dimensions and lobe count (four u8), maximum ray distance and XYZ min and max bounds (seven f32), rays per probe and payload bytes (two u32), 32 bytes of source SHA-256 and a u32 of flags, bit 0 set when the field holds the sky. All irradiance precedes all visibility, and all visibility precedes all probe offsets. X changes fastest, with lobes +X, −X, +Y, −Y, +Z, −Z. Each probe contributes 18 f32 values of linear RGB E/π, 12 f32 values of first-hit mean and second moment normalized by the maximum distance and its square, and 3 f32 values of world-space offset from its lattice point, zero unless the producer moved it out of geometry. A SHA-256 of header and payload fills the last 32 bytes. A 13 × 6 × 9 room occupies 92,780 bytes. Version 1 files, without offsets or flags, are rejected.

Supply `readBake(bytes, expectedSourceHash)` with a hash from an independent current-level manifest. Compute it with `sourceFingerprint(options)` during preparation. It includes geometry values and topology, Float32 coplanarity mode, poses, surface properties, lights, the sky, bounce generations, bounds, ray settings and version. A vertex edit with unchanged counts invalidates the file. Bump the version if transport or layout changes. The trailer detects corruption. Neither hash authenticates an untrusted file. The result can feed `irradianceGrid` directly or one entry in a grid set. The file carries no BVH or ray cache. A changing level needs a live producer with its own source geometry.

### Diagnostic results

One Chrome 158.0.8127.36 run on Apple Metal compared [two 5 × 5 receiver patches](response/page.ts) at 384 × 288. The camera faced away from the emitter. All three paths started from the same open red room, 702 probes at 192 rays each. The two static controls kept their initial indirect light through the five transitions. The compact control reproduces the six-lobe square-root RGBA8 atlas on this +Z wall with bilinear XZ filtering, decoding before Y interpolation and a one-eighth cell offset toward the front. It omits moments and artistic gain. Sixteen values clipped above one.

| Field | GPU bytes WebGPU / WebGL 2 | Uploaded bytes including setup | Worst linear RGB RMS WebGPU / WebGL 2 |
| --- | ---: | ---: | ---: |
| Loaded bake | 89,920 / 90,112 | 89,920 | 0.03636 / 0.03646 |
| Static RGBA8 atlas | 16,848 / 16,848 | 16,848 | 0.03134 / 0.03142 |
| Scheduled producer | 89,920 / 90,112 | 539,200 | 0.00484 / 0.00492 |

Each field ran separately. Bytes cover peak probe storage only. The live producer also keeps a 539,136-byte CPU hit cache plus geometry and working arrays. Both loaded and freshly computed fields initially agreed exactly. Closing the 8 cm partition left about 47 red codes on the opposite patch for the fixed bake and 41 for the atlas. Both scheduled paths reached zero there and on both patches behind the shutter. Every transition first changed and settled within one sRGB code on frame two. At 72 probes per frame the entire field matched a fresh bake after ten frames, 140–155 ms including animation scheduling and readback. Across 50 updates, CPU solve plus submission p50/p95 was 1.4/1.8 ms on WebGPU and 1.4/1.7 ms on WebGL 2. Loading and checking the bake took 1.1/1.0 ms, creating and baking the live field took 20.5/19.3 ms. These are diagnostic samples without paired performance qualification.

The [crossing](crossing/page.ts) joined two 4,032-probe fields with weights 0.5 and 1. Across 23 positions the identity hook and stock frames agreed pixel for pixel on each backend. The centre stayed within one sRGB code of the analytical blend. In the overlap, reconstructed red plus blue deviated from 0.25 by at most 0.00438 on WebGPU and 0.00259 on WebGL 2. Storage peaked at 1,032,352 and 1,036,288 bytes respectively. Replacing 2,016 probes and toggling both grids off and on added 258,112 bytes to the initial 1,032,352-byte upload. Both exteriors reached zero.

The producer was experimental in the 0.7.1 trial. These controls use opaque proxies. Thin leaves, alpha cutouts, wind deformation and missing surfaces can let light through or block too much. A static bake cannot respond to a moving sun or changing canopy. Scheduled solves respond to supplied rigid poses and lights, with intermediate frames mixing probe ages. Full-flight cost and fidelity still need matched measurements.

## Spatial invalidation

`node tools/gpu-pass.ts --only gi-response --frames 8 --out .shots/gi-072` runs the five changes again with `createDynamicDiffuseGi`, 192 rays per probe and a 72-probe update budget. The receiver first gets a zero-solve update with `stale: 'dark'`, then all solved ranges. The response JSON includes interim and final patch colours, query counts and CPU time for the solves and submissions in `stats.response.spatial`.

On both WebGPU and WebGL 2 the partition queued 702 probes and traced 57,754 queries. Closing the shutter also queued 702 and traced 41,945. The 48 probes inside the partition move out of it and see the room, so the shutter re-queues them too; before probes moved out of geometry it queued 684, leaving 18 of those sealed probes valid, and traced 31,153, while the partition traced 47,438. The interim red signal behind each blocker was zero. Both required ten solve updates. All five final fields matched a full solve exactly, including the visibility moments and probe offsets, and the rendered patches matched the original scheduled control within one output code. Each blackout cost an additional 128 bytes per affected probe, bringing each transition to 179,712 bytes. In this room the conservative bounds save little work and suppression visibly darkens the room during convergence. Keep the previous irradiance when continuity matters more than stale light. These checks cover one rigid proxy and do not establish a performance win.

## Cornell reference gate

`test/gi/cornell-reference.test.ts` holds the producer to a brute-force path trace of a Cornell-style room. The error must fall with each of the three fixes: the sky on a miss, bounces from the published field and emission at a hit. [The room and the reference](cornell-reference.ts) are in this folder, and [the bench](cornell.ts) runs the same comparison at high sample counts:

```sh
node bench/gi/cornell.ts --samples 16384 --out /path/to/scratch
```

The room is 2 × 2 × 2, with a red and a green wall, two white blocks and a panel in the back wall glowing (2.5, 2, 1.25). It is open at +z to a sky of (0.4, 0.5, 0.7), and a sun of intensity 3 comes in through the opening. 5 × 5 × 5 probes start 1/64 inside the walls, and the producer traces 1,024 rays per probe. The reference estimates each lobe's E/π along stratified cosine-weighted paths on the producer's tracing core. It lights a hit by the sun through the engine's dielectric diffuse lobe, samples the panel by area and uses Russian roulette. Errors are relative to the mean lobe over all 125 probes, six lobes and three channels. RMS−ref takes the reference's own error out of the RMS.

The run used Node 26.13.0 on an Apple M5 with 10 cores, at `e45c2e37`, with the producer at `3c2bccef`. Other lanes' work kept the machine busy: the one-minute load average fell from 39 to 19 during the run, and the run took 259 s. The reference used 16,384 first directions per lobe and seed. Seeds 1 and 2 differ by 0.61% RMS and 2.34% at most, so their average errs by about 0.31% RMS and 1.17% at most.

| Configuration | RMS | Max | Bias | RMS−ref |
| --- | ---: | ---: | ---: | ---: |
| none | 91.50% | 252.61% | −82.35% | 91.50% |
| +sky | 58.90% | 245.47% | −52.10% | 58.90% |
| +sky+bounces (8) | 23.35% | 204.05% | −14.74% | 23.34% |
| +sky+bounces+emission | 2.13% | 10.66% | −0.73% | 2.11% |
| Reference's own error | 0.31% | 1.17% | | |

The remaining 2.1% builds up in three steps:

- **Rays.** The direct solve differs from the reference's one-vertex paths by 1.17% RMS and 7.73% at most. The final error is 11.2%, 7.5%, 4.5%, 3.1% and 2.1% at 64, 128, 256, 512 and 1,024 rays per probe.
- **Gathers.** Holding each bounce count to the reference's paths of at most bounces + 1 vertices isolates the gathers. That error rises from 1.17% at 0 bounces to 2.05% at 8, with a bias of −0.53%, so the gathers read the field slightly low. Part of it is the probe spacing: a 9 × 9 × 9 grid over the same bounds measures 1.81% instead of 2.11% at the 125 shared lattice points. A bake runs every generation, so no update lag is involved.
- **Truncation.** Paths longer than nine vertices, beyond 8 bounces, carry 0.20% of the field. They take the RMS from 2.05% to 2.13% and the bias from −0.53% to −0.73%. At 0 to 8 bounces the final error is 50.1%, 23.0%, 11.9%, 6.7%, 4.1%, 2.9%, 2.4%, 2.2% and 2.1%.

The reference lights a hit by the sun through the engine's lobe, as the producer does. Lighting it through albedo/π instead moves the reference by 2.13% RMS, with a bias of +1.34%, and the producer would measure 3.42% against that Lambert reference.

The test runs at 256 rays per probe with 64 directions per lobe and seed. It measures 91.6%, 59.1%, 24.4% and 8.1% for the four steps, and its two seeds differ by 13.4%. Its ceiling of 10% bounds the producer's error and the reference's noise together. It also checks the reference against the view factor of an open box and the series of a glowing closed room.

### Edges

With inset 0 the walls lie on the grid's bounds, and 32 probes sit on an edge or corner. Shadow rays for hits at these probes start on the open side of the adjoining faces. The [edge tests](../../test/gi/edge-leak.test.ts) compare the direct solve with independent triangle intersections, including all 125 probes of the Cornell room. They also check that the floor stays dark at the edge and corner when the sun is behind the walls.

The [reference gate](../../test/gi/cornell-reference.test.ts) measures the 32 edge and corner probes at 256 rays per probe and 1,024 reference directions per lobe and seed. The two seeds differ by 3.63% RMS. The gate requires every step to cut the error by more than that seed disagreement, the final error to stay at or below 15% and the direct solve to stay at or below 4%.

| Configuration | Edge and corner RMS |
| --- | ---: |
| none | 87.07% |
| +sky | 68.62% |
| +sky+bounces | 19.59% |
| +sky+bounces+emission | 12.34% |
| Direct solve against one-vertex paths | 3.13% |

Restoring the old shadow-ray start with the same reference raises the final error to 83.48% and the direct error to 63.47%. The edge and corner probes in this gate have a common open side across their adjoining walls. The separate edge tests cover rounded and rotated surfaces.

### GPU probes on edges

`node bench/gi/gpu-edges.ts --out <folder>` runs `createGpuDiffuseGi` of `zorzajs/gi/gpu` and the CPU producer on every case of [`edge-cases.ts`](edge-cases.ts) and on the Cornell room with inset 0, in Chrome on the GPU. A case passes when the two fields differ by less than 1 % of the CPU field's largest value, or when the GPU field is no further from the analytic expectation than 1 % or than the CPU's. On 23 December 2026, on an RTX 4070 SUPER, all 50 cases passed. Two cases pass by the second rule: on the f32-rounded edge and corner of double meshes with the light inside, the GPU field is within 0.03 % of the expectation and the CPU field 78 to 79 % from it. The Cornell room differs by 0.11 %.

### Not covered

- Probes moved out of geometry. No probe lies inside a block here.
- Point lights and double-sided meshes. The reference handles directional lights only.
- Float32 positions and rounded probe origins. Every coordinate here is exact in float32.
- The six-lobe basis away from the axes. Every surface but the tall block faces along an axis, where the receiver's blend reads one lobe exactly.
- The dynamic producer, its schedule and partial updates. The gate bakes.
- A grid without a sky whose walls lie past its bounds. The receiver reads nothing there.
- The GPU receiver.

## Application-owned workers

Run `node bench/gi/workers.ts --rounds 9 --budget 32 --rays 192` to compare the synchronous producer with 1, 2 and 4 Node workers on the 702-probe room. Startup and warm-up stay outside the samples. Each worker case alternates its order with the synchronous baseline and verifies the irradiance, visibility and offsets byte for byte. The benchmark discards the run if a worker fails because the fallback solves on the main thread.

The report gives wall-clock `bake()` throughput in converged probes per second. It also reports time spent inside `update()` calls during a full re-solve after changing the sky, including dispatch and collection, normalized to the requested probe budget. Time between calls and delivery of host events are outside the `update()` timer. The paired median ratio compares that time with the synchronous solve of the same field.

An Apple M5 development run before the settlement race fix used Node 26.13.0 and nine pairs per worker count. The one-minute load average fell from 26.6 to 25.5.

| Workers | Warm probes/s, synchronous / workers | Worker update / synchronous update | First bake with startup, synchronous / workers |
| ---: | ---: | ---: | ---: |
| 1 | 64,188 / 62,069 | 3.72% | 61 / 133 ms |
| 2 | 49,232 / 102,736 | 3.43% | 56 / 162 ms |
| 4 | 47,714 / 150,281 | 8.96% | 36 / 155 ms |

Each startup column is one observation with a fresh producer in the same process, including producer construction and worker startup where applicable. After the runs each worker's V8 isolate reported 9.89–11.35 MB of used heap and 6.03–6.44 MB of external memory. Those totals include the Node runtime and imported modules along with the solver.
