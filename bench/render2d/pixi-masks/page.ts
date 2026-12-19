import { check, checks, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { glCount, gpuCounters } from '../pixi-compare/counters.ts';
import { pixi, zorza } from './adapters.ts';
import { expected, height, width, scaled } from './fixture.ts';

async function main() {
  const backend = new URLSearchParams(location.search).get('backend');
  if (backend !== 'webgl2' && backend !== 'webgpu') throw new Error('Bad backend');
  const sheet = document.querySelector('canvas')!;
  sheet.width = width * 4;
  sheet.height = height * 4;
  const ctx = sheet.getContext('2d')!;
  const errors: string[] = [], renderers: string[] = [], comparisons: unknown[] = [], api: unknown[] = [];
  const canvases = [document.createElement('canvas'), document.createElement('canvas')];
  const engines = [await zorza(canvases[0], backend, errors), await pixi(canvases[1], backend)];
  const gpu = backend === 'webgpu' ? gpuCounters() : null;
  Object.assign(harness.stats, { backend, scaled, checks, errors, pixi: '8.23.0', renderers, comparisons, api });
  let row = 0;
  try {
    for (const sprite of [false, true]) for (const inverse of [false, true]) {
      const pair = await Promise.all(engines.map(engine => engine.setup(sprite, inverse)));
      const initial: Uint8ClampedArray[] = [];
      for (const phase of [0, 1, 0]) {
        const frames = pair.map(({ draw }, i) => {
          const canvas = canvases[i];
          if (phase === 1) {
            const move = () => draw(phase);
            const work = gpu ? gpu(move) : glCount(canvas.getContext('webgl2')!, move);
            api.push({ row, i, ...work });
            check('movement uploads', work.draws > 0 && work.textureBytes === 0, { row, i, ...work });
          } else draw(phase);
          if (canvas.width !== width || canvas.height !== height) throw new Error('Canvas size mismatch');
          const frame = readCanvas(canvas);
          ctx.putImageData(new ImageData(new Uint8ClampedArray(frame), width, height), (phase * 2 + i) * width, row * height);
          if (!initial[i]) initial[i] = frame;
          else if (!phase) check('replay', frame.every((c, j) => c === initial[i][j]), { row, i });
          return frame;
        });
        let zorzaErrors = 0, pixiErrors = 0, differences = 0, first = '';
        for (let j = 0; j < frames[0].length; j++) {
          const x = (j >> 2) % width, y = Math.floor(j / (4 * width));
          const a = expected(x, y, phase, sprite, inverse), value = j % 4 === 3 || !a ? a : 255;
          const z = frames[0][j], p = frames[1][j];
          if (z !== value) zorzaErrors++;
          if (p !== value) pixiErrors++;
          if (p !== z) differences++;
          if (!first && (z !== value || p !== value)) first = [x, y, j % 4, value, z, p].join(',');
        }
        const data = { sprite, inverse, phase, differences, zorzaErrors, pixiErrors, first };
        comparisons.push(data);
        check('exact RGBA', !zorzaErrors && !pixiErrors, data);
      }
      for (const item of pair) item.close();
      row++;
    }
    for (const canvas of canvases) {
      if (backend === 'webgl2') {
        const gl = canvas.getContext('webgl2')!, ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (gl.isContextLost() || gl.getError() || !ext) throw new Error('WebGL validation failed');
        renderers.push(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));
      } else {
        const device = (canvas.getContext('webgpu') as GPUCanvasContext).getConfiguration()!.device;
        await device.queue.onSubmittedWorkDone();
        const info = device.adapterInfo;
        renderers.push([info.vendor, info.architecture, info.device, info.description].join(' ').trim());
      }
    }
    check('matching hardware', !!renderers[0] && renderers[0] === renderers[1] &&
      !/swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i.test(renderers[0]), {});
  } finally { engines.forEach(engine => engine.close()); }
  check('validation', !errors.length, { errors: errors.join(',') });
}

main().then(() => {
  finishChecks();
  function loop(): void { harness.frame++; requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
}).catch(error => fail(String(error?.stack ?? error)));
