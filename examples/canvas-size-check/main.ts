// GPU check of the engine following its canvas's size (src/core/canvas-size.ts). Each case makes an engine on a canvas
// in a box of its own, draws frames with engine.frame inside requestAnimationFrame, and compares the backing store with
// the CSS size times the pixel ratio, capped by knobs.maxDpr (1.5 at tier medium), within one pixel:
//   percent        width 100% and height 50% of a 400 × 300 box, right before the first frame; the box grows to 500;
//   flex row       the canvas fills what a 200 px sibling leaves of a 600 px flex row, and is not pinned;
//   no css size    a canvas sized by its attributes is pinned to 300 × 150 CSS pixels and does not grow over frames;
//   ratio change   the same canvas under CSS zoom 2, which doubles its device pixels as a ratio change does: the backing
//                  store follows and the CSS size stays;
//   hidden         display: none keeps the last size while the box changes; shown again, the new size comes;
//   resize         engine.resize ends the following for good, and gives back a pinned CSS size;
//   20 changes     the box changes width on 20 frames in a row, and no frame shows a cleared canvas:
//                  each frame draws a red centre and the backing store stays untouched until the next frame;
//   attributes     a canvas with width and height attributes keeps them under any CSS size;
//   game size      a canvas whose width the game writes is no longer followed.
// Every case also checks that no GPU error came. ?backend=webgl2 runs every case on WebGL 2. Run at both ratios:
//   node tools/build.ts && node tools/shot.ts --page examples/canvas-size-check/index.html --frames 3 --dpr 1 [--url-params backend=webgl2]
//   (and --dpr 2)

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Camera, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const shape = box(4, 4, 4);
const content: SceneContent = {
  meshes: [buildMesh({ name: 'block', positions: shape.positions, indices: shape.indices, normals: shape.normals, material: 0 })],
  materials: [{ name: 'red', unlit: true, color: [1, 0, 0] }],
  statics: [{ mesh: 0 }],
};

interface Run { engine: Engine; scene: Scene; camera: Camera; canvas: HTMLCanvasElement; box: HTMLDivElement }

/** A box with `boxStyle` in the page, a canvas in it with `canvasStyle`, and an engine on the canvas. */
async function make(boxStyle: string, canvasStyle: string, attributes?: [number, number]): Promise<Run> {
  const holder = document.createElement('div');
  holder.style.cssText = boxStyle;
  const canvas = document.createElement('canvas');
  canvas.style.cssText = canvasStyle;
  if (attributes) { canvas.width = attributes[0]; canvas.height = attributes[1]; }
  holder.append(canvas);
  document.body.append(holder);
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'medium' });
  harness.stats.backend = engine.backend;
  const scene = await engine.createScene(content);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  return { engine, scene, camera, canvas, box: holder };
}

const nextFrame = (): Promise<number> => new Promise(resolve => requestAnimationFrame(resolve));

async function frames(run: Run, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const now = await nextFrame();
    run.engine.frame(run.scene, run.camera, now);
  }
}

/** The backing store a CSS size gives at `ratio` device pixels per CSS pixel, capped by the engine's maxDpr. */
const expected = (run: Run, css: number, ratio = devicePixelRatio): number => Math.round(css * Math.min(ratio, run.engine.knobs.maxDpr));
const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1;

/** Checks the backing store against the CSS size `w` × `h`, under the name `name`. */
function sized(run: Run, name: string, w: number, h: number, ratio = devicePixelRatio): void {
  const want = [expected(run, w, ratio), expected(run, h, ratio)];
  check(name, near(run.canvas.width, want[0]) && near(run.canvas.height, want[1]), {
    width: run.canvas.width, height: run.canvas.height, wantWidth: want[0], wantHeight: want[1], ratio: devicePixelRatio,
  });
}

function finish(run: Run, name: string): void {
  const errors = run.engine.stats.gpuErrors;
  check(`${name}: no GPU error`, (Array.isArray(errors) ? errors.length : errors) === 0, { errors: String(errors) });
  run.engine.destroy();
  run.box.remove();
}

