import { createEngine2D, type Stats2D } from '../../src/2d/index.ts';

const canvas = document.querySelector('canvas')!;
const error = document.querySelector('#error')!;
const harness = { ready: false, error: null as string | null, frame: 0, stats: null as Stats2D | null };
Object.assign(globalThis, { __zorza: harness });

function report(message: string): void {
  harness.error = message;
  error.textContent = message;
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const fixture = params.has('fixture');
  const surfaceOnly = params.has('surface');
  const count = params.get('sprites') === '10000' ? 10000 : params.get('sprites') === '1000' ? 1000 : 44;
  const engine = await createEngine2D(canvas, { onError: report });
  harness.stats = engine.stats;
  const width = 448, height = 252;
  const scene = engine.createScene({ spriteCapacity: fixture ? 7 : count + 1, lineCapacity: 2, clearColor: [0.005, 0.008, 0.014] });
  const camera = engine.createCamera({ x: width / 2, y: height / 2, pixelSnap: true });

  function resize(): void {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    engine.resize(w, h, devicePixelRatio);
    if (w && h) camera.setView(width / 2, height / 2, Math.min(w / width, h / height));
  }
  resize();
  window.addEventListener('resize', resize);

  let update: (frame: number) => void;
  if (fixture) {
    const red = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) });
    const green = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([0, 255, 0, 255]) });
    const atlas = engine.createTexture({ width: 3, height: 2 });
    const data = new Uint8ClampedArray(40).subarray(8, 32);
    data.set([255, 0, 0, 255, 0, 255, 0, 255, 32, 96, 224, 255, 255, 255, 0, 255, 0, 255, 255, 255, 255, 0, 255, 255]);
    engine.writeTexture(atlas, data);
    data.fill(0); // An upload must consume the passed range before the caller reuses it.
    scene.addSprite({ texture: atlas, x: 16, y: 16, width: 96, height: 64 });
    scene.addSprite({ texture: red, x: 144, y: 16, width: 48, height: 48, layer: 1 });
    scene.addSprite({ texture: green, x: 144, y: 16, width: 48, height: 48, layer: 1 });
    scene.addSprite({ texture: red, x: 144, y: 16, width: 48, height: 48, tint: [1, 1, 1, 0.5], layer: 1 });
    const cell = scene.addSprite({ texture: atlas, x: 224, y: 16, width: 32, height: 32 });
    scene.setSpriteRegion(cell, 2, 1, 1, 1);
    scene.addSprite({ texture: green, x: 288, y: 80, width: 32, height: 16, angle: Math.PI / 2, pivotX: 0.5, pivotY: 0.5 });
    scene.addSprite({ texture: red, x: -100, y: -100 });
    scene.addLine({ x0: 140, y0: 60, x1: 196, y1: 60, width: 4, color: [0, 0, 1, 1], layer: 2 });
    update = () => {};
  } else {
    const interactive = !surfaceOnly && !params.has('sprites');
    const surface = surfaceOnly || interactive ? engine.createTexture({ width, height }) : null;
    const data = new Uint8Array(surface ? width * height * 4 : 0);
    if (surface) scene.addSprite({ texture: surface, layer: -1 });
    const side = count > 1000 ? 2 : count === 1000 ? 6 : 16, sprites = new Uint32Array(surfaceOnly ? 0 : count);
    if (!surfaceOnly) {
      const atlas = engine.createTexture({ width: 32, height: 16, data: characterAtlas() });
      for (let i = 0; i < count; i++) sprites[i] = scene.addSprite({ texture: atlas, width: side, height: side, region: { x: 0, y: 0, width: 16, height: 16 } });
    }
    const cursor = { x: width / 2, y: height / 2 };
    const horizontal = interactive ? scene.addLine({ x0: 0, y0: 0, x1: 0, y1: 0, width: 0.75, layer: 1 }) : 0;
    const vertical = interactive ? scene.addLine({ x0: 0, y0: 0, x1: 0, y1: 0, width: 0.75, layer: 1 }) : 0;
    if (interactive) canvas.addEventListener('pointermove', event => engine.screenToWorld(camera, event.offsetX, event.offsetY, cursor));
    const columns = Math.ceil(Math.sqrt(count * width / height));
    const rows = Math.ceil(count / columns);
    update = frame => {
      if (surface && frame % 3 !== 2) {
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            const tone = ((x >>> 4) + (y >>> 4)) % 2, band = ((x + y + (frame >>> 1)) & 127) < 17;
            data[o] = 18 + tone * 5 + Number(band) * 6;
            data[o + 1] = 32 + tone * 8 + Number(band) * 10;
            data[o + 2] = 42 + tone * 9 + Number(band) * 12;
            data[o + 3] = 255;
          }
        }
        engine.writeTexture(surface, data);
      }
      for (let i = 0; i < sprites.length; i++) {
        const x = ((i % columns + 0.5) * width / columns) + Math.sin(frame / 55 + i * 0.4) * 2 - side / 2;
        const y = ((Math.floor(i / columns) + 0.5) * height / rows) + Math.cos(frame / 45 + i * 0.7) * 2 - side / 2;
        scene.setSpriteTransform(sprites[i], x, y, side, side);
        if (frame % 12 === 0) scene.setSpriteRegion(sprites[i], ((frame / 12 + i) % 2) * 16, 0, 16, 16);
      }
      if (interactive) {
        scene.setLine(horizontal, cursor.x - 4, cursor.y, cursor.x + 4, cursor.y, 0.75);
        scene.setLine(vertical, cursor.x, cursor.y - 4, cursor.x, cursor.y + 4, 0.75);
      }
    };
  }

  function frame(): void {
    if (harness.error) return;
    try {
      update(harness.frame);
      engine.render(scene, camera);
      harness.frame = engine.stats.frame;
      harness.ready = harness.frame >= 3;
      requestAnimationFrame(frame);
    } catch (problem) {
      report(problem instanceof Error ? problem.message : String(problem));
    }
  }
  requestAnimationFrame(frame);
}

void main().catch(problem => report(problem instanceof Error ? problem.message : String(problem)));

function characterAtlas(): Uint8Array {
  const data = new Uint8Array(32 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 32; x++) {
      const px = x % 16, py = y - 7;
      const body = Math.abs(px - 7) + Math.abs(py) < 10 && px > 0 && px < 15;
      const eye = py === -1 && (px === 5 || px === 10);
      const o = (y * 32 + x) * 4;
      data[o] = eye ? 28 : x < 16 ? 237 : 132;
      data[o + 1] = eye ? 32 : x < 16 ? 173 : 218;
      data[o + 2] = eye ? 42 : 198;
      data[o + 3] = body ? 255 : 0;
    }
  }
  return data;
}
