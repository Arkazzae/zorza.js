# Diffuse GI acceptance room

The neutral receiver sits in the direct shadows of two small baffles. Its red and blue diffuse relays are outside the fixed orthographic camera. With exposure held at 1, the fixture opens the room, closes an 8 cm partition and then a shutter, moves the source, reopens the room, and restores the original arrangement. A neutral relay checks colour attribution. Baked, unlit, metallic and outside-grid patches check where the receiver applies GI. The independent midpoint quadrature checks both legs of a one-bounce Lambert path, including the partition. It has no engine or Three.js dependency.

## Installed candidate

From a clean candidate checkout with dependencies installed, build the local package and install it into an empty consumer:

```sh
work=$(mktemp -d)
node tools/build-package.ts --out "$work/package"
npm pack "$work/package" --pack-destination "$work" --quiet
npm install --prefix "$work/site" --no-save "$work/zorzajs-0.7.0-dev.tgz"
node bench/gi/install-fixture.ts "$work/site"
node --test test/bench/gi-reference.test.ts
for backend in webgpu webgl2; do
  node tools/shot.ts --root "$work/site" --mode plain --size 384x288 \
    --page bench/gi/index.html --url-params "backend=$backend&mode=gi&timings=1" \
    --timing-health --frames 1 > "$work/$backend.json"
done
```

Set `mode=direct` for direct-only controls. Append `&limited=1` on WebGL 2 to remove float colour attachment support. To compare the direct-only state to the tag, copy `index.html`, `page.ts`, `rig.ts` and `reference.ts` into `bench/gi` in a scratch archive of `v0.6.0`, build `src`, `shaders`, `bench/gi` and `examples/lifecycle` with that revision's `tools/build.ts`, and capture both backends in direct mode.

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
cp bench/gi/{pmndrs.mjs,rig.ts,reference.ts} "$work/comparison/bench/gi/"
cp examples/lifecycle/harness.ts "$work/comparison/examples/lifecycle/"
sed 's#./pmndrs.mjs#./bench/gi/pmndrs.mjs#' bench/gi/pmndrs.html > "$work/comparison/index.html"
(cd "$work/comparison" && "$work/ddgi/node_modules/.bin/vite" build --base ./)
node tools/shot.ts --root "$work/comparison/dist" --mode plain --size 384x288 \
  --page index.html --url-params "response-frames=60" --timing-health --frames 1 > "$work/ddgi.json"
node bench/gi/compare.ts "$work/webgpu.json" "$work/ddgi.json"
```

The eligibility check requires both direct-only and sealed receiver patches to be at most 3 codes per sRGB channel, a per-state difference of at most 0.005 in linear RGB RMS error, and the same launch telemetry checks as the browser feature gates. A passing pair still requires independent A/A calibration and counterbalanced clean runs for release qualification. The Linux diagnostic below did not supply an eligible pair.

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
