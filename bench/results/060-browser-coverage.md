# 0.6.0 release check: browser and embed coverage

The check (docs/development/plan-0.6.0.md, Release checks) asks for:
- hardware-backed Chrome on Linux and macOS with each backend forced, with separate Linux launches for Vulkan
  WebGPU and GL-backed ANGLE;
- forced-WebGL 2 smoke tests on Firefox and Safari;
- the opaque-origin embed with WebGPU unavailable;
- proof that the installed package draws a real frame in each advertised configuration.

Commit: dev `e05d46a`. Every listed page on both backends at the frozen commit is the last section.

Summary: verified and not verified.

| Item | Status |
|---|---|
| Chrome on macOS, WebGPU and WebGL 2 forced | verified (Metal; ANGLE on Metal) |
| Chrome on Linux, WebGPU (Vulkan) and WebGL 2 (ANGLE on Vulkan) forced | verified (R9700, RADV) |
| Installed package draws a real frame: 3D and 2D, each backend, top level | verified on macOS and Linux |
| Opaque-origin embed with WebGPU unavailable falls back to WebGL 2 | verified on macOS (ANGLE on Metal); on Linux only through software GL (see below) |
| Installed package in the opaque embed | verified with Vite `base: './'`; Vite's default `base: '/'` fails (docs fix below) |
| ANGLE on GL on Linux | **not verified for 0.6.0**: the launch got Mesa's llvmpipe, not the GPU |
| Firefox, forced WebGL 2 | **not verified for 0.6.0**: no WebGL 2 context in the h3 run (cause not found) |
| Safari, forced WebGL 2 | **not verified for 0.6.0**: skipped by the user (remote automation not enabled on the test Mac) |

## Machines and browsers

| Machine | GPU and driver | Browser | How it runs |
|---|---|---|---|
| Apple M5 (macOS) | Apple GPU, Metal (`apple metal-3`); WebGL 2 through "ANGLE Metal Renderer: Apple M5" | Chrome 158.0.8127.36, headless | `tools/shot.ts` under the Mac GPU lock |
| h3 (Ubuntu 24.04.4, kernel 6.8.0-142) | AMD Radeon AI PRO R9700 (`amd rdna-4`), Mesa 25.2.8 RADV | Chrome 158.0.8127.107 in a private Xvfb (`tools/chrome-xvfb.sh`) | `tools/shot.ts` under `bench.lock`. Vulkan launches: `--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist`. GL launches: the same with `--use-angle=gl` |

The pages:
- **Repository viewer:** `examples/viewer`, scene `materials`, from `tools/build.ts` at `e05d46a`.
- **Installed package:** a scratch app with two Vite pages, a lit box over a floor under a shadowing sun (3D) and four sprites and a line (2D). The pages report the backend that started, and on WebGL 2 the renderer string. Built as follows:
  1. `node tools/build-package.ts`, then `npm pack` (zorzajs 0.5.2 at `e05d46a`);
  2. installed with `npm install <tarball> vite@8.4.0`;
  3. built with Vite's default settings, and a second time with `base: './'` for the embed.

A run passes when `tools/shot.ts` reports:
- the page ready, with no page error, console error or GPU error;
- the backend that started;
- a screenshot with lit pixels and many distinct colours (a real frame, not a clear). A 3D frame has about 450 colours and 56–59% lit pixels; the 2D frame has exactly its 6 colours.

## Verified

### Chrome, each backend forced (repository viewer, in the opaque-origin embed)

| Configuration | Result | Started | Frame | Evidence |
|---|---|---|---|---|
| macOS, WebGPU (Metal) | pass | webgpu | 40% lit, 31,265 colours | `mac/repo-viewer-webgpu.json` |
| macOS, WebGL 2 (ANGLE on Metal) | pass | webgl2 | 41% lit, 31,378 colours | `mac/repo-viewer-webgl2.json` |
| Linux, WebGPU (Vulkan, RADV) | pass | webgpu | 41% lit, 31,977 colours | `linux/vulkan-viewer-webgpu.json` |
| Linux, WebGL 2 (ANGLE on Vulkan, R9700) | pass | webgl2 | 40% lit, 30,463 colours | `linux/vulkan-viewer-webgl2.json` |

### The installed package draws a real frame

