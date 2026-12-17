// The in-page half of the time-to-first-picture measurement (bench/first-picture/run.ts): a script the runner injects
// with Page.addScriptToEvaluateOnNewDocument, so it runs before any script of the page, and the pure functions that
// read what it recorded. Nothing here is engine code: it wraps the browser's WebGPU and WebGL 2 entry points from
// outside and stamps them with performance.now(), whose origin is the navigation's start.
//
// What it records (globalThis.__fp):
//   t        first times: domContentLoaded, load, rafRequested, rafCallback, adapter and device requests, the first
//            canvas frame's submit (WebGPU: the first queue.submit after getCurrentTexture; WebGL 2: the first draw,
//            clear or blit into the default framebuffer) and when that frame's GPU work finished
//            (queue.onSubmittedWorkDone; a fence polled with clientWaitSync)
//   sync     milliseconds spent inside each wrapped synchronous call, with counts: shader and pipeline or program
//            creation, uploads, the WebGL 2 calls that wait for a link
//   async    each wrapped promise (pipelines compiled asynchronously, adapter, device, image decode): first start,
//            last end, summed time
//   frames   the submit and GPU-done times of the first few canvas frames
//   longTasks  main-thread tasks of 50 ms or more (PerformanceObserver)
//   pipelines  each WebGPU pipeline asked for, with its label and when it was ready

/** What the runner asks of the probe. */
export interface ProbeOptions {
  /** Removes navigator.gpu before the page runs, so createEngine's 'auto' starts WebGL 2 as in a browser without WebGPU. */
  noWebGpu: boolean;
  /** Calls the runner's binding __fpShoot(<rule>) at the moment a capture rule says the picture is ready. */
  shootAt: 'none' | 'dcl' | 'submit';
  /** Holds each asynchronous pipeline compilation back by this many milliseconds (a deterministic late present). */
  delayPipelineMs: number;
}

/**
 * The probe, written as one function so the runner can send its source: it must use nothing from this module's scope.
 * Its types are erased by Node, and Function.prototype.toString gives the stripped text.
 */
