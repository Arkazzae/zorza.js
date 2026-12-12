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
    candidate) revision=1cc968eb89c58256e9cc120cbb87384629618b68 ;;
    predecessor) revision=ae90de89fe81a3d3c617fbdb5f5342f5231b75b0 ;;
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
| `1cc968eb` | WebGPU | 12 / 12 |
| `1cc968eb` | WebGPU, float filtering disabled | 13 / 13 |
| `1cc968eb` | WebGL 2 | 11 / 11 |
| `1cc968eb` | WebGL 2, float colour disabled | 12 / 12 |
| `ae90de89` | WebGPU | 8 / 12 |

On the predecessor, creating blend first left opaque and mask black at RGB (0, 0, 0) in HDR. Creating opaque first instead raised the blended receiver from its stock RGB (8, 6, 6) to (124, 124, 123). Its opaque direct canvas receiver already produced (137, 137, 137). The candidate kept the blend at stock RGB and lit both eligible receivers in either order. The hardware runs recorded zero GPU errors and late compilations.

The raw files behind this page are in the repository's history at commit `12ae0d53677d10baee14298b05f870e00b20657f`, in `bench/results/070-gi-room/`.
