// Typed 3D and 2D-array textures (TextureDesc.texels) on a GPU: a material hook and a screen pass read texels that
// differ along every axis and in every layer, a slice and a layer are written again, an array is read from a lower
// level, a hooked cut-out casts a shadow, and the textures go with the scene.
// node tools/build.ts && node tools/gpu-pass.ts --only typed-texture-check --frames 3
import { createEngine, type Engine, type HookDesc, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { texelTexture, writeTextureLayer } from '../../src/texels/index.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 500, height = 200;

/** Byte value of an 8-bit linear channel as the sRGB canvas shows it. */
const srgb = (v: number): number => {
  const x = v / 255;
  return Math.round(255 * (x < 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));
};

/** A 2 × 2 × 2 block whose texel (x, y, z) holds texel(x, y, z). */
function block(texel: (x: number, y: number, z: number) => number[]): Uint8Array {
  const out: number[] = [];
  for (let z = 0; z < 2; z++) for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) out.push(...texel(x, y, z), 255);
  return new Uint8Array(out);
}

const lut = (x: number, y: number, z: number): number[] => [40 + x * 180, 40 + y * 180, 40 + z * 180];
const tiles = (x: number, y: number, layer: number): number[] => [layer ? 30 : 220, 40 + x * 180, 40 + y * 180];

const HOOK: HookDesc = {
  name: 'typedCells', textures: ['lut', 'tiles'], textureTypes: { lut: '3d', tiles: '2d-array' }, params: { pick: 'f32' },
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  let at = vec2f(select(0.25, 0.75, s.uv.x > 0.5), select(0.25, 0.75, s.uv.y > 0.5));
  let volume = textureSampleLevel(lut, hookSampler, vec3f(at, select(0.25, 0.75, s.params.pick == 1.0)), 0.0).rgb;
  let layer = textureSampleLevel(tiles, hookSampler, at, i32(clamp(s.params.pick - 2.0, 0.0, 1.0)), 0.0).rgb;
  let lower = textureSampleLevel(tiles, hookSampler, at, 0, 1.0).rgb;
  o.base = select(select(volume, layer, s.params.pick > 1.5), lower, s.params.pick > 3.5);
  o.alpha = select(1.0, textureSampleLevel(lut, hookSampler, vec3f(s.uv, 0.25), 0.0).r, s.params.pick > 4.5);
  return o;
}`,
};

/** The two textures: the hook's materials name them by their place in the scene, the screen pass by themselves. */
const LUT = texelTexture({ name: 'lut', dimension: '3d', width: 2, height: 2, depth: 2, data: block(lut) });
const TILES = texelTexture({ name: 'tiles', mipmaps: true, dimension: '2d-array', width: 2, height: 2, depth: 2, data: block(tiles) });

/** The left half samples the volume's far slice, the right half the array's second layer. */
const PASS: ScreenPassDesc = {
  name: 'cells', textures: { lut: LUT, tiles: TILES },
  hook: {
    name: 'typedScreen',
    wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
  let at = fract(c.uv * vec2f(2.0, 1.0));
  let q = vec2f(select(0.25, 0.75, at.x > 0.5), select(0.25, 0.75, at.y > 0.5));
  let volume = textureSampleLevel(lut, screenSampler, vec3f(q, 0.75), 0.0).rgb;
  return select(volume, textureSampleLevel(tiles, screenSampler, q, 1, 0.0).rgb, c.uv.x > 0.5);
}`,
  },
};

/** A quad of the card's row: 1 wide from x, y from -1 to 1, uv (0, 0) at its bottom left. */
const quad = (name: string, x: number, material: number, z = 0) => buildMesh({
  name, positions: [x, -1, z, x + 1, -1, z, x + 1, 1, z, x, 1, z], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1], material,
});

function content(): SceneContent {
  const cell = (pick: number) => ({ name: `cell${pick}`, unlit: true, hook: 'typedCells', hookParams: { pick }, hookTextures: { lut: 0, tiles: 1 } });
  return {
    textures: [
      LUT,
      TILES,
    ],
    materials: [0, 1, 2, 3, 4].map(cell).concat([
      // A cut-out under a sun: its hook's textures also go to the shadow pass's bind group.
      { ...cell(5), name: 'cutout', unlit: false, alphaMode: 'mask', alphaCutoff: 0.5 } as never,
    ]),
    meshes: [...[0, 1, 2, 3, 4].map((k) => quad(`card${k}`, k - 2.5, k)), quad('cutout', -0.5, 5, -1)],
    statics: [0, 1, 2, 3, 4, 5].map((mesh) => ({ mesh })),
    lights: [{ kind: 'directional', direction: [0, -0.3, -1], color: [1, 1, 1], intensity: 1, castShadows: true }],
  } as unknown as SceneContent;
}

