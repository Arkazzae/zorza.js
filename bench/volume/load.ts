import { openPack, type PackedVolumeDensity } from '../../src/asset/pack-reader.ts';
import type { Camera, Engine } from '../../src/engine.ts';
import { backdrop, makeField } from './field.ts';

async function readSheet(bytes: ArrayBuffer): Promise<PackedVolumeDensity> {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), { colorSpaceConversion: 'none' });
  const n = 128, columns = bitmap.width / n;
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
  const density = new Uint8Array(n ** 3);
  for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) {
    let source = ((Math.floor(z / columns) * n + y) * canvas.width + (z % columns) * n) * 4;
    for (let x = 0; x < n; x++, source += 4) density[(z * n + y) * n + x] = rgba[source];
  }
  return { size: { width: n, height: n, depth: n }, density };
}

export async function coldLoad(engine: Engine, camera: Camera, canvas: HTMLCanvasElement, lane: string) {
  const stage = backdrop('cloud'), field = makeField('cloud');
  const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
  const start = performance.now();
  const response = await fetch(lane === 'png' ? './mist.png' : './mist.zpack', { cache: 'no-store' });
  if (!response.ok) throw new Error(`Volume asset fetch failed: ${response.status}`);
  const bytes = await response.arrayBuffer();
  const grid = lane === 'png' ? await readSheet(bytes) : await (await openPack(bytes)).volume('mist');
  const scene = await engine.createScene(stage, { volumes: [{ ...field.volume, ...grid }] });
  scene.envIntensity = 0;
  engine.frame(scene, camera, 0);
  pixel.drawImage(canvas, canvas.width / 2, canvas.height / 2, 1, 1, 0, 0, 1, 1);
  const rgba = Array.from(pixel.getImageData(0, 0, 1, 1).data);
  const loadMs = performance.now() - start;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(grid.density)));
  const densityHash = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  return { loadMs, payloadBytes: bytes.byteLength, densityHash, rgba };
}
