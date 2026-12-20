// Native 2D acceptance on the page's backend (?backend=webgpu|webgl2; plan-0.6.0 "Native 2D"): translucent sprites of
// alternating textures in painter order against linear-light blending, a texture uploaded each frame, a line, then a
// resize to a fractional device pixel ratio with a zoomed, pixel-snapped camera, where a sprite must draw where
// worldToScreen puts it and screenToWorld must give back its world point. Each probe is recorded in stats.probes, so
// the two backends' runs can be compared value for value (they must agree within 1 step).

import { addMany2D, createEngine2D, createLabels2D, fitCamera, onResize, type BackendPreference } from '../../src/2d/index.ts';
import { timeCameras } from './camera-timing.ts';
import { checkSrgb } from './srgb.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 200;
const canvas = document.querySelector('canvas')!;
const backend = (new URLSearchParams(location.search).get('backend') ?? 'webgpu') as BackendPreference;

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c: number): number => Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));
/** Painter's order over black, in linear light: [r, g, b, a] layers of 8-bit sRGB colour and coverage a. */
function blend(layers: [number, number, number, number][]): number[] {
  const out = [0, 0, 0];
  for (const [r, g, b, a] of layers) [r, g, b].forEach((c, k) => { out[k] = out[k] * (1 - a) + toLinear(c / 255) * a; });
  return out.map(toSrgb);
}

// Compare the packed stream with ordinary sprites at every pixel, including
// different rotations, a flipped subregion, and two sources of alpha.
async function checkBlocks(): Promise<void> {
  const probe = document.createElement('canvas');
  const engine = await createEngine2D(probe, { backend, onError: message => { throw new Error(message); } });
  try {
    engine.resize(192, 192);
    const camera = engine.createCamera({ x: 96, y: 96 });
    const packed = engine.createScene({ spriteCapacity: 512, clearColor: [0, 0, 0] });
    const ordinary = engine.createScene({ spriteCapacity: 512, clearColor: [0, 0, 0] });
    const red = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) });
    const atlas = engine.createTexture({ width: 3, height: 1, data: new Uint8Array([
      255, 255, 255, 255, 0, 255, 0, 128, 0, 0, 255, 255,
    ]) });
    const layers = [
      { texture: red, anchor: 0.5, scale: 8, alpha: 0.5 },
      { texture: atlas, region: { x: 1, y: 0, width: 2, height: 1 }, anchor: 0.5, scale: 4, flipX: true, alpha: 0.5 },
    ];
    const blocks = layers.map(layer => addMany2D(packed, layer.texture, 256, layer));
    await packed.ready;
    for (const [k, block] of blocks.entries()) {
      for (let i = 0; i < 256; i++) {
        const x = 6 + 12 * (i % 16), y = 6 + 12 * (i >> 4);
        const rotation = (k ? 200 * Math.PI + 0.23 : 0.05) + i / 100000;
        ordinary.addSprite({ ...layers[k], x, y, rotation });
        block.poses.set([x, y, rotation], i * 3);
      }
      block.changed();
    }
    engine.render(packed, camera);
    const actual = readCanvas(probe), bytes = engine.stats.instanceUploadBytes;
    engine.render(ordinary, camera);
    const reference = readCanvas(probe);
    let different = 0;
    for (let i = 0; i < actual.length; i++) if (actual[i] !== reference[i]) different++;
    const expected = blend([[255, 0, 0, 0.5], [0, 255, 0, 64 / 255]]);
    const at = (6 * 192 + 7) * 4;
    const overlap = expected.every((value, i) => Math.abs(actual[at + i] - value) <= 1) && actual[at + 3] === 255;
    check('rotated blocks match ordinary RGBA and linear blending', different === 0 && overlap &&
      bytes === 512 * 12 + 2 * 128, { different, bytes, rgba: actual.slice(at, at + 4).join(',') });

    // At this magnitude rounding the centre first would collapse both horizontal edges.
    engine.resize(256, 256);
    camera.setView(8388610, 0);
    const distant = engine.createScene({ spriteCapacity: 256, clearColor: [0, 0, 0] });
    const narrow = addMany2D(distant, red, 256, { x: 8388610.25, width: 1, height: 2, anchor: 0.5 });
    await distant.ready;
    narrow.changed();
    engine.render(distant, camera);
    const full = readCanvas(probe);
    narrow.changed(0, 1);
    engine.render(distant, camera);
    const sparse = readCanvas(probe);
    let redPixels = 0;
    for (let i = 0; i < full.length; i += 4) if (full[i] === 255) redPixels++;
    check('narrow sprites at large coordinates survive a path change', redPixels === 2 &&
      full.every((value, i) => value === sparse[i]), { redPixels });

    const zoomed = engine.createScene({ spriteCapacity: 256, clearColor: [0, 0, 0] });
    const strip = addMany2D(zoomed, red, 256, { x: 32768.005, anchorX: 0.0025 });
    await zoomed.ready;
    camera.setView(32768, 0, 256);
    strip.changed();
    engine.render(zoomed, camera);
    const edge = readCanvas(probe);
    const x = (128 * 256 + 128) * 4;
    check('zoom preserves the subpixel anchor', edge[x] === 0 && edge[x + 4] === 255,
      { left: edge[x], right: edge[x + 4] });
  } finally { engine.destroy(); }
}

