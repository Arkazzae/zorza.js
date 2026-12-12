# Installed irradiance-grid initialization

The fixture runs in a clean npm consumer and starts with an off scene. It checks shader requests before and after the first grid, switches among off, opaque and blended scenes, and verifies that masked materials receive GI. It creates blend before opaque on the first engine and opaque before blend on the rebuilt engine. Both creation orders use the HDR path. WebGPU also exercises direct canvas output.

WebGPU restarts after destruction of its device. WebGL 2 deliberately loses and restores its context before restarting on the same canvas. Both backends check GPU errors and late compilations before and after recovery. The limited WebGPU run disables `float32-filterable`. The limited WebGL 2 run disables `EXT_color_buffer_float` and verifies the SDR format.

## Run locally

From the repository root with Node.js 24 or newer, create both installed consumers:

```sh
fixture="$PWD/bench/gi/initialization"
work=$(mktemp -d)
for version in candidate predecessor; do
  case "$version" in
    candidate) revision=c7d7074ff2d003a034b953f3c76751c5e0b4147d ;;
    predecessor) revision=a22f1b91d34b545b6694a4d269d2a887f3f09ade ;;
  esac
  directory="$work/$version"
  mkdir -p "$directory/source" "$directory/site"
  git archive "$revision" | tar -xf - -C "$directory/source"
  npm ci --prefix "$directory/source"
  node "$directory/source/tools/build-package.ts" --out "$directory/package"
  npm pack "$directory/package" --pack-destination "$directory" --quiet
  npm install --prefix "$directory/site" --ignore-scripts --no-audit --no-fund --no-save "$directory"/zorzajs-*.tgz
  cp "$fixture/index.html" "$fixture/audit.js" "$directory/site/"
done
node tools/serve.ts --root "$work/candidate/site" --mode plain --port 4180 &
node tools/serve.ts --root "$work/predecessor/site" --mode plain --port 4181 &
```

Open [WebGPU](http://localhost:4180/index.html?backend=webgpu&direct=1), [limited WebGPU](http://localhost:4180/index.html?backend=webgpu&direct=1&limited=1), [WebGL 2](http://localhost:4180/index.html?backend=webgl2) and [limited WebGL 2](http://localhost:4180/index.html?backend=webgl2&limited=1) in separate Chrome tabs. Run the same [WebGPU check against the predecessor](http://localhost:4181/index.html?backend=webgpu&direct=1). On macOS, use Chrome with hardware acceleration. On h3, the hardware captures used headful Chrome under Xvfb with `--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist`.

Inspect `globalThis.__zorza` in DevTools after `ready` becomes true. Check `stats.checks` for the individual assertions and pixel values. The fixture intentionally interrupts the graphics context. For automation, collect its state at readiness.

## Hardware evidence

| Package revision | Backend | Passed |
| --- | --- | ---: |
| `c7d7074f` | WebGPU | 12 / 12 |
| `c7d7074f` | WebGPU, float filtering disabled | 13 / 13 |
| `c7d7074f` | WebGL 2 | 11 / 11 |
| `c7d7074f` | WebGL 2, float colour disabled | 12 / 12 |
| `a22f1b91` | WebGPU | 8 / 12 |

On the predecessor, creating blend first left opaque and mask black at RGB (0, 0, 0) in HDR. Creating opaque first instead raised the blended receiver from its stock RGB (8, 6, 6) to (124, 124, 123). Its opaque direct canvas receiver already produced (137, 137, 137). The candidate kept the blend at stock RGB and lit both eligible receivers in either order. The hardware runs recorded zero GPU errors and late compilations.

The raw files behind this page are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-gi-room/`.
