// zorzajs/video (src/video): when a frame is copied, the states, the refusals and what goes with the scene, on both backends over fakes and a video element of this file's.
// examples/video-texture-check holds the GPU side.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { TextureDesc } from '../../src/scene-contract/content-types.ts';
import { createVideoTexture } from '../../src/video/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

/** The parts of an HTMLVideoElement the engine reads, driven by the test. */
class FakeVideo {
  readyState = 4;
  videoWidth = 8;
  videoHeight = 6;
  currentTime = 0;
  paused = false;
  ended = false;
  readonly listeners = new Map<string, () => void>();
  callback: (() => void) | null = null;
  cancelled = 0;
  requests = 0;
  addEventListener(type: string, f: () => void): void { this.listeners.set(type, f); }
  removeEventListener(type: string, f: () => void): void { if (this.listeners.get(type) === f) this.listeners.delete(type); }
  requestVideoFrameCallback(f: () => void): number { this.callback = f; return ++this.requests; }
  cancelVideoFrameCallback(id: number): void { if (id === this.requests) { this.cancelled++; this.callback = null; } }
  /** Presents a frame: the registered callback runs once. */
  present(time = this.currentTime + 0.04): void {
    this.currentTime = time;
    const f = this.callback;
    this.callback = null;
    f?.();
  }
  fire(type: string): void { this.listeners.get(type)?.(); }
}

const frame = (width = 8, height = 6) => {
  const f = { displayWidth: width, displayHeight: height, closed: 0, close() { f.closed++; } };
  return f as unknown as VideoFrame & { closed: number };
};

const quad = buildMesh({ name: 'screen', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2], uvs: [0, 1, 1, 1, 1, 0] });
const picture = (usage: TextureDesc['usage'] = 'color', extra: object = {}): TextureDesc =>
  ({ usage, image: { width: 8, height: 6, data: new Uint8Array(8 * 6 * 4) }, ...extra }) as TextureDesc;
/** Texture 0 the picture a video replaces, 1 a view target. */
const content = (texture = picture()): SceneContent => ({
  textures: [texture, { usage: 'color', target: { width: 4, height: 4 } }],
  meshes: [quad], materials: [{ name: 'tv', unlit: true, colorTexture: 0 }], statics: [{ mesh: 0 }], lights: [],
});
const as = (video: FakeVideo): HTMLVideoElement => video as unknown as HTMLVideoElement;

