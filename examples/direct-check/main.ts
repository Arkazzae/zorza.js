// GPU check of drawing straight into the canvas (src/render/direct-pass.ts; PostSettings.directOutput): a frame that
// needs nothing from the HDR scene colour tone-maps in its solids' fragments and draws into the canvas, and must give
// the HDR way's picture except where the MSAA resolve averages colours. Each case renders the same scene from fresh
// engines with directOutput on and off, once with the device's HDR target and once with rgba16float (the compact
// format turned off): away from edges the two ways agree to 1 step with rgba16float. With rg11b10ufloat (GPUs with
// compact HDR targets) the HDR way's own target rounds the radiance to 6- and 5-bit mantissas before it is tone-mapped,
// so there the check allows 3 steps (the accepted bound: there the direct way is the more accurate of the two) and
// reports how many interior pixels are off by more than 1 (stats.cases). The
// cases cover the tone mappers, the dither, a manual exposure, a mask material and merged statics. A hooked material
// draws straight into the canvas too, against the same material without the hook. The switch cases flip a setting
// mid-run: the frame goes the HDR way while it is on and comes back to the same picture, with nothing compiled late.
// Drawing straight into the canvas is WebGPU's: every engine here is asked for WebGPU, and the page fails if one starts
// on another backend (createEngine's default 'auto' may start WebGL 2).
// Run with
//   node tools/build.ts && node tools/shot.ts --page examples/direct-check/index.html --frames 3

import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type PostSettings, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FIXED_DT = 0.5, FRAMES = 4;
type Tier = 'low' | 'medium' | 'high';

const geometryMesh = (name: string, g: ReturnType<typeof box>, material: number): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

const CONTENT = {
  textures: [],
  meshes: [
    buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] }),
    geometryMesh('box', box(1, 1, 1), 1), geometryMesh('ball', sphere(0.6, 24, 16), 2), geometryMesh('lamp', box(0.4, 0.4, 0.4), 3),
    geometryMesh('cutout', box(0.8, 0.8, 0.8), 4),
  ],
  materials: [
    { name: 'ground', baseColorFactor: [0.6, 0.6, 0.6, 1], roughnessFactor: 0.8 },
    { name: 'red', baseColorFactor: [0.8, 0.2, 0.15, 1], roughnessFactor: 0.5 },
    { name: 'blue', baseColorFactor: [0.15, 0.3, 0.85, 1], roughnessFactor: 0.3, metallicFactor: 0.5 },
    { name: 'lamp', baseColorFactor: [1, 1, 1, 1], emissiveFactor: [1, 0.8, 0.4], emissiveStrength: 8 },
    { name: 'cutout', baseColorFactor: [0.2, 0.75, 0.3, 0.8], alphaMode: 'mask', alphaCutoff: 0.5, roughnessFactor: 0.6 },
  ],
  statics: [
    { mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1.2, 0.5, 0] }, { mesh: 2, position: [0.9, 0.6, -0.5] },
    { mesh: 3, position: [0.2, 1.6, 0.6] }, { mesh: 1, position: [2.4, 0.5, -2.5] }, { mesh: 4, position: [-2.6, 0.4, -1.2] },
  ],
  lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
} as unknown as SceneContent;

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
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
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
    scene.destroy();
    return pixels!;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** Pixels whose 3×3 neighbourhood in `ref` spans more than `edge` in any channel: where MSAA edges may fall. */
function edgeMask(ref: Uint8ClampedArray, edge = 24): Uint8Array {
  const m = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let lo = [255, 255, 255], hi = [0, 0, 0];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = Math.min(W - 1, Math.max(0, x + dx)), yy = Math.min(H - 1, Math.max(0, y + dy)), i = (yy * W + xx) * 4;
      for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], ref[i + k]); hi[k] = Math.max(hi[k], ref[i + k]); }
    }
    if (hi[0] - lo[0] > edge || hi[1] - lo[1] > edge || hi[2] - lo[2] > edge) m[y * W + x] = 1;
  }
  return m;
}

function compare(a: Uint8ClampedArray, b: Uint8ClampedArray, edges: Uint8Array, tolerance = 1) {
  let interior = 0, interiorMax = 0, edgePx = 0, edgeMax = 0, at = '';
  for (let p = 0; p < W * H; p++) {
    const i = p * 4;
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (edges[p]) { if (d > tolerance) edgePx++; edgeMax = Math.max(edgeMax, d); continue; }
    if (d > tolerance) { interior++; if (at.length < 160) at += `${p % W},${(p / W) | 0}:${a[i]},${a[i + 1]},${a[i + 2]}/${b[i]},${b[i + 1]},${b[i + 2]} `; }
    interiorMax = Math.max(interiorMax, d);
  }
  return { interior, interiorMax, edgePx, edgeMax, at };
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
      const edges = edgeMask(hdr);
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
      lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
      const ways: boolean[] = [];
      let f = 0;
      const frame = (): void => { engine.frame(scene, camera, (f++ % FRAMES) * 1000 * FIXED_DT); ways.push(engine.stats.direct); };
      for (let i = 0; i < FRAMES; i++) frame();
      engine.post.taa = true;
      let jittered = 0;
      for (let i = 0; i < 100 && jittered < 3; i++) {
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
