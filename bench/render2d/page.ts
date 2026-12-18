import { createEngine2D, type BackendPreference, type Sprite2D, type Stats2D } from '../../src/2d/index.ts';

const canvas = document.querySelector('canvas')!;
const harness = { frame: 0, ready: false, error: null as string | null, stats: {} };
Object.assign(globalThis, { __zorza: harness });
const COLORS = [[24, 39, 49], [44, 72, 81], [201, 111, 63], [231, 162, 103]] as const;
const FRAME_COUNT = 8, PATCH = 32, WARM = 24, MEASURED = 72;

function makeSurface(width: number, height: number, patch: boolean): ImageData[] {
  const frames: ImageData[] = [];
  for (let frame = 0; frame < FRAME_COUNT; frame++) {
    const image = new ImageData(width, height), data = image.data;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const checker = ((x >>> 4) + (y >>> 4)) & 1;
        const hot = patch ? x >= 64 + frame * 4 && x < 64 + frame * 4 + PATCH && y >= 48 && y < 48 + PATCH
          : ((x + y + frame * 11) & 127) < 17;
        const c = COLORS[checker + (hot ? 2 : 0)];
        data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
      }
    }
    frames.push(image);
  }
  return frames;
}

function makeAtlas(): ImageData {
  const image = new ImageData(8, 4), data = image.data;
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 8; x++) {
      const i = (y * 8 + x) * 4, c = COLORS[(x >= 4 ? 2 : 0) + ((x + y) & 1)];
      data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255;
    }
  }
  return image;
}

