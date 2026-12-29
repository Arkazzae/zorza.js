// Video textures (zorzajs/video) on a GPU, with videos the page makes itself: a canvas stream (frames arrive, a
// pause stops the copies, the stream changes size, the picture has mips), a recording of that canvas (seek while
// paused, the end), pushed VideoFrames, and the textures going with the scene. On WebGPU also the way round through a
// canvas for a browser whose queue takes no video (Firefox), forced here, against the direct copy.
// node tools/build.ts && node tools/gpu-pass.ts --only video-texture-check --frames 3
import { createEngine, type Scene, type SceneContent } from '../../src/index.ts';
import { createVideoTexture, type VideoTexture } from '../../src/video/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 300, height = 100;

/** Top left, top right, bottom left, bottom right. */
type Corners = readonly [string, string, string, string];
const FIRST: Corners = ['#e02020', '#20e020', '#2020e0', '#e0e020'];
const SECOND: Corners = ['#20e0e0', '#e020e0', '#404040', '#f0f0f0'];
const rgb = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

const source = document.createElement('canvas');
source.width = source.height = 128;
// A CPU canvas: its stream's frames are plain memory, which Chrome on Linux with Vulkan can hand on; a GPU canvas's
// stream loses its GPU process there, with no engine code running.
const ink = source.getContext('2d', { willReadFrequently: true })!;
function paint(corners: Corners): void {
  const w = source.width / 2, h = source.height / 2;
  corners.forEach((color, i) => { ink.fillStyle = color; ink.fillRect((i % 2) * w, Math.floor(i / 2) * h, w, h); });
}

/** Nothing between a texel and the screen, and the three quads filling it. */
const PLAIN = { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0, taa: false, fxaa: false } as const;
const VIEW = { projection: 'orthographic', height: 1, position: [0, 0, 3], target: [0, 0, 0] } as const;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
/** Repaints until `ready` holds, for at most 3 s: a canvas stream sends a frame when the canvas is drawn. */
async function until(ready: () => boolean, draw: () => void, corners?: Corners): Promise<boolean> {
  for (let i = 0; i < 100 && !ready(); i++) {
    if (corners) paint(corners);
    await sleep(30);
    draw();
  }
  return ready();
}

/** A quad 1 wide at x, the texture's first row at its top. */
const quad = (name: string, x: number, material: number, half = 0.5) => buildMesh({
  name, positions: [x - half, -half, 0, x + half, -half, 0, x + half, half, 0, x - half, half, 0],
  indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0], material,
});

/** A picture to show before a video's first frame: black, 128 × 128. */
const blank = () => ({ width: 128, height: 128, data: new Uint8Array(128 * 128 * 4) });

/** The stream's picture at x −1, the recording's at 0, the pushed frames' at 1, and the stream again 4 pixels wide. */
const content: SceneContent = {
  textures: [
    { name: 'stream', usage: 'color', image: blank() },
    { name: 'recording', usage: 'color', image: blank() },
    { name: 'frames', usage: 'color', image: blank(), mipmaps: false },
  ],
  materials: [0, 1, 2].map((k) => ({ name: `screen${k}`, unlit: true, colorTexture: k })),
  meshes: [quad('a', -1, 0), quad('b', 0, 1), quad('c', 1, 2), quad('far', -0.5, 0, 0.04)],
  statics: [{ mesh: 0 }, { mesh: 1 }, { mesh: 2 }, { mesh: 3, position: [0, 0.45, 0.1] }],
};

function video(): HTMLVideoElement {
  const element = document.createElement('video');
  element.muted = true;
  element.playsInline = true;
  return element;
}

/** Half a second of the first picture, then half a second of the second, as a seekable recording. */
async function record(): Promise<Blob> {
  paint(FIRST);
  const stream = source.captureStream(30), recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 4_000_000 });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => chunks.push(e.data);
  const stopped = new Promise((done) => { recorder.onstop = done; });
  recorder.start();
  for (const corners of [FIRST, SECOND]) for (let i = 0; i < 16; i++) { paint(corners); await sleep(33); }
  recorder.stop();
  await stopped;
  for (const track of stream.getTracks()) track.stop();
  return new Blob(chunks, { type: 'video/webm' });
}

/** 128 × 128 of smooth colour that differs top from bottom and left from right. */
function gradient(): VideoFrame {
  const data = new Uint8Array(128 * 128 * 4);
  for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) data.set([x * 2, y * 2, 255 - x - y, 255], (y * 128 + x) * 4);
  return new VideoFrame(data, { format: 'RGBA', codedWidth: 128, codedHeight: 128, timestamp: 0 });
}

