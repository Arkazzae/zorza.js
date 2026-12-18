// engine.loadTexture in the browser, on the backend named by ?backend=, inside the strict sandbox the GPU pass serves
// pages in: edge.png, with half-transparent coloured edges and a transparent texel over a hidden colour, draws exactly
// as the same bytes given to createTexture and keeps every texel's colour and straight alpha; a missing file, a file
// that is no image, an image over the GPU limit (wide.png, 32769 × 1) and an engine destroyed while it loads reject
// and leave no GPU error. Both files were written once by a short script; edge.png holds PIXELS.
import { createEngine2D, type BackendPreference } from '../../src/2d/index.ts';
import { check, finishChecks, harness } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const backend = (new URLSearchParams(location.search).get('backend') ?? 'webgpu') as BackendPreference;

// 4 × 2 texels of sRGB RGBA8 with straight alpha: an opaque texel, half and quarter transparent coloured edges, and
// alpha 0 over a colour that only a straight-alpha upload keeps.
const W = 4, H = 2;
const PIXELS = Uint8Array.of(
  230, 120, 30, 255, 230, 120, 30, 128, 40, 200, 90, 64, 200, 50, 220, 0,
  20, 90, 240, 200, 250, 240, 10, 160, 255, 255, 255, 10, 90, 30, 160, 255,
);

const linear = (byte: number): number => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const encoded = (l: number): number => Math.round(255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055));

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const SCALE = 8, WIDTH = 5 * W * SCALE + 32, HEIGHT = H * SCALE;

