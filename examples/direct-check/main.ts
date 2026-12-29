// GPU check of drawing straight into the canvas (src/render/direct-pass.ts; PostSettings.directOutput): a frame that
// needs nothing from the HDR scene colour tone-maps in its solids' fragments and draws into the canvas, and must give
// the HDR way's picture except where the MSAA resolve averages colours. Each case renders the same scene from fresh
// engines with directOutput on and off, once with the device's HDR target and once with rgba16float (the compact
// format turned off): away from edges the two ways agree to 1 step with rgba16float. With rg11b10ufloat (GPUs with
// compact HDR targets) the HDR way's own target rounds the radiance to 6- and 5-bit mantissas before it is tone-mapped,
// so there the check allows 3 steps (the accepted bound: there the direct way is the more accurate of the two) and
// reports how many interior pixels are off by more than 1 (stats.cases). The edge mask includes the projected creases
// of the fixture’s boxes, where adjoining faces can have too little contrast for the image-based mask. The cases cover the tone mappers, the dither, a manual exposure, a mask material and merged statics. A hooked material
// draws straight into the canvas too, against the same material without the hook. The switch cases flip a setting
// mid-run: the frame goes the HDR way while it is on and comes back to the same picture, with nothing compiled late.
// Drawing straight into the canvas is WebGPU's: every engine here is asked for WebGPU, and the page fails if one starts
// on another backend (createEngine's default 'auto' may start WebGL 2).
// Run with
//   node tools/build.ts && node tools/shot.ts --page examples/direct-check/index.html --frames 3

