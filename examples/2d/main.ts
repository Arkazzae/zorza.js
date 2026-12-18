import { checkBackendSupport, createEngine2D, type BackendFailure, type BackendPreference, type Engine2D, type Line2D, type Sprite2D, type Stats2D } from '../../src/2d/index.ts';

const canvas = document.querySelector('canvas')!;
const error = document.querySelector('#error')!;
const harness = {
  ready: false, error: null as string | null, frame: 0, stats: null as Stats2D | null,
  backend: null as {
    selected: string | null; skipped: readonly BackendFailure[]; webgpuGlobal: boolean;
    predicted: { auto: string | null; webgpu: string; webgl2: string; renderer: string };
    loss?: { order: string; reports: string[] };
  } | null,
};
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
  // backend=auto|webgpu|webgl2 (default auto).
  const backend = (params.get('backend') ?? 'auto') as BackendPreference;
  // hold=N: from frame N on, every frame is drawn from frame N's inputs, so a capture after it is the same image on any
  // run and backend (the backends' pixel parity compares those).
  const hold = params.has('hold') ? Number(params.get('hold')) : Infinity;
  const support = await checkBackendSupport();
  const predicted = { auto: support.auto, webgpu: support.webgpu.status, webgl2: support.webgl2.status, renderer: support.webgl2.renderer };
  // lose=destroy-first|create-first (WebGL 2): an engine draws, loses its context, the browser restores it, and the
  // page's engine starts on the same canvas with the old one destroyed before or after it.
  const lose = params.get('lose');
  const loss = lose ? { order: lose, reports: [] as string[] } : undefined;
  harness.backend = { selected: null, skipped: [], webgpuGlobal: 'gpu' in navigator, predicted, loss };
  const lost = loss ? await loseOnce(loss.reports) : null;
  if (lose === 'destroy-first') lost!.destroy();
  const engine = await createEngine2D(canvas, { onError: report, backend });
  if (lose === 'create-first') lost!.destroy();
  harness.stats = engine.stats;
  harness.backend.selected = engine.backend;
  harness.backend.skipped = engine.skippedBackends;
  const width = 448, height = 252;
  const scene = engine.createScene({ spriteCapacity: fixture ? 8 : count + 1, lineCapacity: 2, clearColor: [0.005, 0.008, 0.014] });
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
    scene.addSprite({ texture: red, x: 144, y: 16, width: 48, height: 48, alpha: 0.5, layer: 1 });
    const cell = scene.addSprite({ texture: atlas, x: 224, y: 16, width: 32, height: 32 });
    cell.region = { x: 2, y: 1, width: 1, height: 1 };
    scene.addSprite({ texture: green, x: 288, y: 80, width: 32, height: 16, rotation: Math.PI / 2, anchor: 0.5 });
    scene.addSprite({ texture: red, x: -100, y: -100 });
    scene.addLine({ x0: 140, y0: 60, x1: 196, y1: 60, width: 4, tint: [0, 0, 1], layer: 2 });
    // Region writes from a byte offset with a row stride that is not whole pixels, then with padded rows.
    const strided = engine.createTexture({ width: 2, height: 2 });
    const rows = new Uint8Array(32);
    rows.set([255, 128, 0, 255, 0, 128, 255, 255], 3);
    rows.set([128, 0, 255, 255, 255, 255, 255, 255], 14);
    engine.writeTextureRegion(strided, { x: 0, y: 0, width: 2, height: 2 }, rows, { offset: 3, bytesPerRow: 11 });
    const column = new Uint8Array(24);
    column.set([0, 0, 0, 255], 4);
    column.set([64, 64, 64, 255], 16);
    engine.writeTextureRegion(strided, { x: 1, y: 0, width: 1, height: 2 }, column, { offset: 4, bytesPerRow: 12 });
    scene.addSprite({ texture: strided, x: 336, y: 16, width: 32, height: 32 });
    update = () => {};
  } else {
    const interactive = !surfaceOnly && !params.has('sprites');
    const surface = surfaceOnly || interactive ? engine.createTexture({ width, height }) : null;
    const data = new Uint8Array(surface ? width * height * 4 : 0);
    if (surface) scene.addSprite({ texture: surface, layer: -1 });
    const side = count > 1000 ? 2 : count === 1000 ? 6 : 16, sprites: Sprite2D[] = [];
    if (!surfaceOnly) {
      const atlas = engine.createTexture({ width: 32, height: 16, data: characterAtlas() });
      for (let i = 0; i < count; i++) sprites.push(scene.addSprite({ texture: atlas, width: side, height: side, region: { x: 0, y: 0, width: 16, height: 16 } }));
    }
    const cursor = { x: width / 2, y: height / 2 };
    const horizontal: Line2D | null = interactive ? scene.addLine({ x0: 0, y0: 0, x1: 0, y1: 0, width: 0.75, layer: 1 }) : null;
    const vertical: Line2D | null = interactive ? scene.addLine({ x0: 0, y0: 0, x1: 0, y1: 0, width: 0.75, layer: 1 }) : null;
    if (interactive) canvas.addEventListener('pointermove', event => engine.screenToWorld(camera, event.offsetX, event.offsetY, cursor));
    const columns = Math.ceil(Math.sqrt(count * width / height));
    // One region object, rewritten per sprite: the scene reads it at the write, so the update allocates nothing.
    const frameRegion = { x: 0, y: 0, width: 16, height: 16 };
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
        const sprite = sprites[i];
        sprite.x = x; sprite.y = y;
        if (frame % 12 === 0) {
          frameRegion.x = ((frame / 12 + i) % 2) * 16;
          sprite.region = frameRegion;
        }
      }
      if (horizontal && vertical) {
        horizontal.set(cursor.x - 4, cursor.y, cursor.x + 4, cursor.y);
        vertical.set(cursor.x, cursor.y - 4, cursor.x, cursor.y + 4);
      }
    };
  }

  function frame(): void {
    if (harness.error) return;
    try {
      update(Math.min(harness.frame, hold));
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

/** A WebGL 2 engine that draws once, then loses its context; returns once the browser has restored it. */
async function loseOnce(reports: string[]): Promise<Engine2D> {
  const engine = await createEngine2D(canvas, { backend: 'webgl2', onError: m => reports.push(m) });
  const scene = engine.createScene({ clearColor: [1, 0, 0] });
  engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  engine.render(scene, engine.createCamera());
  const control = (canvas.getContext('webgl2') as WebGL2RenderingContext).getExtension('WEBGL_lose_context');
  if (!control) throw new Error('lose: WEBGL_lose_context is unavailable');
  const restored = new Promise(resolve => canvas.addEventListener('webglcontextrestored', resolve, { once: true }));
  control.loseContext();
  while (!engine.lost) await new Promise(resolve => setTimeout(resolve, 10));
  control.restoreContext();
  await restored;
  return engine;
}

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