function firstPictureProbe(options: ProbeOptions): void {
  const now = (): number => performance.now();
  const rec = {
    t: {} as Record<string, number>,
    sync: {} as Record<string, { ms: number; count: number }>,
    async: {} as Record<string, { first: number; last: number; ms: number; count: number }>,
    frames: [] as { submit: number; gpuDone: number | null }[],
    longTasks: [] as { start: number; duration: number }[],
    extensions: [] as string[],
    shots: [] as string[],
    pipelines: [] as { label: string; start: number; end: number }[],
  };
  (globalThis as any).__fp = rec;
  const once = (key: string, value = now()): void => { if (rec.t[key] === undefined) rec.t[key] = value; };
  const shoot = (rule: string): void => {
    if (options.shootAt !== rule || rec.shots.includes(rule)) return;
    rec.shots.push(rule);
    const binding = (globalThis as any).__fpShoot;
    if (typeof binding === 'function') binding(rule);
  };
  const sync = (key: string, ms: number): void => {
    const s = rec.sync[key] ??= { ms: 0, count: 0 };
    s.ms += ms; s.count++;
  };
  const wrapSync = (proto: any, name: string, key: string, after?: (self: any, args: any[], result: any) => void): void => {
    const f = proto?.[name];
    if (typeof f !== 'function') return;
    proto[name] = function (this: any, ...args: any[]) {
      const start = now();
      const result = f.apply(this, args);
      sync(key, now() - start);
      after?.(this, args, result);
      return result;
    };
  };
  const wrapAsync = (proto: any, name: string, key: string, delayMs = 0, each = false): void => {
    const f = proto?.[name];
    if (typeof f !== 'function') return;
    proto[name] = function (this: any, ...args: any[]) {
      const start = now();
      const a = rec.async[key] ??= { first: start, last: start, ms: 0, count: 0 };
      a.count++;
      const one = each && rec.pipelines.length < 200 ? { label: String(args[0]?.label ?? ''), start, end: 0 } : null;
      if (one) rec.pipelines.push(one);
      const settle = (): void => { const end = now(); a.last = Math.max(a.last, end); a.ms += end - start; if (one) one.end = end; };
      const run = (): Promise<unknown> => f.apply(this, args);
      const promise = delayMs > 0 ? new Promise(go => setTimeout(go, delayMs)).then(run) : run();
      promise.then(settle, settle);
      return promise;
    };
  };

  if (options.noWebGpu) delete (Navigator.prototype as any).gpu;
  document.addEventListener('DOMContentLoaded', () => { once('domContentLoaded'); shoot('dcl'); });
  addEventListener('load', () => once('load'));
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) rec.longTasks.push({ start: e.startTime, duration: e.duration });
    }).observe({ type: 'longtask', buffered: true });
    // first-paint and first-contentful-paint. Measured in Chrome on h3: a WebGPU canvas sets first-contentful-paint
    // when its first frame is presented; a WebGL 2 canvas drawn once did not, until a screenshot forced a frame.
    new PerformanceObserver(list => { for (const e of list.getEntries()) once(e.name, e.startTime); }).observe({ type: 'paint', buffered: true });
  } catch { /* no such timing in this browser */ }

  const raf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = function (callback: FrameRequestCallback): number {
    once('rafRequested');
    return raf.call(globalThis, (time: number) => { once('rafCallback'); callback(time); });
  };
  wrapAsync(globalThis, 'createImageBitmap', 'createImageBitmap');

  // A canvas frame is the work submitted after it was given a canvas texture (WebGPU) or drawn into the default
  // framebuffer (WebGL 2). Only the first few are followed to the end of their GPU work.
  const FOLLOWED = 4;
  const canvasFrame = (gpuDone: (done: () => void) => void): void => {
    const submit = now();
    once('frameSubmit', submit);
    if (rec.frames.length >= FOLLOWED) return;
    const frame = { submit, gpuDone: null as number | null };
    rec.frames.push(frame);
    gpuDone(() => {
      frame.gpuDone = now();
      if (rec.frames[0] === frame) rec.t.frameGpuDone = frame.gpuDone;
    });
    if (rec.frames.length === 1) shoot('submit');
  };

  const G = globalThis as any;
  if (G.GPU) {
    wrapAsync(G.GPU.prototype, 'requestAdapter', 'requestAdapter');
    wrapAsync(G.GPUAdapter.prototype, 'requestDevice', 'requestDevice');
    const device = G.GPUDevice.prototype;
    wrapSync(device, 'createShaderModule', 'createShaderModule');
    wrapSync(device, 'createRenderPipeline', 'createRenderPipeline', (_self, args) => { if (rec.pipelines.length < 200) rec.pipelines.push({ label: `sync ${args[0]?.label ?? ''}`, start: now(), end: now() }); });
    wrapSync(device, 'createComputePipeline', 'createComputePipeline', (_self, args) => { if (rec.pipelines.length < 200) rec.pipelines.push({ label: `sync ${args[0]?.label ?? ''}`, start: now(), end: now() }); });
    wrapAsync(device, 'createRenderPipelineAsync', 'createRenderPipelineAsync', options.delayPipelineMs, true);
    wrapAsync(device, 'createComputePipelineAsync', 'createComputePipelineAsync', options.delayPipelineMs, true);
    wrapSync(device, 'createBindGroupLayout', 'createBindGroupLayout');
    wrapSync(device, 'createTexture', 'createTexture');
    wrapSync(device, 'createBuffer', 'createBuffer');
    const queue = G.GPUQueue.prototype;
    wrapSync(queue, 'writeBuffer', 'writeBuffer');
    wrapSync(queue, 'writeTexture', 'writeTexture');
    wrapSync(queue, 'copyExternalImageToTexture', 'copyExternalImageToTexture');
    let canvasTexture = false;
    wrapSync(G.GPUCanvasContext.prototype, 'getCurrentTexture', 'getCurrentTexture', () => { once('canvasTexture'); canvasTexture = true; });
    wrapSync(queue, 'submit', 'submit', (self: any) => {
      once('firstSubmit');
      if (!canvasTexture) return;
      canvasTexture = false;
      canvasFrame(done => { self.onSubmittedWorkDone().then(done, done); });
    });
  }

  const getContext = HTMLCanvasElement.prototype.getContext;
  (HTMLCanvasElement.prototype as any).getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
    const start = now();
    const context = (getContext as any).call(this, type, ...rest);
    if (type === 'webgl2' || type === 'webgpu') { once(`${type}Context`, start); sync(`getContext ${type}`, now() - start); }
    return context;
  };
  const GL = G.WebGL2RenderingContext?.prototype;
  if (GL) {
    for (const name of ['compileShader', 'linkProgram', 'getShaderParameter', 'getProgramParameter', 'getShaderInfoLog',
      'getProgramInfoLog', 'getUniformLocation', 'getUniformBlockIndex', 'getAttribLocation', 'getActiveUniforms']) wrapSync(GL, name, name);
    for (const name of ['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D', 'compressedTexImage2D',
      'compressedTexSubImage2D', 'texStorage2D', 'texStorage3D', 'bufferData', 'bufferSubData', 'generateMipmap']) wrapSync(GL, name, name);
    wrapSync(GL, 'getExtension', 'getExtension', (_self, args, result) => { if (result && !rec.extensions.includes(args[0])) rec.extensions.push(args[0]); });
    // The framebuffer each context draws into: null is the canvas.
    const drawTarget = new WeakMap<object, unknown>();
    wrapSync(GL, 'bindFramebuffer', 'bindFramebuffer', (self, args) => {
      if (args[0] === 0x8d40 /* FRAMEBUFFER */ || args[0] === 0x8ca9 /* DRAW_FRAMEBUFFER */) drawTarget.set(self, args[1]);
    });
    const followed = new WeakSet<object>();
    const toCanvas = (self: any): void => {
      if (drawTarget.get(self) != null || followed.has(self)) return;
      // One fence per task: the frame's remaining commands are issued before the microtask runs.
      followed.add(self);
      queueMicrotask(() => {
        followed.delete(self);
        const fence = self.fenceSync(0x9117 /* SYNC_GPU_COMMANDS_COMPLETE */, 0);
        self.flush();
        canvasFrame(done => {
          const poll = (): void => {
            const status = self.clientWaitSync(fence, 0, 0);
            if (status === 0x911a /* ALREADY_SIGNALED */ || status === 0x911c /* CONDITION_SATISFIED */) { self.deleteSync(fence); done(); }
            else setTimeout(poll, 1);
          };
          poll();
        });
      });
    };
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements', 'clear', 'blitFramebuffer']) {
      wrapSync(GL, name, name, self => toCanvas(self));
    }
  }
}

