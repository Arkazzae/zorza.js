import {
  createChunkedSurface, createColorMap, createEngine2D, createLabels2D, createShapes, fitCamera, type BackendPreference, type ChunkedSurface2D, type Engine2D, type Scene2D,
  type ShapeStyle2D,
} from '../../src/2d/index.ts';
import { Stepper } from '../../src/core/index.ts';
import { circleShape2D, World2D } from '../../src/physics2d/index.ts';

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
  return createChunkedSurface(scene, {
    width: BOARD_WIDTH, height: BOARD_HEIGHT, tileSize: 16, format: 'rg8', data,
    colorMap: createColorMap({ palette, emissionPalette, mode: 'index' }),
  });
}

function terrainSurface(engine: Engine2D, scene: Scene2D): ChunkedSurface2D {
  const palette = engine.createTexture({ width: 3, height: 1, data: terrainColors });
  const data = new Uint8Array(TERRAIN_WIDTH * TERRAIN_HEIGHT);
  for (let x = 0; x < TERRAIN_WIDTH; x++) {
    const top = 1080 + Math.floor(200 * Math.sin(x / 730) + 35 * Math.sin(x / 61));
    for (let y = top; y < TERRAIN_HEIGHT; y++) data[y * TERRAIN_WIDTH + x] = y - top < 12 ? 2 : 1;
  }
  return createChunkedSurface(scene, {
    width: TERRAIN_WIDTH, height: TERRAIN_HEIGHT, tileSize: 32, pageLimit: 1024, format: 'r8', data,
    colorMap: createColorMap({ palette, mode: 'index' }),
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
  const surface = createChunkedSurface(tiled, { width: 36, height: 16, tileSize: 4, pageLimit: 12, data });
  const whole = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
  const linear = engine.createTexture({ width: 36, height: 16, data });
  whole.addSprite({ texture: linear });
  engine.resize(80, 40, 1.25);
  const camera = engine.createCamera({ x: 18.1, y: 8.3, zoom: 1.37 });
  const picture = { width: 100, height: 50 };
  const edit = { x: 9, y: 7, width: 8, height: 8 };
  for (let y = edit.y; y < edit.y + edit.height; y++) {
    for (let x = edit.x; x < edit.x + edit.width; x++) data[(y * 36 + x) * 4 + 2] = 65;
  }
  surface.markDirty(edit.x, edit.y, edit.width, edit.height);
  const seamUploadBytes = surface.flush();
  if (seamUploadBytes !== 12 * 12 * 4 || surface.flush()) throw new Error('editing over page seams changed the dirty tile byte count');
  engine.writeTextureRegion(linear, edit, data, { offset: (edit.y * 36 + edit.x) * 4, bytesPerRow: 36 * 4 });
  const pagePixels = await engine.capture(tiled, camera, picture);
  const wholePixels = await engine.capture(whole, camera, picture);
  for (let i = 0; i < wholePixels.length; i++) {
    if (pagePixels[i] !== wholePixels[i]) throw new Error(`page seam differs at pixel ${i >> 2}`);
  }
  surface.destroy();
  tiled.destroy();
  whole.destroy();
  engine.destroyTexture(linear);

  const sandbox = engine.createScene({ spriteCapacity: 1, lineCapacity: 0, emission: true, colorMaps: ['rg8'] });
  const board = sandboxSurface(engine, sandbox);
  const terrain = engine.createScene({ spriteCapacity: 16, lineCapacity: 0, colorMaps: ['r8'] });
  const field = terrainSurface(engine, terrain);
  await Promise.all([sandbox.ready, terrain.ready]);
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
  harness.stats = { seamlessPixels: pagePixels.length / 4, seamUploadBytes, sandboxBytes, craterBytes, terrainPages: field.pageCount,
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
    backend, bloom: params.has('fixture') ? undefined : { strength: 0.4, radius: 0.7 }, renderTargets: true,
    onError: message => { harness.error = message; },
  });
  harness.backend = { selected: engine.backend };
  if (params.has('fixture')) {
    document.body.classList.add('fixture');
    await fixture(engine);
    return;
  }

  const flow = createShapes({ capacity: BOARD_WIDTH * BOARD_HEIGHT, layer: 1, crisp: true });
  const sandbox = engine.createScene({
    spriteCapacity: 1, lineCapacity: 0, emission: true, colorMaps: ['rg8'], shapes: [flow],
  });
  const board = sandboxSurface(engine, sandbox);
  const heatView = engine.createScene({ spriteCapacity: 1, lineCapacity: 0, colorMaps: ['r32float'] });
  const heatPalette = engine.createTexture({ width: 5, height: 1,
    data: Uint8Array.of(19, 26, 34, 255, 43, 82, 124, 255, 138, 69, 83, 255, 231, 122, 57, 255, 255, 239, 157, 255) });
  const heat = createChunkedSurface(heatView, {
    width: BOARD_WIDTH, height: BOARD_HEIGHT, tileSize: 16, format: 'r32float',
    colorMap: createColorMap({ palette: heatPalette, mode: 'range', min: 0, max: 1, filter: 'linear' }),
  });
  const aim = createShapes({ capacity: 9, layer: 1 }), blasts = createShapes({ capacity: 2, layer: 2, blend: 'add' });
  const terrain = engine.createScene({
    spriteCapacity: 16, lineCapacity: 0, emission: true, colorMaps: ['r8'], shapes: [aim, blasts],
  });
  const field = terrainSurface(engine, terrain);
  await Promise.all([sandbox.ready, heatView.ready, terrain.ready]);
  const flowCoordinates = new Float32Array(BOARD_WIDTH * BOARD_HEIGHT * 4);
  const camera = engine.createCamera(), mainView = engine.createCamera(), outputCamera = engine.createCamera();
  const shareCamera = engine.createCamera({ x: BOARD_WIDTH / 2, y: BOARD_HEIGHT / 2 });
  const minimapCamera = engine.createCamera({ x: BOARD_WIDTH / 2, y: BOARD_HEIGHT / 2, zoom: 0.25 });
  const minimap = engine.createRenderTarget(112, 63), mainTarget = engine.createRenderTarget(1, 1);
  const present = engine.createScene({ spriteCapacity: 2, lineCapacity: 0 });
  const full = present.addSprite({ texture: mainTarget });
  const map = present.addSprite({ texture: minimap, layer: 1 });

  const pressure = new Float32Array([0, 0.35, 0.48, 1]);
  const terrainPixels = field.data as Uint8Array, cells = board.data as Uint8Array, temperature = heat.data as Float32Array;
  const flowStyle = { width: 'hairline', color: [0.26, 0.52, 0.63, 1] } as const;
  const trail = { width: 'hairline', color: [1, 0.8, 0.4, 1] } as const;
  const impact: [number, number, number, number] = [1, 0.32, 0.06, 1];
  const flash: ShapeStyle2D = { color: impact, emission: 2 };
  const pellet: ShapeStyle2D = { color: [1, 0.65, 0.14, 1], emission: 1 };
  const teamX = [3930, 4250], teamY = [790, 790];
  const gravity = 480, step = 1 / 30, shotTime = 0.75;
  const world = new World2D({ gravity: [0, gravity], timestep: step, maxBodies: 1, maxColliders: 1, maxContacts: 1 });
  const ball = world.createBody({ fixedRotation: true, shape: circleShape2D(3) });
  const shot = new Float64Array(3);
  let liveShot = false, age = 0, currentTeam = 0, blastX = 0, blastY = 0, flashTime = 0, craters = 0;

  const labels = createLabels2D(present, { container: canvas.parentElement! });
  const labelLava = document.getElementById('mark-lava')!;
  const labelEmber = document.getElementById('mark-ember')!;
  const labelSlate = document.getElementById('mark-slate')!;
  // The final scene draws a full-screen texture. Convert the source camera's world points to its CSS coordinates.
  const lava = labels.add(labelLava), ember = labels.add(labelEmber), slate = labels.add(labelSlate);
  const projected = { x: 0, y: 0 };
  const status = document.getElementById('status')!;
  const choiceSandbox = document.getElementById('sandbox')!;
  const choiceArtillery = document.getElementById('artillery')!;
  const glowButton = document.getElementById('glow')!;
  const viewControl = document.getElementById('view-control')!;
  const viewSelect = document.getElementById('view') as HTMLSelectElement;
  const pointer = { x: 0, y: 0 };
  const boardBounds = { x: 0, y: 0, width: BOARD_WIDTH, height: BOARD_HEIGHT };
  const fieldBounds = { x: 0, y: 0, width: TERRAIN_WIDTH, height: TERRAIN_HEIGHT };
  let artillery = false, glow = true, last = 0, viewportWidth = 1, viewportHeight = 1, view = 'matter';

  function shade(left: number, top: number, right: number, bottom: number): void {
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const i = y * BOARD_WIDTH + x;
        temperature[i] = pressure[cells[i * 2]];
      }
    }
    heat.markDirty(left, top, right - left, bottom - top);
  }
  shade(0, 0, BOARD_WIDTH, BOARD_HEIGHT);

  function advanceArtillery(dt: number): void {
    flashTime = Math.max(0, flashTime - dt);
    if (!liveShot) return;
    world.stepFixed();
    world.writePose(ball.id, shot);
    const x = Math.floor(shot[0]), y = Math.floor(shot[1]);
    age += dt;
    if (x >= 0 && x < field.width && y >= 0 && y < field.height && terrainPixels[y * field.width + x] !== 0) {
      gouge(field, x, y, 80);
      blastX = x; blastY = y; flashTime = 0.48;
      craters++;
      liveShot = false;
    } else if (age >= shotTime + 0.18 || x < 0 || x >= field.width || y >= field.height) {
      liveShot = false;
    }
    if (!liveShot) {
      currentTeam ^= 1;
      status.textContent = `${currentTeam ? 'Slate' : 'Ember'} to aim. ${craters} craters.`;
    }
  }

  const simulation = new Stepper({ rate: 1 / step, maxSteps: 3 }, dt => {
    if (artillery) { advanceArtillery(dt); return; }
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
    if (bottom > top) {
      board.markDirty(left, top, right - left, bottom - top);
      shade(left, top, right, bottom);
    }
  });

  function fit(): void {
    if (artillery) camera.setView(4096, 950, 0.75);
    else fitCamera(engine, camera, boardBounds, { padding: 12 });
  }

  function resize(): void {
    viewportWidth = Math.max(1, canvas.clientWidth);
    viewportHeight = Math.max(1, canvas.clientHeight);
    engine.resize(viewportWidth, viewportHeight, devicePixelRatio);
    const renderWidth = canvas.width, renderHeight = canvas.height;
    if (mainTarget.width !== renderWidth || mainTarget.height !== renderHeight) engine.resizeRenderTarget(mainTarget, renderWidth, renderHeight);
    outputCamera.setView(viewportWidth / 2, viewportHeight / 2, 1);
    full.x = 0; full.y = 0; full.width = viewportWidth; full.height = viewportHeight;
    map.x = Math.max(0, viewportWidth - minimap.width - 12); map.y = 12;
    fit();
  }

  function setGlow(): void { engine.setBloom(artillery || (glow && view === 'matter') ? 0.35 : 0); }

  function choose(mode: boolean): void {
    artillery = mode;
    choiceSandbox.setAttribute('aria-pressed', String(!mode));
    choiceArtillery.setAttribute('aria-pressed', String(mode));
    glowButton.hidden = viewControl.hidden = mode;
    labelLava.hidden = mode;
    labelEmber.hidden = labelSlate.hidden = !mode;
    map.visible = !mode;
    setGlow();
    status.textContent = mode ? `${currentTeam ? 'Slate' : 'Ember'} to aim. Click to fire.` : 'Drag sand onto the bedrock. Scroll to zoom.';
    fit();
  }

  function position(event: PointerEvent): void {
    engine.screenToWorld(camera, event.offsetX, event.offsetY, pointer);
  }

  function targetY(): number {
    return Math.max(teamY[currentTeam] - 100, Math.min(field.height - 1, pointer.y));
  }

  function fire(): void {
    if (liveShot) return;
    const px = teamX[currentTeam], py = teamY[currentTeam], dy = targetY() - py;
    const vx = (Math.max(0, Math.min(field.width - 1, pointer.x)) - px) / shotTime;
    const vy = (dy - 0.5 * gravity * shotTime * shotTime) / shotTime;
    ball.setPose(px, py, 0);
    ball.velocity.set(vx, vy);
    world.writePose(ball.id, shot);
    age = 0;
    liveShot = true;
  }

  function interact(event: PointerEvent): void {
    position(event);
    if (artillery) { fire(); return; }
    const x = Math.floor(pointer.x), y = Math.floor(pointer.y);
    if (x >= 0 && x < BOARD_WIDTH && y >= 0 && y < BOARD_HEIGHT) {
      const at = (y * BOARD_WIDTH + x) * 2;
      cells[at] = 2;
      cells[at + 1] = (x + y) & 1;
      board.markDirty(x, y, 1, 1);
      shade(x, y, x + 1, y + 1);
    }
  }

  function drawAim(): void {
    aim.clear();
    blasts.clear();
    if (liveShot) blasts.circle(shot[0], shot[1], 4, pellet);
    else {
      const x0 = teamX[currentTeam], y0 = teamY[currentTeam];
      const x1 = Math.max(0, Math.min(field.width - 1, pointer.x)), y1 = targetY();
      let px = x0, py = y0;
      for (let i = 1; i <= 8; i++) {
        const fraction = i / 8;
        const x = x0 + (x1 - x0) * fraction;
        const y = y0 + (y1 - y0) * fraction + 0.5 * gravity * shotTime ** 2 * fraction * (fraction - 1);
        if (i === 8) aim.arrow(px, py, x, y, trail, 18);
        else aim.segment(px, py, x, y, trail);
        px = x; py = y;
      }
    }
    if (flashTime) {
      impact[3] = flashTime / 0.48;
      blasts.circle(blastX, blastY, 8 + 75 * (1 - impact[3]), flash);
    }
  }

  function drawFlow(): void {
    flow.clear();
    if (view !== 'flow') return;
    let next = 0;
    for (let y = 0; y < BOARD_HEIGHT; y++) {
      const row = y * BOARD_WIDTH;
      for (let x = 0; x < BOARD_WIDTH; x++) {
        if (cells[(row + x) * 2] !== 0) continue;
        const direction = x < BOARD_WIDTH / 2 ? 1 : -1;
        flowCoordinates[next++] = x + 0.5;
        flowCoordinates[next++] = y + 0.5;
        flowCoordinates[next++] = x + 0.5 + direction * 0.9;
        flowCoordinates[next++] = y + 0.1;
      }
    }
    flow.arrows(flowCoordinates, next / 4, flowStyle, 0.4);
  }

  async function captureCard(round: boolean, impacts: number): Promise<Blob> {
    const width = round ? Math.min(4096, Math.round(viewportWidth * 3)) : 3 * BOARD_WIDTH;
    const height = round ? Math.min(4096, Math.round(viewportHeight * 3)) : 3 * BOARD_HEIGHT;
    const pixels = new Uint8ClampedArray(width * height * 4);
    const out = new Uint8Array(pixels.buffer);
    let pending: Promise<Uint8Array>;
    if (round) {
      pending = engine.capture(terrain, camera, { width, height, out });
    } else {
      // Capture the board's logical view, then restore the live viewport while readback is pending.
      engine.resize(BOARD_WIDTH, BOARD_HEIGHT, 1);
      try {
        pending = engine.capture(view === 'temperature' ? heatView : sandbox, shareCamera, { width, height, out });
      } finally {
        engine.resize(viewportWidth, viewportHeight, devicePixelRatio);
      }
    }
    await pending;
    const banner = round ? 78 : 0;
    const output = new OffscreenCanvas(width, height + banner);
    // On the CPU: an accelerated canvas reads as zeros under Chrome's Vulkan flags, and the card would be black.
    const context = output.getContext('2d', { willReadFrequently: true })!;
    context.putImageData(new ImageData(pixels, width, height), 0, banner);
    if (round) {
      context.fillStyle = '#10141a';
      context.fillRect(0, 0, width, banner);
      context.font = '32px system-ui';
      context.fillStyle = '#fff6db';
      context.fillText(`Artillery round · ${impacts} craters`, 28, 52);
    }
    return output.convertToBlob({ type: 'image/png' });
  }

  async function save(): Promise<void> {
    const round = artillery, impacts = craters, png = await captureCard(round, impacts);
    const href = URL.createObjectURL(png), link = document.createElement('a');
    link.href = href;
    link.download = round ? `artillery-${impacts}-craters.png` : 'sandbox.png';
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }

  choiceSandbox.addEventListener('click', () => choose(false));
  choiceArtillery.addEventListener('click', () => choose(true));
  document.getElementById('fit')!.addEventListener('click', fit);
  document.getElementById('capture')!.addEventListener('click', () => {
    void save().catch(problem => { status.textContent = String(problem); });
  });
  glowButton.addEventListener('click', () => {
    glow = !glow;
    glowButton.setAttribute('aria-pressed', String(glow));
    setGlow();
  });
  viewSelect.addEventListener('change', () => { view = viewSelect.value; setGlow(); });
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
  choose(params.get('world') === 'artillery');

  const liveStats = { world: 'sandbox', view, craters: 0, gpuErrors: 0, exercise: false, physicsSteps: 0, flowArrows: 0, pngBytes: 0 };
  harness.stats = liveStats;
  if (params.has('exercise')) {
    if (artillery) {
      pointer.x = 4096;
      pointer.y = 1070;
      fire();
      const stallSeconds = 0.25, beforeStall = world.stepCount;
      simulation.advance(stallSeconds);
      const stallTicks = world.stepCount - beforeStall, droppedSeconds = simulation.droppedTime;
      simulation.paused = true;
      const beforePause = world.stepCount;
      simulation.advance(stallSeconds);
      const pausedTicks = world.stepCount - beforePause;
      const beforeManual = world.stepCount;
      simulation.singleStep();
      const manualTicks = world.stepCount - beforeManual;
      simulation.paused = false;
      if (stallTicks !== 3 || Math.abs(droppedSeconds - (stallSeconds - 3 * step)) > 1e-12 ||
          pausedTicks !== 0 || manualTicks !== 1) {
        throw new Error('the artillery shot did not follow the capped stall, pause and single-step schedule');
      }
      for (let i = stallTicks + manualTicks; i < 27; i++) simulation.advance(step);
      if (craters !== 1 || world.stepCount < 1) throw new Error('the fixed-step shot did not carve a crater');
      Object.assign(liveStats, {
        fixedStepExercise: { stallTicks, droppedSeconds, pausedTicks, manualTicks, finalPhysicsTicks: world.stepCount },
        physicsHash: world.hash(),
      });
      field.flush();
      drawAim();
    } else {
      heat.flush();
      const sandboxImage = await engine.capture(sandbox, camera, { width: 112, height: 63 });
      const temperatureImage = await engine.capture(heatView, camera, { width: 112, height: 63 });
      if (sandboxImage.every((value, i) => value === temperatureImage[i])) throw new Error('temperature view did not recolour the board');
      view = 'flow';
      viewSelect.value = view;
      setGlow();
      drawFlow();
      if (flow.count < 50_000 || flow.dropped) throw new Error('sandbox flow coverage differs');
    }
    const png = await captureCard(artillery, craters);
    if (!png.size || png.type !== 'image/png') throw new Error('the example did not produce a PNG');
    liveStats.pngBytes = png.size;
    if (artillery) {
      const digest = await crypto.subtle.digest('SHA-256', await png.arrayBuffer());
      const pngSha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      Object.assign(liveStats, { pngSha256 });
    }
    liveStats.exercise = true;
  }
  function paint(now: number): void {
    simulation.advance(last ? (now - last) / 1000 : 0);
    last = now;
    mainView.setView(camera.x, camera.y, camera.zoom * canvas.width / viewportWidth);
    if (artillery) {
      field.flush();
      drawAim();
      engine.render(terrain, mainView, mainTarget);
    } else {
      board.flush();
      heat.flush();
      flow.clear();
      engine.render(sandbox, minimapCamera, minimap);
      drawFlow();
      engine.render(view === 'temperature' ? heatView : sandbox, mainView, mainTarget);
    }
    engine.worldToScreen(camera, 218, 112, projected);
    lava.position.set(projected.x, projected.y);
    engine.worldToScreen(camera, teamX[0], teamY[0], projected);
    ember.position.set(projected.x, projected.y);
    engine.worldToScreen(camera, teamX[1], teamY[1], projected);
    slate.position.set(projected.x, projected.y);
    engine.render(present, outputCamera);
    harness.frame = engine.stats.frame;
    liveStats.world = artillery ? 'artillery' : 'sandbox';
    liveStats.view = view; liveStats.craters = craters; liveStats.gpuErrors = engine.stats.gpuErrors;
    liveStats.physicsSteps = world.stepCount;
    liveStats.flowArrows = flow.count;
    harness.ready = true;
    requestAnimationFrame(paint);
  }
  requestAnimationFrame(paint);
}
void main().catch(problem => { harness.error = problem instanceof Error ? problem.message : String(problem); });