/** Whether all of the 5 × 5 pixels around (x, y) are within 6 of it. */
function even(p: Uint8ClampedArray, x: number, y: number): boolean {
  const at = (y * width + x) * 4;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) for (let k = 0; k < 3; k++) {
    if (Math.abs(p[at + (dy * width + dx) * 4 + k] - p[at + k]) > 6) return false;
  }
  return true;
}

/**
 * The largest difference between the two pictures: over the whole frame's column, and over the recording's away from
 * colour edges, where its halved chroma is filtered up differently by a canvas and by the copy.
 */
function apart(a: Uint8ClampedArray, b: Uint8ClampedArray): { frame: number; recording: number; compared: number } {
  const most = { frame: 0, recording: 0, compared: 0 };
  for (let y = 2; y < height - 2; y++) for (let x = 100; x < width; x++) {
    const recording = x < 200;
    if (recording && !even(a, x, y)) continue;
    const at = (y * width + x) * 4, column = recording ? 'recording' : 'frame';
    if (recording) most.compared++;
    for (let k = 0; k < 3; k++) most[column] = Math.max(most[column], Math.abs(a[at + k] - b[at + k]));
  }
  return most;
}

/** The recording and a frame as one engine draws them, copied directly or, with `refuse`, round through a canvas. */
async function drawn(recorded: HTMLVideoElement, refuse: boolean): Promise<{ pixels: Uint8ClampedArray; refusals: number; canvases: number; gpuErrors: number }> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  // An engine of its own: one that was refused once goes through the canvas for good.
  const engine = await createEngine(canvas, { tier: 'medium', backend: 'webgpu', fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, PLAIN);
  const camera = engine.createCamera(VIEW);
  const real = GPUQueue.prototype.copyExternalImageToTexture;
  let refusals = 0, canvases = 0;
  GPUQueue.prototype.copyExternalImageToTexture = function (from, to, size) {
    const kind = from.source.constructor.name;
    if (refuse && (kind === 'HTMLVideoElement' || kind === 'VideoFrame')) {
      refusals++;
      throw new TypeError('refused by the check');
    }
    if (kind === 'OffscreenCanvas') canvases++;
    Reflect.apply(real, this, [from, to, size]);
  };
  try {
    const scene = await engine.createScene(content);
    const stored = createVideoTexture(engine, scene, 1, recorded), pushed = createVideoTexture(engine, scene, 2, 'frames');
    pushed.push(gradient());
    await until(() => stored.uploads > 0 && pushed.uploads > 0, () => engine.frame(scene, camera, 0));
    engine.frame(scene, camera, 0);
    return { pixels: readCanvas(canvas), refusals, canvases, gpuErrors: engine.stats.gpuErrors };
  } finally {
    GPUQueue.prototype.copyExternalImageToTexture = real;
    engine.destroy();
  }
}

