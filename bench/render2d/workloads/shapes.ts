import { createEngine2D, createShapes, type ShapeStyle2D } from '../../../src/2d/index.ts';
import { pixi, type Fixture, type Inputs } from './setup.ts';

interface Path {
  rect(x: number, y: number, width: number, height: number): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
}

const ARM = 0.45, LENGTH = 1.8;
const FLOW_STYLE: ShapeStyle2D = { width: 1 };

interface LineScene060 {
  addLine(options: { x0: number; y0: number; x1: number; y1: number }): number;
  setLine(handle: number, x0: number, y0: number, x1: number, y1: number, width?: number): void;
}

function arrow(path: Path, x: number, y: number): void {
  path.rect(x, y - 0.5, LENGTH - ARM / 2, 1);
  path.moveTo(x + LENGTH - ARM, y - 0.5);
  path.lineTo(x + LENGTH, y);
  path.lineTo(x + LENGTH - ARM, y + 0.5);
  path.closePath();
}

export async function overlay(inputs: Inputs): Promise<Fixture> {
  const { canvas, backend, mode, width, height, scene } = inputs;
  const flow = scene === 'shapes-flow';
  const columns = flow ? width : Math.ceil(Math.sqrt(2000 * width / height));
  const cellW = Math.floor(width / columns), cellH = Math.floor(height / Math.ceil(2000 / columns));
  const count = flow ? (width - 4) * height : 2000;
  const coords = new Float32Array(count * 4);

  function coordinates(frame: number): void {
    let n = 0;
    for (let i = 0; i < count; i++) {
      const col = i % (flow ? width - 4 : columns), row = Math.floor(i / (flow ? width - 4 : columns));
      const x = flow ? col + 1 + (frame & 1) : col * cellW + 1 + (frame & 1);
      const y = flow ? row + 0.5 : row * cellH + 0.5;
      coords[n++] = x; coords[n++] = y;
      coords[n++] = x + (flow ? LENGTH : cellW - 3); coords[n++] = y;
    }
  }

  function paths(path: Path, start = 0, end = coords.length): void {
    for (let i = start; i < end; i += 4) {
      const x = coords[i], y = coords[i + 1];
      if (flow) arrow(path, x, y);
      else path.rect(x, y - 0.5, coords[i + 2] - x, 1);
    }
  }

  function verify(pixels: Uint8ClampedArray, frame: number): void {
    if (flow) {
      // Arrowhead antialiasing differs at the outer boundary. Check the full occupied
      // interior and the guaranteed empty columns independently on every row.
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 4; x < width - 5; x++) {
          const pixel = (row + x) * 4;
          if (pixels[pixel] < 225 || pixels[pixel + 1] < 225 || pixels[pixel + 2] < 225) {
            throw new Error(`flow arrow span missing at ${x},${y}`);
          }
        }
        if (pixels[row * 4] !== 0 || pixels[(row + width - 1) * 4] !== 0) throw new Error(`flow arrows escaped the margin on row ${y}`);
      }
      return;
    }
    const start = 1 + (frame & 1);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const i = Math.floor(y / cellH) * columns + Math.floor(x / cellW);
      const within = x % cellW;
      const expected = i < 2000 && x < cellW * columns && y % cellH === 0 && within >= start && within < start + cellW - 3 ? 255 : 0;
      if (pixels[(y * width + x) * 4] !== expected) throw new Error(`debug segment differs at ${x},${y}`);
    }
  }

  if (mode === 'canvas2d') {
    const context = canvas.getContext('2d', { alpha: false })!;
    return { backend: 'canvas2d', verify, draw(frame) {
      coordinates(frame);
      context.clearRect(0, 0, width, height);
      context.fillStyle = '#fff';
      // Bound the Canvas2D path tessellator to one row of overlapping arrows.
      const batchSize = flow ? (width - 4) * 4 : coords.length;
      for (let start = 0; start < coords.length; start += batchSize) {
        context.beginPath();
        paths(context, start, start + batchSize);
        context.fill();
      }
    } };
  }
  if (mode === 'pixi') {
    const { module, renderer } = await pixi(inputs);
    const graphics = new module.Graphics();
    return { backend, verify, draw(frame) {
      coordinates(frame);
      graphics.clear();
      paths(graphics);
      graphics.fill(0xffffff);
      renderer.render(graphics);
    } };
  }
  const retained = mode === 'retained060';
  const legacy = './v060/src/2d/index.js';
  const create = retained ? (await import(legacy) as { createEngine2D: typeof createEngine2D }).createEngine2D : createEngine2D;
  const engine = await create(canvas, { backend, onError: message => { throw new Error(message); } });
  engine.resize(width, height);
  const batch = retained ? undefined : createShapes({ capacity: count, crisp: true });
  const scene2d = engine.createScene(batch ? { spriteCapacity: 0, lineCapacity: 0, shapes: [batch] }
    : { spriteCapacity: 0, lineCapacity: count * (flow ? 3 : 1) });
  // The 0.6.0 engine has no scene.ready; awaiting undefined is a no-op there.
  await scene2d.ready;
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  // Retained lines run only on the 0.6.0 engine, which keeps its handle API: a line is a number, moved through its scene.
  const lines060 = scene2d as unknown as LineScene060;
  const handles = new Uint32Array(retained ? count * (flow ? 3 : 1) : 0);
  for (let i = 0; i < handles.length; i++) handles[i] = lines060.addLine({ x0: 0, y0: 0, x1: 1, y1: 0 });
  return { backend: engine.backend, verify, metrics() {
    return { shapes: count, lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors,
      uploadBytes: engine.stats.instanceUploadBytes };
  }, draw(frame) {
    coordinates(frame);
    if (batch) {
      batch.clear();
      if (flow) batch.arrows(coords, count, FLOW_STYLE, ARM);
      else batch.segments(coords, count);
    } else {
      let handle = 0;
      for (let i = 0; i < coords.length; i += 4) {
        const x = coords[i], y = coords[i + 1], end = coords[i + 2];
        lines060.setLine(handles[handle++], x, y, end, y);
        if (flow) {
          lines060.setLine(handles[handle++], end - ARM, y - 0.5, end, y, 0.4);
          lines060.setLine(handles[handle++], end - ARM, y + 0.5, end, y, 0.4);
        }
      }
    }
    engine.render(scene2d, camera);
  } };
}