import { createEngine, type Engine, type PostSettings, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';
import { aimCamera, CONTENT, W, H } from './scene.ts';
import { edgeMask, compare } from './comparison.ts';
import { check, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const FIXED_DT = 0.5, FRAMES = 4;
type Tier = 'low' | 'medium' | 'high';

interface Shot {
  readonly tier: Tier;
  readonly direct: boolean;
  readonly post?: Partial<PostSettings>;
  readonly options?: SceneOptions;
  readonly content?: SceneContent;
  /** Optional GPU features turned off (rg11b10ufloat-renderable: an rgba16float HDR target). */
  readonly disable?: readonly string[];
  readonly setup?: (scene: Scene) => void;
  /** Called before each frame with the engine (to switch settings mid-run). */
  readonly frame?: (engine: Engine, f: number) => void;
}

let late = 0, lastDirect: boolean[] = [], lastFormat = '';
let lastCamera: Camera;

async function shot(s: Shot): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend: 'webgpu', tier: s.tier, fixedDt: FIXED_DT, maxDpr: 1, gpu: { disableFeatures: s.disable ?? [] } } as Parameters<typeof createEngine>[1]);
  if (engine.backend !== 'webgpu') {
    engine.destroy();
    throw new Error(`direct-check: drawing straight into the canvas is WebGPU's; the engine started ${engine.backend}`);
  }
  try {
    Object.assign(engine.post, s.post ?? {}, { directOutput: s.direct });
    const scene = await engine.createScene(s.content ?? CONTENT, { mergeStatics: false, ...s.options });
    s.setup?.(scene);
    const camera = engine.createCamera();
    aimCamera(camera);
    let pixels: Uint8ClampedArray | null = null;
    lastDirect = [];
    for (let f = 0; f < FRAMES; f++) {
      s.frame?.(engine, f);
      engine.frame(scene, camera, f * 1000 * FIXED_DT);
      lastDirect.push((engine.stats as unknown as { direct: boolean }).direct);
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
    }
    late = engine.stats.lateCompiles;
    lastFormat = engine.stats.colorFormat;
    lastCamera = camera;
    scene.destroy();
    return pixels!;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

interface CaseResult { name: string; format: string; interiorPx: number; over1: number; max: number; edgePx: number; edgeMax: number }

async function main(): Promise<void> {
  const cases: CaseResult[] = [];
  (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza.stats.cases = cases;
  const CASES: readonly (readonly [string, Tier, Omit<Shot, 'tier' | 'direct'>])[] = [
    ['default', 'medium', {}], ['default', 'high', {}], ['no dither', 'high', { post: { dither: 0 } }], ['aces', 'high', { post: { toneMapper: 'aces' } }],
    ['agx', 'medium', { post: { toneMapper: 'agx' } }], ['exposure 2', 'high', { setup: (scene) => { scene.exposure = 2; } }],
    ['merged statics', 'high', { options: { mergeStatics: true } }],
  ];
  for (const disable of [[], ['rg11b10ufloat-renderable']]) {
    for (const [name, tier, extra] of CASES) {
      const hdr = await shot({ tier, direct: false, disable, ...extra });
      const hdrUsed = lastDirect.some((d) => d), format = lastFormat;
      const direct = await shot({ tier, direct: true, disable, ...extra });
      const directUsed = lastDirect.every((d) => d);
      const edges = edgeMask(hdr, lastCamera);
      const strict = compare(direct, hdr, edges, 1);
      const tolerance = format === 'rg11b10ufloat' ? 3 : 1;
      const c = compare(direct, hdr, edges, tolerance);
      let interiorPx = 0;
      for (let p = 0; p < W * H; p++) if (!edges[p]) interiorPx++;
      cases.push({ name: `${name} ${tier}`, format, interiorPx, over1: strict.interior, max: strict.interiorMax, edgePx: strict.edgePx, edgeMax: strict.edgeMax });
      check(`${name} ${tier} ${format}`, c.interior === 0 && directUsed && !hdrUsed && late === 0, { ...c, tolerance, format, directUsed, hdrUsed, late });
    }
  }
  // A light hook's engine term on the boxes' material, straight into the canvas, against no hook (also straight in):
  // two programs rounding the same arithmetic, so at most 1 step on a few pixels.
  {
    const hook = { name: 'term', castShadows: true, wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * (l.color * l.shadow); }' };
    const hooked = { ...CONTENT, materials: (CONTENT.materials ?? []).map((m, i) => (i === 1 ? { ...m, hook: 'term' } : m)) } as SceneContent;
    const plain = await shot({ tier: 'medium', direct: true });
    const viaHook = await shot({ tier: 'medium', direct: true, options: { hooks: [hook] }, content: hooked });
    const used = lastDirect.every((d) => d);
    let px = 0, max = 0;
    for (let i = 0; i < plain.length; i += 4) {
      const d = Math.max(Math.abs(plain[i] - viaHook[i]), Math.abs(plain[i + 1] - viaHook[i + 1]), Math.abs(plain[i + 2] - viaHook[i + 2]));
      if (d > 0) px++; max = Math.max(max, d);
    }
    check('light hook straight in', used && max <= 1 && px <= 16 && late === 0, { used, px, max, late });
  }
  // The switch: default → direct; bloom on → HDR; off → direct again, to the picture a run that never switched draws,
  // with no late compile.
  {
    const plain = await shot({ tier: 'medium', direct: true });
    const switched = await shot({ tier: 'medium', direct: true, frame: (engine, f) => { engine.post.bloom = f === 1 || f === 2 ? 0.05 : 0; } });
    const ways = lastDirect.join();
    let max = 0;
    for (let i = 0; i < plain.length; i += 4) for (let k = 0; k < 3; k++) max = Math.max(max, Math.abs(plain[i + k] - switched[i + k]));
    check('switch bloom', ways === 'true,false,false,true' && max === 0 && late === 0, { ways, max, late });
  }
  // Temporal antialiasing on the same engine, then off: its first frames make the scene depth readable (the targets are
  // made again), and the direct way, back, draws with that depth (direct-pass.ts resizeDirectPass), to the picture a
  // run that never switched draws.
  {
    const plain = await shot({ tier: 'medium', direct: true });
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    document.body.append(canvas);
    const engine = await createEngine(canvas, { backend: 'webgpu', tier: 'medium', fixedDt: FIXED_DT, maxDpr: 1 } as Parameters<typeof createEngine>[1]);
    engine.post.directOutput = true; // opt-in since 0.6.0
    try {
      if (engine.backend !== 'webgpu') throw new Error(`direct-check: drawing straight into the canvas is WebGPU's; the engine started ${engine.backend}`);
      const scene = await engine.createScene(CONTENT, { mergeStatics: false });
      const camera = engine.createCamera();
      aimCamera(camera);
      const ways: boolean[] = [];
      let f = 0;
      const frame = (): void => { engine.frame(scene, camera, (f++ % FRAMES) * 1000 * FIXED_DT); ways.push(engine.stats.direct); };
      for (let i = 0; i < FRAMES; i++) frame();
      engine.post.taa = true;
      // At least 100 frames, and more until 20 s have passed: its programs compile beside the machine's other work.
      let jittered = 0;
      const until = performance.now() + 20_000;
      for (let i = 0; jittered < 3 && (i < 100 || performance.now() < until); i++) {
        await new Promise((r) => setTimeout(r, 4));
        frame();
        if (engine.stats.taa.jitterX !== 0) jittered++;
      }
      engine.post.taa = false;
      for (let i = 0; i < FRAMES; i++) frame();
      const back = readCanvas(canvas);
      let max = 0;
      for (let i = 0; i < plain.length; i += 4) for (let k = 0; k < 3; k++) max = Math.max(max, Math.abs(plain[i + k] - back[i + k]));
      const taaFrames = ways.filter((d) => !d).length, late = engine.stats.lateCompiles;
      check('taa on then off: the direct way draws with TAA\'s readable depth', jittered === 3 && ways.slice(-FRAMES).every((d) => d) && ways.slice(0, FRAMES).every((d) => d)
        && max === 0 && late === 0, { jittered, taaFrames, max, late });
      scene.destroy();
    } finally {
      engine.destroy();
      canvas.remove();
    }
  }
  // Turned on at frame 30 of a scene built with it off: the frames stay on the HDR way while the pipelines compile in
  // the background, then go straight in, to the picture of a run that had it on from the start, with nothing late.
  {
    const plain = await shot({ tier: 'medium', direct: true });
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    document.body.append(canvas);
    const engine = await createEngine(canvas, { backend: 'webgpu', tier: 'medium', fixedDt: FIXED_DT, maxDpr: 1 } as Parameters<typeof createEngine>[1]);
    try {
      if (engine.backend !== 'webgpu') throw new Error(`direct-check: drawing straight into the canvas is WebGPU's; the engine started ${engine.backend}`);
      const scene = await engine.createScene(CONTENT, { mergeStatics: false });
      const camera = engine.createCamera();
      aimCamera(camera);
      let f = 0;
      const frame = (): boolean => { engine.frame(scene, camera, (f++ % FRAMES) * 1000 * FIXED_DT); return engine.stats.direct; };
      const before: boolean[] = [];
      for (let i = 0; i < 30; i++) before.push(frame());
      const pipelines = engine.stats.pipelines;
      engine.post.directOutput = true;
      let waited = 0;
      while (!frame() && waited < 500) { waited++; await new Promise((r) => setTimeout(r, 4)); }
      for (let i = 0; i < FRAMES; i++) frame();
      // The picture at the same point of the run's time as the other's last frame.
      while (f % FRAMES !== 0) frame();
      const on = engine.stats.direct, back = readCanvas(canvas);
      let max = 0;
      for (let i = 0; i < plain.length; i += 4) for (let k = 0; k < 3; k++) max = Math.max(max, Math.abs(plain[i + k] - back[i + k]));
      const late = engine.stats.lateCompiles, added = engine.stats.pipelines - pipelines;
      check('turned on at frame 30: prepared in the background, then straight in', before.every((d) => !d) && waited > 0 && on && added > 0 && max === 0 && late === 0,
        { waited, on, added, max, late });
      scene.destroy();
    } finally {
      engine.destroy();
      canvas.remove();
    }
  }
  {
    await shot({ tier: 'medium', direct: true, frame: (engine, f) => { engine.post.vignette = f === 2 ? 0.3 : 0; } });
    check('switch vignette', lastDirect.join() === 'true,true,false,true' && late === 0, { ways: lastDirect.join(), late });
  }
  {
    await shot({ tier: 'high', direct: true, frame: (engine, f) => { engine.post.depthOfField = f === 1; } });
    check('switch depth of field', lastDirect.join() === 'true,false,true,true' && late === 0, { ways: lastDirect.join(), late });
  }
  {
    await shot({ tier: 'medium', direct: true, options: { screen: { name: 'id', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }' } } });
    check('screen hook draws HDR', lastDirect.every((d) => !d) && late === 0, { ways: lastDirect.join(), late });
  }
  {
    await shot({ tier: 'low', direct: true });
    check('tier low (render scale 0.85) draws HDR', lastDirect.every((d) => !d), { ways: lastDirect.join() });
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