/** The script the runner injects: the probe and the call with its options. */
export function probeScript(options: ProbeOptions): string {
  return `(${firstPictureProbe.toString()})(${JSON.stringify(options)});`;
}

/** One resource as the page's Resource Timing reports it, in page milliseconds. */
export interface Resource { name: string; initiatorType: string; startTime: number; responseEnd: number; transferSize: number }

/**
 * The loading rounds of a page's scripts: a round is the scripts whose fetches started before any script of the round
 * ended, so a script that could only be asked for once another arrived opens the next round. The document is not a
 * round. Resource Timing names no initiator, so this reads the order of the fetches; it agrees with the static
 * rounds of tools/check-package.ts when nothing else holds a fetch back.
 */
export function scriptRounds(resources: readonly Resource[]): Resource[][] {
  const scripts = resources.filter(r => r.initiatorType === 'script' || r.initiatorType === 'other' || r.initiatorType === 'link')
    .filter(r => /\.(m?js)(\?|$)/.test(r.name)).sort((a, b) => a.startTime - b.startTime);
  const rounds: Resource[][] = [];
  let firstEnd = Infinity;
  for (const r of scripts) {
    const round = rounds.at(-1);
    if (round !== undefined && r.startTime < firstEnd) { round.push(r); firstEnd = Math.min(firstEnd, r.responseEnd); continue; }
    rounds.push([r]);
    firstEnd = r.responseEnd;
  }
  return rounds;
}

/** An RGB image, 3 bytes per pixel. */
export interface Picture { width: number; height: number; rgb: Uint8Array }
/** A rectangle in the picture's pixels. */
export interface Region { x: number; y: number; width: number; height: number }

/**
 * Whether a picture shows something drawn in `region`: the share of its pixels that differ from `background` (the
 * page as it is before the canvas presents) by more than `tolerance` in some channel reaches `share`. A canvas that
 * has not presented is transparent and shows the background; a frame that only clears to another colour counts.
 */
export function hasContent(picture: Picture, region: Region, background: readonly [number, number, number], tolerance = 8, share = 0.01): boolean {
  const x0 = Math.max(0, Math.floor(region.x)), y0 = Math.max(0, Math.floor(region.y));
  const x1 = Math.min(picture.width, Math.ceil(region.x + region.width)), y1 = Math.min(picture.height, Math.ceil(region.y + region.height));
  let differing = 0, total = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * picture.width + x) * 3;
      total++;
      if (Math.abs(picture.rgb[o] - background[0]) > tolerance || Math.abs(picture.rgb[o + 1] - background[1]) > tolerance
        || Math.abs(picture.rgb[o + 2] - background[2]) > tolerance) differing++;
    }
  }
  return total > 0 && differing / total >= share;
}

/**
 * The share of the pixels of `region` that match `reference` (the page's settled picture, of the same size) within
 * `tolerance` in every channel: near 1 once the canvas shows its picture, even while it animates a little.
 */
export function matchShare(picture: Picture, reference: Picture, region: Region, tolerance = 24): number {
  if (picture.width !== reference.width || picture.height !== reference.height) return 0;
  const x0 = Math.max(0, Math.floor(region.x)), y0 = Math.max(0, Math.floor(region.y));
  const x1 = Math.min(picture.width, Math.ceil(region.x + region.width)), y1 = Math.min(picture.height, Math.ceil(region.y + region.height));
  let same = 0, total = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * picture.width + x) * 3;
      total++;
      if (Math.abs(picture.rgb[o] - reference.rgb[o]) <= tolerance && Math.abs(picture.rgb[o + 1] - reference.rgb[o + 1]) <= tolerance
        && Math.abs(picture.rgb[o + 2] - reference.rgb[o + 2]) <= tolerance) same++;
    }
  }
  return total > 0 ? same / total : 0;
}

/**
 * What a picture shows where the canvas is: 'picture' when it matches the settled picture (matchShare at least 0.9),
 * 'blank' when it shows only the page's background (the canvas has not presented), 'other' for anything else, such as
 * an opaque canvas still black.
 */
export function classify(picture: Picture, reference: Picture, region: Region, background: readonly [number, number, number]): 'picture' | 'blank' | 'other' {
  if (matchShare(picture, reference, region) >= 0.9) return 'picture';
  return hasContent(picture, region, background) ? 'other' : 'blank';
}

/** The median of the finite values, or null. */
export function median(values: readonly (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
