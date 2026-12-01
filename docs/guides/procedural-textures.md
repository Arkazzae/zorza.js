# Procedural textures

Create GPU textures directly from canvases, `ImageData`, or raw typed-array pixels without PNG encoding, and generate tangent-space normal maps from height fields.

## Texture sources (`TextureDesc`)

Every `TextureDesc` takes `name`, `usage` (`'baseColor'`, `'emissive'`, `'normal'`, `'orm'`, `'specular'`), `colorSpace` (`'srgb'` for color/emissive/specular; `'linear'` for normal/ORM), optional `mipmaps` (default `true`), and either encoded `bytes` + `mime` or an in-memory `image`:

| `TextureDesc.image` type | How it uploads | Best for |
| --- | --- | --- |
| `HTMLCanvasElement` / `OffscreenCanvas` | Read via `createImageBitmap(canvas, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })` | 2D canvas drawing, UI decals, painted albedo |
| `ImageData` | Uploaded byte-for-byte (`colorSpace` must be `'srgb'`) | Exact pixel data from 2D canvas |
| `TexturePixels` (`{ width, height, data }`) | Uploaded byte-for-byte (`Uint8Array` or `Uint8ClampedArray`, `width × height × 4` RGBA, top-to-bottom, straight alpha) | Procedural ORM, noise, normal maps, exact low-alpha colors |
| `ImageBitmap` | Copied directly (decode with `premultiplyAlpha: 'none'` and `colorSpaceConversion: 'none'`) | Pre-decoded images |

```ts
// 1. Painted base color from OffscreenCanvas (sRGB)
const canvas = new OffscreenCanvas(512, 512);
const ctx = canvas.getContext('2d')!;
ctx.fillStyle = 'rgb(96, 140, 60)';
ctx.fillRect(0, 0, 512, 512);
textures.push({ name: 'grass', usage: 'baseColor', colorSpace: 'srgb', image: canvas });

// 2. Exact linear ORM bytes (R = occlusion, G = roughness, B = metallic)
const orm = new Uint8Array(256 * 256 * 4);
for (let i = 0; i < 256 * 256; i++) {
  orm[i * 4] = 255;     // full AO
  orm[i * 4 + 1] = 200; // rough
  orm[i * 4 + 2] = 0;   // dielectric
  orm[i * 4 + 3] = 255;
}
textures.push({
  name: 'grass.orm',
  usage: 'orm',
  colorSpace: 'linear',
  image: { width: 256, height: 256, data: orm },
});
```

### Important notes

- **Read once at `createScene`:** Drawing onto the canvas afterwards does not update the GPU texture.
- **2D canvas premultiplication:** Because 2D canvases store premultiplied RGB internally, very low-alpha pixels lose RGB precision on readback. Use `TexturePixels` when exact color under low alpha matters.
- **Linux headless canvas quirk:** Under gamescope/Vulkan in automated tests, create 2D canvases with `getContext('2d', { willReadFrequently: true })` so readback does not return transparent black.
- **Validation:** Wrong `colorSpace` for `usage`, zero dimensions, missing/double sources, or wrong `data.length` fail in `createScene` with an `EngineError`. Textures larger than `engine.knobs.textureMaxSize` downscale automatically.

## Normal maps from height fields (`normalMapFromHeight`)

Zorza has no runtime bump-map shader slot. Convert height maps into tangent-space normal maps once at load time with `normalMapFromHeight`:

```ts
import { normalMapFromHeight } from 'zorzajs';

const height = new Float32Array(512 * 512); // smooth float heights in [0, 1]
// ... fill height ...

const normalPixels = normalMapFromHeight(
  { width: 512, height: 512, data: height },
  { strength: 0.01, wrap: 'repeat' },
);

textures.push({
  name: 'stone.normal',
  usage: 'normal',
  colorSpace: 'linear',
  image: normalPixels,
});
```

### Options (`NormalMapOptions`)

| Option | Default | Meaning |
| --- | --- | --- |
| `strength` | required | Relief depth (height `0` → `1`) as a fraction of texture width. Resolution-independent: a texture spanning 2 m at `0.01` gives 2 cm bumps. Negative values invert relief. |
| `wrap` | `'repeat'` | `'repeat'` wraps across opposite edges without a seam; `'clamp'` uses one-sided edge derivatives for non-tiling decals/panels. |
| `channel` | `'r'` | `'r'`, `'g'`, `'b'`, or `'a'` when reading an RGBA source. |
| `invertY` | `false` | Keeps +Y (green up) for Zorza/glTF; set `true` only if exporting a DirectX normal map. |

### Tips and porting from three.js `bumpMap`

- **Input sources:** Accepts `{ width, height, data }` (`Float32Array` 1 float/texel, `Uint8Array` 1 byte/texel, or 4 bytes/texel RGBA), `ImageData`, `HTMLCanvasElement`, `OffscreenCanvas`, or `ImageBitmap`. Prefer `Float32Array` for gentle slopes to avoid 8-bit terracing.
- **Tuning:** The 3×3 Sobel pass outputs 8-bit normal channels; keep steepest slopes under ~60°. Generate the map once and fine-tune depth via `MaterialDesc.normalScale`.
- **Porting `bumpScale` from three.js:** Three.js's screen-space bump strength depends on texel-to-pixel ratio. Start with `strength = bumpScale / (pixelsPerTexel * textureWidth)` (or `bumpScale / textureWidth` at 1:1) and adjust `normalScale` by eye.

See `examples/viewer/index.html?scene=procedural` for live examples of canvas, `ImageData`, raw pixel, and height-to-normal textures.