async function checkCanvasSize(): Promise<void> {
  const probe = document.createElement('canvas');
  probe.style.cssText = 'width:auto;height:auto;max-width:640px;max-height:320px';
  document.body.appendChild(probe);
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  };
  const measure = () => ({ cssWidth: probe.clientWidth, cssHeight: probe.clientHeight, width: probe.width, height: probe.height });
  try {
    const auto = await createEngine2D(probe, { backend });
    try {
      check('intrinsic size before the first observer callback', probe.width === 600 && probe.height === 300, measure());
      await settle();
      check('intrinsic size stays fixed at double resolution', probe.clientWidth === 300 && probe.clientHeight === 150 &&
        probe.width === 600 && probe.height === 300, measure());
    } finally { auto.destroy(); }
    check('destroy restores intrinsic sizing', !probe.hasAttribute('width') && !probe.hasAttribute('height') &&
      probe.style.width === 'auto' && probe.style.height === 'auto' && probe.width === 300 && probe.height === 150, measure());

    probe.width = 120; probe.height = 60;
    probe.style.cssText = 'box-sizing:border-box;width:220px;height:120px;padding:8px;border:2px solid;transform:scale(.5)';
    const responsive = await createEngine2D(probe, { backend });
    try {
      const sizes: string[] = [];
      onResize(responsive, (w, h, pw, ph) => sizes.push([w, h, pw, ph].join(',')));
      const camera = responsive.createCamera();
      responsive.render(responsive.createScene(), camera);
      const origin = responsive.worldToScreen(camera, 0, 0);
      check('first draw uses the CSS content box before transforms', sizes.join() === '200,100,400,200' &&
        origin.x === 100 && origin.y === 50 && probe.width === 400 && probe.height === 200, { size: sizes.join(), x: origin.x, y: origin.y });
      await settle();
      check('the first observer delivery does not repeat the size', sizes.length === 1, { count: sizes.length });
      probe.style.cssText = 'width:260px;height:100px';
      await settle();
      check('a CSS resize still reaches the backing store', probe.width === 520 && probe.height === 200, measure());
    } finally { responsive.destroy(); }
    check('destroy restores explicit attributes without undoing a CSS edit',
      probe.width === 120 && probe.height === 60 && probe.style.width === '260px', measure());

    probe.style.display = 'none';
    const hidden = await createEngine2D(probe, { backend });
    try {
      check('a hidden canvas keeps its initial attributes', probe.width === 120 && probe.height === 60, measure());
      probe.style.display = 'block';
      await settle();
      check('a revealed canvas follows its CSS box', probe.width === 520 && probe.height === 200, measure());
    } finally { hidden.destroy(); }

    probe.style.cssText = 'width:auto;height:auto';
    const manual = await createEngine2D(probe, { backend });
    try {
      await settle();
      manual.resize(75, 35, 2);
      await settle();
      check('manual resize releases the pinned CSS', probe.style.width === 'auto' && probe.style.height === 'auto' &&
        probe.width === 150 && probe.height === 70, measure());
    } finally { manual.destroy(); }
    check('destroy keeps the manual size', probe.width === 150 && probe.height === 70, measure());
  } finally { probe.remove(); }
}