function summarize(samples: Float64Array, count = samples.length) {
  if (count === 0) return null;
  const sorted = samples.slice(0, count).sort();
  const get = (quantile: number) => sorted[Math.ceil(count * quantile) - 1];
  return { mean: sorted.reduce((total, ms) => total + ms, 0) / count, median: get(0.5), p95: get(0.95), p99: get(0.99), count };
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const name = params.get('case') ?? 'surface448', mode = params.get('mode') ?? 'zorza';
  const width = name === 'surface448' ? 448 : 896, height = width * 9 / 16;
  const patch = name === 'patch896', sprites = name === 'atlas1000' ? 1000 : name === 'atlas10000' ? 10000 : 0;
  const canvas2d = mode === 'canvas2d', regionUpload = mode === 'region';
  const backend = (params.get('backend') ?? 'webgpu') as BackendPreference;
  const timestamps = params.has('gpu'), profile = params.has('profile');
  const pixiMode = mode === 'pixi';
  const frames = sprites ? null : makeSurface(width, height, patch);
  const atlas = sprites ? makeAtlas() : null;
  const cols = sprites ? Math.ceil(Math.sqrt(sprites * width / height)) : 0;
  const rows = sprites ? Math.ceil(sprites / cols) : 0;
  const cell = sprites ? Math.min(Math.floor(width / cols), Math.floor(height / rows)) : 0;
  const side = Math.floor((cell - 1) / 4) * 4; // Integer enlargement of each 4×4 atlas cell.
  const offsetX = Math.floor((width - cols * cell) / 2), offsetY = Math.floor((height - rows * cell) / 2);
  const region = { x: 64, y: 48, width: PATCH, height: PATCH };
  const layout = { bytesPerRow: width * 4, offset: 0 };
  let paint: (sample: number, changed: boolean) => void;
  let stats: Stats2D | null = null, lastSurface = -1;
  let observedBackend = 'canvas2d', uploadEnd = 0;
  let gl: WebGL2RenderingContext | null = null;
  let glRenderer: string | null = null;
  const uploadCpu = new Float64Array(MEASURED), drawCpu = new Float64Array(MEASURED);
  const started = performance.now();
  canvas.width = width; canvas.height = height;
  if (canvas2d) {
    const ctx = canvas.getContext('2d', { alpha: false })!;
    ctx.imageSmoothingEnabled = false;
    if (atlas) {
      const image = new OffscreenCanvas(atlas.width, atlas.height);
      image.getContext('2d')!.putImageData(atlas, 0, 0);
      paint = sample => {
        ctx.fillStyle = '#000'; ctx.fillRect(0, 0, width, height);
        for (let i = 0; i < sprites; i++) {
          ctx.drawImage(image, ((i + sample) & 1) * 4, 0, 4, 4,
            offsetX + (i % cols) * cell + (sample & 1), offsetY + Math.floor(i / cols) * cell, side, side);
        }
      };
    } else paint = (sample, changed) => {
      if (!changed) return;
      const data = frames![sample];
      if (patch && lastSurface >= 0) ctx.putImageData(data, 0, 0, region.x, region.y, region.width, region.height);
      else ctx.putImageData(data, 0, 0);
      if (profile) uploadEnd = performance.now();
    };
  } else if (pixiMode) {
    // Serve the pinned standalone ESM file to the benchmark page only.
    const pixiModule = './pixi.min.mjs';
    const { BufferImageSource, Container, Rectangle, Sprite, Texture, WebGLRenderer, WebGPURenderer } = await import(pixiModule);
    const renderer = backend === 'webgpu' ? new WebGPURenderer() : new WebGLRenderer();
    if (backend === 'webgl2') {
      gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
      if (!gl) throw new Error('PixiJS requires WebGL 2 for this benchmark.');
    }
    await renderer.init({ canvas, context: gl, width, height, resolution: 1, antialias: false, backgroundAlpha: 1 });
    observedBackend = backend;
    const stage = new Container();
    const image = atlas ?? frames![0];
    const source = new BufferImageSource({
      resource: new Uint8Array(image.data.buffer), width: image.width, height: image.height,
      format: 'rgba8unorm', scaleMode: 'nearest',
    });
    if (atlas) {
      const tiles = [0, 4].map(x => new Texture({ source, frame: new Rectangle(x, 0, 4, 4) }));
      const items = Array.from({ length: sprites }, () => {
        const item = new Sprite(tiles[0]);
        item.width = side; item.height = side;
        stage.addChild(item);
        return item;
      });
      paint = sample => {
        for (let i = 0; i < sprites; i++) {
          const item = items[i];
          item.texture = tiles[(i + sample) & 1];
          item.position.set(offsetX + (i % cols) * cell + (sample & 1), offsetY + Math.floor(i / cols) * cell);
        }
        renderer.render(stage);
      };
    } else {
      const data = frames!.map(frame => new Uint8Array(frame.data.buffer));
      stage.addChild(new Sprite(new Texture({ source })));
      paint = (sample, changed) => {
        if (!changed) return;
        source.resource = data[sample];
        source.update();
        if (profile) uploadEnd = performance.now();
        renderer.render(stage);
      };
    }
  } else {
    const engine = await createEngine2D(canvas, { backend, timestamps, onError: message => { harness.error = message; } });
    const scene = engine.createScene({ spriteCapacity: sprites || 1, lineCapacity: 0 });
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    engine.resize(width, height, 1);
    stats = engine.stats;
    observedBackend = engine.backend;
    if (observedBackend === 'webgl2') gl = canvas.getContext('webgl2');
    if (atlas) {
      const texture = engine.createTexture({ width: atlas.width, height: atlas.height, data: atlas.data });
      const items: Sprite2D[] = [];
      for (let i = 0; i < sprites; i++) items.push(scene.addSprite({ texture, width: side, height: side }));
      // One region object, rewritten per sprite: the scene reads it at the write, so the loop allocates nothing.
      const cellRegion = { x: 0, y: 0, width: 4, height: 4 };
      paint = sample => {
        for (let i = 0; i < sprites; i++) {
          const sprite = items[i];
          cellRegion.x = ((i + sample) & 1) * 4;
          sprite.region = cellRegion;
          sprite.x = offsetX + (i % cols) * cell + (sample & 1);
          sprite.y = offsetY + Math.floor(i / cols) * cell;
          sprite.width = side; sprite.height = side;
        }
        engine.render(scene, camera);
      };
    } else {
      const texture = engine.createTexture({ width, height });
      scene.addSprite({ texture });
      paint = (sample, changed) => {
        if (!changed) return;
        const data = frames![sample].data;
        if (patch && regionUpload && lastSurface >= 0) engine.writeTextureRegion(texture, region, data, layout);
        else engine.writeTexture(texture, data);
        if (profile) uploadEnd = performance.now();
        engine.render(scene, camera);
      };
    }
  }

  if (gl) {
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    if (debug) glRenderer = gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
    if (!glRenderer) glRenderer = gl.getParameter(gl.RENDERER);
  }
  const cpu = new Float64Array(MEASURED), gpu = new Float64Array(MEASURED), intervals = new Float64Array(MEASURED);
  let firstFrameMs = 0;
  let i = 0, gpuCount = 0, previousGpuFrame = 0, previous = 0, initMs = 0, uploadBytes = 0, instanceBytes = 0, updates = 0;
  function draw(sample: number, changed: boolean): void {
    if (patch && changed && lastSurface >= 0) {
      region.x = 64 + Math.min(sample, lastSurface) * 4;
      region.width = PATCH + Math.abs(sample - lastSurface) * 4;
      layout.offset = (region.y * width + region.x) * 4;
    }
    paint(sample, changed);
    if (changed) lastSurface = sample;
  }
  function finish(now: number): void {
    if (harness.error) return;
    const sample = Math.floor(i * 2 / 3) % FRAME_COUNT, changed = !!sprites || sample !== lastSurface;
    const before = performance.now();
    draw(sample, changed);
    const after = performance.now();
    if (i === 0) {
      firstFrameMs = after - before;
      initMs = after - started;
    }
    if (i >= WARM) {
      const index = i - WARM;
      cpu[index] = after - before;
      intervals[index] = now - previous;
      if (changed) {
        if (profile && !sprites) {
          uploadCpu[updates] = uploadEnd - before;
          drawCpu[updates] = after - uploadEnd;
        }
        updates++;
        uploadBytes += stats?.textureUploadBytes ?? (sprites ? 0 : (patch && canvas2d ? region.width * region.height : width * height) * 4);
        instanceBytes += stats?.instanceUploadBytes ?? 0;
      }
      if (stats && stats.gpuPassMs !== null && stats.gpuSampleFrame !== previousGpuFrame) {
        gpu[gpuCount++] = stats.gpuPassMs;
      }
    }
    previousGpuFrame = stats?.gpuSampleFrame ?? 0;
    previous = now;
    i++;
    if (i < WARM + MEASURED) requestAnimationFrame(finish);
    else {
      harness.stats = { name, mode, width, height, observedBackend, glRenderer, updates, drawCalls: stats?.drawCalls ?? (canvas2d ? sprites || 1 : null),
        uploadBytes, instanceBytes: stats?.instanceUploadBytes === undefined ? null : instanceBytes,
        targetBytes: stats?.targetBytes ?? null, initMs, firstFrameMs,
        cpuUploadMs: profile && !sprites ? summarize(uploadCpu, updates) : null,
        cpuDrawMs: profile && !sprites ? summarize(drawCpu, updates) : null,
        cpu: summarize(cpu), frameMs: summarize(intervals), gpuPassMs: summarize(gpu, gpuCount),
        gpuErrors: stats?.gpuErrors ?? 0, lateCompiles: stats?.lateCompiles ?? 0,
        fallbackAdapter: stats?.fallbackAdapter ?? false };
      draw(3, true); // Every launch captures the same fixture frame after timing.
      harness.ready = true;
      requestAnimationFrame(steady);
    }
  }
  function steady(): void { harness.frame++; requestAnimationFrame(steady); }
  requestAnimationFrame(finish);
}

void main().catch(problem => { harness.error = problem instanceof Error ? problem.message : String(problem); });