| Configuration | Result | Started | Frame | Evidence |
|---|---|---|---|---|
| macOS, 3D, WebGPU | pass | webgpu | 59% lit, 445 colours | `mac/pkg-3d-webgpu.json` |
| macOS, 3D, WebGL 2 | pass | webgl2 | 59% lit, 473 colours | `mac/pkg-3d-webgl2.json` |
| macOS, 3D, default (`auto`) | pass | webgpu | 59% lit, 445 colours | `mac/pkg-3d-auto.json` |
| macOS, 2D, WebGPU | pass | webgpu | 6 colours | `mac/pkg-2d-webgpu.json` |
| macOS, 2D, WebGL 2 | pass | webgl2 | 6 colours | `mac/pkg-2d-webgl2.json` |
| Linux, 3D, WebGPU (Vulkan) | pass | webgpu | 59% lit, 454 colours | `linux/vulkan-pkg-3d-webgpu.json` |
| Linux, 3D, WebGL 2 (ANGLE on Vulkan: "AMD Radeon AI Pro R9700 (RADV GFX1201)") | pass | webgl2 | 59% lit, 466 colours | `linux/vulkan-pkg-3d-webgl2.json` |
| Linux, 2D, WebGPU (Vulkan) | pass | webgpu | 6 colours | `linux/vulkan-pkg-2d-webgpu.json` |
| macOS, 3D in the opaque embed, Vite `base: './'` | pass | webgpu | 59% lit, 445 colours | `mac/pkg-3d-opaque-relative.json` |
| macOS, 3D in the opaque embed, Vite's default `base: '/'` | **fail**: the CSP blocks `/assets/main-….js` and `/assets/report-….js` before any script runs | – | – | `mac/pkg-3d-opaque-defaultbase.json` |

**Finding: Vite's default build does not start in an opaque-origin embed.** Vite's default `base: '/'` writes root-relative
asset URLs. The host serves the build from a launch-keyed directory whose CSP allows only that directory, so the
scripts are blocked. With `base: './'` the same app starts. Fix: documentation (`vite-base-docs.patch`):
`docs/guides/restrictive-embeds.md` says to build with a relative base, and `docs/start/installing.md` points there.
It is not a package fix: the package cannot set a game's bundler options, and `'/'` is right for a site served from
its root.

### The opaque-origin embed with WebGPU unavailable

`tools/serve.ts --mode opaque` (the default of `tools/shot.ts`):
- a sandboxed iframe without `allow-same-origin`;
- a CSP that allows scripts only from the launch directory;
- `Cache-Control: no-store`.

WebGPU is made unavailable with `--disable-features=WebGPUService`: the browser keeps `navigator.gpu` but offers no
adapter, as on a blocklisted driver. With the default `backend: 'auto'`, every run must start WebGL 2 and name the
skipped backend.

Two other ways to turn WebGPU off did not take effect:
- `--disable-blink-features=WebGPU` left WebGPU on;
- on Linux, `--enable-unsafe-webgpu` overrides the switch, so those launches leave it out.

| Configuration | Result | Started (skipped) | WebGL renderer | Frame | Evidence |
|---|---|---|---|---|---|
| macOS, repository viewer | pass | webgl2 (webgpu: no adapter) | ANGLE on Metal | 41% lit, 31,378 colours | `mac/repo-viewer-auto-nowebgpu.json` |
| macOS, installed package 3D (`base: './'`) | pass | webgl2 (webgpu: no adapter) | ANGLE Metal Renderer: Apple M5 | 59% lit, 473 colours | `mac/pkg-3d-opaque-relative-nowebgpu.json` |
| macOS, installed package 2D (`base: './'`) | pass | webgl2 (webgpu: no adapter) | ANGLE Metal Renderer: Apple M5 | 6 colours | `mac/pkg-2d-opaque-relative-nowebgpu.json` |
| Linux, repository viewer | pass, software GL | webgl2 (webgpu: no adapter) | ANGLE on GL (the viewer does not report it; the package pages of the same launch configuration report llvmpipe) | 42% lit, 31,792 colours | `linux/nogpu-viewer-auto.json` |
| Linux, installed package 3D (`base: './'`) | pass, software GL | webgl2 (webgpu: no adapter) | ANGLE (Mesa, llvmpipe), OpenGL 4.6 | 59% lit, 472 colours | `linux/nogpu-pkg-3d-opaque-relative.json` |
| Linux, installed package 2D (`base: './'`) | pass, software GL | webgl2 (webgpu: no adapter) | ANGLE (Mesa, llvmpipe), OpenGL 4.6 | 6 colours | `linux/nogpu-pkg-2d-opaque-relative.json` |