for (const backend of ['webgpu', 'webgl2'] as const) {
  /** An engine over the backend's fake, the sizes and sources of what was copied, and the reports. */
  async function rig() {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const reports: string[] = [], copies: unknown[] = [];
    const engine = await createEngine(gpu !== null ? gpu.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas,
      { backend, tier: 'medium', fixedDt: 1 / 60, onError: (m) => reports.push(m) });
    let refuse: Error | null = null, armed = false;
    let picky: ((source: unknown) => void) | null = null;
    const copy = (source: unknown): void => {
      if (refuse !== null) throw refuse;
      picky?.(source);
      copies.push(source);
    };
    if (gpu !== null) {
      const queue = (gpu.device() as unknown as { queue: { copyExternalImageToTexture(s: { source: unknown }, d: { texture: { label?: string } }, e: unknown): void } }).queue;
      const real = queue.copyExternalImageToTexture?.bind(queue);
      queue.copyExternalImageToTexture = (s, d, e) => { if (d.texture.label === 'texture0' && armed) copy(s.source); else real(s, d, e); };
    } else {
      const context = gl!.gl as unknown as { texSubImage2D(...a: unknown[]): void };
      const real = context.texSubImage2D.bind(context);
      context.texSubImage2D = (...a) => { if (a.length === 7 && typeof a[6] === 'object' && !ArrayBuffer.isView(a[6])) copy(a[6]); else real(...a); };
    }
    /** A scene of the content, and a frame of it. */
    const made = async (texture?: TextureDesc) => {
      armed = false;
      const scene = await engine.createScene(content(texture));
      armed = true;
      const camera = engine.createCamera();
      let now = 0;
      return { scene, draw: () => engine.frame(scene, camera, now += 16) };
    };
    return {
      engine, reports, copies, gpu, made,
      refuseWith(e: Error | null): void { refuse = e; },
      /** Runs on every source; what it throws the copy throws. */
      refuseSome(f: (source: unknown) => void): void { picky = f; },
      close(): void { engine.destroy(); gpu?.restore(); },
    };
  }

  test(`${backend}: an element's frames are copied when presented and drawn, and only then`, async () => {
    const r = await rig();
    try {
      const video = new FakeVideo();
      video.paused = true;
      const { scene, draw } = await r.made();
      const bytes = r.engine.stats.textureBytes;
      r.copies.length = 0;
      const handle = createVideoTexture(r.engine, scene, 0, as(video));
      assert.deepEqual([handle.status, handle.uploads, r.copies.length], ['waiting', 0, 0], 'nothing before a frame');
      draw(); draw(); draw();
      assert.deepEqual([handle.status, handle.uploads], ['paused', 1], 'the paused first picture, once');
      video.paused = false;
      video.present();
      video.present();
      assert.equal(handle.uploads, 1, 'no copy between frames');
      draw(); draw();
      assert.deepEqual([handle.status, handle.uploads], ['playing', 2], 'two presented, one frame drawn');
      video.fire('seeked');
      draw();
      assert.equal(handle.uploads, 3);
      video.readyState = 1;
      video.present();
      draw();
      assert.equal(handle.uploads, 3, 'no current data, no copy');
      video.readyState = 4;
      draw();
      video.ended = true;
      assert.deepEqual([handle.uploads, handle.status], [4, 'ended']);
      const taken = frame();
      assert.throws(() => handle.push(taken), /push takes frames for 'frames' only/);
      assert.equal(taken.closed, 1);
      handle.destroy();
      handle.destroy();
      assert.deepEqual([video.cancelled, video.listeners.size, video.callback], [1, 0, null]);
      video.present();
      draw();
      assert.equal(handle.uploads, 4);
      // A second one, let go with the scene.
      const other = new FakeVideo();
      createVideoTexture(r.engine, scene, 0, as(other));
      scene.destroy();
      assert.deepEqual([other.cancelled, other.listeners.size], [1, 0]);
      assert.equal(r.engine.stats.textureBytes < bytes, true);
      assert.throws(() => createVideoTexture(r.engine, scene, 0, as(video)), /the scene was destroyed/);
      assert.equal(r.engine.stats.gpuErrors, 0);
      assert.deepEqual(r.gpu?.misuse ?? [], []);
      assert.deepEqual(r.reports, []);
    } finally { r.close(); }
  });

  test(`${backend}: a video that is not ready waits, and one of another size is scaled to the texture's`, async () => {
    const drawn: number[][] = [], modes: string[] = [];
    const had = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    class Scaled {
      readonly width: number;
      readonly height: number;
      constructor(width: number, height: number) { this.width = width; this.height = height; }
      getContext() {
        const ink = { globalCompositeOperation: 'source-over', drawImage: (_: unknown, ...at: number[]) => { drawn.push(at); modes.push(ink.globalCompositeOperation); } };
        return ink;
      }
    }
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = Scaled;
    const r = await rig();
    try {
      const video = new FakeVideo();
      video.readyState = 0;
      video.videoWidth = video.videoHeight = 0;
      const { scene, draw } = await r.made();
      const handle = createVideoTexture(r.engine, scene, 0, as(video));
      draw();
      assert.deepEqual([handle.status, handle.uploads], ['waiting', 0]);
      video.readyState = 4;
      video.videoWidth = 8;
      video.videoHeight = 6;
      video.fire('loadeddata');
      draw();
      assert.deepEqual([handle.uploads, r.copies.at(-1) === video, drawn.length], [1, true, 0]);
      video.videoWidth = 16;
      video.videoHeight = 9;
      video.fire('resize');
      draw();
      assert.deepEqual([handle.uploads, r.copies.at(-1) instanceof Scaled, drawn], [2, true, [[0, 0, 8, 6]]]);
      // In place of the canvas's last picture: a transparent frame must not show the one before through.
      assert.deepEqual(modes, ['copy']);
      scene.destroy();
    } finally {
      r.close();
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = had;
    }
  });

  test(`${backend}: another origin's video is refused once, and keeps the picture it had`, async () => {
    const r = await rig();
    try {
      const video = new FakeVideo();
      const { scene, draw } = await r.made();
      r.refuseWith(Object.assign(new Error('tainted'), { name: 'SecurityError' }));
      const handle = createVideoTexture(r.engine, scene, 0, as(video));
      draw();
      video.present();
      draw();
      assert.deepEqual([handle.status, handle.uploads], ['refused', 0]);
      assert.equal(r.reports.length, 1);
      assert.match(r.reports[0], /texture 0: the video is from another origin without CORS/);
      scene.destroy();
    } finally { r.close(); }
  });

  test(`${backend}: an element with no picture to hand over yet is tried at the next frame, without a report`, async () => {
    const r = await rig();
    try {
      const video = new FakeVideo();
      video.paused = true;
      const { scene, draw } = await r.made();
      // What Chrome throws for a video that has presented nothing, whatever its readyState says.
      r.refuseWith(Object.assign(new Error('no back resource'), { name: 'OperationError' }));
      const handle = createVideoTexture(r.engine, scene, 0, as(video));
      draw();
      assert.deepEqual([handle.status, handle.uploads], ['waiting', 0]);
      r.refuseWith(null);
      draw();
      assert.deepEqual([handle.status, handle.uploads, r.reports], ['paused', 1, []]);
      scene.destroy();
    } finally { r.close(); }
  });

  test(`${backend}: the latest pushed frame is copied at the next frame, and every frame is closed`, async () => {
    const r = await rig();
    try {
      const { scene, draw } = await r.made(picture('emissive', { mipmaps: false }));
      const handle = createVideoTexture(r.engine, scene, 0, 'frames');
      assert.equal(handle.status, 'waiting');
      const replaced = frame(), first = frame();
      handle.push(replaced);
      handle.push(first);
      assert.deepEqual([replaced.closed, first.closed, handle.uploads], [1, 0, 0]);
      r.copies.length = 0;
      draw(); draw();
      assert.deepEqual([handle.status, handle.uploads, first.closed, r.copies], ['playing', 1, 1, [first]]);
      r.refuseWith(new Error('the frame is closed'));
      const bad = frame();
      handle.push(bad);
      draw();
      assert.deepEqual([handle.uploads, bad.closed, r.reports.length], [1, 1, 1]);
      r.refuseWith(null);
      handle.push(frame());
      draw();
      assert.equal(handle.uploads, 2, 'another failure than a tainted source is tried again');
      const waiting = frame();
      handle.push(waiting);
      scene.destroy();
      assert.equal(waiting.closed, 1);
      const late = frame();
      assert.throws(() => handle.push(late), /destroyed/);
      assert.equal(late.closed, 1);
    } finally { r.close(); }
  });

  test(`${backend}: a browser that takes no video as a copy source gets the pictures through a canvas`, { skip: backend !== 'webgpu' }, async () => {
    const had = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    let made = 0, drawn = 0, tainted = false;
    class Through {
      readonly width: number;
      readonly height: number;
      constructor(width: number, height: number) { this.width = width; this.height = height; made++; }
      getContext() { return { globalCompositeOperation: 'source-over', drawImage: () => { drawn++; } }; }
    }
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = Through;
    const r = await rig();
    try {
      // What Firefox throws: the source is not one of the types its copy takes. The canvas of another origin's video is
      // refused as a tainted one is.
      const tried: unknown[] = [];
      r.refuseSome((source) => {
        tried.push(source);
        if (!(source instanceof Through)) throw new TypeError('source could not be converted');
        if (tainted) throw Object.assign(new Error('tainted'), { name: 'SecurityError' });
      });
      const video = new FakeVideo();
      const { scene, draw } = await r.made();
      r.copies.length = 0;
      const handle = createVideoTexture(r.engine, scene, 0, as(video));
      draw();
      video.present();
      draw(); draw();
      assert.deepEqual([handle.status, handle.uploads, made, drawn], ['playing', 2, 1, 2]);
      assert.deepEqual([tried.length, tried[0] === video, r.copies.every((c) => c instanceof Through)], [3, true, true], 'asked once, not at each frame');
      assert.deepEqual([r.reports, r.engine.stats.gpuErrors], [[], 0]);
      // A second texture of the engine does not ask again, with a pushed frame either.
      const second = createVideoTexture(r.engine, scene, 0, 'frames');
      handle.destroy();
      const pushed = frame();
      tried.length = 0;
      second.push(pushed);
      draw();
      assert.deepEqual([second.uploads, pushed.closed, tried.length, tried[0] instanceof Through], [1, 1, 1, true]);
      second.destroy();
      tainted = true;
      const other = createVideoTexture(r.engine, scene, 0, as(new FakeVideo()));
      draw(); draw();
      assert.deepEqual([other.status, other.uploads, r.reports.length], ['refused', 0, 1]);
      assert.match(r.reports[0], /texture 0: the video is from another origin without CORS/);
      scene.destroy();
    } finally {
      r.close();
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = had;
    }
  });

  test(`${backend}: what a video cannot write is refused`, async () => {
    const r = await rig();
    try {
      const { scene } = await r.made();
      const bad = (t: number, video: unknown, re: RegExp): void => assert.throws(() => createVideoTexture(r.engine, scene, t, video as 'frames'), re);
      bad(2, 'frames', /texture 2 is not a texture of the scene/);
      bad(1, 'frames', /must be an uncompressed sRGB picture/);
      bad(0, {}, /must be an HTMLVideoElement or 'frames'/);
      bad(0, { addEventListener() {} }, /no requestVideoFrameCallback/);
      scene.destroy();
      const linear = await r.engine.createScene({ ...content(picture('normal')), materials: [{ name: 'tv', unlit: true }] });
      assert.throws(() => createVideoTexture(r.engine, linear, 0, 'frames'), /must be an uncompressed sRGB picture/);
      linear.destroy();
    } finally { r.close(); }
  });
}
