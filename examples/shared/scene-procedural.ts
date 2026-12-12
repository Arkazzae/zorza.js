// `scene=procedural`: textures made in code, given to the engine directly, under a raking shadowed spot:
//   floor      tiles drawn on an HTMLCanvasElement (base colour) and their height drawn on an OffscreenCanvas,
//              turned into a tiling normal map by normalMapFromHeight (wrap 'repeat'), tiled 4 × 3
//   back wall  a semi-transparent canvas (colour bands whose alpha falls from 1 to 0.04 left to right): blended
//              over a checker on the left, and drawn opaque and unlit on the right, where its RGB shows whatever
//              alpha it had (a canvas stores premultiplied colour; the engine reads it as createImageBitmap with
//              premultiplyAlpha 'none' does, so the colour holds until alpha is a few steps of 255)
//              then ImageData with semi-transparent texels, opaque and unlit, and raw RGBA emissive pixels
//              (2048 × 512: the low tier's textureMaxSize shrinks them, as it shrinks bitmaps)
//   front      domes drawn as a height on a canvas: as a colour on a panel, beside the normal map made from it,
//              raised (strength > 0) and sunk (strength < 0); a sphere with that map; a box with a normal map from
//              Float32 heights (ridges, wrap 'clamp') and an ORM texture from raw pixels; a panel whose height is
//              read from the alpha channel of RGBA pixels whose colour channels hold something else
// source=bitmap delivers every canvas, ImageData and pixel texture as an ImageBitmap made the way a caller had to
// before (createImageBitmap with premultiplyAlpha and colorSpaceConversion 'none'): the picture must not change.

import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import type { TextureImage, TextureUsage } from '../../src/scene-contract/content-types.ts';
import { normalMapFromHeight } from '../../src/render/normal-map.ts';
import { box, builder, finish, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatX, quatY, srgb, type DemoScene } from './content.ts';

const DECODE: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };

function canvas2d(width: number, height: number, offscreen: boolean): { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D } {
  let canvas: HTMLCanvasElement | OffscreenCanvas;
  if (offscreen) canvas = new OffscreenCanvas(width, height);
  else {
    canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
  }
  // CPU-backed canvases: with the Linux GPU set-up of docs/development/gpu-testing.md (Chrome on ANGLE's Vulkan
  // backend in gamescope) an accelerated 2D canvas draws nothing that can be read back, measured 2026-12-01.
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (ctx === null) throw new Error('no 2D canvas');
  return { canvas, ctx };
}

/** Stone tiles, 4 × 4 per texture so it tiles: colour with a tint per tile, and the height with bevelled edges. */
function tiles(size: number): { color: HTMLCanvasElement | OffscreenCanvas; height: HTMLCanvasElement | OffscreenCanvas } {
  const n = 4, cell = size / n, grout = size / 64;
  const color = canvas2d(size, size, false), height = canvas2d(size, size, true);
  color.ctx.fillStyle = 'rgb(70, 64, 58)';
  color.ctx.fillRect(0, 0, size, size);
  height.ctx.fillStyle = '#000';
  height.ctx.fillRect(0, 0, size, size);
  // The blur rounds the tile edges into bevels; drawing each tile also at ±size keeps the blur tiling across the edges.
  height.ctx.filter = `blur(${size / 128}px)`;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const k = (i * 7 + j * 13) % 5;
      color.ctx.fillStyle = `rgb(${150 + k * 12}, ${138 + k * 9}, ${120 + k * 6})`;
      color.ctx.fillRect(i * cell + grout, j * cell + grout, cell - 2 * grout, cell - 2 * grout);
      height.ctx.fillStyle = `rgb(${200 + k * 10}, ${200 + k * 10}, ${200 + k * 10})`;
      for (const dy of [-size, 0, size]) for (const dx of [-size, 0, size]) {
        height.ctx.fillRect(i * cell + grout * 1.5 + dx, j * cell + grout * 1.5 + dy, cell - 3 * grout, cell - 3 * grout);
      }
    }
  }
  return { color: color.canvas, height: height.canvas };
}

/** Colour bands whose alpha falls from 1 at the left to 0.04 at the right, drawn with rgba() fills. */
function fadingBands(size: number): HTMLCanvasElement | OffscreenCanvas {
  const { canvas, ctx } = canvas2d(size, size, false);
  const colors = [[230, 60, 40], [250, 200, 40], [60, 190, 90], [50, 120, 230], [200, 80, 210], [240, 240, 240]];
  const columns = 16, band = size / colors.length;
  for (let x = 0; x < columns; x++) {
    const a = 1 - (x / (columns - 1)) * 0.96;
    colors.forEach(([r, g, b], k) => {
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
      ctx.fillRect((x * size) / columns, k * band, size / columns, band);
    });
  }
  return canvas;
}

