import { openPack, openPackStream, type PackedVolumeDensity } from '../../src/asset/pack-reader.ts';
import { warmedFrameTiming } from './frame-timing.ts';
import type { Camera, Engine } from '../../src/engine.ts';
import { backdrop, makeField } from './field.ts';

function assetTransfer(url: string, expectedBytes: number) {
  const entries = performance.getEntriesByName(url, 'resource') as PerformanceResourceTiming[];
  const entry = entries[0];
  if (entries.length !== 1 || entry.initiatorType !== 'fetch' ||
    entry.encodedBodySize <= 0 || entry.encodedBodySize !== expectedBytes ||
    entry.decodedBodySize !== expectedBytes || !(entry.transferSize > entry.encodedBodySize)) {
    throw new Error(`Invalid cold volume asset transfer for ${url}: observed ${entries.length} resource entries, ` +
      `body ${entry?.encodedBodySize}, decoded ${entry?.decodedBodySize}, transfer ${entry?.transferSize}, expected ${expectedBytes}`);
  }
  return { encodedBodySize: entry.encodedBodySize, decodedBodySize: entry.decodedBodySize, transferSize: entry.transferSize };
}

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
  const assetUrl = new URL(lane === 'png' ? './mist.png' : './mist.zpack', location.href).href;
  const start = performance.now();
  const phasesMs: Record<string, number> = {};
  let phaseStarted = start;
  const mark = (phase: string): void => {
    const now = performance.now();
    phasesMs[phase] = now - phaseStarted;
    phaseStarted = now;
  };
  const response = await fetch(assetUrl, { cache: 'no-store', redirect: 'error' });
  if (response.status !== 200) throw new Error(`Expected a full volume asset response, received ${response.status}`);
  mark('headers');
  let grid: PackedVolumeDensity, sourceBytes: number;
  if (stream && lane !== 'png') {
    if (!response.body) throw new Error('Volume asset response has no stream');
    const pack = await openPackStream(response.body);
    mark('streamToc');
    grid = await pack.volume('mist');
    await pack.done;
    mark('streamDensity');
    sourceBytes = pack.byteLength;
  } else {
    const bytes = await response.arrayBuffer();
    mark('body');
    sourceBytes = bytes.byteLength;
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
  // The unlit backdrop has linear red at most 0.11 (94 in sRGB8).
  // Allow quantization rounding while requiring the first sample to show the emissive density.
  if (rgba[0] <= 100 || rgba[3] !== 255) throw new Error(`First volume frame did not show density: RGBA ${rgba.join('/')}`);
  const network = assetTransfer(assetUrl, sourceBytes);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(grid.density)));
  const densityHash = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  const warmed = await warmedFrameTiming(frame => engine.frame(scene, camera, (frame + 1) * 1000 / 60));
  return { loadMs, phasesMs, payloadBytes: network.encodedBodySize, network, densityHash, rgba, firstFrameMs, ...warmed };
}
