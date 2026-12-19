type Paint = (phase: number) => void;

// Both modules are already evaluated. Keep adapter diagnostics and readback in the replay.
export async function firstSubmission<T extends { adapter: { draw: Paint } }>(
  create: () => Promise<T>, now = () => performance.now(),
) {
  const started = now();
  const row = await create();
  const before = now();
  row.adapter.draw(0);
  const after = now();
  return { row, firstDrawMs: after - before, firstUseMs: after - started };
}

const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const warmup = 16;

export async function submissions(zorza: Paint, pixi: Paint, first: string, paints: number) {
  const raw = [], samples = 48;
  function submit(draw: Paint) {
    const start = performance.now();
    for (let i = 0; i < paints; i++) draw(i & 1);
    return (performance.now() - start) / paints;
  }
  for (let n = 0; n < warmup + samples; n++) {
    await tick();
    const pixiFirst = (n % 2 === 0) === (first === 'pixi');
    const a = submit(pixiFirst ? pixi : zorza);
    const b = submit(pixiFirst ? zorza : pixi);
    if (n >= warmup) raw.push({ zorza: pixiFirst ? b : a, pixi: pixiFirst ? a : b });
  }
  return { warmup, samples, paints, raw };
}

// Count actual commands in each frame. Restore prototype descriptors before the upload census.
export async function frames(draw: Paint, webgpu: boolean) {
  const proto = webgpu ? GPURenderPassEncoder.prototype : WebGL2RenderingContext.prototype;
  const methods = webgpu ? ['draw', 'drawIndexed'] : ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'];
  let count = 0;
  const restore = methods.map(name => {
    const own = Object.getOwnPropertyDescriptor(proto, name);
    const original = Reflect.get(proto, name);
    Reflect.set(proto, name, function (this: unknown, ...args: unknown[]) {
      count++;
      return Reflect.apply(original, this, args);
    });
    return () => own ? Object.defineProperty(proto, name, own) : Reflect.deleteProperty(proto, name);
  });
  try { return await intervalsFor(draw, () => count); }
  finally { for (const reset of restore) reset(); }
}

async function intervalsFor(draw: Paint, count: () => number) {
  const intervals = [], samples = 120, draws = [];
  let previous = await tick();
  for (let n = 0; n < warmup + samples; n++) {
    const before = count();
    draw(n & 1);
    draws.push(count() - before);
    const now = await tick();
    if (n >= warmup) intervals.push(now - previous);
    previous = now;
  }
  return { warmup, samples, intervals, draws };
}