/** Domes on a grid, drawn as a height: radial gradients whose stops follow a hemisphere's profile. */
function domes(size: number, cells: number): HTMLCanvasElement | OffscreenCanvas {
  const { canvas, ctx } = canvas2d(size, size, true);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, size, size);
  const cell = size / cells, r = cell * 0.38;
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const cx = (i + 0.5) * cell, cy = (j + 0.5) * cell;
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
      for (let s = 0; s <= 8; s++) {
        const t = s / 8, v = Math.round(255 * Math.sqrt(1 - t * t));
        g.addColorStop(t, `rgb(${v}, ${v}, ${v})`);
      }
      ctx.fillStyle = g;
      ctx.fillRect(cx - r, cy - r, 2 * r, 2 * r);
    }
  }
  return canvas;
}

/** ImageData with a hue wheel; its alpha falls towards the corners. */
function wheel(size: number): ImageData {
  const image = new ImageData(size, size);
  const d = image.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size - 0.5, v = (y + 0.5) / size - 0.5;
      const h = (Math.atan2(v, u) / (2 * Math.PI) + 1) % 1, r = Math.hypot(u, v);
      const o = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) {
        const k = (h * 6 + [0, 4, 2][c]) % 6;
        d[o + c] = Math.round(255 * Math.max(0, Math.min(1, Math.abs(k - 3) - 1)) * (0.35 + 0.65 * Math.min(1, r * 2)));
      }
      d[o + 3] = Math.round(255 * Math.max(0.05, 1 - Math.max(0, r - 0.35) * 3));
    }
  }
  return image;
}

/** Raw RGBA: emissive stripes on black, 2048 × 512. */
function stripes(width: number, height: number): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const on = (Math.floor(x / 64) + Math.floor(y / 128)) % 2 === 0 && x % 64 > 6 && y % 128 > 10;
      const o = (y * width + x) * 4;
      data[o] = on ? 255 : 0; data[o + 1] = on ? Math.round(80 + (x / width) * 150) : 0; data[o + 2] = on ? Math.round(255 - (x / width) * 200) : 0; data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

/** Raw RGBA ORM: occlusion 1, roughness in four steps across, metallic in the right half. */
function ormSteps(size: number): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      data[o] = 255; data[o + 1] = 40 + Math.floor((y / size) * 4) * 60; data[o + 2] = x < size / 2 ? 0 : 255; data[o + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

/** Float32 heights: diagonal ridges with a soft profile. */
function ridges(size: number): { width: number; height: number; data: Float32Array } {
  const data = new Float32Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data[y * size + x] = 0.5 + 0.5 * Math.sin(((x + y) / size) * Math.PI * 10) ** 3;
  return { width: size, height: size, data };
}

/** RGBA bytes whose alpha holds a height (concentric rings) and whose RGB hold noise the height must ignore. */
function ringsInAlpha(size: number): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) / size;
      const o = (y * size + x) * 4;
      data[o] = (x * 73 + y * 151) & 255; data[o + 1] = (x * 31) & 255; data[o + 2] = (y * 57) & 255;
      data[o + 3] = Math.round(127.5 + 127.5 * Math.cos(r * Math.PI * 12));
    }
  }
  return { width: size, height: size, data };
}

