// GPU check that a pixel which is not a finite number is gone in the next frame, wherever the engine keeps something
// from one frame to the next. A hook gives sqrt(-1) or 1 / 0 to a spot of a wall in one frame; two engines draw in
// lockstep, one of which never has it, with auto exposure on. The NaN runs have a volume over the spot; the infinity runs
// do not, as blending the volume over an infinity leaves the format's largest finite number, which is only very bright:
//   none       no temporal resolve: shows that the bad frame differs at all
//   taa        the engine's TAA, on the canvas and as a camera view
//   upscaler   zorzajs/upscale at renderScale 1 and 0.5 (WebGPU)
//   trail      a screen pass with history that keeps the brightest it saw
//   volume hook  zorzajs/volume-hooks: the bad value is the medium's, in the volume's own temporal history (under TAA).
//                Such a medium counts as none, so the bad frame itself differs by little too
// Each with the camera still and swaying from the bad frame on. Every later frame has to be the other engine's to within
// one level of a channel: the bad frame's pixel took no sample into the history, and the auto exposure metered it as
// black. `without` is a hash of the picture that never had it, to compare builds by.
//
//   node tools/build.ts && node tools/shot.ts --page examples/history-check/index.html --frames 3 [--url-params backend=webgl2]

import { createEngine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { ScreenPassDesc } from '../../src/index.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { volumeHook } from '../../src/volume-hooks/index.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 384, H = 216, BAD = 40, FRAMES = BAD + 91;
const AFTER = [1, 2, 4, 8, 30, 90];

const content = {
  meshes: {
    wall: { positions: [-4, -3, 0, 4, -3, 0, 4, 3, 0, -4, 3, 0], indices: [0, 1, 2, 0, 2, 3], material: 0 },
    // Thin slanted bars, for edges a history has to work on.
    bar: { positions: [-0.012, -1, 0, 0.012, -1, 0, 0.212, 1, 0, 0.188, 1, 0], indices: [0, 1, 2, 0, 2, 3], material: 1 },
  },
  materials: [{ name: 'wall', color: [0.7, 0.4, 0.2], roughness: 0.9, hook: 'spot' }, { name: 'bar', color: [0.1, 0.2, 0.3], emissive: [0.4, 0.6, 0.8] }],
  statics: [{ mesh: 0 }, ...[-1.4, -1.1, -0.8, -0.5].map((x) => ({ mesh: 1, position: [x, 0, 0.1] }))],
  lights: { sun: { kind: 'directional', direction: [-0.3, -0.5, -1], intensity: 3 } },
} as unknown as SceneContent;

const options = {
  hooks: [{
    name: 'spot', params: { bad: 'f32' }, wgsl: `fn surface(s0: SurfaceHookIn) -> SurfaceHookIn {
  var s = s0;
  if (s0.params.bad > 0.0 && all(abs(s0.world.xy - vec2f(0.3, 0.2)) < vec2f(0.03))) {
    if (s0.params.bad < 1.5) { s.emissive = vec3f(sqrt(-s0.params.bad)); }
    else { s.emissive = vec3f(1.0 / (s0.params.bad - 2.0)); }
  }
  return s;
}`,
  }],
  volumes: [{ size: { width: 16, height: 16, depth: 16 }, position: [0.3, 0.2, 0.6], halfSize: [0.7, 0.5, 0.4], density: new Uint8Array(4096).fill(120), medium: { scattering: [0.3, 0.3, 0.3], extinction: 0.6, emission: [0.05, 0.08, 0.15] } }],
} as unknown as SceneOptions;

const TRAIL: ScreenPassDesc[] = [
  { name: 'trail', hook: { name: 'trail', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return max(hdr, lastAt(c.uv).rgb * 0.98); }' }, output: {}, history: true, inputs: { last: 'history' } },
  { name: 'show', hook: { name: 'show', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return fromAt(c.uv).rgb; }' }, inputs: { from: 'trail' } },
];

/** A thin even medium that gives sqrt(-1) (bad 1) or 1 / 0 (bad 2) around the spot. */
const MEDIUM = volumeHook({ name: 'spot-medium', params: { bad: 'f32' }, wgsl: `fn medium(c: MediumIn) -> Medium {
  var m = Medium(0.6, vec3f(0.3), vec3f(0.05, 0.08, 0.15));
  if (c.params.bad > 0.0 && all(abs(c.world.xy - vec2f(0.3, 0.2)) < vec2f(0.05))) {
    var v = 0.0;
    if (c.params.bad < 1.5) { v = sqrt(-c.params.bad); }
    else { v = 1.0 / (c.params.bad - 2.0); }
    m.extinction = v;
    m.emission = vec3f(v);
  }
  return m;
}` });

interface Mode { name: string; taa?: boolean; view?: boolean; upscale?: number; trail?: boolean; hooked?: boolean }
const MODES: Mode[] = [
  { name: 'none' }, { name: 'taa', taa: true }, { name: 'taa, camera view', view: true },
  ...(BACKEND === 'webgpu' ? [{ name: 'upscaler 100%', upscale: 1 }, { name: 'upscaler 50%', upscale: 0.5 }] : []),
  { name: 'trail', trail: true },
  { name: 'volume hook', taa: true, hooked: true },
];

let clock = 0;

async function open(mode: Mode, volume: boolean) {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const reports: string[] = [];
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'medium', msaa: 1, fixedDt: 1 / 60, onError: (m) => reports.push(m) });
  Object.assign(engine.post, { dither: 0, grain: 0, autoExposure: true, taa: mode.taa === true, renderScale: mode.upscale ?? 1 });
  const box = mode.hooked ? MEDIUM.volume({ position: [0.3, 0.2, 0.6], halfSize: [0.7, 0.5, 0.4] }) : null;
  const scene: Scene = await engine.createScene(content, { ...options, ...(volume ? {} : { volumes: [] }), ...(box ? { volumes: [box] } : {}), ...(mode.trail ? { screen: TRAIL } : {}) });
  if (mode.upscale !== undefined) await createUpscaler(scene);
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 4, 0, 0, 0);
  const list = mode.view ? await engine.prepareViews(scene, [{ camera, temporalScale: 1 }]) : null;
  return {
    engine, reports, scene, camera,
    /** 0, or the bad value of this frame: the wall's, or the medium's. */
    give(bad: number): void {
      if (box !== null) box.set({ bad });
      else scene.materials[0]!.params['bad'] = bad;
    },
    draw(now: number): void {
      if (list !== null) engine.frameViews(scene, list, now);
      else engine.frame(scene, camera, now);
    },
    read: () => readCanvas(canvas),
    close() { engine.destroy(); canvas.remove(); },
  };
}

