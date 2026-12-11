# Installed 2D examples

Ten Chrome runs on h3's RDNA 4 hardware passed using an npm tarball built from `6440f16`. That candidate's package manifest still reported 0.6.0. The installed archive SHA-256 was `ff83cd4fee1df20c4f31472037a8f8710522521da88247339b639ce6806074aa`. The package check resolved `zorzajs/2d`, `zorzajs/core` and `zorzajs/physics2d` inside the isolated consumer's installed `node_modules`. The browser loaded those package exports through an import map.

| Example | WebGPU | WebGL 2 |
| --- | --- | --- |
| Sandbox | [Report](070-m13-installed-2d/sandbox-webgpu.json) · [Frame](070-m13-installed-2d/sandbox-webgpu.png) | [Report](070-m13-installed-2d/sandbox-webgl2.json) |
| Artillery | [Report](070-m13-installed-2d/artillery-webgpu.json) | [Report](070-m13-installed-2d/artillery-webgl2.json) · [Frame](070-m13-installed-2d/artillery-webgl2.png) |
| Surface verification | [Report](070-m13-installed-2d/surfaces-webgpu.json) | [Report](070-m13-installed-2d/surfaces-webgl2.json) |
| Shape verification | [Report](070-m13-installed-2d/shapes-webgpu.json) | [Report](070-m13-installed-2d/shapes-webgl2.json) |
| Bloom verification | [Report](070-m13-installed-2d/bloom-webgpu.json) | [Report](070-m13-installed-2d/bloom-webgl2.json) |

The same checkout passed 32 focused Node checks covering package entry graphs, transparent 3D bloom, 2D WebGL 2 and chunked surfaces. Architecture checks reported zero violations. This report covers installed 2D correctness. Release timing remains tracked by the [performance plan](../../docs/development/plan-0.7.0.md#performance-gates).

```sh
node tools/check-package-examples.ts --tarball /path/to/zorzajs.tgz --out /path/to/reports
```

## Exercised worlds and weather on Apple M5

Twelve additional Chrome 158.0.8127.36 runs installed the tarball from `70f7256` on Apple M5. Its SHA-256 was `981198d256b6a25283e65e733738b38b4a6b7a4760a1b76ea210bac08d094017`. The weather map resolved the installed `zorzajs` and `zorzajs/geometry` exports. All twelve runs reported zero GPU errors.

- The sandbox switched its palette view, drew 80,381 flow arrows, composited its minimap, and encoded a 50,254-byte PNG on each backend. [WebGPU](070-m13-installed-2d/mac/sandbox-webgpu.json) · [WebGL 2](070-m13-installed-2d/mac/sandbox-webgl2.json) · [Frame](070-m13-installed-2d/mac/sandbox-webgpu.png)
- Artillery stepped its projectile through 15 physics2d ticks, carved one crater and encoded a round summary PNG on each backend. [WebGPU](070-m13-installed-2d/mac/artillery-webgpu.json) · [WebGL 2](070-m13-installed-2d/mac/artillery-webgl2.json) · [Frame](070-m13-installed-2d/mac/artillery-webgl2.png)
- The weather map drew volumes and framed the map within the viewport with its docked panel open through the installed package on both backends. [WebGPU](070-m13-installed-2d/mac/weather-webgpu.json) · [WebGL 2](070-m13-installed-2d/mac/weather-webgl2.json) · [Frame](070-m13-installed-2d/mac/weather-webgpu.png)

The installed weather map also has a warmed allocation profile on h3. It exercises repeated panel motion, glasshouse selection and a smoke write every frame, with a matched stationary-panel control. [Weather-map allocation report](070-m13-weather-allocations/README.md)

## Automatic WebGL 2 fallback in an opaque sandbox

The installed tarball from `caff49f` ran in an iframe whose origin was `null` on Apple M5, Chrome 158.0.8127.36. The browser exposed the WebGPU API but could provide no adapter with `--use-webgpu-adapter=d3d11`. Zorza requested `auto`, recorded the WebGPU adapter-stage failure, and selected hardware WebGL 2.

SDR bloom drew halos around both the palette-mapped data sprite and the circle. The captured image matched the sampled render target byte for byte, and disabling bloom restored the original capture. The run logged zero GPU errors. The report lists the exact Chrome arguments and the tarball digest. [Browser report](070-m13-installed-2d/mac/opaque-fallback-auto.json) · [Frame](070-m13-installed-2d/mac/opaque-fallback-auto.png)

```sh
CHROME_FLAGS=--use-webgpu-adapter=d3d11 node tools/check-package-examples.ts \
  --tarball /path/to/zorzajs.tgz --out /path/to/reports --opaque-fallback
```
