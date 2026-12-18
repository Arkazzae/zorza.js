import { check, checks, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { glCount, gpuCounters } from '../pixi-compare/counters.ts';
import { prepareGpu } from '../pixi-blocks/gpu.ts';
import { pixi, zorza } from './adapters.ts';
import { height, modes, reference, width } from './fixture.ts';

function compare(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let rgb = 0, alpha = 0, peak = 0, first = '';
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (!first) first = [Math.floor(i / 4) % width, Math.floor(i / (4 * width)), i % 4, a[i], b[i]].join(',');
    if (i % 4 === 3) alpha++; else rgb++;
    peak = Math.max(peak, Math.abs(a[i] - b[i]));
  }
  return { rgb, alpha, peak, first };
}

async function main() {
  const params = new URLSearchParams(location.search);
  const backend = params.get('backend'), timed = params.get('gpu'), modeToTime = params.get('mode');
  if (backend !== 'webgpu' && backend !== 'webgl2') throw Error('Invalid backend');
  const ctx = document.querySelector('canvas')!.getContext('2d')!;
  const errors: string[] = [], devices: GPUDevice[] = [];
  const original = backend === 'webgpu' ? GPUAdapter.prototype.requestDevice : undefined;
  const measure = timed ? prepareGpu(backend === 'webgpu') : null;
  if (original) {
    const request = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, options?: GPUDeviceDescriptor) {
      const device = await request.call(this, options);
      devices.push(device);
      device.addEventListener('uncapturederror', e => errors.push((e as GPUUncapturedErrorEvent).error.message));
      return device;
    };
  }
  const canvases = [document.createElement('canvas'), document.createElement('canvas')];
  const order = timed === 'pixi' ? [1,0] : [0,1];
  const rows: (Awaited<ReturnType<typeof zorza>> | Awaited<ReturnType<typeof pixi>>)[] = [];
  const cases: Record<string, unknown> = {};
  Object.assign(harness.stats, { backend, checks, errors, cases, pixi: '8.23.0' });
  try {
    for (const i of order) rows[i] = i ? await pixi(canvases[i], backend) : await zorza(canvases[i], backend, errors);
    const counter = backend === 'webgpu' ? gpuCounters() : null;
    const signatures = new Set<number>();
    for (const [k, mode] of modes.entries()) {
      await Promise.all(rows.map(row => row.select(mode)));
      const frames = [0,1,0].map(phase => rows.map((row, i) => {
        row.draw(phase);
        return readCanvas(canvases[i]);
      }));
      const mapDiffs = [];
      if (mode === 'offset' || mode === 'sequence') {
        for (const changed of [true, false]) {
          const [z, p] = rows.map((row, i) => {
            row.redrawMap(changed);
            return readCanvas(canvases[i]);
          });
          const cpu = compare(z, reference(mode, 0, changed)), pixi = compare(z, p);
          const motion = compare(z, frames[0][0]);
          mapDiffs.push({ cpu, pixi, motion });
          check(mode + (changed ? ' full map write' : ' region restore'),
            !cpu.peak && !pixi.peak && (changed ? motion.alpha > 0 : !motion.peak), { ...cpu });
        }
      }
      const bytes = rows.map(row => row.targetBytes());
      const counts = rows.map((row, i) => {
        const draw = () => row.draw(1);
        return counter ? counter(draw) : glCount(canvases[i].getContext('webgl2')!, draw);
      });
      const expected = [reference(mode, 0), reference(mode, 1)];
      const oracle = frames.map(([z], i) => compare(z, expected[i % 2]));
      check(mode + ' reference', oracle.every(d => !d.peak), { ...oracle[0] });
      const diffs = frames.map(([z,p]) => compare(z,p));
      cases[mode] = { bytes, diffs, counts, oracle, mapDiffs };
      for (let i = 0; i < 2; i++) {
        const first = frames[0][i];
        ctx.putImageData(new ImageData(new Uint8ClampedArray(first), width, height), width * i, height * k);
        const motion = compare(first, frames[1][i]), replay = compare(first, frames[2][i]);
        check(mode + ' motion/replay ' + i, motion.alpha > 0 && !replay.peak && !counts[i].textureBytes && counts[i].draws >= 2, { ...motion });
      }
      signatures.add(frames[0][1].reduce((h,v) => Math.imul(h ^ v, 16777619), 2166136261));
      check(mode + ' exact RGBA', diffs.every(d => !d.peak), { ...diffs[0] });
    }
    check('four distinct filtered images', signatures.size === 4, { count: signatures.size });
    await Promise.all(devices.map(d => d.queue.onSubmittedWorkDone()));
    const renderers = canvases.map((canvas, i) => {
      if (backend === "webgl2") {
        const gl = canvas.getContext("webgl2")!, ext = gl.getExtension("WEBGL_debug_renderer_info");
        return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
      }
      const device = (canvas.getContext("webgpu") as GPUCanvasContext).getConfiguration()!.device;
      if (device !== devices[order.indexOf(i)]) throw Error("Unexpected WebGPU device");
      const info = device.adapterInfo;
      return [info.vendor, info.architecture, info.device, info.description].join(" ").trim();
    });
    harness.stats.renderers = renderers;
    check("same hardware", !!renderers[0] && renderers[0] === renderers[1] &&
      !/swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i.test(renderers[0]), { renderer: renderers[0] });
    if (measure && checks.every(c => c.pass) && !errors.length) {
      const mode = modes.find(m => m === modeToTime);
      if (!mode) throw Error('Missing filter mode');
      const row = rows[order[0]];
      await row.select(mode);
      harness.stats.gpu = await measure(canvases[order[0]], devices[0], n => row.draw(n & 1), 16, 48);
    }
    if (!original) for (const canvas of canvases) {
      const gl = canvas.getContext('webgl2')!;
      if (gl.isContextLost() || gl.getError()) errors.push('WebGL validation error');
    }
  } finally {
    if (original) GPUAdapter.prototype.requestDevice = original;
    for (const row of rows) row?.close();
  }
  check('GPU validation', !errors.length, { errors: errors.join(',') });
}

main().then(() => {
  finishChecks();
  function loop(): void { harness.frame++; requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
}).catch(error => fail(String(error?.stack ?? error)));
