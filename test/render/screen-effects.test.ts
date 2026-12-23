// zorzajs/screen-effects: the CPU twins of the filters against values worked out by hand from the papers' steps, the
// factories' refusals, how the chain plans their passes, and what both backends' fake devices encode (motion passes
// only on frames with motion). Pictures are examples/antialias-check's.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent, type ScreenPassDesc } from '../../src/index.ts';
import { planScreenChain, type PlannedPass, type ScreenChainContext } from '../../src/render/screen-chain-plan.ts';
import { atOutputSize } from '../../src/render/screen-chain-shared.ts';
import { SCREEN_ENGINE_NAMES, type ScreenHookDef } from '../../src/render/screen-hooks.ts';
import { antialias, motionBlur } from '../../src/screen-effects/index.ts';
import { fxaa, image, motionBlurImage, smaa, smaaCoverage, type Image, type MotionFrame } from '../../src/screen-effects/filter-math.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

/** A black and white picture: white where `white` says. */
function picture(width: number, height: number, white: (x: number, y: number) => boolean): Image {
  const out = image(width, height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const v = white(x, y) ? 1 : 0;
    out.data.set([v, v, v, 1], (y * width + x) * 4);
  }
  return out;
}
const red = (img: Image, x: number, y: number): number => img.data[(y * img.width + x) * 4];
const near = (actual: number, expected: number, what: string, within = 1e-4): void =>
  assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual}, expected ${expected}`);

// Values by hand (Lottes): luma range 1; `around` is (2(N+S+W+E) + corners) / 12; the detail blend is
// smoothstep(|around - M|)^2 * 0.75; the edge search finds no end on a straight line that runs across the picture.
const flatDetail = (7 / 27) ** 2 * 0.75; // |around - M| = 1/3

test('FXAA leaves a flat picture and a grey gradient below its threshold exactly as they were', () => {
  const flat = picture(16, 16, () => true);
  assert.deepEqual(fxaa(flat).data, flat.data);
  const ramp = image(16, 4);
  for (let i = 0; i < 64; i++) ramp.data.set([0.5 + (i % 16) / 512, 0.5, 0.5, 1], i * 4);
  assert.deepEqual(fxaa(ramp).data, ramp.data);
  assert.deepEqual(smaa(flat).data, flat.data);
});

test('FXAA on straight horizontal and vertical edges: only the detail blend, and none with subpixel 0', () => {
  const horizontal = picture(64, 12, (_x, y) => y >= 5), vertical = picture(12, 64, (x) => x >= 5);
  near(red(fxaa(horizontal), 32, 5), 1 - flatDetail, 'white side');
  near(red(fxaa(horizontal), 32, 4), flatDetail, 'black side');
  near(red(fxaa(vertical), 5, 32), 1 - flatDetail, 'white side, vertical');
  near(red(fxaa(vertical), 4, 32), flatDetail, 'black side, vertical');
  const off = { subpixel: 0, threshold: 0.125, thresholdMin: 1 / 32 };
  assert.deepEqual(fxaa(horizontal, off).data, horizontal.data);
  assert.deepEqual(fxaa(vertical, off).data, vertical.data);
  // SMAA finds no crossing edge on a straight line, so it changes nothing.
  assert.deepEqual(smaa(horizontal).data, horizontal.data);
  assert.deepEqual(smaa(vertical).data, vertical.data);
});

test('FXAA on a one-pixel line dims it and barely lifts its neighbours', () => {
  const line = fxaa(picture(9, 64, (x) => x === 4));
  // M = 1, N = S = 1, the rest 0: around = 1/3, |around - M| = 2/3, smoothstep = 20/27.
  near(red(line, 4, 32), 1 - (20 / 27) ** 2 * 0.75, 'the line');
  near(red(line, 3, 32), flatDetail, 'left of it');
  near(red(line, 5, 32), flatDetail, 'right of it');
  assert.equal(red(line, 1, 32), 0);
});

test('FXAA on a 45 degree edge: the ends are one pixel away each side, so only the detail blend', () => {
  const out = fxaa(picture(32, 32, (x, y) => x >= y));
  // M = 1 on the diagonal: around = 7/12, |around - M| = 5/12, smoothstep = (25/144)(3 - 10/12).
  const detail = ((25 / 144) * (3 - 10 / 12)) ** 2 * 0.75;
  near(red(out, 16, 16), 1 - detail, 'on the edge');
  near(red(out, 16, 17), detail, 'below it');
  assert.equal(red(out, 24, 8), 1);
  assert.equal(red(out, 8, 24), 0);
});

test('a step in an edge: FXAA and SMAA blend the pixels past the step by their distance to it', () => {
  // White from row 4 left of column 8, from row 5 right of it.
  const step = picture(64, 12, (x, y) => y >= (x < 8 ? 4 : 5));
  const a = fxaa(step);
  // FXAA at (10, 4): the edge ends 3 pixels left and nowhere to the right, where it searches 4 steps of 1 and then
  // 1.5 + 2.25 + 3.375 + 5.0625 + 7.59375 + 11.390625: 35.171875 pixels.
  near(red(a, 10, 4), 0.5 - 3 / (3 + 35.171875), 'FXAA, black pixel');
  near(red(a, 10, 5), 1 - flatDetail, 'FXAA, white pixel');
  // SMAA: the crossing edge is below the run at its left end, so the line falls from -0.5 there to 0 at half of the
  // run of 2 + 16 + 1 pixels; the pixel 2 from the end gets (0.5 (1 - 2/9.5) + 0.5 (1 - 3/9.5)) / 2.
  const b = smaa(step);
  near(red(b, 10, 4), 0.36842, 'SMAA, black pixel', 0.003);
  assert.equal(red(b, 10, 5), 1);
});

test('SMAA coverage of the reconstructed line', () => {
  const [into, across] = smaaCoverage(-0.5, 0, 2, 16);
  assert.equal(into, 0);
  near(across, (0.5 * (1 - 2 / 9.5) + 0.5 * (1 - 3 / 9.5)) / 2, 'L pattern');
  // A Z: one straight line from +0.5 to -0.5 over two pixels, so a quarter of each.
  assert.deepEqual(smaaCoverage(0.5, -0.5, 0, 1), [0.25, 0]);
  assert.deepEqual(smaaCoverage(0.5, -0.5, 1, 0), [0, 0.25]);
  // A U: down to the middle of the run and back.
  assert.deepEqual(smaaCoverage(0.5, 0.5, 0, 1), [0.25, 0]);
});

/** A white bar, columns 40 to 47, at 1 m before black at 10 m, and each pixel's motion. */
function bar(barMotion: number, backMotion: number): MotionFrame {
  const color = picture(96, 16, (x) => x >= 40 && x < 48);
  const velocity = new Float32Array(96 * 16 * 2), depth = new Float32Array(96 * 16);
  for (let i = 0; i < 96 * 16; i++) {
    const on = i % 96 >= 40 && i % 96 < 48;
    velocity[i * 2] = on ? barMotion : backMotion;
    depth[i] = on ? 1 : 10;
  }
  return { color, velocity, depth };
}
const SETTINGS = { shutter: 1, radius: 16, depthRange: 0.1, tile: 16 };

test('motion blur: a moving bar spreads by half the shutter share of its motion, and the far background stays', () => {
  const frame = bar(20, 0), out = motionBlurImage(frame, SETTINGS);
  const lit = [...Array(96).keys()].filter((x) => red(out, x, 8) > 0.02);
  // Motion 20 with the shutter open a whole frame: 10 pixels each way, the taps 20 / 24 apart.
  assert.ok(lit[0] >= 30 && lit[0] <= 33, `first lit ${lit[0]}`);
  assert.ok(lit.at(-1)! >= 54 && lit.at(-1)! <= 57, `last lit ${lit.at(-1)}`);
  assert.ok(red(out, 40, 8) < 0.9, 'the edge of the bar mixes with the background');
  for (const x of [0, 10, 28, 60, 95]) for (let c = 0; c < 4; c++) assert.equal(out.data[(8 * 96 + x) * 4 + c], frame.color.data[(8 * 96 + x) * 4 + c]);
  // Half the shutter halves the spread.
  const half = motionBlurImage(frame, { ...SETTINGS, shutter: 0.5 });
  const narrow = [...Array(96).keys()].filter((x) => red(half, x, 8) > 0.02);
  assert.ok(narrow[0] >= 35 && narrow[0] <= 38, `first lit ${narrow[0]}`);
  // The radius caps it.
  assert.deepEqual(motionBlurImage(bar(200, 0), { ...SETTINGS, radius: 10 }).data, motionBlurImage(bar(20, 0), { ...SETTINGS, radius: 10 }).data);
});

test('motion blur: invalid velocities count as no motion, and a still foreground stays sharp', () => {
  const invalid = bar(1e4, 1e4);
  assert.deepEqual(motionBlurImage(invalid, SETTINGS).data, invalid.color.data);
  // The background streams past a still bar: the bar, nearer than what moves, keeps every pixel.
  const passing = bar(0, 20), out = motionBlurImage(passing, SETTINGS);
  for (let x = 40; x < 48; x++) near(red(out, x, 8), 1, `bar pixel ${x}`, 1e-6);
});

const context: ScreenChainContext = {
  engineNames: new Set(SCREEN_ENGINE_NAMES), fogSpace: null, maxTextures: 16, floatTargets: true, maxSize: 4096, velocity: true,
};
const plan = (list: readonly ScreenPassDesc[], over: Partial<ScreenChainContext> = {}) =>
  planScreenChain(list, { ...context, ...over }, new Map<string, ScreenHookDef>(), null);

test('the chain plans the effects: stages, targets and what each needs', async () => {
  const p = await plan([...motionBlur({ maxRadius: 24 }), ...antialias({ method: 'smaa' })]);
  assert.deepEqual(p.passes.map((x) => `${x.name} ${x.stage}`), [
    'motionBlurTiles after-temporal', 'motionBlurNeighbours after-temporal', 'motionBlur after-temporal',
    'smaaEdges after-output', 'smaaWeights after-output', 'smaa after-output',
  ]);
  assert.equal(p.passes[0].scale, 1 / 24);
  assert.equal(p.needsDepth, true);
  assert.notEqual(p.passes[0].slot, p.passes[1].slot);
  const aa = await plan(antialias(), { velocity: false });
  assert.deepEqual(aa.passes.map((x) => x.name), ['fxaa']);
  assert.equal(aa.needsDepth, false);
  assert.deepEqual([...aa.passes[0].values.data], [0.75, 0.125, 1 / 32, 0]);
  // Motion blur works on display-space fog as on radiance: it only averages the scene's colour.
  assert.equal((await plan(motionBlur(), { fogSpace: 'srgb' })).passes.length, 3);
});

test('passes after the resolve take the output size only where the resolve upscaled', () => {
  const pass = (stage: PlannedPass['stage']) => ({ stage }) as PlannedPass;
  const view = (viewScale: number) => ({ frames: 8, reproject: new Float32Array(16), viewScale });
  for (const [stage, temporal, expected] of [
    ['before-temporal', view(0.5), false], ['after-temporal', view(0.5), true], ['after-temporal', view(1), false],
    ['after-temporal', view(0), false], ['after-temporal', null, false], ['after-output', null, true],
  ] as const) assert.equal(atOutputSize(pass(stage), temporal), expected, `${stage} at ${temporal?.viewScale}`);
});

test('motion blur without temporal antialiasing is refused by name, or left out on request', async () => {
  await assert.rejects(plan(motionBlur(), { velocity: false }), /screen pass motionBlurTiles: it reads the per-pixel velocity that only temporal antialiasing writes: set engine\.post\.taa = true/);
  assert.equal((await plan(motionBlur({ compat: 'skip' }), { velocity: false })).passes.length, 0);
});

test('bad options and an effect outside a list are refused', async () => {
  assert.throws(() => antialias({ method: 'msaa' as 'fxaa' }), /method 'msaa'/);
  assert.throws(() => antialias({ subpixel: 2 }), /antialias subpixel/);
  assert.throws(() => antialias({ method: 'smaa', subpixel: 0.5 }), /FXAA options/);
  assert.throws(() => antialias({ quality: 1 } as object), /unknown option 'quality'/);
  assert.throws(() => motionBlur({ maxRadius: 100 }), /maxRadius/);
  assert.throws(() => motionBlur({ maxRadius: 16, radius: 17 }), /motionBlur radius/);
  assert.throws(() => motionBlur({ shutter: Number.NaN }), /motionBlur shutter/);
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low' });
    await assert.rejects(engine.createScene(content(), { screen: antialias()[0].hook }), /belongs in a list of passes/);
    await assert.rejects(engine.createScene(content(), { screen: motionBlur() }), /engine\.post\.taa = true/);
    engine.destroy();
    assert.equal(fake.live.size, 0);
  } finally { fake.restore(); }
});

function content(): SceneContent {
  const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  return { meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }] } as unknown as SceneContent;
}

test('WebGPU: antialiasing runs after the output pass; motion blur only on frames with motion', async () => {
  const fake = installFakeWebGpu();
  try {
    const seen: string[] = [];
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const device = fake.device() as unknown as { createCommandEncoder(d?: unknown): { beginRenderPass(p: { label?: string }): unknown } };
    const create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (d) => {
      const e = create(d), begin = e.beginRenderPass.bind(e);
      e.beginRenderPass = (p) => { seen.push(p.label ?? ''); return begin(p); };
      return e;
    };
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    engine.post.taa = true;
    const scene = await engine.createScene(content(), { screen: [...motionBlur(), ...antialias()] });
    let time = 0;
    const frame = (): string[] => {
      seen.length = 0;
      engine.frame(scene, camera, time += 16);
      return seen.filter((x) => x.startsWith('screen pass'));
    };
    const all = ['screen pass motionBlurTiles', 'screen pass motionBlurNeighbours', 'screen pass motionBlur', 'screen pass fxaa'];
    assert.deepEqual(frame(), ['screen pass fxaa'], 'the first frame has no history');
    assert.deepEqual(frame(), all);
    engine.cut();
    assert.deepEqual(frame(), ['screen pass fxaa'], 'a cut frame is not blurred');
    assert.deepEqual(frame(), all);
    engine.post.taa = false;
    assert.deepEqual(frame(), ['screen pass fxaa'], 'no velocity without temporal antialiasing');
    engine.post.taa = true;
    frame();
    assert.deepEqual(frame(), all);
    engine.resize(90, 70, 1);
    assert.deepEqual(frame(), ['screen pass fxaa'], 'a resize starts the history afresh');
    assert.deepEqual(frame(), all);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    assert.ok(![...fake.live].some((t) => t.label.startsWith('screen chain') && t.kind === 'texture'));
    engine.destroy();
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

test('WebGL 2: the effect programs link, motion blur draws only with motion, and everything goes with the scene', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
  const engine = await createEngine(canvas, { backend: 'webgl2', tier: 'low' });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    engine.post.taa = true;
    const warm = await engine.createScene(content());
    engine.frame(warm, camera, 0);
    warm.destroy();
    const bytes = engine.stats.targetBytes;
    const scene = await engine.createScene(content(), { screen: [...motionBlur(), ...antialias({ method: 'smaa' })] });
    const draws = (time: number): number => {
      const mark = fake.calls.length;
      engine.frame(scene, camera, time);
      return fake.calls.slice(mark).filter((c) => c[0] === 'drawArrays').length;
    };
    draws(16); draws(32);
    const moving = draws(48);
    engine.cut();
    assert.equal(moving - draws(64), 3, 'the three motion passes are left out of a cut frame');
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    // A resize makes the view's own targets afresh, without the depth copy the chain read.
    for (const [w, h] of [[32, 32], [64, 48]]) {
      engine.resize(w, h, 1);
      const again = await engine.createScene(content());
      engine.frame(again, camera, 80);
      again.destroy();
    }
    assert.equal(engine.stats.targetBytes, bytes);
  } finally { engine.destroy(); }
});

test('WebGL 2: motion blur is refused, or left out, where temporal antialiasing cannot run', async () => {
  // Too few vertex texture units for the movers: float targets, but no temporal resolve (gl/low-limits.ts).
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'], maxVertexTextureImageUnits: 4 });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', onError() {} });
  try {
    assert.equal(engine.caps.taa, false);
    engine.post.taa = true;
    await assert.rejects(engine.createScene(content(), { screen: motionBlur() }), /screen pass motionBlurTiles: it reads the per-pixel velocity.*engine\.caps\.taa/);
    (await engine.createScene(content(), { screen: motionBlur({ compat: 'skip' }) })).destroy();
  } finally { engine.destroy(); }
});

// A pass of the game's own that reads a motion tile output by name.
const PEEK = { name: 'peek', hook: { name: 'peek', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr + tilesAt(c.uv).rgb; }' }, stage: 'after-temporal', inputs: { tiles: 'motionBlurNeighbours' } } as const;

test('WebGPU: on a frame without motion the motion tile outputs are cleared, not left as they were', async () => {
  const fake = installFakeWebGpu();
  try {
    const seen: string[] = [];
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const device = fake.device() as unknown as { createCommandEncoder(d?: unknown): { beginRenderPass(p: GPURenderPassDescriptor): unknown } };
    const create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (d) => {
      const e = create(d), begin = e.beginRenderPass.bind(e);
      e.beginRenderPass = (p) => {
        const color = [...p.colorAttachments][0];
        if (/^screen (pass|clear) motionBlur(Tiles|Neighbours)/.test(p.label ?? '')) seen.push(`${p.label} ${color!.loadOp}`);
        return begin(p);
      };
      return e;
    };
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    engine.post.taa = true;
    const scene = await engine.createScene(content(), { screen: [...motionBlur(), PEEK] });
    let time = 0;
    const frame = (): string[] => { seen.length = 0; engine.frame(scene, camera, time += 16); return [...seen]; };
    const cleared = ['screen clear motionBlurTiles clear', 'screen clear motionBlurNeighbours clear'];
    const drawn = ['screen pass motionBlurTiles clear', 'screen pass motionBlurNeighbours clear'];
    assert.deepEqual(frame(), cleared, 'the first frame');
    assert.deepEqual(frame(), drawn);
    engine.cut();
    assert.deepEqual(frame(), cleared, 'a cut frame');
    engine.post.taa = false;
    assert.deepEqual(frame(), cleared, 'temporal antialiasing turned off');
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally { fake.restore(); }
});

test('WebGL 2: on a frame without motion the motion tile targets are cleared, not left as they were', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    engine.post.taa = true;
    const scene = await engine.createScene(content(), { screen: [...motionBlur(), PEEK] });
    // The framebuffer of each draw and clear of a frame, in order.
    const run = (time: number): { draws: unknown[]; clears: unknown[] } => {
      const mark = fake.calls.length;
      engine.frame(scene, camera, time);
      const draws: unknown[] = [], clears: unknown[] = [];
      let bound: unknown = null;
      for (const call of fake.calls.slice(mark)) {
        if (call[0] === 'bindFramebuffer' && call[1] !== fake.gl.READ_FRAMEBUFFER) bound = call[2];
        if (call[0] === 'drawArrays') draws.push(bound);
        if (call[0] === 'clear' || call[0] === 'clearBufferfv') clears.push(bound);
      }
      return { draws, clears };
    };
    run(16); run(32);
    const moving = run(48);
    engine.cut();
    const cut = run(64);
    // Tiles and neighbours draw into targets of their own; on the cut frame both are cleared instead.
    const extra = cut.clears.filter((fbo) => !moving.clears.includes(fbo));
    assert.equal(extra.length, 2);
    assert.ok(extra.every((fbo) => moving.draws.includes(fbo)), 'the two targets the passes draw into');
    scene.destroy();
  } finally { engine.destroy(); }
});
