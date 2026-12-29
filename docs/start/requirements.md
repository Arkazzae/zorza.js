# Requirements

What the player's browser needs, what your dev machine needs, where Zorza has been tested, and the budgets it aims for.

## Browser

> [!IMPORTANT]
> WebGPU requires a secure context (`https://` or `localhost`). In an insecure context, the browser hides `navigator.gpu` and `(await checkSupport()).status` is `'insecure-context'`.

Check support before you start the engine, and catch the error when no backend starts:

```ts
import { checkSupport, createEngine, EngineError } from 'zorzajs';

const canvas = document.querySelector('canvas')!;
const support = await checkSupport();
if (!support.supported) console.warn(support.message); // createEngine will try WebGL 2

try {
  const engine = await createEngine(canvas);
  console.log(engine.backend); // 'webgpu' or 'webgl2'
  if (engine.caps.isFallbackAdapter) console.warn('Software rendering: turn on hardware acceleration.');
} catch (e) {
  if (!(e instanceof EngineError)) throw e;
  document.body.textContent = e.message; // the reason and the fix
}
```

`checkSupport()` checks WebGPU only. It never throws and resolves to an object with `supported`, `status` and `message`. `supported` is `true` for `ok` and `fallback-adapter`. `message` says what is missing and what to do, in words you can show the player, and is empty for `ok`. `isWebGPUAvailable()` resolves to `supported` alone.

With the default `backend: 'auto'`, a browser without WebGPU starts on WebGL 2. When `createEngine()` gets no context on any backend it may use, or on the one you forced, it throws an `EngineError` with the reason and the fix.

| Status | What's missing | What to do |
| --- | --- | --- |
| `ok` | Nothing; hardware WebGPU adapter available. | Start the engine. |
| `fallback-adapter` | Hardware adapter (`engine.caps.isFallbackAdapter === true`). The engine starts on software rendering, much slower. | Warn the player or suggest turning on hardware acceleration. |
| `insecure-context` | Secure context. The browser hides `navigator.gpu`. | Serve over `https://`, or use `localhost` during development. |
| `no-webgpu` | `navigator.gpu` (older browser, WebGPU disabled, or unsupported OS build). | Ask the player to update their browser or enable WebGPU. |
| `no-adapter` | Usable GPU adapter (hardware acceleration off, blocklisted driver, or headless Linux without Vulkan display). | Turn on hardware acceleration and update GPU drivers. For Linux testing, see [GPU testing](../development/gpu-testing.md). |

On WebGL 2, `engine.caps.isFallbackAdapter` is `true` on a software renderer.

### Backends

The 3D engine defaults to `backend: 'auto'`: WebGPU where it starts, else WebGL 2. On WebGL 2, a scene that uses a feature this renderer does not draw fails when it loads, and the error names the feature. To test one backend, force it:

```ts
import { createEngine } from 'zorzajs';
declare const canvas: HTMLCanvasElement;

const engine = await createEngine(canvas, { backend: 'webgl2' });
```

