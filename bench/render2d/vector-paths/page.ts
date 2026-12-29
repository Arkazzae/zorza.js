import { createEngine2D, createMesh } from '../../../src/2d/index.ts';
import { updatePathMesh } from '../../../src/2d/path-mesh.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { pixiFixture, vectorFixture } from './fixture.ts';

async function main() {
  const query = new URLSearchParams(location.search);
  const backend = query.get('backend'), mode = query.get('mode') ?? 'images';
  const workload = query.get('workload') ?? 'reuse', first = query.get('first') ?? 'zorza';
  const paints = Number(query.get('paints') ?? 32);
  if (!['images','cpu','gpu','smoke'].includes(mode) || !['reuse','edit'].includes(workload)
    || !['zorza','pixi'].includes(first) || !(mode === 'gpu' ? paints === 1 : paints === 8 || paints === 32)) {
    throw new Error('Invalid vector comparison');
  }
  if (backend !== 'webgpu' && backend !== 'webgl2') throw new Error('Invalid backend');
  const width = 448, height = 224;
  const left = document.createElement('canvas'), right = document.createElement('canvas');
  const errors: string[] = [];
  const measure = mode === 'gpu' || mode === 'smoke' ? (await import('../pixi-blocks/gpu.ts')).prepareGpu(backend === 'webgpu') : null;
  const devices: GPUDevice[] = [], renderers: string[] = [];
  const request = backend === 'webgpu' ? GPUAdapter.prototype.requestDevice : null;
  if (request) GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, options?: GPUDeviceDescriptor) {
    const info = this.info as GPUAdapterInfo & {isFallbackAdapter?:boolean};
    if ((info.isFallbackAdapter ?? (this as {isFallbackAdapter?:boolean}).isFallbackAdapter) !== false) {
      throw new Error('Unconfirmed adapter');
    }
    const device = await request.call(this,options);
    devices.push(device);
    renderers.push([info.vendor,info.architecture,info.device,info.description].filter(Boolean).join(' '));
    device.addEventListener('uncapturederror',e => errors.push((e as GPUUncapturedErrorEvent).error.message));
    void device.lost.then(info => { if (info.reason !== 'destroyed') errors.push(info.message); });
    return device;
  };
  const open = () => createEngine2D(left,{backend,onError:e => errors.push(e)});
  const early = first === 'zorza' ? await open() : null;
  const path = './pixi.min.mjs';
  const P = await import(path);
  // Pixi draws its gradient on a 2D canvas and uploads it. That canvas is on the CPU for the same reason as the ramp of
  // fixture.ts: under Chrome's Vulkan flags an accelerated one reads as zeros, and both renderers would draw black alike.
  const adapter = P.DOMAdapter.get();
  P.DOMAdapter.set({ ...adapter, createCanvas(width: number, height: number) {
    const canvas = adapter.createCanvas(width, height), context = canvas.getContext.bind(canvas);
    canvas.getContext = (id: string, options?: object) => context(id, id === '2d' ? { ...options, willReadFrequently: true } : options);
    return canvas;
  } });
  const renderer = backend === 'webgpu' ? new P.WebGPURenderer() : new P.WebGLRenderer();
  const context = backend === 'webgl2' ? right.getContext('webgl2',{alpha:false,antialias:false}) : undefined;
  if (context === null) throw new Error('Missing WebGL 2');
  await renderer.init({canvas:right,context,width,height,resolution:1,antialias:false,backgroundColor:0,backgroundAlpha:1});
  const engine = early ?? await open();
  const pixi = await pixiFixture();
  try {
    if (engine.backend !== backend || engine.stats.fallbackAdapter) throw new Error('Unexpected adapter');
    engine.resize(width,height,1);
    const camera = engine.createCamera({x:width/2,y:height/2});
    const z = vectorFixture();
    const {xy,indices} = z.capacity;
    const editable = createMesh({positions:new Float32Array(xy),colors:new Float32Array(2*xy),indices:new Uint32Array(indices)});
    const shapes = [...z.items.slice(0,3).map(createMesh),editable];
    updatePathMesh(editable,z.items[3]);
    const scene = engine.createScene({spriteCapacity:1,lineCapacity:0,shapes});
    await scene.ready;
    const differences: Record<string,unknown>[] = [];
    const canvases = first === 'zorza' ? [left,right] : [right,left];
    Object.assign(harness.stats,{backend,pixi:P.VERSION,checks,differences,errors,renderers,mode,workload,first});
    const update = (data:typeof z.items[number]) => updatePathMesh(editable,data);
    const submitZ = () => engine.render(scene,camera), submitP = () => renderer.render(pixi.stage);
    const drawZ = (edit:boolean) => z.draw(edit,update,submitZ);
    const drawP = (edit:boolean) => pixi.draw(edit,submitP);
    let original: Uint8ClampedArray | undefined;
    for (const [i,edit] of [false,false,true,true].entries()) {
      const before = shapes.reduce((n,m) => n + m.uploadWrites,0);
      drawZ(edit);
      const actual = readCanvas(left);
      const writes = shapes.reduce((n,m) => n + m.uploadWrites,0) - before;
      drawP(edit);
      const reference = readCanvas(right);
      const diff = diffImages(actual,reference,width);
      let polygons = 0, gradient = 0, curve = 0, maxRamp = 0, alpha = 0;
      const examples: string[] = [];
      for (let k = 0; k < actual.length; k += 4) {
        const x = (k/4)%width, y = Math.floor(k/4/width);
        if (actual[k+3] !== reference[k+3]) alpha++;
        const delta = Math.max(...[0,1,2].map(c => Math.abs(actual[k+c]-reference[k+c])));
        if (!delta) continue;
        if (x >= 288) {
          curve++;
          if (examples.length < 5) examples.push(x+','+y);
        } else if (y >= 136) {
          gradient++;
          maxRamp = Math.max(maxRamp,delta);
        } else polygons++;
      }
      // A picture that is black on both sides matches exactly, so each side has to show the gradient strip first: 256 x 48
      // pixels, black only in the first column of the ramp.
      const lit = (p:Uint8ClampedArray) => {
        let n = 0;
        for (let y = 144; y < 192; y++) for (let x = 16; x < 272; x++) if (p[4*(y*width+x)]) n++;
        return n;
      };
      const zorzaLit = lit(actual), pixiLit = lit(reference);
      check('lit '+i, zorzaLit >= 12000 && pixiLit >= 12000, {zorza:zorzaLit,pixi:pixiLit});
      differences.push({pixels:diff.pixels,polygons,gradient,maxRamp,curve,alpha,examples,at:diff.at});
      check('exact RGBA '+i,!diff.pixels && !alpha,{polygons,gradient,maxRamp,curve,alpha});
      if (i === 0) original = actual;
      else {
        const diff = diffImages(actual,original!,width);
        check('replay '+i, i === 2 ? diff.pixels > 0 : diff.pixels === 0,diff);
        check('uploads '+i,edit ? writes > 0 : writes === 0,{writes});
      }
      for (const [name,p] of [['zorza',actual],['pixi',reference]] as const) {
        const rgb = (x:number,y:number) => {
          const k = 4*(y*width+x);
          return p[k]*65536 + p[k+1]*256 + p[k+2];
        };
        const body = rgb(20,20), hole = rgb(48,48), frame = rgb(176,64), empty = rgb(200,64);
        const curve = rgb(352,112), tip = rgb(352,72), dark = rgb(48,160), light = rgb(240,160);
        check(name+' samples '+i,body === 0xffff && hole === 0 && frame === 0xffff00 && !empty &&
          curve === 0xff00ff && tip === (i === 2 ? 0xff00ff : 0) && dark > 0 && light > dark,
          {body,hole,frame,empty,curve,tip,dark,light});
      }
      document.querySelector('canvas')!.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(actual),width,height),0,0);
    }
    for (const [i,canvas] of canvases.entries()) {
      if (canvas.width !== width || canvas.height !== height) throw new Error('Canvas dimensions');
      if (backend === 'webgpu') {
        const config = (canvas.getContext('webgpu') as GPUCanvasContext | null)?.getConfiguration();
        if (devices.length !== 2 || devices[i] !== config?.device) throw new Error('Wrong device order '+i+' of '+devices.length+', actual '+devices.indexOf(config?.device!));
      } else {
        const gl = canvas.getContext('webgl2')!, debug = gl.getExtension('WEBGL_debug_renderer_info');
        renderers.push(debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? '') : '');
      }
    }
    if (!renderers[0] || renderers[0] !== renderers[1] || /swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i.test(renderers[0])) {
      throw new Error('Unmatched hardware');
    }
    const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
    const drain = () => Promise.all(devices.map(d => d.queue.onSubmittedWorkDone()));
    await drain();
    if (checks.some(c => !c.pass) || errors.length) throw new Error('Vector image preflight failed');
    const edit = workload === 'edit', zorza = () => drawZ(edit), other = () => drawP(edit);
    const warmup = 16, samples = 48;
    if (mode === 'smoke') {
      const supported = backend === 'webgpu' ? devices[0].features.has('timestamp-query')
        : canvases[0].getContext('webgl2')!.getExtension('EXT_disjoint_timer_query_webgl2');
      if (!supported) throw new Error('Missing GPU clock');
    }
    if (mode === 'gpu' && measure) {
      const window = await measure(canvases[0],devices[0],first === 'zorza' ? zorza : other,warmup,samples);
      harness.stats.gpu = {name:first,warmup,samples,paints:1,...window};
    } else if (mode === 'cpu' || mode === 'smoke') {
      const raw = [];
      const batch = (draw:() => void) => {
        const start = performance.now();
        for (let i=0; i<paints; i++) draw();
        return performance.now()-start;
      };
      for (let i=0; i<(mode === 'smoke' ? 2 : warmup+samples); i++) {
        await tick();
        const local = (first === 'zorza') === (i%2 === 0);
        const a = batch(local ? zorza : other), b = batch(local ? other : zorza);
        if (i >= warmup) raw.push({first:local ? 'zorza' : 'pixi',zorza:local ? a : b,pixi:local ? b : a});
      }
      if (mode === 'cpu') harness.stats.cpu = {raw,paints,warmup,samples};
    }
    await drain();
    // Even batch sizes and GPU windows must end at the initial pose.
    for (const [name,canvas,draw] of [['zorza',left,drawZ],['pixi',right,drawP]] as const) {
      draw(false);
      const rgba = readCanvas(canvas);
      check(name+' post-window RGBA',rgba.every((x,k) => x === original![k]),diffImages(rgba,original!,width));
    }
    const { glCount,gpuCounters } = await import('../pixi-compare/counters.ts');
    const counter = backend === 'webgpu' ? gpuCounters() : null;
    const count = (canvas:HTMLCanvasElement,draw:()=>void) =>
      counter ? counter(draw) : glCount(canvas.getContext('webgl2')!,draw);
    harness.stats.api = {zorza:count(left,zorza),pixi:count(right,other)};
    await drain();
    await tick();
    await tick();
    if (backend === 'webgl2') for (const c of canvases) {
      const gl = c.getContext('webgl2')!;
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) errors.push('WebGL error');
    }
    const {gpuErrors,lateCompiles} = engine.stats;
    check('engine errors',!errors.length && !gpuErrors && !lateCompiles,{count:errors.length,gpuErrors,lateCompiles});
  } finally {
    if (request) GPUAdapter.prototype.requestDevice = request;
    pixi.close();
    renderer.destroy();
    engine.destroy();
  }
}
main().then(() => {
  finishChecks();
  function frame() { harness.frame++; requestAnimationFrame(frame); }
  requestAnimationFrame(frame);
}).catch(e => fail(String(e.stack ?? e)));