/** The output pass leaves the canvas bound for reading. Sample it before presentation can discard it. */
function centreRed(gl: WebGL2RenderingContext): number {
  // Do not change the renderer's bindings or accidentally sample an intermediate target.
  if (gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) !== null || gl.getParameter(gl.READ_BUFFER) !== gl.BACK ||
      gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) !== null) {
    throw new Error('Expected the WebGL canvas bound for direct readback');
  }
  const pixel = new Uint8Array(4);
  const x = gl.drawingBufferWidth >> 1, y = gl.drawingBufferHeight - 1 - (gl.drawingBufferHeight >> 1);
  gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  const error = gl.getError();
  if (error !== gl.NO_ERROR) throw new Error(`WebGL canvas readback failed (0x${error.toString(16)})`);
  return pixel[0];
}

/**
 * A presented WebGPU texture can no longer be read reliably with drawImage in the next animation frame.
 * Copy each centre pixel before presentation, on the same queue as the draw. Map once after all the frames
 * so that waiting for a readback cannot insert a frame between size changes.
 */
function gpuCentres(canvas: HTMLCanvasElement, count: number) {
  const context = canvas.getContext('webgpu') as GPUCanvasContext;
  const config = context.getConfiguration()!;
  const { device, format } = config;
  context.configure({ ...config, usage: (config.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC });
  const buffer = device.createBuffer({ size: count * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  return {
    copy(i: number) {
      const texture = context.getCurrentTexture();
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture, origin: [canvas.width >> 1, canvas.height >> 1] }, { buffer, offset: i * 4 }, [1, 1]);
      device.queue.submit([encoder.finish()]);
    },
    async read() {
      await buffer.mapAsync(GPUMapMode.READ);
      const pixels = new Uint8Array(buffer.getMappedRange()), red = format === 'bgra8unorm' ? 2 : 0;
      const reds = Array.from({ length: count }, (_, i) => pixels[i * 4 + red]);
      buffer.unmap();
      return reds;
    },
    destroy() { buffer.destroy(); },
  };
}

async function main(): Promise<void> {
  document.body.style.margin = '0';

  {
    const run = await make('width: 400px; height: 300px', 'display: block; width: 100%; height: 50%');
    sized(run, 'percent: the first frame has the size', 400, 150);
    await frames(run, 2);
    run.box.style.width = '500px';
    await frames(run, 3);
    sized(run, 'percent: the box grew', 500, 150);
    const canvas = run.canvas;
    finish(run, 'percent');
    check('destroy: a new engine can follow the same canvas', !canvas.hasAttribute('width') && !canvas.hasAttribute('height'),
      { width: canvas.width, height: canvas.height });
  }
  {
    const run = await make('display: flex; width: 600px; height: 100px', 'display: block; flex: 1; min-width: 0');
    run.box.prepend(Object.assign(document.createElement('div'), { style: 'width: 200px; flex: none' }));
    await frames(run, 3);
    sized(run, 'flex row', 400, 100);
    check('flex row: not pinned', run.canvas.style.width === '' && run.canvas.style.height === '', { width: run.canvas.style.width, height: run.canvas.style.height });
    run.box.style.width = '700px';
    await frames(run, 3);
    sized(run, 'flex row: the row grew', 500, 100);
    finish(run, 'flex row');
  }
  {
    const run = await make('', '');
    check('no css size: pinned', run.canvas.style.width === '300px' && run.canvas.style.height === '150px', { width: run.canvas.style.width, height: run.canvas.style.height });
    sized(run, 'no css size: the first frame', 300, 150);
    await frames(run, 10);
    sized(run, 'no css size: does not grow', 300, 150);
    check('no css size: CSS size stays', run.canvas.clientWidth === 300 && run.canvas.clientHeight === 150, { width: run.canvas.clientWidth, height: run.canvas.clientHeight });
    // A ratio change: CSS zoom doubles the device pixels per CSS pixel, as the browser's ratio does.
    run.box.style.zoom = '2';
    await frames(run, 3);
    sized(run, 'ratio change: the backing store follows', 300, 150, 2 * devicePixelRatio);
    await frames(run, 10);
    sized(run, 'ratio change: does not grow', 300, 150, 2 * devicePixelRatio);
    check('ratio change: still pinned', run.canvas.style.width === '300px' && run.canvas.style.height === '150px', { width: run.canvas.style.width });
    run.box.style.zoom = '1';
    await frames(run, 3);
    sized(run, 'ratio change: and back', 300, 150);
    finish(run, 'no css size');
  }
  {
    const run = await make('', '');
    run.engine.resize(320, 200, 1);
    check('no css size, resize: the pinned CSS size goes', run.canvas.style.width === '' && run.canvas.style.height === '', { width: run.canvas.style.width });
    await frames(run, 2);
    check('no css size, resize: the size of resize', run.canvas.width === 320 && run.canvas.height === 200, { width: run.canvas.width, height: run.canvas.height });
    finish(run, 'no css size, resize');
  }
  {
    const run = await make('width: 400px; height: 300px', 'display: block; width: 100%; height: 100%');
    await frames(run, 2);
    run.canvas.style.display = 'none';
    run.box.style.width = '500px';
    await frames(run, 3);
    sized(run, 'hidden: keeps the last size', 400, 300);
    run.canvas.style.display = 'block';
    await frames(run, 3);
    sized(run, 'hidden: shown again with the new size', 500, 300);
    finish(run, 'hidden');
  }
  {
    const run = await make('width: 400px; height: 300px', 'display: block; width: 100%; height: 100%');
    await frames(run, 2);
    run.engine.resize(200, 100, 1);
    run.box.style.width = '500px';
    await frames(run, 3);
    check('resize: ends the following', run.canvas.width === 200 && run.canvas.height === 100, { width: run.canvas.width, height: run.canvas.height });
    finish(run, 'resize');
  }
  {
    const run = await make('width: 400px; height: 300px', 'display: block; width: 100%; height: 100%');
    const count = 20, { canvas } = run;
    const gpu = BACKEND === 'webgpu' ? gpuCentres(canvas, count) : null;
    const gl = gpu ? null : canvas.getContext('webgl2')!;
    const glReds: number[] = [];
    let changed = 0, clears = 0;
    // A resize in the engine's ResizeObserver would clear the submitted frame before presentation.
    // Watch only between draws. Even writing the same attribute value clears a canvas.
    const writes = new MutationObserver(records => { clears += records.length; });
    try {
      await frames(run, 3);
      let last = canvas.width;
      for (let i = 0; i <= count; i++) {
        const now = await nextFrame();
        if (i > 0) {
          clears += writes.takeRecords().length;
          writes.disconnect();
          if (canvas.width !== last) changed++;
          last = canvas.width;
        }
        run.box.style.width = `${400 + (i % 2 === 0 ? 37 + i : -23 - i)}px`;
        run.engine.frame(run.scene, run.camera, now);
        if (i < count) {
          if (gpu) gpu.copy(i);
          else glReds.push(centreRed(gl!));
          writes.observe(canvas, { attributeFilter: ['width', 'height'] });
        }
      }
      const reds = gpu ? await gpu.read() : glReds;
      const empty = reds.filter(red => red < 128).length;
      check('20 changes: the backing store changed on every frame', changed >= 19, { changed });
      check('20 changes: no frame shows a cleared canvas', reds.length === count && empty === 0 && clears === 0,
        { empty, clears, reds: reds.join(' ') });
    } finally {
      writes.disconnect();
      gpu?.destroy();
    }
    finish(run, '20 changes');
  }
  {
    const run = await make('width: 640px; height: 400px', 'display: block; width: 100%; height: 100%', [320, 200]);
    await frames(run, 3);
    check('attributes: left alone', run.canvas.width === 320 && run.canvas.height === 200 && run.canvas.style.width === '100%', {
      width: run.canvas.width, height: run.canvas.height, style: run.canvas.style.width,
    });
    finish(run, 'attributes');
  }
  {
    const run = await make('width: 400px; height: 300px', 'display: block; width: 100%; height: 100%');
    await frames(run, 2);
    run.canvas.width = 123;
    run.box.style.width = '500px';
    await frames(run, 3);
    check('game size: no longer followed', run.canvas.width === 123, { width: run.canvas.width });
    finish(run, 'game size');
  }
  harness.frame = 1;
  finishChecks();
  // tools/shot.ts times frames after ready: keep __zorza.frame moving.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack}` : String(e)));
