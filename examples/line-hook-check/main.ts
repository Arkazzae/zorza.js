// GPU check of portable vertex hooks on points and lines (src/render/line-hooks.ts): each case draws line sets that
// name a hook and the same sets without it, placed so the two must agree to the bit. Round points at 1 and 6 output
// pixels, square points at 3, segments at 1 and 4, a strip at 3 with its joins and translucent segments at 2, every
// position a multiple of 1/8 so each move is exact. Each frame comes from a fresh engine, at tier medium with render
// scale 1 and 0.75 and at tier low (no MSAA, its own render scale). The cases:
//   identity    a hook returning its input, against no hook;
//   offset      a hook moving every vertex 0.5 up, against the sets placed 0.5 higher by their world matrix;
//   animated    a hook moving vertices by time × 0.5, against world matrices moved each frame;
//   values      a hook moving vertices by params.lift × user.y, the values given at creation and changed before the
//               last frame by LineSet.hook.setParam and setUser (0.375 × 2), against the sets placed 0.75 higher;
//   fog         the offset case in a scene with fog (the fog pipelines).
// Every hooked frame also checks that nothing compiled late, and each plain frame that it shows the sets.
// ?backend=webgl2 runs every case on WebGL 2 (src/render/gl/lines.ts, gl/hooks.ts hookLineGlsl). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/line-hook-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type LineSet, type LinesDesc, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FIXED_DT = 0.25, FRAMES = 4;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

const panel = buildMesh({ name: 'panel', positions: [-3, -1, -1, 3, -1, -1, 3, 3, -1, -3, 3, -1], indices: [0, 1, 2, 0, 2, 3] });
const CONTENT = {
  textures: [], meshes: [panel], materials: [{ name: 'panel', unlit: true, baseColorFactor: [0.08, 0.09, 0.1, 1] }],
  statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [],
} as unknown as SceneContent;

const grid = (n: number, x0: number, y0: number, step: number, z: number): number[] => {
  const p: number[] = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) p.push(x0 + i * step, y0 + j * step, z);
  return p;
};
/** The sets: every shape, size and blend the line pipelines draw. */
const SETS: readonly LinesDesc[] = [
  { kind: 'points', positions: grid(4, -2.5, -0.5, 0.25, 0), size: 1, color: [1, 0.9, 0.2, 1] },
  { kind: 'points', positions: grid(3, -1.375, -0.5, 0.375, 0.25), size: 6, color: [0.2, 0.9, 1, 1] },
  { kind: 'points', positions: grid(3, 0, -0.5, 0.375, 0.125), size: 3, round: false, color: [1, 0.3, 0.8, 1] },
  { kind: 'segments', positions: [-2.5, 0.75, 0, -1.5, 1.25, 0.25, -2.5, 1.25, 0, -1.5, 0.75, -0.25], size: 1, color: [1, 1, 1, 1] },
  { kind: 'segments', positions: [-1.25, 0.75, 0, -0.25, 1.375, 0.5, -1.25, 1.5, 0.125, 0, 0.875, -0.25], size: 4, colors: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 0, 1] },
  { kind: 'strip', positions: [0.25, 0.75, 0, 0.75, 1.5, 0.25, 1.25, 0.875, 0, 1.75, 1.625, 0.375, 2.25, 1, 0], size: 3, color: [0.4, 1, 0.4, 1] },
  { kind: 'segments', positions: [-2, -0.75, 0.5, 2, 0.25, 0.5, -2, 0.25, 0.5, 2, -0.75, 0.5], size: 2, color: [1, 0.6, 0.2, 0.5] },
];

type Mode = { tier: 'low' | 'medium'; scale?: number };
const MODES: readonly Mode[] = [{ tier: 'medium' }, { tier: 'medium', scale: 0.75 }, { tier: 'low' }];

const translate = (y: number): number[] => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, y, 0, 1];
const vertex = (body: string): string => `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(${body}, v.normal, v.tangent); }`;