The Linux rows confirm the fallback and the frame, but they ran on software GL. The launches without WebGPU used ANGLE
on GL, which this machine gives only through llvmpipe (next section).

## Not verified for 0.6.0

### ANGLE on GL on Linux: got llvmpipe, not the GPU

The separate GL-backed ANGLE launches (`--use-angle=gl`) ran and drew real frames:
- repository viewer, `linux/gl-viewer-webgl2.json`: 42% lit, 31,761 colours;
- installed package 3D, `linux/gl-pkg-3d-webgl2.json`: 472 colours;
- installed package 2D, `linux/gl-pkg-2d-webgl2.json`.

But the renderer is "ANGLE (Mesa, llvmpipe (LLVM 22.1.5 256 bits), OpenGL 4.6)": Mesa's software rasteriser, not the
R9700. The package pages report it; the viewer does not report its renderer and ran with the same flags. Chrome runs in a private Xvfb, whose GLX has no DRI. WebGPU and ANGLE on Vulkan reach the GPU directly, so they
are hardware-backed, but GL does not. A hardware GL launch needs a display server with GPU access (a desktop session,
or EGL on the render node). Probing that was stopped for 0.6.0.

### Firefox: no WebGL 2 in the h3 run

The install:
- Firefox 161.0.1 from Mozilla's official Linux tarball. `download.mozilla.org` (latest release) resolves to `releases/161.0.1/linux-x86_64/en-US/firefox-161.0.1.tar.xz`.
- Checksum: verified against that release's `SHA256SUMS` (`9ea2b36e5d7e5d2b73893d632dee3a74a6d3f35216a2f609b938cb1a8f5f91e9`).
- Signature: `SHA256SUMS.asc` is a good signature from "Mozilla Software Releases <release@mozilla.com>" (primary key fingerprint `14F2 6682 D091 6CDD 81E3 7B6D 61B7 B526 D98F 0353`).
- Unpacked into `~/zorza-bench/firefox` without root. It was driven over WebDriver BiDi (Firefox's own remote agent).

The result:
- **Headless:** Firefox gave no WebGL 2 context on any page, with or without `webgl.force-enabled`. Every forced-WebGL 2 page failed with the engine's "The browser gave no WebGL 2 context" error, and `navigator.gpu` is undefined. Evidence: `linux/firefox-headless-webgl2.json`. The cause was not found.
- **As a window on a private Xvfb display:** the installed package's 3D page started WebGL 2 and drew a real frame (473 colours, 14 frames, no errors). The renderer was "llvmpipe, or similar": software GL, for the same reason as above. Evidence: `linux/firefox-xvfb-webgl2.json`.

So there is no hardware-backed Firefox result for 0.6.0.

### Safari: skipped by the user

Not run for 0.6.0: remote automation is not enabled on the test Mac. `safaridriver` refuses the session with "You
must enable 'Allow remote automation' in the Developer section of Safari Settings to control Safari via WebDriver."
To run it later, on the Mac:

1. Safari > Settings > Advanced: turn on "Show features for web developers".
2. Develop menu: turn on "Allow Remote Automation".
3. In Terminal: `safaridriver --enable` (asks for an administrator password).

## Every listed page on both backends (the frozen commit)

`node tools/gpu-pass.ts` (`gpu-pass.patch`) runs every page in docs/development/gpu-testing.md through
`tools/shot.ts` in one pass:
- a page that reads `?backend=` runs on WebGPU and on WebGL 2;
- a page that forces one backend, or has none, runs once, and the summary says which case applies.

Trial at `e05d46a` on the M5, four pages: 5/5 (viewer on each backend; `sdr-check` 11/11, `direct-check` 21/21,
`audio` 28/28). The pass on the frozen commit is added here when it runs.

## Evidence

Each `tools/shot.ts` report is in `060-browser-coverage/` under the name in the tables. A report holds:
- the Chrome version and flags;
- the adapter;
- the backend that started, any skipped backends and the WebGL renderer;
- errors and requests.

The two Firefox records hold the driver's reading of the page. The screenshots, and the scripts that ran each
configuration, stay in the working directory of the check.
