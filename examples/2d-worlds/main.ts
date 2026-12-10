import { createEngine2D, type BackendPreference, type ChunkedSurface2D, type Engine2D, type Scene2D } from '../../src/2d/index.ts';
import { Stepper } from '../../src/core/index.ts';

const canvas = document.querySelector('canvas')!;
const params = new URLSearchParams(location.search);
const harness = { frame: 0, ready: false, error: null as string | null, stats: {}, backend: null as { selected: string } | null };
Object.assign(globalThis, { __zorza: harness });

const BOARD_WIDTH = 448, BOARD_HEIGHT = 252, TERRAIN_WIDTH = 8192, TERRAIN_HEIGHT = 2048;
const materials = Uint8Array.of(
  19, 26, 34, 255, 87, 94, 103, 255, 230, 189, 113, 255, 255, 87, 31, 255,
  19, 26, 34, 255, 124, 129, 133, 255, 250, 210, 146, 255, 255, 178, 59, 255,
);
const terrainColors = Uint8Array.of(28, 46, 65, 255, 98, 79, 56, 255, 154, 173, 89, 255);

function sandboxSurface(engine: Engine2D, scene: Scene2D): ChunkedSurface2D {
  const palette = engine.createTexture({ width: 4, height: 2, data: materials });
  const emissionPalette = engine.createTexture({ width: 4, height: 2, format: 'r8',
    data: Uint8Array.of(0, 0, 0, 120, 0, 0, 0, 255) });
  const data = new Uint8Array(BOARD_WIDTH * BOARD_HEIGHT * 2);
  for (let y = 0; y < BOARD_HEIGHT; y++) {
    for (let x = 0; x < BOARD_WIDTH; x++) {
      const row = 182 + Math.floor(12 * Math.sin(x / 39));
      const i = (y * BOARD_WIDTH + x) * 2;
      if (y >= row) {
        data[i] = 1;
        data[i + 1] = Number((x % 18 + y % 15) > 20);
      } else if (x > 181 && x < 264 && y > 115 && y < 120) {
        data[i] = 3;
        data[i + 1] = Number(x % 7 > 2);
      } else if (x > 20 && x < 128 && y > row - 9) data[i] = 2;
    }
  }
  return engine.createChunkedSurface(scene, {
    width: BOARD_WIDTH, height: BOARD_HEIGHT, tileSize: 16, format: 'rg8', data,
    colorMap: { palette, emissionPalette, mode: 'index' },
  });
}

function terrainSurface(engine: Engine2D, scene: Scene2D): ChunkedSurface2D {
  const palette = engine.createTexture({ width: 3, height: 1, data: terrainColors });
  const data = new Uint8Array(TERRAIN_WIDTH * TERRAIN_HEIGHT);
  for (let x = 0; x < TERRAIN_WIDTH; x++) {
    const top = 1080 + Math.floor(200 * Math.sin(x / 730) + 35 * Math.sin(x / 61));
    for (let y = top; y < TERRAIN_HEIGHT; y++) data[y * TERRAIN_WIDTH + x] = y - top < 12 ? 2 : 1;
  }
  return engine.createChunkedSurface(scene, {
    width: TERRAIN_WIDTH, height: TERRAIN_HEIGHT, tileSize: 32, pageLimit: 1024, format: 'r8', data,
    colorMap: { palette, mode: 'index' },
  });
}

function gouge(surface: ChunkedSurface2D, x: number, y: number, radius: number): void {
  const data = surface.data as Uint8Array;
  const left = Math.max(0, x - radius), right = Math.min(surface.width, x + radius + 1);
  const top = Math.max(0, y - radius), bottom = Math.min(surface.height, y + radius + 1);
  if (left >= right || top >= bottom) return;
  for (let py = top; py < bottom; py++) {
    for (let px = left; px < right; px++) {
      if ((px - x) ** 2 + (py - y) ** 2 <= radius * radius) data[py * surface.width + px] = 0;
    }
  }
  surface.markDirty(left, top, right - left, bottom - top);
}

