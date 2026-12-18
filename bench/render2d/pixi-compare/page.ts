import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { pixi, zorza, type Adapter } from './adapters.ts';
import { glCount, gpuCounters } from './counters.ts';
import { expectedHit, height, opaquePixelsMatch, pointerSamples, sprites, width } from './fixture.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const firstEngine = params.get('first') === 'pixi' ? 'pixi' : 'zorza';
const sheet = document.querySelector('canvas')!;
const cases = [['sprites16', 16], ['sprites17', 17], ['labels', 0]] as const;
const nextFrame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const median = (data: number[]) => {
  const order = data.slice().sort((a, b) => a - b), middle = Math.floor(order.length / 2);
  return order.length % 2 === 0 ? (order[middle - 1] + order[middle]) / 2 : order[middle];
};

// Longer samples reduce the effect of browser clock precision on short submissions.
const paintsPerSample = params.get('paints') === '32' ? 32 : 8;

function paintTime(adapter: Adapter): number {
  const start = performance.now();
  for (let paint = 0; paint < paintsPerSample; paint++) adapter.draw(paint & 1);
  return (performance.now() - start) / paintsPerSample;
}

async function pairTimes(left: Adapter, right: Adapter) {
  const samples: { zorza: number; pixi: number }[] = [];
  for (let i = 0; i < 36; i++) {
    await nextFrame();
    const first = (i % 2 === 0) === (firstEngine === 'zorza');
    const a = paintTime(first ? left : right), b = paintTime(first ? right : left);
    if (i >= 12) samples.push({ zorza: first ? a : b, pixi: first ? b : a });
  }
  return { paintsPerSample, samples, median: { zorza: median(samples.map(s => s.zorza)), pixi: median(samples.map(s => s.pixi)) } };
}

function pickTimes(left: Adapter, right: Adapter, textures: number) {
  const samples = pointerSamples(), items = sprites(textures);
  const expected = samples.map(({ x, y }) => expectedHit(items, x, y, 1));
  const wrong = samples.reduce((n, { x, y }, i) => n + Number(left.pick!(x, y) !== expected[i] || right.pick!(x, y) !== expected[i]), 0);
  const hits = expected.filter(Boolean).length;
  check(`${textures} textures match topmost pointer hits`, wrong === 0 && hits > 0 && hits < samples.length, { wrong, hits, samples: samples.length });
  if (wrong > 0 || !hits || hits === samples.length) return null;
  function scan(adapter: Adapter): number {
    const start = performance.now();
    for (const { x, y } of samples) adapter.pick!(x, y);
    return (performance.now() - start) * 1000 / samples.length;
  }
  const zorza = [], pixi = [];
  for (let pair = 0; pair < 9; pair++) {
    if (pair & 1) { pixi.push(scan(right)); zorza.push(scan(left)); }
    else { zorza.push(scan(left)); pixi.push(scan(right)); }
  }
  return { hits, queries: samples.length, medianMicroseconds: { zorza: median(zorza), pixi: median(pixi) }, samples: { zorza, pixi } };
}

async function main(): Promise<void> {
  sheet.width = width * 2;
  sheet.height = height * cases.length;
  const ctx = sheet.getContext('2d')!;
  const errors: string[] = [];
  const stages: { canvas: HTMLCanvasElement; adapter: Adapter }[][] = [];
  const rows: Record<string, unknown> = {};
  harness.stats.backend = backend;
  harness.stats.first = firstEngine;
  harness.stats.checks = checks;
  harness.stats.cases = rows;
  try {
    for (const [i, [name, textures]] of cases.entries()) {
      const left = document.createElement('canvas'), right = document.createElement('canvas');
      const a = await zorza(left, backend, textures, errors);
      const pair = [{ canvas: left, adapter: a }];
      stages.push(pair);
      const b = await pixi(right, backend, textures);
      pair.push({ canvas: right, adapter: b });
      if (i === 0 && backend === 'webgl2') {
        const identities = pair.map(({ canvas }) => {
          const gl = canvas.getContext('webgl2')!;
          const debug = gl.getExtension('WEBGL_debug_renderer_info');
          return String(gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER));
        });
        harness.stats.glRenderers = { zorza: identities[0], pixi: identities[1] };
      }
      const frames: Uint8ClampedArray[] = [];
      let parity = true;
      for (const phase of [0, 1]) {
        a.draw(phase);
        const l = readCanvas(left);
        b.draw(phase);
        const r = readCanvas(right);
        frames.push(l);
        const diff = diffImages(l, r, width);
        const opaque = opaquePixelsMatch(l, r);
        const match = opaque && diff.pixels === 0 && left.width === width && right.width === width;
        parity &&= match;
        check(`${name} matches every pixel in phase ${phase}`, match, { ...diff, opaque, left: left.width, right: right.width });
        if (phase === 1) {
          ctx.putImageData(new ImageData(new Uint8ClampedArray(l), width, height), 0, i * height);
          ctx.putImageData(new ImageData(new Uint8ClampedArray(r), width, height), width, i * height);
        }
      }
      const changed = diffImages(frames[0], frames[1], width).pixels;
      check(`${name} phase change produces new pixels`, changed > 0, { changed });
      rows[name] = { changed, timing: parity && changed > 0 ? await pairTimes(a, b) : null,
        picking: textures && parity ? pickTimes(a, b, textures) : null };
    }
    // Instrument after timing. The counted frames cover both the fixed and edited/moved case after warm-up.
    const webgpu = backend === 'webgpu' ? gpuCounters() : null;
    for (const [i, [name]] of cases.entries()) {
      const counters = stages[i].map(({ canvas, adapter }) => {
        const gl = backend === 'webgl2' ? canvas.getContext('webgl2')! : null;
        const count = (phase: number) => webgpu ? webgpu(() => adapter.draw(phase)) : glCount(gl!, () => adapter.draw(phase));
        adapter.draw(0);
        return { idle: count(0), update: count(1) };
      });
      Object.assign(rows[name] as object, { api: { zorza: counters[0], pixi: counters[1] } });
      check(`${name} observed both renderers' draws`, counters.every(c => c.idle.draws > 0 && c.update.draws > 0),
        { zorza: counters[0].update.draws, pixi: counters[1].update.draws });
    }
    await nextFrame();
    await nextFrame();
    check('renderers report no validation errors', errors.length === 0, { errors: errors.join('\n') });
  } finally {
    for (const pair of stages) for (const { adapter } of pair) adapter.close();
  }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => fail(String(error?.stack ?? error)));