/** FNV-1a of a picture: two builds draw the same scene without the bad pixel when these are the same. */
function hash(a: Uint8ClampedArray): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < a.length; i++) h = Math.imul(h ^ a[i], 0x01000193);
  return (h >>> 0).toString(16);
}

/** Pixels that differ, and the largest difference of a channel. */
function apart(a: Uint8ClampedArray, b: Uint8ClampedArray): [number, number] {
  let pixels = 0, most = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d > 0) pixels++;
    most = Math.max(most, d);
  }
  return [pixels, most];
}

async function main(): Promise<void> {
  const table: Record<string, Record<string, string>> = {};
  harness.stats.history = table;
  try {
    for (const mode of MODES) {
      for (const [bad, what] of [[1, 'NaN'], [2, 'infinity']] as const) {
        for (const sway of [false, true]) {
          const volume = bad === 1;
          const hit = await open(mode, volume), never = await open(mode, volume);
          const row: Record<string, string> = table[`${mode.name}, ${what}, ${sway ? 'swaying' : 'still'}`] = {};
          let off = 0, seen = 0, spot = 0;
          for (let i = 0; i < FRAMES; i++) {
            await new Promise(requestAnimationFrame);
            clock += 1000 / 60;
            for (const r of [hit, never]) {
              const x = sway && i > BAD ? 0.3 * Math.sin((i - BAD) / 20) : 0;
              lookAt(r.camera, x, 0, 4, x, 0, 0);
              r.give(r === hit && i === BAD ? bad : 0);
              r.draw(clock);
            }
            const k = i - BAD;
            if (k !== 0 && !AFTER.includes(k)) continue;
            const [pixels, most] = apart(hit.read(), never.read());
            row[`frame ${k}`] = `${pixels} px, ${most}`;
            if (k === 1 || k === 90) row[`without ${k}`] = hash(never.read());
            if (k === 0) { seen = pixels; spot = most; } else off = Math.max(off, most);
          }
          const clean = [hit, never].every((r) => r.engine.stats.gpuErrors === 0 && r.reports.length === 0);
          const name = `${BACKEND}: ${mode.name}, ${what}, ${sway ? 'swaying' : 'still'}`;
          // Without a history the bad frame is the only one it can be seen in.
          check(name, clean && off <= 1 && (mode.name !== 'none' || seen > 0) && (mode.hooked !== true || spot < 16), { ...row, reports: [...hit.reports, ...never.reports].join('; ').slice(0, 200) });
          hit.close(); never.close();
        }
      }
    }
  } catch (error) {
    check('the page ran', false, { error: String(error instanceof Error ? error.stack ?? error.message : error).slice(0, 500) });
  }
  finishChecks();
  // The runner waits for some frames after the checks.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

void main();