interface Case {
  readonly name: string;
  readonly hook: HookDesc;
  /** LineSetOptions of the hooked sets besides `hook`. */
  readonly hooked?: { user?: number[]; hookParams?: Record<string, number> };
  /** Before each frame (time of the frame): on the hooked sets, and the plain sets' world y. */
  readonly frameHooked?: (sets: LineSet[], time: number, last: boolean) => void;
  readonly plainY: (time: number) => number;
  readonly options?: SceneOptions;
}

const CASES: readonly Case[] = [
  { name: 'identity', hook: { name: 'same', maxDisplacement: 0, wgsl: vertex('v.position') }, plainY: () => 0 },
  { name: 'offset', hook: { name: 'up', maxDisplacement: 0.5, wgsl: vertex('v.position + vec3f(0.0, 0.5, 0.0)') }, plainY: () => 0.5 },
  { name: 'animated', hook: { name: 'rise', maxDisplacement: 1, wgsl: vertex('v.position + vec3f(0.0, v.time * 0.5, 0.0)') }, plainY: (t) => t * 0.5 },
  {
    name: 'values', hook: { name: 'lift', maxDisplacement: 1, params: { lift: 'f32' }, wgsl: vertex('v.position + vec3f(0.0, v.params.lift * v.user.y, 0.0)') },
    hooked: { user: [0, 1, 0], hookParams: { lift: 0.25 } },
    frameHooked: (sets, _t, last) => { if (last) for (const s of sets) { s.hook!.setParam('lift', 0.375); s.hook!.setUser(0, 2, 0); } },
    plainY: () => 0.75,
  },
  { name: 'fog', hook: { name: 'up', maxDisplacement: 0.5, wgsl: vertex('v.position + vec3f(0.0, 0.5, 0.0)') }, plainY: () => 0.5, options: { fog: { density: 0.05, color: [0.3, 0.3, 0.35] } } },
];

let late = 0;

/** FRAMES frames of a fresh engine with the sets, hooked by `c` or placed as its plain scene; the canvas after the last. */
async function render(mode: Mode, c: Case, hooked: boolean): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: mode.tier, fixedDt: FIXED_DT, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    Object.assign(engine.post, { dither: 0, ...(mode.scale !== undefined ? { renderScale: mode.scale } : {}) });
    const scene: Scene = await engine.createScene(CONTENT, {
      lines: true, ...c.options, ...(hooked ? { hooks: [c.hook], lineHooks: [c.hook.name] } : {}),
    });
    const camera = engine.createCamera();
    lookAt(camera, 0, 1, 6, 0, 0.5, 0);
    const sets = SETS.map((d, i) => scene.createLines(d, hooked ? { label: `s${i}`, hook: c.hook.name, ...c.hooked } : { label: `s${i}`, world: translate(c.plainY(0)) }));
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
      // The time the frame draws with: the clock steps before drawing.
      const t = (f + 1) * FIXED_DT;
      if (hooked) c.frameHooked?.(sets, t, f === FRAMES - 1);
      else for (const s of sets) s.setWorld(translate(c.plainY(t)));
      engine.frame(scene, camera, f * 1000 * FIXED_DT);
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
    }
    late = engine.stats.lateCompiles;
    scene.destroy();
    return pixels!;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** Pixels brighter than the panel: the sets drawn. */
function marked(a: Uint8ClampedArray): number {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) if (a[i] + a[i + 1] + a[i + 2] > 120) n++;
  return n;
}

async function main(): Promise<void> {
  for (const c of CASES) {
    for (const mode of MODES) {
      const plain = await render(mode, c, false);
      const hooked = await render(mode, c, true);
      const lateHooked = late;
      const d = diffImages(hooked, plain, W);
      const shown = marked(plain);
      check(`${c.name} ${mode.tier}${mode.scale !== undefined ? ` scale ${mode.scale}` : ''}`, d.pixels === 0 && lateHooked === 0 && shown > 800, { ...d, late: lateHooked, shown });
    }
  }
  // The offset moved what is drawn: the hooked offset frame is not the unmoved one.
  const still = await render(MODES[0], CASES[0], false);
  const moved = await render(MODES[0], CASES[1], true);
  check('offset moves the sets', diffImages(moved, still, W).pixels > 400, { pixels: diffImages(moved, still, W).pixels });
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
