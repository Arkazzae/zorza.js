// zorzajs/readback on a GPU: the canvas read equals what the canvas shows (at a width whose rows need padding), a rect,
// several reads in flight each with its own frame, a cancelled read, a view target's floats the right way up, and the
// frame's depth (WebGPU) or its refusal (WebGL 2).
// node tools/build.ts && node tools/gpu-pass.ts --only readback-check --frames 3
import { createEngine, type Camera, type SceneContent } from '../../src/index.ts';
import { createReadback, type ReadbackResult } from '../../src/readback/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
/** 131 pixels are 524 bytes a row: not a multiple of the 256 a WebGPU copy pads to. */
const width = 131, height = 74;

/** A quad from (x0, y0) to (x1, y1) at depth z. */
const quad = (name: string, x0: number, y0: number, x1: number, y1: number, z: number, material: number) => buildMesh({
  name, positions: [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z], indices: [0, 1, 2, 0, 2, 3], material,
});

/** Red top left, green top right, blue bottom left, nothing bottom right, over an orthographic view 2 high. */
const content: SceneContent = {
  textures: [{ usage: 'color', target: { width: 37, height: 23 } }],
  materials: [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((color, i) => ({ name: `m${i}`, unlit: true, color: color as [number, number, number] })),
  meshes: [quad('red', -1.5, 0, 0, 1, 0, 0), quad('green', 0, 0, 1.5, 1, 1, 1), quad('blue', -1.5, -1, 0, 0, 0, 2)],
  statics: [{ mesh: 0 }, { mesh: 1 }, { mesh: 2 }],
} as SceneContent;

const at = (read: ReadbackResult, x: number, y: number): number[] => Array.from(read.data.slice((y * read.width + x) * 4, (y * read.width + x) * 4 + 4));
const near = (a: readonly number[], b: readonly number[], tolerance: number): boolean => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function run(): Promise<void> {
  const canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.width = width; canvas.height = height;
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  harness.stats.backend = engine.backend;
  Object.assign(engine.post, { autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0, taa: false, fxaa: false });
  const camera: Camera = engine.createCamera({ projection: 'orthographic', height: 2, position: [0, 0, 3], target: [0, 0, 0], near: 1, far: 5 });
  const scene = await engine.createScene(content);
  scene.clearColor.set([0, 0, 0]);
  const readback = createReadback(engine, scene);
  let now = 0;
  const draw = (): void => engine.frame(scene, camera, now += 16);
  draw(); draw();

  /** A read and the picture of the frame that served it. */
  const framed = async (read: Promise<ReadbackResult>, frames = 1): Promise<{ got: ReadbackResult; shown: Uint8ClampedArray }> => {
    for (let i = 1; i < frames; i++) { draw(); await new Promise((done) => setTimeout(done, 100)); }
    draw();
    const shown = readCanvas(canvas);
    return { got: await read, shown };
  };

  const full = await framed(readback.read());
  {
    const { got, shown } = full;
    const diff = diffImages(new Uint8ClampedArray(got.data as Uint8Array), shown, width, 1);
    check('the canvas read is what the canvas shows', got.width === width && got.height === height && got.format === 'rgba8unorm' && diff.pixels === 0,
      { width: got.width, height: got.height, format: got.format, differing: diff.pixels, first: diff.at });
    const corners = [at(got, 10, 10), at(got, width - 20, 10), at(got, 10, height - 10), at(got, width - 20, height - 10)];
    check('rows run from the top, channels as red, green, blue',
      near(corners[0], [255, 0, 0, 255], 2) && near(corners[1], [0, 255, 0, 255], 2) && near(corners[2], [0, 0, 255, 255], 2) && near(corners[3], [0, 0, 0, 255], 2),
      { corners: corners.map((c) => c.join(' ')).join(', ') });
  }

  {
    const { got } = await framed(readback.read({ rect: { x: 60, y: 30, width: 9, height: 13 } }));
    let wrong = 0;
    for (let y = 0; y < 13; y++) for (let x = 0; x < 9; x++) if (!near(at(got, x, y), at(full.got, 60 + x, 30 + y), 1)) wrong++;
    check('a rect is that part of the picture', got.width === 9 && got.height === 13 && wrong === 0, { width: got.width, height: got.height, wrong });
  }

  {
    // Three reads, each asked for before the frame that serves it, the camera moved between: none waited for.
    const reads: Promise<ReadbackResult>[] = [];
    for (const x of [0, 0.5, -0.5]) {
      lookAt(camera, x, 0, 3, x, 0, 0);
      reads.push(readback.read());
      await new Promise((done) => setTimeout(done, 20));
      draw();
    }
    lookAt(camera, 0, 0, 3, 0, 0, 0);
    const [a, b, c] = await Promise.all(reads);
    // Left of the middle the picture is red, but green once the camera is 0.5 to the right; from 0.5 to the left, a
    // pixel right of the middle still sees past it into the green.
    const middle = [at(a, 49, 10), at(b, 49, 10), at(c, 49, 10)];
    check('several reads in flight hold their own frames',
      near(middle[0], [255, 0, 0, 255], 2) && near(middle[1], [0, 255, 0, 255], 2) && near(middle[2], [255, 0, 0, 255], 2)
      && near(at(c, 90, 10), [0, 255, 0, 255], 2),
      { a: middle[0].join(' '), b: middle[1].join(' '), c: at(c, 90, 10).join(' ') });
  }

  {
    const controller = new AbortController();
    const read = readback.read({ signal: controller.signal }).then(() => 'resolved', reason);
    controller.abort(new Error('cancelled here'));
    draw();
    const said = await read;
    check('a cancelled read rejects with its reason', said === 'cancelled here' && engine.stats.gpuErrors === 0, { said, gpuErrors: engine.stats.gpuErrors });
  }

  for (const direct of [false, true]) {
    engine.post.directOutput = direct;
    const read = readback.read({ depth: true });
    const name = `the frame's depth, ${direct ? 'with' : 'without'} direct output asked`;
    if (backend === 'webgl2') {
      const said = await read.then(() => 'resolved', reason);
      check(`${name}: refused on WebGL 2`, /depth cannot be read on WebGL 2/.test(said), { said });
      continue;
    }
    // The first depth read loads the depth resolve, and a later frame serves it.
    const { got } = await framed(read, direct ? 1 : 3);
    const value = (x: number, y: number): number => got.data[y * got.width + x];
    // Near 1, far 5: the quads at distance 3 and 2 are at reverse-Z depth 0.5 and 0.75, nothing at 0.
    const x = Math.round(got.width / 8), y = Math.round(got.height / 8);
    const seen = [value(x, y), value(got.width - x, y), value(got.width - x, got.height - y)];
    check(name, got.format === 'depth32float' && near(seen, [0.5, 0.75, 0], 0.01) && engine.stats.gpuErrors === 0,
      { format: got.format, width: got.width, height: got.height, topLeft: seen[0], topRight: seen[1], bottomRight: seen[2], gpuErrors: engine.stats.gpuErrors });
  }

  {
    const map = engine.createCamera({ projection: 'orthographic', height: 2, position: [0, 0, 3], target: [0, 0, 0] });
    const views = await engine.prepareViews(scene, [{ camera: map, destination: 0 }, { camera }]);
    const read = readback.read({ texture: 0 });
    engine.frameViews(scene, views, now += 16);
    const got = await read;
    const corners = [at(got, 3, 3), at(got, 33, 3), at(got, 3, 19), at(got, 33, 19)];
    check('a view target is read as floats, its top left first',
      got.format === 'rgba32float' && got.width === 37 && got.height === 23
      && near(corners[0].slice(0, 3), [1, 0, 0], 0.02) && near(corners[1].slice(0, 3), [0, 1, 0], 0.02)
      && near(corners[2].slice(0, 3), [0, 0, 1], 0.02) && near(corners[3].slice(0, 3), [0, 0, 0], 0.02) && engine.stats.gpuErrors === 0,
      { format: got.format, width: got.width, height: got.height, corners: corners.map((c) => c.map((v) => v.toFixed(2)).join(' ')).join(', ') });
  }

  {
    const last = readback.read().then(() => 'resolved', reason);
    await new Promise((done) => setTimeout(done, 20));
    scene.destroy();
    const said = await last;
    check('a destroyed scene rejects what waits', /destroyed/.test(said) && engine.stats.gpuErrors === 0, { said, gpuErrors: engine.stats.gpuErrors });
  }

  if (backend === 'webgpu') {
    // Put both draws past vertex 65,535. A truncated base fetches zeros. A lost morph offset
    // leaves a quad in the top half instead of moving it down by one unit.
    engine.post.directOutput = false;
    const red = quad('left', -1.5, 0, 0, 1, 0, 0), green = quad('right', 0, 0, 1.5, 1, 0, 1);
    // Leave four empty vertices at the start of the window so dropping its low bits also fails.
    const count = 65536 + 4, padding = { ...red, name: 'padding', vertexCount: count, vertices: new Uint8Array(count * 24) };
    const lower = (mesh: typeof red) => {
      const shifts = new Int16Array(mesh.vertexCount * 4);
      for (let i = 0; i < mesh.vertexCount; i++) shifts[i * 4 + 1] = -32767;
      return { ...mesh, boundsMin: [mesh.aabbMin[0], -1, 0], boundsMax: mesh.aabbMax,
        morph: { attributes: 1 as const, targetCount: 1, deltas: new Uint8Array(shifts.buffer), scales: [1, 0, 0] } };
    };
    const wide = await engine.createScene({ meshes: [padding, lower(red), lower(green)], materials: content.materials,
      statics: [{ mesh: 1, morphWeights: [1] }] });
    wide.clearColor.set([0, 0, 0]);
    wide.add(2, { morphWeights: [1] });
    const read = createReadback(engine, wide).read();
    engine.frame(wide, camera, now += 16);
    const got = await read;
    const corners = [at(got, 24, 18), at(got, 104, 18), at(got, 24, 55), at(got, 104, 55)];
    check('static and dynamic morphs above vertex 65535 use the right vertices and deltas',
      near(corners[0], [0, 0, 0, 255], 2) && near(corners[1], [0, 0, 0, 255], 2)
      && near(corners[2], [255, 0, 0, 255], 2) && near(corners[3], [0, 255, 0, 255], 2),
      { corners: corners.map((c) => c.join(' ')).join(', ') });
    wide.destroy();
  }

  // Kept on screen for the screenshot.
  const shown = await engine.createScene(content);
  shown.clearColor.set([0, 0, 0]);
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { engine.frame(shown, camera, ++harness.frame * 16); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch((error: unknown) => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
