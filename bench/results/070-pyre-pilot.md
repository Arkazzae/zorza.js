# Packaged Pyre 0.7.0 pilot

Pyre revision `5a78c3a` ran in an isolated copy with a tarball built from Zorza `854f4f3`. The package still carried the development tree's `0.6.0` version string and vendored 81 reachable files. The archive's SHA-1 was `8e964501a027ce33572381a77cc2169b397f658f`. The activity checkout and its tracking branch remain untouched. [Opt-in adapter patch](070-pyre-pilot/adapter.patch) · [Raw results](070-pyre-pilot/report.json)

The `?pilot=070` presenter maps pressure, heat, velocity and lifetime with an `r32float` range palette, draws vector overlays through one shape batch, captures through Zorza and switches the solo, shared and worker clocks to the fixed stepper. The original CPU matter painter still handles material shimmer, optics, decor and its spatial glow. The underlying matter paths cannot express all four effects through one material-index and shade palette. Camera panning and anchors keep the Pyre viewport until brush, touch pinch and minimap interactions are qualified.

On Apple M5, Chrome 158.0.8127.36, forced WebGPU Metal and WebGL 2:

- All five captured inspection views matched the original RGBA bytes, with a maximum per-channel error of zero. Both backends encoded the same 3× heat PNG as the Canvas2D composition. A separate seeded board rendered the velocity, flow and gravity overlays into capture.
- The section fixture retained state hash `1937280654` through the presenter comparisons. All 595 tests passed, including original save/golden fixtures, new scalar equivalence and the new worker trace reproduced at matching ticks.
- An actual local Stellarr shared room ran a WebGPU host and a forced WebGL 2 guest. At paused tick 10 both peers matched the upstream 0.6.0 simulation hash `886618661`. The guest's water edit retained tick 10 and changed both peers' hashes to `770282031`, the value independently reproduced from the original simulation.

Single-run diagnostics in milliseconds. Heat paint uses ten in-page samples. “Capture bytes” measures the 3× readback plus construction of an ImageData-backed output canvas. PNG columns include encoding.

| Backend | Original RGBA heat paint | GPU palette heat paint | Capture bytes | GPU capture + PNG | Original Canvas2D + PNG |
|---|---:|---:|---:|---:|---:|
| WebGPU | 1.55 | 0.90 | 3.80 | 9.70 | 9.40 |
| WebGL 2 | 0.90 | 0.60 | 13.80 | 19.20 | 10.00 |

The timings are diagnostic, with the original RGBA and Canvas2D composition retained as opt-in alternatives. Paired capture qualification, the minimap measurement and acceptance of the optional camera migration remain pending.

To reproduce, apply the patch to a copy of the named Pyre revision and install a locally packed engine from the named Zorza commit:

```sh
git apply /path/to/adapter.patch
cd pyre
pnpm add --ignore-scripts /path/to/zorzajs-0.6.0.tgz
pnpm typecheck
pnpm test
node tools/build.mjs --bench
PYRE_BASELINE=/path/to/original-pyre/src node test/pilot070-shared.mjs
```

Open the built `pilot070.html?backend=webgpu` and `pilot070.html?backend=webgl2` in the shot harness. To try the opt-in presenter in the activity, open `index.html?pilot=070`.