async function fixture(engine: Engine2D): Promise<void> {
  const data = new Uint8Array(36 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 36; x++) {
      const at = (y * 36 + x) * 4;
      data[at] = (x % 7 + 1) * 29; data[at + 1] = (y % 5 + 2) * 29;
      data[at + 2] = 163; data[at + 3] = 255;
    }
  }
  const tiled = engine.createScene({ spriteCapacity: 6, lineCapacity: 0 });
  const surface = engine.createChunkedSurface(tiled, { width: 36, height: 16, tileSize: 4, pageLimit: 12, data });
  const whole = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
  const linear = engine.createTexture({ width: 36, height: 16, data });
  whole.addSprite({ texture: linear });
  engine.resize(80, 40, 1.25);
  const camera = engine.createCamera({ x: 18.1, y: 8.3, zoom: 1.37 });
  const picture = { width: 100, height: 50 };
  const pagePixels = await engine.capture(tiled, camera, picture);
  const wholePixels = await engine.capture(whole, camera, picture);
  for (let i = 0; i < wholePixels.length; i++) {
    if (pagePixels[i] !== wholePixels[i]) throw new Error(`page seam differs at pixel ${i >> 2}`);
  }
  surface.destroy();
  tiled.destroy();
  whole.destroy();
  engine.destroyTexture(linear);

  const sandbox = engine.createScene({ spriteCapacity: 1, lineCapacity: 0, emission: true });
  const board = sandboxSurface(engine, sandbox);
  const terrain = engine.createScene({ spriteCapacity: 16, lineCapacity: 0 });
  const field = terrainSurface(engine, terrain);
  engine.resize(640, 360, 1);
  const landscape = engine.createCamera({ x: 4096, y: 1024, zoom: 0.94 });
  engine.render(terrain, landscape);

  board.data[0] = 2;
  board.markDirty(0, 0, BOARD_WIDTH, BOARD_HEIGHT / 2);
  const sandboxBytes = board.flush();
  if (sandboxBytes !== BOARD_WIDTH * 128 * 2 || board.flush()) throw new Error('half-settled board upload differs');
  engine.render(sandbox, engine.createCamera({ x: BOARD_WIDTH / 2, y: BOARD_HEIGHT / 2, zoom: 1 }));
  if (engine.stats.textureUploadBytes !== sandboxBytes) throw new Error('texture byte telemetry differs');

  gouge(field, 4096, 972, 115);
  const craterBytes = field.flush();
  if (craterBytes !== 256 * 256 || field.flush()) throw new Error('crater runs did not meet tile boundaries');
  engine.render(terrain, landscape);
  if (field.pageCount !== 16 || engine.stats.visibleItems >= field.pageCount || engine.stats.textureUploadBytes !== craterBytes) {
    throw new Error('terrain page count, camera culling or dirty upload telemetry differs');
  }
  harness.stats = { seamlessPixels: pagePixels.length / 4, sandboxBytes, craterBytes, terrainPages: field.pageCount,
    visiblePages: engine.stats.visibleItems, textureUploadBytes: engine.stats.textureUploadBytes,
    gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles };
  harness.ready = true;
  function paint(): void {
    engine.render(terrain, landscape);
    harness.frame = engine.stats.frame;
    requestAnimationFrame(paint);
  }
  requestAnimationFrame(paint);
}

