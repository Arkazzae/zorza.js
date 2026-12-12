# Installed 2D fallback in an opaque sandbox

The [opaque fallback fixture](../../examples/2d-opaque-fallback/main.ts) uses the package's public `zorzajs/2d` entry. It installs `zorzajs-0.7.0-dev.tgz` built at `e2fe20c63a347490dd6d7f515724f8f322b19d95`, SHA-256 `73cbff85842c8d0e58163d81c67fe5d52337e91201f96808364a4f46a30ef6a6`. The browser's import map resolves to `node_modules/zorzajs/dist/src/2d/index.js` in the isolated npm consumer. The harness archive was `2e3d163fa940036dec641ed5c6dc0e027a6cef1b`, with the dedicated fixture added. Its `src/2d`, `src/gpu` and shader tree IDs match the package revision.

The restrictive server sets the iframe sandbox and sends the sandbox directive in CSP, with no same-origin permission. The fixture verifies `self.origin` is `null`, the parent document throws `SecurityError` on access, and cross-origin isolation is off. It checks WebGPU availability directly before creating the engine. The renderer is created without a backend preference or an SDR override. [Restrictive server](../../tools/serve.ts) · [Earlier installed macOS run](070-m13-installed-2d.md#automatic-webgl-2-fallback-in-an-opaque-sandbox)

## Release candidate

On 12 December 2026 Chrome 158.0.8127.107 on h3 passed all ten checks using the installed `zorzajs-0.7.0.tgz` built at `38e18926`. The package SHA-256 was `1c411951640a9abc55809dbb5ce0fc807138174126bd70d5bdcb8ac1bdc784ef`. The frame reported an opaque origin, no WebGPU adapter and no float colour attachment. Automatic selection chose hardware WebGL 2 and SDR. The fixture reported zero late compiles and zero GPU errors.

## Earlier hardware pass

Chrome 158.0.8127.107 on h3 ran the fixture at 224 × 112 in the opaque iframe under `http://opaque.test`. Chrome mapped the test hostname to the server's loopback listener. The frame reported `isSecureContext=false` and `navigator.gpu === undefined`. With its normal automatic backend preference, Zorza recorded WebGPU's adapter-stage failure and started hardware WebGL 2 on AMD Radeon AI PRO R9700 (ANGLE Vulkan with RADV). Chromium's `--disable-gl-extensions=GL_EXT_color_buffer_float` removed the extension from the WebGL context, and Zorza selected SDR bloom.

All ten checks passed in that launch. The renderer advertised all five data and colour formats. The indexed swatches were exactly red, green, blue and yellow, and the circle's center was exactly cyan. The palette and shape emitted SDR halos of RGBA `[52,34,44,255]` and `[0,49,49,255]`, with an exact black probe beside the unlit sprite. Bloom used nine passes. The direct capture and the capture through the render target agreed byte for byte, as did the images before enabling and after disabling bloom. Zorza and the browser runner recorded zero GPU errors, and Zorza reported zero late compiles. The scoped TypeScript check passed on h3.

The secure localhost controls retained both `navigator.gpu` and an available adapter. The fixture rejected `--disable-blink-features=WebGPU` and `--use-webgpu-adapter=d3d11` for this Chrome/Linux configuration. The earlier Chrome/macOS adapter-choice run returned a null adapter and forced SDR, so it remains complementary evidence. [Chromium Blink feature list](https://chromium.googlesource.com/chromium/src/+/5a695f10d036f71193ef3df401d527bf666cac1d/third_party/blink/renderer/platform/runtime_enabled_features.json5)

## Replay

Configure the hardware browser as in the [h3 qualification guide](../qualification-070.md). From a checkout that contains the fixture, run the installed-package check:

```sh
node tools/check-package-examples.ts --tarball /path/to/zorzajs-0.7.0.tgz --opaque-fallback --out .shots/installed-2d-opaque-fallback
```

The runner installs the tarball in a temporary consumer and maps the fixture's imports to the installed exports.
It opens the opaque iframe at 224 × 112 with `webgpu=absent`. Chrome maps `opaque.test` to loopback,
bypasses proxies, and disables the float color attachment extension for this launch.
The report `opaque-fallback-auto.json` records the ten checks, browser flags and installed package hash.


The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-2d-opaque-fallback/`.
