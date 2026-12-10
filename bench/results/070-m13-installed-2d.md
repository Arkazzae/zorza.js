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