async function run(): Promise<void> {
  const canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.width = width; canvas.height = height;
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  harness.stats.backend = engine.backend;
  Object.assign(engine.post, PLAIN);
  const camera = engine.createCamera(VIEW);

  const recorded = video();
  recorded.src = URL.createObjectURL(await record());
  await new Promise((done) => recorded.addEventListener('loadeddata', done, { once: true }));
  const live = video();
  paint(FIRST);
  const stream = source.captureStream(30);
  live.srcObject = stream;
  const named = new Promise((done) => live.addEventListener('loadedmetadata', done, { once: true }));
  await Promise.all([live.play(), named]);

  /** A scene whose three textures follow the stream, the recording and pushed frames. */
  const made = async (): Promise<{ scene: Scene; videos: VideoTexture[] }> => {
    const scene = await engine.createScene(content);
    return { scene, videos: [live, recorded, 'frames' as const].map((v, k) => createVideoTexture(engine, scene, k, v)) };
  };
  (await made()).scene.destroy();
  const before = engine.stats.textureBytes;
  const { scene, videos: [moving, stored, pushed] } = await made();

  const draw = (): void => engine.frame(scene, camera, 0);
  /** Whether the picture at column k holds `corners`. */
  const shows = (k: number, corners: Corners): { ok: boolean; got: string } => {
    engine.frame(scene, camera, 0);
    const pixels = readCanvas(canvas);
    const got = [0, 1, 2, 3].map((i) => {
      const x = k * 100 + 25 + (i % 2) * 50, y = 25 + Math.floor(i / 2) * 50, at = (y * width + x) * 4;
      return [pixels[at], pixels[at + 1], pixels[at + 2]];
    });
    // Video codecs round and shift colours a little.
    return { ok: got.every((c, i) => c.every((v, j) => Math.abs(v - rgb(corners[i])[j]) <= 24)), got: got.map((c) => c.join(' ')).join(', ') };
  };
  const report = (name: string, handle: VideoTexture, k: number, corners: Corners, extra = true): void => {
    const seen = shows(k, corners);
    check(name, seen.ok && extra && engine.stats.gpuErrors === 0, { got: seen.got, status: handle.status, uploads: handle.uploads, gpuErrors: engine.stats.gpuErrors });
  };

  await until(() => stored.uploads > 0, draw);
  report('a recording that has not played shows its first frame', stored, 1, FIRST);
  await until(() => moving.uploads >= 2, draw, FIRST);
  report('a stream is copied, upright and in its own colours', moving, 0, FIRST, moving.status === 'playing');
  const counted = moving.uploads;
  await until(() => moving.uploads > counted + 2, draw, SECOND);
  report('its new frames are copied as they arrive', moving, 0, SECOND, moving.uploads > counted);

  live.pause();
  await sleep(150);
  draw();
  const held = moving.uploads;
  for (let i = 0; i < 10; i++) { paint(FIRST); await sleep(30); draw(); }
  report('a paused video is not copied', moving, 0, SECOND, moving.uploads === held && moving.status === 'paused');

  await live.play();
  source.width = source.height = 64;
  await until(() => live.videoWidth === 64 && moving.uploads > held + 2, draw, FIRST);
  report('a stream of another size is scaled into the texture', moving, 0, FIRST, live.videoWidth === 64);

  recorded.pause();
  const seek = async (time: number): Promise<void> => {
    const done = new Promise((resolve) => recorded.addEventListener('seeked', resolve, { once: true }));
    const uploads = stored.uploads;
    recorded.currentTime = time;
    await done;
    await until(() => stored.uploads > uploads, draw);
  };
  await seek(0.8);
  report('a seek while paused copies the frame sought', stored, 1, SECOND, stored.status === 'paused');
  await seek(0.2);
  report('and back', stored, 1, FIRST);
  recorded.playbackRate = 4;
  await recorded.play();
  await until(() => recorded.ended, draw);
  await sleep(100);
  report('an ended video keeps its last frame', stored, 1, SECOND, stored.status === 'ended');

  const unpushed = pushed.status;
  paint(FIRST);
  const frame = new VideoFrame(source, { timestamp: 0 });
  pushed.push(frame);
  draw();
  report('a pushed VideoFrame is copied and closed', pushed, 2, FIRST, unpushed === 'waiting' && frame.format === null);

  // A checkerboard minified to 4 pixels: the mips average it to grey, half the light, where level 0 alone would alias.
  source.width = source.height = 128;
  const board = (): void => {
    for (let y = 0; y < 128; y += 4) for (let x = 0; x < 128; x += 4) { ink.fillStyle = (x + y) % 8 ? '#000' : '#fff'; ink.fillRect(x, y, 4, 4); }
  };
  const uploads = moving.uploads;
  for (let i = 0; i < 100 && (live.videoWidth !== 128 || moving.uploads < uploads + 4); i++) { board(); await sleep(30); draw(); }
  engine.frame(scene, camera, 0);
  const small = readCanvas(canvas);
  const at = (Math.round(height * 0.05) * width + 100) * 4;
  check('minified, the video reads its mips', Math.abs(small[at] - 188) <= 20, { got: small[at], want: 188 });

  if (backend === 'webgpu') {
    const direct = await drawn(recorded, false), round = await drawn(recorded, true);
    const most = apart(direct.pixels, round.pixels);
    const gpuErrors = direct.gpuErrors + round.gpuErrors;
    const same = most.frame <= 2 && most.recording <= 2 && most.compared > 2000;
    check('a queue that takes no video gets it through a canvas, the same picture', same && round.canvases >= 2 && gpuErrors === 0,
      { ...most, refusals: round.refusals, canvases: round.canvases, directCanvases: direct.canvases, gpuErrors });
  }

  scene.destroy();
  check('textures go with the scene', engine.stats.textureBytes === before, { textures: engine.stats.textureBytes, before });
  const uploadsAfter = moving.uploads;
  for (let i = 0; i < 5; i++) { paint(SECOND); await sleep(40); }
  check('a destroyed scene copies nothing', moving.uploads === uploadsAfter && engine.stats.gpuErrors === 0, { uploads: moving.uploads, before: uploadsAfter });

  // Kept on screen for the screenshot.
  paint(FIRST);
  const { scene: shown, videos } = await made();
  videos[2].push(new VideoFrame(source, { timestamp: 1 }));
  for (let i = 0; i < 6; i++) { paint(FIRST); await sleep(40); engine.frame(shown, camera, 0); }
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { engine.frame(shown, camera, ++harness.frame * 16); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch((error: unknown) => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
