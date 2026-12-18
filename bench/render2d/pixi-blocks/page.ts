import { addMany2D, createEngine2D, type Backend, type Stats2D } from '../../../src/2d/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { glCount, gpuCounters, type Counts } from '../pixi-compare/counters.ts';
import { count, expected, half, height, motion, pixels, width } from './fixture.ts';
import { startFrames } from './frames.ts';

declare const PIXI_BLOCKS_GPU: boolean;
declare const PIXI_BLOCKS_FRAMES: boolean;
const names = ['addSprite', 'Sprite', 'addMany2D', 'ParticleContainer'] as const;
type Name = typeof names[number];
interface Row {
  name: Name;
  canvas: HTMLCanvasElement;
  frame(poses: Float64Array): void;
  verify(poses: Float64Array): void;
  close(): void;
  stats?: Stats2D;
}

// The runner supplies the selected Pixi distribution beside the page. These are the public calls we use.
interface Particle { x: number; y: number; rotation: number }
interface Sprite extends Particle { position: { set(x: number, y: number): void } }
interface Texture { destroy(source: boolean): void }
interface Stage { addChild(child: object): void; destroy(options: { children: boolean }): void }
interface Renderer {
  init(options: { canvas: HTMLCanvasElement; context?: WebGL2RenderingContext; width: number; height: number;
    resolution: number; antialias: boolean; backgroundColor: number; backgroundAlpha: number; powerPreference: GPUPowerPreference }): Promise<void>;
  render(stage: Stage): void;
  destroy(): void;
}
interface Pixi {
  VERSION: string;
  WebGPURenderer: new () => Renderer;
  WebGLRenderer: new () => Renderer;
  Container: new () => Stage;
  BufferImageSource: new (options: { resource: Uint8Array; width: number; height: number; format: string; scaleMode: string }) => object;
  Texture: new (options: { source: object }) => Texture;
  ParticleContainer: new (options: { texture: Texture; dynamicProperties: { position: boolean; rotation: boolean } }) =>
    { addParticle(particle: Particle): void };
  Particle: new (options: { texture: Texture; anchorX: number; anchorY: number }) => Particle;
  Sprite: new (options: { texture: Texture; anchor: number }) => Sprite;
}

function verifyPose(item: Particle, poses: Float64Array, i: number): void {
  if (item.x !== poses[3 * i] || item.y !== poses[3 * i + 1] || item.rotation !== poses[3 * i + 2]) {
    throw new Error('Incorrect pose at sprite ' + i);
  }
}

async function zorza(backend: Backend, many: boolean, errors: string[]): Promise<Row> {
  const canvas = document.createElement('canvas');
  const engine = await createEngine2D(canvas, { backend, powerPreference: 'high-performance', onError: message => errors.push(message) });
  try {
    if (engine.backend !== backend || engine.stats.fallbackAdapter) throw new Error('Unexpected Zorza backend or adapter');
    engine.resize(width, height, 1);
    const scene = engine.createScene({ spriteCapacity: count, lineCapacity: 0, clearColor: [0, 0, 0] });
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    const textures = pixels.map(data => engine.createTexture({ width: 6, height: 4, data: data.slice(), filter: 'nearest' }));
    const blocks = many ? textures.map(texture => addMany2D(scene, texture, half, { anchor: 0.5 })) : [];
    const sprites = many ? [] : Array.from({ length: count }, (_, i) =>
      scene.addSprite({ texture: textures[i < half ? 0 : 1], anchor: 0.5 }));
    await scene.ready;
    function objects(p: Float64Array): void {
      for (let i = 0; i < count; i++) {
        const sprite = sprites[i], j = 3 * i;
        sprite.x = p[j]; sprite.y = p[j + 1]; sprite.rotation = p[j + 2];
      }
    }
    function bulk(p: Float64Array): void {
      for (let k = 0; k < blocks.length; k++) {
        const block = blocks[k], out = block.poses;
        for (let j = 0, src = k * half * 3; j < half * 3; j += 3, src += 3) {
          out[j] = p[src]; out[j + 1] = p[src + 1]; out[j + 2] = p[src + 2];
        }
        block.changed();
      }
    }
    const update = many ? bulk : objects;
    const row: Row = {
      name: many ? 'addMany2D' : 'addSprite', canvas,
      frame(p) { update(p); engine.render(scene, camera); },
      verify(p) {
        if (engine.stats.visibleItems !== count) throw new Error('Incorrect visible count in Zorza');
        for (let i = 0; i < sprites.length; i++) verifyPose(sprites[i], p, i);
        for (const [k, block] of blocks.entries()) {
          for (let i = 0; i < block.poses.length; i++) {
            if (block.poses[i] !== p[k * half * 3 + i]) throw new Error('Incorrect pose in a sprite block');
          }
        }
      },
      close() { engine.destroy(); },
    };
    if (typeof PIXI_BLOCKS_FRAMES !== 'undefined' && PIXI_BLOCKS_FRAMES) row.stats = engine.stats;
    return row;
  } catch (error) {
    engine.destroy();
    throw error;
  }
}