async function main(): Promise<void> {
  const engine = await createEngine2D(canvas, {
    backend, renderTargets: true, onError: message => { throw new Error(message); },
    // Opaque output of the texel's stored colour: what the texture holds under alpha, the hidden colour included.
    spriteHooks: [{ name: 'reveal', wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { return vec4f(textureSample(source, spriteSampler, i.uv).rgb, 1.0); }' }],
  });
  engine.resize(WIDTH, HEIGHT);
  const camera = engine.createCamera({ x: WIDTH / 2, y: HEIGHT / 2 });
  const [relative, absolute] = await Promise.all([engine.loadTexture('./edge.png'), engine.loadTexture(new URL('./edge.png', location.href))]);
  const blob = await (await fetch('./edge.png')).blob();
  const data = `data:image/png;base64,${btoa(String.fromCharCode(...new Uint8Array(await blob.arrayBuffer())))}`;
  const [fromData, fromBlob] = await Promise.all([engine.loadTexture(data), engine.loadTexture(blob)]);
  const oracle = engine.createTexture({ width: W, height: H, data: PIXELS });
  check('a loaded file is a texture of its size in rgba8',
    fromData.width === W && fromData.height === H && fromData.format === 'rgba8' && fromBlob.width === W,
    { width: fromData.width, height: fromData.height, format: String(fromData.format) });

  // Black clear: a texel draws as its colour times its alpha, in linear light.
  const scene = engine.createScene({ spriteCapacity: 5, lineCapacity: 0, clearColor: [0, 0, 0] });
  const revealed = engine.createScene({ spriteCapacity: 5, lineCapacity: 0, clearColor: [0, 0, 0] });
  const smooth = engine.createScene({ spriteCapacity: 3, lineCapacity: 0, batchTextures: true, clearColor: [0, 0, 0] });
  await Promise.all([scene.ready, revealed.ready, smooth.ready]);
  [oracle, relative, absolute, fromData, fromBlob].forEach((texture, i) => {
    const place = { texture, x: i * (W * SCALE + 8), y: 0, width: W * SCALE, height: H * SCALE };
    scene.addSprite(place);
    revealed.addSprite({ ...place, hook: { name: 'reveal' } });
  });
  const drawn = await engine.capture(scene, camera, { width: WIDTH, height: HEIGHT });
  const stored = await engine.capture(revealed, camera, { width: WIDTH, height: HEIGHT });
  /** The captured texel (x, y) of sprite `i`, at its centre. */
  const texel = (image: Uint8Array, i: number, x: number, y: number): number[] => {
    const px = i * (W * SCALE + 8) + x * SCALE + SCALE / 2, py = y * SCALE + SCALE / 2, at = 4 * (py * WIDTH + px);
    return [image[at], image[at + 1], image[at + 2]];
  };
  let sameAsOracle = true, blended = 0, hidden = 0;
  const worst: Record<string, string> = {};
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = 4 * (y * W + x), alpha = PIXELS[p + 3] / 255;
      const expected = [0, 1, 2].map(c => encoded(linear(PIXELS[p + c]) * alpha));
      for (const i of [1, 2, 3, 4]) {
        if (texel(drawn, i, x, y).some((v, c) => v !== texel(drawn, 0, x, y)[c])) sameAsOracle = false;
        const d = Math.max(...texel(drawn, i, x, y).map((v, c) => Math.abs(v - expected[c])));
        const h = Math.max(...texel(stored, i, x, y).map((v, c) => Math.abs(v - PIXELS[p + c])));
        if (d > blended) { blended = d; worst.blended = `${x},${y}: ${texel(drawn, i, x, y)} for ${expected}`; }
        if (h > hidden) { hidden = h; worst.hidden = `${x},${y}: ${texel(stored, i, x, y)} for ${PIXELS.subarray(p, p + 3)}`; }
      }
    }
  }
  check('loaded by a relative address, a URL, a data: address and a Blob, the file draws exactly as the same bytes given to createTexture', sameAsOracle, {});
  check('half-transparent edges draw as straight alpha: colour times alpha in linear light, never darkened twice',
    blended <= 1, { blended, ...worst });
  check('every texel keeps its stored colour, also under alpha 0', hidden <= 1, { hidden, ...worst });

  // The top-right pair is a translucent green and a transparent purple. The other row and the texel to
  // the left have unrelated colours. At the middle of a 17-pixel sprite each texel contributes exactly half.
  const region = { x: 2, y: 0, width: 2, height: 1 };
  const raw = engine.createTexture({ width: W, height: H, data: PIXELS, filter: 'linear' });
  const loaded = await engine.loadTexture(blob, { filter: 'linear' });
  [raw, oracle, loaded].forEach((texture, i) => {
    smooth.addSprite({ texture, region, x: i * 20, y: 0, width: 17, height: HEIGHT });
  });
  const filtered = await engine.capture(smooth, camera, { width: WIDTH, height: HEIGHT });
  const matches = (x: number, y: number, coverage: number): boolean =>
    [0, 1, 2].every(c => Math.abs(filtered[4 * (y * WIDTH + x) + c] - encoded(linear(PIXELS[8 + c]) * coverage * 64 / 255)) <= 2);
  for (const x of [0, 40]) {
    check('linear filtering clamps to the atlas region at both edges',
      matches(x, 0, 1) && matches(x, HEIGHT - 1, 1) && matches(x + 16, HEIGHT - 1, 0), { x });
    check('a transparent purple neighbour contributes no colour to the green edge', matches(x + 8, 8, 0.5), { x });
  }
  check('default sampling stays nearest between linear sprites', matches(27, 8, 1) && matches(29, 8, 0), {});

  const mirror = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
  const image = mirror.addSprite({ texture: loaded, region, width: 17, height: HEIGHT, flipX: true });
  await mirror.ready;
  const reflected = await engine.capture(mirror, camera, { width: WIDTH, height: HEIGHT });
  check('a flipped linear region reverses the image without moving the quad',
    [0, 8, 16].every(x => [0, 1, 2].every(c => Math.abs(reflected[x * 4 + c] - filtered[(16 - x) * 4 + c]) <= 1)),
    { x: image.x, width: image.width });

  // A quarter of a single atlas texel must never pull in the texel to its left.
  const cropped = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
  const panel = cropped.addGroup();
  panel.addSprite({ texture: raw, region: { x: 2, y: 0, width: 1, height: 1 }, width: 16, height: 16 });
  panel.clip = { x: 0, y: 0, width: 4, height: 16 };
  await cropped.ready;
  const edge = await engine.capture(cropped, camera, { width: WIDTH, height: HEIGHT });
  const at = (8 * WIDTH + 1) * 4;
  check('a fractional clip of a linear atlas region samples only its texel',
    [0, 1, 2].every(c => Math.abs(edge[at + c] - filtered[at + c]) <= 2),
    { actual: edge.slice(at, at + 3).join(','), expected: filtered.slice(at, at + 3).join(',') });
  cropped.destroy();

  // Real missing resources produce a browser console error even when the caller handles the rejection.
  // Inject only these two responses. The relative and absolute PNG loads above use the server.
  const fetchImage = window.fetch;
  try {
    window.fetch = async (input, init) => {
      if (input === './missing-image.png') return new Response(null, { status: 404 });
      if (input === './blocked.png') throw new TypeError('Failed to fetch');
      return fetchImage(input, init);
    };
    const missing = await rejection(engine.loadTexture('./missing-image.png'));
    check('a missing file names its address and status', /missing-image\.png answered with status 404/.test(missing), { missing });
    const blocked = await rejection(engine.loadTexture('./blocked.png'));
    check('an unreadable response names its address', /could not fetch \.\/blocked\.png/.test(blocked), { blocked });
  } finally {
    window.fetch = fetchImage;
  }
  const text = await rejection(engine.loadTexture('./main.js'));
  check('a file that is no image names its address', /\.\/main\.js is not an image this browser can decode/.test(text), { text });
  const wide = await rejection(engine.loadTexture('./wide.png'));
  check('an image over the GPU limit names its size', /wide\.png is 32769×1, over the GPU limit of \d+ texels a side/.test(wide), { wide });

  const other = await createEngine2D(document.createElement('canvas'), { backend, onError: message => { throw new Error(message); } });
  const loading = other.loadTexture('./edge.png');
  other.destroy();
  const gone = await rejection(loading);
  check('an engine destroyed while the file loads rejects', /2D engine was destroyed/.test(gone), { gone });

  engine.render(scene, camera);
  await new Promise(resolve => requestAnimationFrame(resolve));
  engine.render(scene, camera);
  await new Promise(resolve => requestAnimationFrame(resolve));
  const { lateCompiles, gpuErrors } = engine.stats;
  check('no late compiles or GPU errors', lateCompiles === 0 && gpuErrors === 0 && other.stats.gpuErrors === 0,
    { lateCompiles, gpuErrors, other: other.stats.gpuErrors });
  harness.stats.backend = engine.backend;
  engine.destroy();
  finishChecks();
  requestAnimationFrame(tick);
}

function tick(): void {
  harness.frame++;
  requestAnimationFrame(tick);
}

main().catch(error => { harness.error = String(error); });