async function main(): Promise<void> {
  if (backend === 'webgl2' && !location.search.includes('timings')) await checkSrgb();
  if (!location.search.includes('timings')) await checkBlocks();
  if (devicePixelRatio === 2 && !location.search.includes('timings')) await checkCanvasSize();
  const engine = await createEngine2D(canvas, { backend, renderTargets: true, onError: (m) => { throw new Error(m); } });
  const timing = new URLSearchParams(location.search).get('timings');
  if (timing === 'engine' || timing === 'canvas2d') {
    harness.stats.cameraTiming = await timeCameras(engine, canvas, timing);
    finishChecks();
    requestAnimationFrame(tick);
    return;
  }
  check('backend', engine.backend === backend, { asked: backend, started: engine.backend });
  const probes: Record<string, number[]> = {};
  const scene = engine.createScene({ spriteCapacity: 16, lineCapacity: 2, clearColor: [0, 0, 0] });
  const camera = engine.createCamera({ x: W / 2, y: H / 2 });
  engine.resize(W, H, 1);
  const tex = (r: number, g: number, b: number) => engine.createTexture({ width: 1, height: 1, data: new Uint8Array([r, g, b, 255]) });
  const red = tex(255, 0, 0), green = tex(0, 255, 0);
  // Stacks of alternating textures: green under red at half, and red, green at half, red at half.
  scene.addSprite({ texture: green, x: 20, y: 20, width: 40, height: 40, layer: 0 });
  scene.addSprite({ texture: red, x: 20, y: 20, width: 40, height: 40, alpha: 0.5, layer: 1 });
  scene.addSprite({ texture: red, x: 80, y: 20, width: 40, height: 40, layer: 0 });
  scene.addSprite({ texture: green, x: 80, y: 20, width: 40, height: 40, alpha: 0.5, layer: 1 });
  scene.addSprite({ texture: red, x: 80, y: 20, width: 40, height: 40, alpha: 0.5, layer: 2 });
  // A texture written every frame: the last write is what shows.
  const live = engine.createTexture({ width: 2, height: 2 });
  const pixels = new Uint8Array(16);
  scene.addSprite({ texture: live, x: 140, y: 20, width: 40, height: 40 });
  scene.addLine({ x0: 200, y0: 40, x1: 260, y1: 40, width: 6, tint: [0, 0, 1], layer: 3 });
  const color = (f: number): number[] => [(f * 37) % 256, (f * 91) % 256, 255 - ((f * 53) % 256)];
  let f = 0;
  for (; f < 6; f++) {
    const c = color(f);
    for (let p = 0; p < 4; p++) pixels.set([c[0], c[1], c[2], 255], p * 4);
    engine.writeTexture(live, pixels);
    engine.render(scene, camera);
  }
  const at = (px: Uint8ClampedArray | Uint8Array, x: number, y: number, w: number): number[] => { const o = (y * w + x) * 4; return [px[o], px[o + 1], px[o + 2]]; };
  const near = (a: number[], b: number[], tol = 1): boolean => a.every((v, k) => Math.abs(v - b[k]) <= tol);
  const px = await engine.capture(scene, camera, { width: W, height: H });
  const one = {
    stackA: [at(px, 40, 40, W), blend([[0, 255, 0, 1], [255, 0, 0, 0.5]])],
    stackB: [at(px, 100, 40, W), blend([[255, 0, 0, 1], [0, 255, 0, 0.5], [255, 0, 0, 0.5]])],
    live: [at(px, 160, 40, W), color(f - 1)],
    line: [at(px, 230, 40, W), [0, 0, 255]],
    clear: [at(px, 300, 180, W), [0, 0, 0]],
  };
  for (const [name, [got, want]] of Object.entries(one)) {
    probes[`dpr1 ${name}`] = got;
    check(`dpr 1: ${name}`, near(got, want), { got: got.join(), want: want.join() });
  }
  // Fractional DPR and a zoomed, pixel-snapped camera: a sprite at a world point draws where worldToScreen says.
  engine.resize(W, H, 1.5);
  const snapped = engine.createCamera({ x: 123.4, y: 77.7, zoom: 1.75, pixelSnap: true });
  const mark = { x: 130, y: 80 };
  scene.addSprite({ texture: green, x: mark.x - 4, y: mark.y - 4, width: 8, height: 8, layer: 4 });
  for (let k = 0; k < 3; k++, f++) engine.render(scene, snapped);
  const snappedPixels = readCanvas(canvas);
  check('dpr 1.5: backing size', canvas.width === Math.round(W * 1.5) && canvas.height === Math.round(H * 1.5), { width: canvas.width, height: canvas.height });
  const s = engine.worldToScreen(snapped, mark.x, mark.y, { x: 0, y: 0 });
  const hit = at(snappedPixels, Math.floor(s.x * 1.5), Math.floor(s.y * 1.5), canvas.width);
  probes['dpr1.5 mark'] = hit;
  check('dpr 1.5: the sprite at a world point draws where worldToScreen puts it', near(hit, [0, 255, 0]), { screen: `${s.x},${s.y}`, hit: hit.join() });
  const w = engine.screenToWorld(snapped, s.x, s.y, { x: 0, y: 0 });
  check('dpr 1.5: screenToWorld gives the world point back', Math.abs(w.x - mark.x) < 1e-4 && Math.abs(w.y - mark.y) < 1e-4, { world: `${w.x},${w.y}` });
  // The snap: the world origin lands on a physical pixel.
  const o = engine.worldToScreen(snapped, 0, 0, { x: 0, y: 0 });
  check('dpr 1.5: the snapped origin is on the pixel grid', Math.abs(o.x * 1.5 - Math.round(o.x * 1.5)) < 1e-6 && Math.abs(o.y * 1.5 - Math.round(o.y * 1.5)) < 1e-6, { origin: `${o.x},${o.y}` });
  const stackA = at(snappedPixels, Math.floor(engine.worldToScreen(snapped, 40, 40, { x: 0, y: 0 }).x * 1.5), Math.floor(engine.worldToScreen(snapped, 40, 40, { x: 0, y: 0 }).y * 1.5), canvas.width);
  probes['dpr1.5 stackA'] = stackA;
  check('dpr 1.5: the blend holds when zoomed', near(stackA, one.stackA[1]), { got: stackA.join() });
  // The sandbox homes in landscape and fills the height in portrait; a marker is its cell inspector.
  const sandbox = { x: 0, y: 0, width: 448, height: 252 };
  const view = engine.createCamera({ pixelSnap: true });
  const point = { x: 0, y: 0 }, world = { x: 0, y: 0 };
  const board = engine.createScene({ spriteCapacity: 2 });
  const marker = board.addSprite({ texture: green, x: 0, y: 0, width: 4, height: 4 });
  const inspector = document.createElement('span');
  const selected = createLabels2D(board).add(inspector, { follow: marker, offset: [2, 2] });
  let maximumZoomError = 0, maximumAnchorError = 0, flags = true;
  for (const [width, height, dpr] of [[329, 221, 1.25], [187, 309, 1.35], [187, 309, 1.6]]) {
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    engine.resize(width, height, dpr);
    const portrait = height > width;
    fitCamera(engine, view, sandbox, { mode: portrait ? 'cover' : 'contain', padding: portrait ? 0 : 12 });
    view.setView(view.x + 14.37, view.y - 2.71);
    engine.clampCamera(view, sandbox);
    engine.screenToWorld(view, 0, 0, point);
    flags &&= portrait ? point.x >= 0 && point.x < sandbox.width : point.x <= 0;
    for (const snap of [false, true]) {
      view.pixelSnap = snap;
      const x = width * 0.63, y = height * 0.71;
      engine.screenToWorld(view, x, y, world);
      marker.x = world.x - 2; marker.y = world.y - 2;
      // The strategy map runs a 60-step pinch sweep about the cursor.
      for (let step = 0; step < 60; step++) {
        engine.zoomCameraAt(view, x, y, 0.8 + step * 0.075);
        engine.worldToScreen(view, world.x, world.y, point);
        maximumZoomError = Math.max(maximumZoomError, Math.abs(point.x - x), Math.abs(point.y - y));
        engine.render(board, view);
        maximumAnchorError = Math.max(maximumAnchorError, Math.abs(point.x - selected.x), Math.abs(point.y - selected.y));
      }
      flags &&= inspector.style.visibility === 'visible';
      const hitX = Math.floor(x * canvas.width / width), hitY = Math.floor(y * canvas.height / height);
      flags &&= near(at(readCanvas(canvas), hitX, hitY, canvas.width), [0, 255, 0]);
    }
  }
  check('sandbox camera fit and clamp, DOM visibility and both snapped and unsnapped raster hits', flags, {});
  check('strategy zoom sweep and anchor subpixel accuracy', maximumZoomError <= 0.25 && maximumAnchorError <= 0.25, { maximumZoomError, maximumAnchorError });
  harness.stats.maximumZoomError = maximumZoomError;
  harness.stats.maximumAnchorError = maximumAnchorError;
  check('nothing compiled late, no GPU error', engine.stats.lateCompiles === 0 && engine.stats.gpuErrors === 0, { late: engine.stats.lateCompiles, gpu: engine.stats.gpuErrors });
  harness.stats.probes = JSON.stringify(probes);
  harness.stats.backend = engine.backend;
  if (timing === '1') harness.stats.cameraTiming = JSON.stringify(await timeCameras(engine, canvas));
  finishChecks();
  requestAnimationFrame(tick);
}

function tick(): void {
  harness.frame++;
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { (globalThis as unknown as { __zorza: { error: string | null } }).__zorza.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