export async function buildProceduralScene(asBitmaps = false): Promise<DemoScene> {
  const c = contentBuilder();
  // source=bitmap: what a caller had to do before the engine took these directly.
  const source = async (image: TextureImage): Promise<TextureImage> => {
    if (!asBitmaps || image instanceof ImageBitmap) return image;
    if ('data' in image) {
      const data = image.data instanceof Uint8ClampedArray ? image.data : new Uint8ClampedArray(image.data.buffer, image.data.byteOffset, image.data.byteLength);
      return createImageBitmap(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, image.width, image.height), DECODE);
    }
    return createImageBitmap(image, DECODE);
  };
  const add = async (name: string, usage: TextureUsage, image: TextureImage): Promise<number> => addTexture(c, {
    name, usage, colorSpace: usage === 'normal' || usage === 'orm' ? 'linear' : 'srgb', image: await source(image),
  });

  const floor = tiles(1024);
  const domeHeight = domes(256, 4);
  const tFloor = await add('tiles', 'baseColor', floor.color);
  const tFloorNormal = await add('tiles.normal', 'normal', normalMapFromHeight(floor.height, { strength: 0.012 }));
  const tBands = await add('fading bands', 'baseColor', fadingBands(256));
  const tWheel = await add('wheel', 'baseColor', wheel(256));
  const tStripes = await add('stripes', 'emissive', stripes(2048, 512));
  const tDomes = await add('domes', 'baseColor', domeHeight);
  const tRaised = await add('domes.raised', 'normal', normalMapFromHeight(domeHeight, { strength: 0.06 }));
  const tSunk = await add('domes.sunk', 'normal', normalMapFromHeight(domeHeight, { strength: -0.06 }));
  const tRidges = await add('ridges.normal', 'normal', normalMapFromHeight(ridges(256), { strength: 0.03, wrap: 'clamp' }));
  const tOrm = await add('orm', 'orm', ormSteps(128));
  const tRings = await add('rings.normal', 'normal', normalMapFromHeight(ringsInAlpha(256), { strength: 0.02, channel: 'a' }));
  const tChecker = addTexture(c, await bitmapTexture('checker', 'baseColor', 128, checker(8, 128, [235, 235, 235], [40, 40, 40])));

  const mFloor = addMaterial(c, { name: 'tiles', baseColorTexture: tFloor, normalTexture: tFloorNormal, roughnessFactor: 0.75, uvScaleOffset: [4, 3, 0, 0] });
  const mChecker = addMaterial(c, { name: 'checker', baseColorTexture: tChecker, unlit: true });
  const mBlend = addMaterial(c, { name: 'bands, blended', baseColorTexture: tBands, alphaMode: 'blend', roughnessFactor: 0.6, doubleSided: true });
  const mBandsUnlit = addMaterial(c, { name: 'bands, opaque unlit', baseColorTexture: tBands, unlit: true });
  const mWheel = addMaterial(c, { name: 'wheel, opaque unlit', baseColorTexture: tWheel, unlit: true });
  const mStripes = addMaterial(c, { name: 'stripes', baseColorFactor: [0.05, 0.05, 0.05, 1], emissiveFactor: [2, 2, 2], emissiveTexture: tStripes });
  const mDomes = addMaterial(c, { name: 'domes as colour', baseColorTexture: tDomes, roughnessFactor: 0.8 });
  const gold = { baseColorFactor: srgb(220, 180, 120), roughnessFactor: 0.35, metallicFactor: 1 };
  const mRaised = addMaterial(c, { name: 'domes raised', ...gold, normalTexture: tRaised });
  const mSunk = addMaterial(c, { name: 'domes sunk', ...gold, normalTexture: tSunk });
  const mRidges = addMaterial(c, { name: 'ridges', baseColorFactor: srgb(120, 160, 200), normalTexture: tRidges, ormTexture: tOrm, roughnessFactor: 1, metallicFactor: 1 });
  const mRings = addMaterial(c, { name: 'rings', baseColorFactor: srgb(200, 200, 205), normalTexture: tRings, roughnessFactor: 0.3 });

  let b = builder(); plane(b, 12, 9, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });
  b = builder(); quad(b, 1.4, 1.4);
  const panel = addMesh(c, finish(b, 'panel', { material: mChecker }));
  // Back wall: the blended bands over the checker, the same bands opaque and unlit, the ImageData wheel, the stripes.
  addStatic(c, { mesh: panel, position: [-3.0, 1.0, -2.6] });
  addStatic(c, { mesh: panel, position: [-3.0, 1.0, -2.4], materials: [mBlend] });
  addStatic(c, { mesh: panel, position: [-1.4, 1.0, -2.6], materials: [mBandsUnlit] });
  addStatic(c, { mesh: panel, position: [0.2, 1.0, -2.6], materials: [mWheel] });
  b = builder(); quad(b, 2.8, 0.7);
  addStatic(c, { mesh: addMesh(c, finish(b, 'strip', { material: mStripes })), position: [2.4, 1.2, -2.6] });

  // Front: the dome height as a colour, raised and sunk from it, a sphere with it; ridges and ORM; rings from alpha.
  b = builder(); quad(b, 1.1, 1.1);
  const small = addMesh(c, finish(b, 'small panel', { material: mDomes }));
  addStatic(c, { mesh: small, position: [-3.2, 0.65, -0.6], rotation: quatY(0.35) });
  addStatic(c, { mesh: small, position: [-2.0, 0.65, -0.8], rotation: quatY(0.15), materials: [mRaised] });
  addStatic(c, { mesh: small, position: [-0.8, 0.65, -0.8], rotation: quatY(-0.05), materials: [mSunk] });
  b = builder(); sphere(b, 0.5, 48, 32);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ball', { material: mRaised })), position: [0.6, 0.5, 0.2] });
  b = builder(); box(b, 0.9, 0.9, 0.9, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'cube', { material: mRidges })), position: [2.0, 0.45, -0.3], rotation: quatY(-0.5) });
  b = builder(); quad(b, 1.2, 1.2);
  addStatic(c, { mesh: addMesh(c, finish(b, 'rings panel', { material: mRings })), position: [3.4, 0.02, 0.6], rotation: quatX(-Math.PI / 2) });

  c.lights.push(
    { kind: 'spot', position: [-4.5, 4.2, 3.2], direction: [0.65, -0.57, -0.54], color: [1, 0.93, 0.82], intensity: 140, range: 16, innerAngle: 0.55, outerAngle: 0.9, layer: 0, castShadows: true },
    { kind: 'point', position: [0, 2.0, 1.5], color: [0.55, 0.7, 1], intensity: 6, range: 8, layer: 0 },
  );

  return {
    content: finishContent(c),
    options: {},
    envIntensity: 0.35,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.35, distance: 7.5, target: [0, 0.6, -0.8] },
    setup(scene: Scene) { scene.envIntensity = 0.35; },
    update(scene: Scene, t: number) {
      // The point light circles the front row, so the relief of the normal maps is seen from changing sides.
      scene.setLightPosition(1, 2.2 * Math.cos(t * 0.8), 1.6, 0.2 + 1.4 * Math.sin(t * 0.8));
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 3.0, 5.6, 0, 0.6, -0.8);
    },
  };
}