/** The centre of cell (cx, cy) of card k; cy 0 is the bottom half. */
function at(pixels: Uint8ClampedArray, k: number, cx: number, cy: number): number[] {
  const x = k * 100 + 25 + cx * 50, y = height - 1 - (50 + cy * 100);
  const i = (y * width + x) * 4;
  return [pixels[i], pixels[i + 1], pixels[i + 2]];
}

const near = (got: number[], want: number[]): boolean => got.every((v, i) => Math.abs(v - srgb(want[i])) <= 2);
const clean = (engine: Engine): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;

/** Every cell of the five cards against `want(card, x, y)`. */
function cards(name: string, pixels: Uint8ClampedArray, want: (k: number, x: number, y: number) => number[], engine: Engine): void {
  const wrong: string[] = [];
  for (let k = 0; k < 5; k++) for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) {
    const got = at(pixels, k, x, y), expected = want(k, x, y);
    if (!near(got, expected)) wrong.push(`card ${k} (${x}, ${y}): ${got.join()} not ${expected.map(srgb).join()}`);
  }
  check(name, wrong.length === 0 && clean(engine), { wrong: wrong.slice(0, 6).join('; '), gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles });
}

async function run(): Promise<void> {
  const canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.width = width; canvas.height = height;
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  harness.stats.backend = engine.backend;
  Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0, taa: false, fxaa: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, position: [0, 0, 3], target: [0, 0, 0] });
  const draw = (scene: Awaited<ReturnType<Engine['createScene']>>): Uint8ClampedArray => {
    engine.frame(scene, camera, 0);
    engine.frame(scene, camera, 16);
    return readCanvas(canvas);
  };
  const first = await engine.createScene(content(), { hooks: [HOOK] });
  draw(first);
  first.destroy();
  const before = engine.stats.textureBytes;
  const scene = await engine.createScene(content(), { hooks: [HOOK] });
  // Level 1 of an array layer: the mean of its four texels.
  const mean = (layer: number): number[] => [layer ? 30 : 220, 130, 130];
  const loaded = (k: number, x: number, y: number): number[] => (k < 2 ? lut(x, y, k) : k < 4 ? tiles(x, y, k - 2) : mean(0));
  const pixels = draw(scene);
  cards('material hook reads every slice, layer and level', pixels, loaded, engine);
  // The far slice of the volume and the second layer of the array, written again with their axes swapped.
  const slice = new Uint8Array([200, 10, 10, 255, 10, 200, 10, 255, 10, 10, 200, 255, 200, 200, 10, 255]);
  const layer = new Uint8Array([10, 200, 200, 255, 200, 10, 200, 255, 90, 90, 90, 255, 250, 250, 250, 255]);
  writeTextureLayer(scene, 0, 1, slice);
  writeTextureLayer(scene, 1, 1, layer);
  const texel = (data: Uint8Array, x: number, y: number): number[] => [...data.subarray((y * 2 + x) * 4, (y * 2 + x) * 4 + 3)];
  cards('a slice and a layer written again', draw(scene), (k, x, y) => (k === 1 ? texel(slice, x, y) : k === 3 ? texel(layer, x, y) : loaded(k, x, y)), engine);
  const screened = await engine.createScene(content(), { hooks: [HOOK], screen: [PASS] });
  const shot = draw(screened);
  // c.uv runs from the top left.
  const wrong: string[] = [];
  for (let side = 0; side < 2; side++) for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) {
    const px = side * 250 + 62 + x * 125, py = 50 + y * 100, i = (py * width + px) * 4;
    const got = [shot[i], shot[i + 1], shot[i + 2]], want = side === 0 ? lut(x, y, 1) : tiles(x, y, 1);
    if (!near(got, want)) wrong.push(`side ${side} (${x}, ${y}): ${got.join()} not ${want.map(srgb).join()}`);
  }
  check('screen pass reads the volume and the array', wrong.length === 0 && clean(engine),
    { wrong: wrong.slice(0, 6).join('; '), gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles });
  screened.destroy();
  scene.destroy();
  check('textures go with the scene', engine.stats.textureBytes === before, { textures: engine.stats.textureBytes, before });
  // Kept on screen for the screenshot.
  const shown = await engine.createScene(content(), { hooks: [HOOK] });
  harness.stats.checks = checks;
  const tick = (): void => { engine.frame(shown, camera, ++harness.frame * 16); requestAnimationFrame(tick); };
  finishChecks();
  requestAnimationFrame(tick);
}

void run().catch((error: unknown) => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
