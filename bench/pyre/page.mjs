// Copied into the isolated Pyre build next to the real world and presenter modules.
import { fnv1a } from './lockstep.js';
import { loadScene } from './scenes.js';
import { packWorld } from './snapshot.js';
import { World } from './world.js';
import { ZorzaView } from './zorza-view.js';

const h = globalThis.__zorza = { ready: false, error: null, frame: 0, stats: {} };
const params = new URLSearchParams(location.search);
const backend = params.get('backend');
const lane = params.get('lane');
const width = 448, height = 252, warm = 24, samples = 120, exports = 12;
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
function canvasOf(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}
const digest = async data => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
  value => value.toString(16).padStart(2, '0')).join('');
const png = canvas => new Promise((resolve, reject) =>
  canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png'));

async function main() {
  if (!['webgpu', 'webgl2'].includes(backend) || !['cpu', 'pilot'].includes(lane)) throw new Error('Bad timing lane');
  const canvas = document.querySelector('canvas'), pilot = lane === 'pilot';
  const world = new World(width, height);
  loadScene(world, 'section');
  const checkpoint = () => [world.tick, fnv1a(packWorld(world))];
  const initial = checkpoint();
  const mirror = canvasOf(width, height), thumbnail = canvasOf(192, 108);
  const mirrorContext = mirror.getContext('2d'), thumbContext = thumbnail.getContext('2d');
  const start = performance.now();
  const renderer = await ZorzaView.create(canvas, width, height, { backend, shapes: pilot, scalars: pilot, capture: pilot });
  if (renderer.backend !== backend) throw new Error('Unexpected presenter backend');
  renderer.draw(world, 'heat');
  await nextFrame();
  const firstFrameMs = performance.now() - start;
  const firstLateCompiles = renderer.engine.stats.lateCompiles;
  const draw = [], pixels = [], submit = [], minimap = [], frame = [], capture = [], endPng = [], points = [initial];
  // Time the existing producer in this fixture only. Its enclosing draw still runs the live presenter.
  const producer = pilot ? renderer.scalarPalette : renderer.raster, method = pilot ? 'write' : 'paint';
  const produce = producer[method].bind(producer);
  let pixelMs = 0;
  producer[method] = (world, view, pixels) => {
    const begin = performance.now();
    const result = produce(world, view, pixels);
    pixelMs = performance.now() - begin;
    return result;
  };
  let previous;
  for (let i = 0; i < warm + samples; i++) {
    const now = await nextFrame();
    const timed = i >= warm;
    world.step();
    const begin = performance.now();
    renderer.draw(world, 'heat');
    if (timed) {
      const elapsed = performance.now() - begin;
      draw.push(elapsed);
      pixels.push(pixelMs);
      submit.push(Math.max(0, elapsed - pixelMs));
      frame.push(now - previous);
    }
    if (i % 6 === 5) {
      const begin = performance.now();
      mirrorContext.putImageData(renderer.frame, 0, 0);
      thumbContext.drawImage(mirror, 0, 0, thumbnail.width, thumbnail.height);
      if (timed) minimap.push(performance.now() - begin);
    }
    previous = now;
  }
  points.push(checkpoint());
  // Exports are measured separately so an export burst does not distort steady frame pacing.
  let finalBlob;
  for (let i = 0; i < exports; i++) {
    const begin = performance.now();
    const output = pilot ? await renderer.captureCanvas(3) : renderer.toCanvas(3);
    capture.push(performance.now() - begin);
    if (output.width !== width * 3 || output.height !== height * 3) throw new Error('Unexpected capture size');
    finalBlob = await png(output);
    endPng.push(performance.now() - begin);
    if (i === 0) points.push(checkpoint());
  }
  points.push(checkpoint());
  const thumbnailHash = await digest(thumbContext.getImageData(0, 0, thumbnail.width, thumbnail.height).data);
  const pngHash = await digest(await finalBlob.arrayBuffer());
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const debug = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null;
  if (renderer.lost) throw new Error('Device lost');
  const mean = values => values.reduce((sum, ms) => sum + ms, 0) / values.length;
  h.stats.pyre = { lane, backend, glRenderer, points, thumbnailHash, pngHash, firstLateCompiles, lateCompiles: renderer.engine.stats.lateCompiles,
    windows: { draw, pixels, submit, minimap, frame, capture, endPng },
    metrics: { paint: percentile(draw, 0.5), pixels: mean(pixels), submit: mean(submit), minimap: mean(minimap), capture: percentile(capture, 0.5),
      png: percentile(endPng, 0.5), firstFrame: firstFrameMs, frameP99: percentile(frame, 0.99) } };
  h.ready = true;
  function tick() { h.frame++; requestAnimationFrame(tick); }
  requestAnimationFrame(tick);
}
main().catch(error => { h.error = error instanceof Error ? error.message : String(error); });