async function main(): Promise<void> {
  const backend = (params.get('backend') ?? 'auto') as BackendPreference;
  const engine = await createEngine2D(canvas, {
    backend, bloom: params.has('fixture') ? undefined : { strength: 0.4, radius: 0.7 },
    onError: message => { harness.error = message; },
  });
  harness.backend = { selected: engine.backend };
  if (params.has('fixture')) {
    document.body.classList.add('fixture');
    await fixture(engine);
    return;
  }

  const sandbox = engine.createScene({ spriteCapacity: 1, lineCapacity: 0, emission: true });
  const board = sandboxSurface(engine, sandbox);
  const terrain = engine.createScene({ spriteCapacity: 16, lineCapacity: 0, shapeBatches: [{ capacity: 1, layer: 1 }] });
  const field = terrainSurface(engine, terrain);
  const ring = terrain.shapeBatches[0];
  const preview = { width: 'hairline', color: [1, 0.8, 0.4, 1] } as const;
  const camera = engine.createCamera();
  const status = document.getElementById('status')!;
  const choiceSandbox = document.getElementById('sandbox')!;
  const choiceArtillery = document.getElementById('artillery')!;
  const glowButton = document.getElementById('glow')!;
  const pointer = { x: 0, y: 0 };
  const boardBounds = { x: 0, y: 0, width: BOARD_WIDTH, height: BOARD_HEIGHT };
  const fieldBounds = { x: 0, y: 0, width: TERRAIN_WIDTH, height: TERRAIN_HEIGHT };
  let artillery = false, glow = true, last = 0;

  const simulation = new Stepper({ rate: 30, maxSteps: 3 }, () => {
    if (artillery) return;
    const cells = board.data as Uint8Array;
    let left = BOARD_WIDTH, right = 0, top = BOARD_HEIGHT, bottom = 0;
    for (let y = BOARD_HEIGHT - 2; y >= 0; y--) {
      for (let x = 1; x < BOARD_WIDTH - 1; x++) {
        const at = (y * BOARD_WIDTH + x) * 2;
        if (cells[at] !== 2 && cells[at] !== 3) continue;
        const below = at + BOARD_WIDTH * 2;
        if (cells[below] !== 0) continue;
        cells[below] = cells[at]; cells[below + 1] = cells[at + 1];
        cells[at] = 0; cells[at + 1] = 0;
        left = Math.min(left, x); right = Math.max(right, x + 1);
        top = Math.min(top, y); bottom = Math.max(bottom, y + 2);
      }
    }
    if (bottom > top) board.markDirty(left, top, right - left, bottom - top);
  });

  function fit(): void {
    if (artillery) camera.setView(4096, 1024, 0.75);
    else engine.fitCamera(camera, boardBounds, { padding: 12 });
  }

  function resize(): void {
    engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
    fit();
  }

  function choose(mode: boolean): void {
    artillery = mode;
    choiceSandbox.setAttribute('aria-pressed', String(!mode));
    choiceArtillery.setAttribute('aria-pressed', String(mode));
    glowButton.hidden = mode;
    engine.setBloom(!mode && glow ? 0.4 : 0);
    status.textContent = mode ? 'Click to carve a crater. Scroll to zoom.' : 'Drag sand onto the bedrock. Scroll to zoom.';
    fit();
  }

  function position(event: PointerEvent): void {
    engine.screenToWorld(camera, event.offsetX, event.offsetY, pointer);
  }

  function interact(event: PointerEvent): void {
    position(event);
    const x = Math.floor(pointer.x), y = Math.floor(pointer.y);
    if (artillery) {
      gouge(field, x, y, 80);
    } else if (x >= 0 && x < BOARD_WIDTH && y >= 0 && y < BOARD_HEIGHT) {
      const cells = board.data as Uint8Array;
      const at = (y * BOARD_WIDTH + x) * 2;
      cells[at] = 2;
      cells[at + 1] = (x + y) & 1;
      board.markDirty(x, y, 1, 1);
    }
  }

  choiceSandbox.addEventListener('click', () => choose(false));
  choiceArtillery.addEventListener('click', () => choose(true));
  document.getElementById('fit')!.addEventListener('click', fit);
  glowButton.addEventListener('click', () => {
    glow = !glow;
    glowButton.setAttribute('aria-pressed', String(glow));
    engine.setBloom(glow ? 0.4 : 0);
  });
  document.getElementById('pause')!.addEventListener('click', event => {
    simulation.paused = !simulation.paused;
    (event.currentTarget as HTMLButtonElement).setAttribute('aria-pressed', String(simulation.paused));
  });
  canvas.addEventListener('pointerdown', interact);
  canvas.addEventListener('pointermove', event => {
    position(event);
    if (event.buttons === 1 && !artillery) interact(event);
  });
  canvas.addEventListener('wheel', event => {
    event.preventDefault();
    const zoom = Math.max(0.06, Math.min(20, camera.zoom * Math.exp(-event.deltaY * 0.002)));
    engine.zoomCameraAt(camera, event.offsetX, event.offsetY, zoom);
    engine.clampCamera(camera, artillery ? fieldBounds : boardBounds);
  }, { passive: false });
  new ResizeObserver(resize).observe(canvas);
  resize();
  if (params.get('world') === 'artillery') choose(true);

  function paint(now: number): void {
    simulation.advance(last ? (now - last) / 1000 : 0);
    last = now;
    if (artillery) {
      field.flush();
      ring.clear();
      ring.pushRing(pointer.x, pointer.y, 80, preview);
    } else board.flush();
    engine.render(artillery ? terrain : sandbox, camera);
    harness.frame = engine.stats.frame;
    harness.ready = true;
    requestAnimationFrame(paint);
  }
  requestAnimationFrame(paint);
}
void main().catch(problem => { harness.error = problem instanceof Error ? problem.message : String(problem); });
