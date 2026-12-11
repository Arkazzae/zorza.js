import { openPack, openPackStream, type PackedVolumeDensity } from '../../src/asset/pack-reader.ts';
import { warmedFrameTiming } from './frame-timing.ts';
import type { Camera, Engine } from '../../src/engine.ts';
import { backdrop, makeField } from './field.ts';

async function readSheet(bytes: ArrayBuffer, mark: (phase: string) => void): Promise<PackedVolumeDensity> {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), { colorSpaceConversion: 'none' });
  mark('bitmap');
  const n = 128, columns = bitmap.width / n;
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
  mark('sheetRead');
  const density = new Uint8Array(n ** 3);
  for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) {
    let source = ((Math.floor(z / columns) * n + y) * canvas.width + (z % columns) * n) * 4;
    for (let x = 0; x < n; x++, source += 4) density[(z * n + y) * n + x] = rgba[source];
  }
  mark('unpackSlices');
  return { size: { width: n, height: n, depth: n }, density };
}

export async function coldLoad(engine: Engine, camera: Camera, canvas: HTMLCanvasElement, lane: string, stream: boolean) {
  const stage = backdrop('cloud'), field = makeField('cloud');
  const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
  const start = performance.now();
  const phasesMs: Record<string, number> = {};
  let phaseStarted = start;
  const mark = (phase: string): void => {
    const now = performance.now();
    phasesMs[phase] = now - phaseStarted;
    phaseStarted = now;
  };
  const response = await fetch(lane === 'png' ? './mist.png' : './mist.zpack', { cache: 'no-store' });
  if (!response.ok) throw new Error(`Volume asset fetch failed: ${response.status}`);
  mark('headers');
  let grid: PackedVolumeDensity, payloadBytes: number;
  if (stream && lane !== 'png') {
    if (!response.body) throw new Error('Volume asset response has no stream');
    const pack = await openPackStream(response.body);
    mark('streamToc');
    grid = await pack.volume('mist');
    await pack.done;
    mark('streamDensity');
    payloadBytes = pack.byteLength;
  } else {
    const bytes = await response.arrayBuffer();
    mark('body');
    payloadBytes = bytes.byteLength;
    if (lane === 'png') grid = await readSheet(bytes, mark);
    else {
      const pack = await openPack(bytes);
      mark('toc');
      grid = await pack.volume('mist');
      mark('density');
    }
  }
  const scene = await engine.createScene(stage, { volumes: [{ ...field.volume, ...grid }] });
  mark('scene');
  scene.envIntensity = 0;
  const firstFrameStart = performance.now();
  engine.frame(scene, camera, 0);
  const firstFrameMs = performance.now() - firstFrameStart;
  mark('submit');
  pixel.drawImage(canvas, canvas.width / 2, canvas.height / 2, 1, 1, 0, 0, 1, 1);
  const rgba = Array.from(pixel.getImageData(0, 0, 1, 1).data);
  mark('display');
  const loadMs = phaseStarted - start;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(grid.density)));
  const densityHash = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  const warmed = await warmedFrameTiming(frame => engine.frame(scene, camera, (frame + 1) * 1000 / 60));
  return { loadMs, phasesMs, payloadBytes, densityHash, rgba, firstFrameMs, ...warmed };
}