async function pixi(P: Pixi, backend: Backend, many: boolean): Promise<Row> {
  const canvas = document.createElement('canvas');
  const renderer = backend === 'webgpu' ? new P.WebGPURenderer() : new P.WebGLRenderer();
  const context = backend === 'webgl2' ? canvas.getContext('webgl2', { alpha: false, antialias: false, powerPreference: 'high-performance' }) : undefined;
  if (context === null) throw new Error('Pixi could not open WebGL 2');
  await renderer.init({ canvas, context, width, height, resolution: 1, antialias: false, backgroundColor: 0,
    backgroundAlpha: 1, powerPreference: 'high-performance' });
  const stage = new P.Container(), sprites: Sprite[] = [], particles: Particle[] = [], textures: Texture[] = [];
  function close(): void {
    stage.destroy({ children: true });
    for (const texture of textures) texture.destroy(true);
    renderer.destroy();
  }
  try {
    for (const data of pixels) {
      const texture = new P.Texture({ source: new P.BufferImageSource({
        resource: data.slice(), width: 6, height: 4, format: 'rgba8unorm', scaleMode: 'nearest',
      }) });
      textures.push(texture);
      if (many) {
        const group = new P.ParticleContainer({ texture, dynamicProperties: { position: true, rotation: true } });
        stage.addChild(group);
        for (let i = 0; i < half; i++) {
          const particle = new P.Particle({ texture, anchorX: 0.5, anchorY: 0.5 });
          group.addParticle(particle);
          particles.push(particle);
        }
      } else {
        for (let i = 0; i < half; i++) {
          const sprite = new P.Sprite({ texture, anchor: 0.5 });
          stage.addChild(sprite);
          sprites.push(sprite);
        }
      }
    }
    function objects(p: Float64Array): void {
      for (let i = 0; i < count; i++) {
        const sprite = sprites[i], j = 3 * i;
        sprite.position.set(p[j], p[j + 1]); sprite.rotation = p[j + 2];
      }
    }
    function bulk(p: Float64Array): void {
      for (let i = 0; i < count; i++) {
        const particle = particles[i], j = 3 * i;
        particle.x = p[j]; particle.y = p[j + 1]; particle.rotation = p[j + 2];
      }
    }
    const update = many ? bulk : objects, list = many ? particles : sprites;
    return {
      name: many ? 'ParticleContainer' : 'Sprite', canvas,
      frame(p) { update(p); renderer.render(stage); },
      verify(p) { for (let i = 0; i < count; i++) verifyPose(list[i], p, i); },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

const software = /swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i;

// Identify the adapter of the actual device behind each row, before timing starts.
async function openRows(P: Pixi, backend: Backend, order: number, rows: Row[], errors: string[], devices: GPUDevice[], poses: Float64Array[]): Promise<string[]> {
  const identities: string[] = [];
  const request = backend === 'webgpu' ? GPUAdapter.prototype.requestDevice : undefined;
  if (request) {
    GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, options?: GPUDeviceDescriptor) {
      const info = this.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
      const fallback = info?.isFallbackAdapter ?? (this as { isFallbackAdapter?: boolean }).isFallbackAdapter;
      const name = [info?.vendor, info?.architecture, info?.device, info?.description].filter(Boolean).join(' ');
      if (!name || fallback !== false || software.test(name)) throw new Error('Unconfirmed hardware WebGPU adapter ' + name);
      const device = await request.call(this, options);
      identities.push(name);
      devices.push(device);
      device.addEventListener('uncapturederror', e => errors.push((e as GPUUncapturedErrorEvent).error.message));
      void device.lost.then(info => { if (info.reason !== 'destroyed') errors.push('WebGPU device lost ' + info.message); });
      return device;
    };
  }
  try {
    for (let i = 0; i < names.length; i++) {
      const variant = (i + order) % names.length;
      const measureFrames = typeof PIXI_BLOCKS_FRAMES !== 'undefined' && PIXI_BLOCKS_FRAMES && !i ? startFrames(backend === 'webgpu') : null;
      const row = variant % 2 ? await pixi(P, backend, variant >= 2) : await zorza(backend, variant >= 2, errors);
      rows.push(row);
      if (measureFrames) harness.stats.frames = await measureFrames(row, poses);
      if (backend === 'webgpu') {
        if (!row.canvas.getContext('webgpu') || devices.length !== rows.length) throw new Error('Expected one WebGPU device per row');
      } else {
        const gl = row.canvas.getContext('webgl2');
        if (!gl || gl.isContextLost()) throw new Error('Expected a live WebGL 2 context');
        const lost = () => errors.push(row.name + ' lost its WebGL context');
        row.canvas.addEventListener('webglcontextlost', lost);
        // A renderer may deliberately lose its own context in destroy().
        const close = row.close;
        row.close = () => {
          row.canvas.removeEventListener('webglcontextlost', lost);
          close();
        };
        const debug = gl.getExtension('WEBGL_debug_renderer_info');
        const name = String(gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER) ?? '');
        if (!name || software.test(name)) throw new Error('Unexpected WebGL renderer ' + name);
        identities.push(name);
      }
    }
  } finally {
    if (request) GPUAdapter.prototype.requestDevice = request;
  }
  if (new Set(identities).size !== 1) throw new Error('The renderers used different adapters ' + identities.join(', '));
  return identities;
}

function compare(name: string, a: Uint8ClampedArray, b: Uint8ClampedArray): void {
  if (a.length !== width * height * 4 || a.length !== b.length) throw new Error('Unexpected readback size');
  const diff = diffImages(a, b, width);
  let alphaDiff = 0;
  for (let i = 3; i < a.length; i += 4) if (a[i] !== b[i]) alphaDiff++;
  check(name, diff.pixels === 0 && alphaDiff === 0, { ...diff, alphaDiff });
}

function proof(t: number, poses: Float64Array, rows: Row[], sheet: CanvasRenderingContext2D): Uint8ClampedArray {
  const reference = expected(poses);
  let first: Uint8ClampedArray | undefined;
  for (const [i, row] of rows.entries()) {
    row.frame(poses);
    row.verify(poses);
    const { canvas, name } = row;
    if (canvas.width !== width || canvas.height !== height) throw new Error('Unexpected canvas dimensions');
    const image = readCanvas(canvas);
    compare(name + ' CPU RGB ' + t, reference, image);
    if (first) compare(name + ' vs addSprite RGB ' + t, first, image);
    else first = image;
    sheet.drawImage(canvas, (i % 2) * width / 2, Math.floor(i / 2) * height / 2, width / 2, height / 2);
  }
  return first!;
}

const warmup = 16, samples = 48, paints = 4;
const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const ordered = (values: number[]) => values.slice().sort((a, b) => a - b);
function median(values: number[]): number {
  const sorted = ordered(values), middle = sorted.length / 2;
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

async function measure(rows: Row[], poses: Float64Array[], order: number) {
  const raw: { order: Name[]; ms: Record<Name, number> }[] = [];
  for (let n = 0; n < warmup + samples; n++) {
    await tick();
    const shift = (order + (n >> 1)) % rows.length;
    const turn = rows.slice(shift).concat(rows.slice(0, shift));
    if (n & 1) turn.reverse();
    const ms = {} as Record<Name, number>;
    for (const row of turn) {
      const start = performance.now();
      for (let j = 0; j < paints; j++) row.frame(poses[(n * paints + j) % poses.length]);
      ms[row.name] = (performance.now() - start) / paints;
      if (!(ms[row.name] > 0)) throw new Error('Insufficient timer resolution');
    }
    if (n >= warmup) raw.push({ order: turn.map(row => row.name), ms });
  }
  const times = names.map(name => {
    const values = ordered(raw.map(row => row.ms[name]));
    return { name, medianMs: median(values), p95Ms: values[Math.ceil(0.95 * values.length) - 1] };
  });
  const rivals = [['addSprite', 'Sprite'], ['addMany2D', 'ParticleContainer']] as const;
  const pairs = rivals.map(([z, p]) => {
    const delta = raw.map(({ ms }) => ms[z] - ms[p]);
    return { z, p, medianDeltaMs: median(delta), wins: delta.filter(x => x < 0).length,
      ties: delta.filter(x => x === 0).length, medianRatio: median(raw.map(({ ms }) => ms[z] / ms[p])) };
  });
  return { raw, times, pairs };
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const backend = params.get('backend') ?? 'webgpu', angles = params.get('angles') ?? 'repeat';
  const version = params.get('pixi') ?? '8.22.0', offset = params.get('order') ?? '0';
  if (backend !== 'webgpu' && backend !== 'webgl2') throw new Error('Unknown backend ' + backend);
  if (angles !== 'repeat' && angles !== 'unique' && angles !== 'mixed') throw new Error('Unknown angles ' + angles);
  if (version !== '8.22.0' && version !== '8.23.0') throw new Error('Unknown Pixi version ' + version);
  if (!/^[0-3]$/.test(offset)) throw new Error('Invalid order ' + offset);
  const order = Number(offset), modulePath = './pixi.min.mjs';
  const gpu = typeof PIXI_BLOCKS_GPU !== 'undefined' && PIXI_BLOCKS_GPU
    ? (await import('./gpu.ts')).prepareGpu(backend === 'webgpu') : null;
  const P: Pixi = await import(modulePath);
  if (P.VERSION !== version) throw new Error('Expected Pixi ' + version + ', got ' + P.VERSION);
  const sheet = document.querySelector('canvas')!.getContext('2d')!;
  const rows: Row[] = [], errors: string[] = [], devices: GPUDevice[] = [];
  const poses = motion(angles), stats = harness.stats;
  Object.assign(stats, { backend, angles, order, pixi: P.VERSION, N: count, W: width, H: height,
    warmup, samples, paints, checks, errors });
  try {
    stats.renderers = await openRows(P, backend, order, rows, errors, devices, poses);
    // Keep the comparison image and proof reference independent of the launch order.
    rows.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
    const before = proof(30, poses[30], rows, sheet), after = proof(31, poses[31], rows, sheet);
    const changed = diffImages(before, after, width).pixels;
    check('motion', changed > 0, { changed });
    if (checks.some(c => !c.pass)) return;
    if (typeof PIXI_BLOCKS_FRAMES !== 'undefined' && PIXI_BLOCKS_FRAMES) {
      stats.paints = 1;
      stats.samples = 120;
    } else if (gpu) {
      const row = rows[order];
      await Promise.all(devices.map(device => device.queue.onSubmittedWorkDone()));
      stats.paints = 1;
      stats.gpu = { name: row.name, ...await gpu(row.canvas, devices[0], n => row.frame(poses[n % poses.length]), warmup, samples) };
    } else Object.assign(stats, await measure(rows, poses, order));
    proof(0, poses[0], rows, sheet);
    // Count one separate moving frame. Timing excludes readbacks and instrumentation.
    const counter = backend === 'webgpu' ? gpuCounters() : null;
    const api: Partial<Record<Name, Counts>> = {};
    for (const row of rows) {
      const draw = () => row.frame(poses[1]);
      const work = counter ? counter(draw) : glCount(row.canvas.getContext('webgl2')!, draw);
      api[row.name] = work;
      check(row.name + ' draws', work.draws > 0, { ...work });
    }
    stats.api = api;
    await Promise.all(devices.map(device => device.queue.onSubmittedWorkDone()));
    await tick();
    await tick();
    if (backend === 'webgl2') {
      for (const row of rows) {
        if (row.canvas.getContext('webgl2')?.isContextLost() !== false) errors.push(row.name + ' has no live WebGL context');
      }
    }
    check('no validation errors', errors.length === 0, { errors: errors.join('\n') });
  } finally {
    for (const row of rows) row.close();
  }
}

main().then(() => {
  finishChecks();
  function loop(): void { harness.frame++; requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
}).catch(error => fail(String(error?.stack ?? error)));