A forced backend starts or throws an `EngineError` that says why. See [Backends](../reference/api/engine.md#backends).

The 2D renderer (`zorzajs/2d`) also runs on WebGL 2, which needs no secure context. With the default `backend: 'auto'`, it uses WebGL 2 when WebGPU cannot start. `checkBackendSupport()` predicts which backend it picks. See [2D backends](../reference/api/2d.md#backends).

On WebGL 2 without `EXT_color_buffer_float`, the 3D engine has no float target to draw into. Glass has no picture of the scene to refract, so it is blended over what lies behind it. An effect that needs float targets reports through `onError` that its setting has no effect.

On WebGL 2 without `EXT_color_buffer_float`, 2D bloom uses an SDR emission path instead of an HDR target. Read `engine.bloomMode` (`'hdr'`, `'sdr'` or `'off'`) to choose artwork or settings for that path. The [2D bloom](../reference/api/2d.md#bloom) entry describes both modes, and the [HDR and SDR fixture](../../bench/results/070-m7-bloom.md) shows them.

### Texture units on WebGL 2

WebGL 2 promises 16 textures in each shader stage, 32 in all. A few contexts answer less. The engine checks this when it starts. A material can ask for more than 16, so `createScene` counts them on every context.

The 3D engine starts with at least 6 fragment units (`MAX_TEXTURE_IMAGE_UNITS`), 4 vertex units (`MAX_VERTEX_TEXTURE_IMAGE_UNITS`) and 27 units in all (`MAX_COMBINED_TEXTURE_IMAGE_UNITS`). Below that, `createEngine` throws an `EngineError` that lists each limit that is too low, with the value it needs.

`createScene` counts what each material samples. A material that fits draws in full. One that does not fit gives up maps in this order until it does:

1. The maps of their own for `occlusion` and `bump`.
2. The lobes' detail maps: `diffuseRoughness.texture`, `sheen.roughnessTexture` and `iridescence.thicknessTexture`.
3. The clear coat's `clearcoat.normalTexture` and `clearcoat.roughnessTexture`.
4. The `specular.colorTexture`, then the `specular.strengthTexture`.
5. The `glass.thicknessTexture`.
6. A whole `clearcoat` with a strength map, then `iridescence`, `anisotropy` and `sheen` with theirs.
7. The `normalTexture`.
8. The `ormTexture`: the surface is drawn as a dielectric with its `roughness` factor.
9. The `emissiveTexture`, with the emission.

A context with all 16 units starts at step 1 too. Past that it takes off only lobe maps, lobes and, over glass, the clear coat: each [material feature](../reference/api/materials.md) says how.

`onError` gets one report for each scene, naming each such material and what it is drawn without. Materials added by a scene edit follow the same order and report. The base color map, the transmission map, a hook's textures and any map in `animatedUv` are always kept. If a material still does not fit, `createScene` throws an `EngineError` with its name, the units it needs and the units there are.

A context with fewer units in all than the `occlusion` or `bump` map's own unit (30 and 31) draws without that map and reports it the same way.

- Volumetric glass, volume fading and the irradiance grid turn off where they do not fit. Read `scene.volumeCaps` and `scene.irradianceGridCaps`.
- Morph targets need 6 vertex units and particles need 31 units in all. `createScene` throws without them.
- Temporal antialiasing needs 6 vertex units. Without them `engine.caps.taa` is `false`.
- The 2D renderer batches 8 textures at a time below 16 fragment units, and 4 below 8.

### Volumes

Volumes draw on all four quality tiers on WebGPU and WebGL 2. After `createScene`, read `scene.volumeCaps` to see what the scene draws: `hdr`, `receiveShadows`, `glass` and `fade`. It is `null` for a scene without volumes.

- On WebGL 2 without `EXT_color_buffer_float`, volumes draw in SDR, clipped against opaque depth. Glass transport and transparent-surface fading are off.
- Each side of a density grid must be a whole number of texels, at least 1 and at most the device's 3D texture size limit. Otherwise the engine throws `volume grid dimensions must be positive integers within the device texture limit`.

Glass transport has [further needs](../reference/api/volumes-and-atmosphere.md#volumetric-media). Older pack readers reject packed density: see the [pack format](../reference/pack-format.md).

### Browser APIs

Beyond WebGPU, Zorza uses these standard browser APIs:

| Feature | Used by |
| --- | --- |
| `DecompressionStream('deflate-raw')` | Inflating compressed `.bin` pack sections |
| `fetch` streaming (`response.body`) | `fetchPackStream` and `openPackStream` (falls back to `arrayBuffer()`) |
| `createImageBitmap` | Decoding PNG, JPEG, WebP, AVIF and canvas textures |
| Web Audio API | `zorzajs/audio` (optional, standalone) |
| Pointer, keyboard, gamepad, pointer lock | `zorzajs/input` (optional, standalone) |

`zorzajs/core`, `zorzajs/physics`, `zorzajs/physics2d`, `zorzajs/geometry`, and `zorzajs/asset` don't touch the DOM and run under Node too.

### Optional WebGPU features

The engine requests these adapter features when the adapter offers them, and reports each on `engine.caps`. None is required.

| `engine.caps` field | WebGPU feature | With it | Without it |
| --- | --- | --- | --- |
| `timestampQuery` | `timestamp-query` | GPU timings in `engine.stats`; dynamic resolution follows GPU time | GPU timings read `0`; dynamic resolution watches missed display refreshes |
| `hdrCompact` | `rg11b10ufloat-renderable` | The HDR scene target is `rg11b10ufloat`, 32 bits per pixel | The target is `rgba16float`, 64 bits per pixel |
| `floatFilter` | `float32-filterable` | Float lightmaps and probes are filtered by the GPU | Float lightmaps and probes are filtered by hand |
| `bc` | `texture-compression-bc` | A pack's BC variants load compressed | The pack loads another variant or the image |
| `astc` | `texture-compression-astc` | A pack's ASTC variants load compressed | The pack loads another variant or the image |
| `etc2` | `texture-compression-etc2` | A pack's ETC2 variants load compressed | The pack loads another variant or the image |

On WebGL 2, the same three fields come from extensions: `bc` from `EXT_texture_compression_bptc` and `EXT_texture_compression_rgtc`, `astc` from `WEBGL_compressed_texture_astc`, and `etc2` from `WEBGL_compressed_texture_etc`.

Device creation asks for the adapter's real buffer and texture size limits. From 0.9.0 it also asks for the textures one shader stage may sample. The default is 16, and most desktops and Android phones offer more. Bind-group layouts stay inside WebGPU's other default limits.

Where a material samples more than 16 textures on such a device, the development build says so once in the console. A device that offers only 16 draws that material without some of its maps, or refuses it.

## Restrictive embeds

Zorza is built to run inside opaque-origin sandboxed iframes (no storage, strict CSP, `blob:` workers without WebGPU, `Range` ignored outside media). It needs no worker: `loadGlb` and `fetchPack` start one, and do the work on the page's thread where the host refuses it. See [Restrictive embeds](../guides/restrictive-embeds.md), which also shows how to [test in such an iframe](../guides/restrictive-embeds.md#testing-locally).

## Developer machine

A game project needs Node.js for the `zorzajs` command, which is tested on Node 20.12.0, 22.0.0 and 26.13.0. Its audio sprite, envelope and loudness commands also need `ffmpeg` on `PATH`. See [Installing](installing.md#packing-gltf-assets). To work on the engine itself, see the tools in [Setup and testing](../development/setup-and-testing.md#tools-on-the-developer-machine).

## Tested environments

Desktop Chrome has been tested on Linux and macOS with WebGPU and WebGL 2. The [0.8.2 checks](../development/status-0.8.2.md) cover Linux on AMD and NVIDIA GPUs. Safari remains untested for 0.8.2.

Firefox on Linux has been tested on software WebGL 2 fixtures, the 2D data and shape fixtures among them. The installed package also falls back to hardware WebGL 2 in an opaque Chrome iframe when no WebGPU adapter is available. [Linux coverage](../../bench/results/070-linux.md) · [Installed package and fallback](../../bench/results/070-m13-installed-2d.md)

## Reference budgets

Targets for a typical small, mostly static scene (these guide our benchmarks, not hard engine caps):

| Budget | High tier (2560×1664) | Low tier (1080p) |
| --- | ---: | ---: |
| GPU frame time | ≤ 8 ms | ≤ 14 ms |
| CPU frame time (JS) | ≤ 2 ms | ≤ 3 ms |
| Main-pass draw calls | ≤ 120 | ≤ 120 |
| Triangles in view | ≤ 600,000 | ≤ 300,000 |
| Texture memory | ≤ 256 MB | ≤ 96 MB |
| Initial playable download | ≤ 20 MB | ≤ 12 MB |
| Steady-state JS allocations / frame | 0 | 0 |
| Post-load shader compiles | 0 | 0 |
