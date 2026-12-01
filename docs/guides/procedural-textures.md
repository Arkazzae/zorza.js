# Procedural textures

You don't need to encode PNGs to upload textures created in code. `TextureDesc.image` accepts canvases, `ImageData`, raw pixel arrays, or `ImageBitmap`s directly, and `normalMapFromHeight` converts height fields into tangent-space normal maps at load time.

## Texture sources (`TextureDesc`)

Every `TextureDesc` needs a `name`, `usage` (`'baseColor'`, `'emissive'`, `'normal'`, `'orm'`, or `'specular'`), `colorSpace` (`'srgb'` for color/emissive/specular; `'linear'` for normal/ORM), optional `mipmaps` (default `true`), and either encoded `bytes` + `mime` or an in-memory `image`:

| `TextureDesc.image` type | How it uploads | Best for |
| --- | --- | --- |
| `HTMLCanvasElement` or `OffscreenCanvas` | Read through `createImageBitmap(canvas, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })` | 2D drawing, painted albedo, decals |
| `ImageData` | Uploaded byte-for-byte (`colorSpace` must be `'srgb'`) | Exact 2D canvas readbacks |
| `TexturePixels` (`{ width, height, data }`) | Uploaded byte-for-byte (`Uint8Array` or `Uint8ClampedArray`, `width × height × 4` RGBA, top-to-bottom, straight alpha) | Procedural ORM, noise, normal maps, exact low-alpha colors |
| `ImageBitmap` | Copied directly (decode with `premultiplyAlpha: 'none'` and `colorSpaceConversion: 'none'`) | Pre-decoded images |

```ts
// Painted base color from an OffscreenCanvas (sRGB)
const canvas = new OffscreenCanvas(512, 512);
const ctx = canvas.getContext('2d')!;
ctx.fillStyle = 'rgb(96, 140, 60)';
ctx.fillRect(0, 0, 512, 512);
textures.push({ name: 'grass', usage: 'baseColor', colorSpace: 'srgb', image: canvas });

// Exact linear ORM bytes (R = occlusion, G = roughness, B = metallic)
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

Keep a few details in mind when generating textures in code. Sources are read once during `createScene`, so painting onto the canvas later won't update the GPU texture. Because 2D canvases store premultiplied RGB internally, very low-alpha pixels lose precision on readback; reach for `TexturePixels` whenever exact color under low alpha matters. If you run automated Linux GPU tests under gamescope/Vulkan, create 2D canvases with `getContext('2d', { willReadFrequently: true })` so readbacks don't return transparent black.

Invalid descriptions (wrong `colorSpace` for `usage`, zero dimensions, missing or double sources, bad `data.length`) throw an `EngineError` during `createScene`. Anything larger than `engine.knobs.textureMaxSize` downscales automatically.

## Normal maps from height fields

Zorza doesn't have a runtime bump-map slot. Instead, run `normalMapFromHeight` once at load time to turn a height map into a normal map:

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

| Option | Default | Meaning |
| --- | --- | --- |
| `strength` | required | Relief depth (height `0` to `1`) as a fraction of texture width. Resolution-independent: a 2 m surface at `0.01` gives 2 cm bumps. Negative values sink the relief. |
| `wrap` | `'repeat'` | `'repeat'` wraps across opposite edges without a seam; `'clamp'` takes one-sided edge differences for non-tiling decals or panels. |
| `channel` | `'r'` | `'r'`, `'g'`, `'b'`, or `'a'` when reading an RGBA source. |
| `invertY` | `false` | Keeps +Y (green up) for Zorza/glTF; set `true` only if exporting a DirectX normal map. |

`normalMapFromHeight` accepts `{ width, height, data }` (`Float32Array` 1 float per texel, `Uint8Array` 1 byte per texel, or 4 bytes per texel RGBA), `ImageData`, `HTMLCanvasElement`, `OffscreenCanvas`, or `ImageBitmap`. Prefer `Float32Array` for gentle slopes so 8-bit quantization doesn't create faint steps. The 3×3 Sobel pass outputs 8-bit normal channels, so keep steepest slopes under ~60° and fine-tune depth afterwards with `MaterialDesc.normalScale`.

If you're porting `bumpScale` from three.js, start around `strength = bumpScale / (pixelsPerTexel * textureWidth)` (or `bumpScale / textureWidth` at 1:1) and tweak `normalScale` by eye.

Open `examples/viewer/index.html?scene=procedural` to see canvas, `ImageData`, raw pixel, and height-to-normal textures side by side.
