// GPU check of portable hooks in the renderer (RFC 20 rung 1; src/render/hooks.ts): each case draws a scene whose
// material has a hook and a scene that gets the same result without one, and the two frames must agree to the bit,
// shadows included. Each frame comes from a fresh engine on its own canvas (the frame clock and the hook registry are
// an engine's), at tier medium (MSAA, shadow maps) and tier low (no MSAA). The cases:
//   identity    a vertex hook returning its input and a surface hook returning its input, against no hook;
//   offset      a vertex hook moving every vertex 0.5 up, against the meshes placed 0.5 higher;
//   animated    a vertex hook moving vertices by time × 0.5, against placements moved each frame: the shadow must
//               follow every frame (the views redraw without the static cache);
//   surface     a surface hook halving the base colour, against the material's factor halved;
//   no shadow   a hook that casts no shadow, against the same meshes placed with castShadows: false;
//   masked      the offset hook on an alpha-masked flag (stripes of alpha 0 and 1): the hooked mask depth pipelines;
//   user        a vertex hook moving vertices by user.y, the static's from StaticInstanceDesc.user and the dynamic's set
//               each frame by Scene.setUser to time × 0.5, against placements (the shadow follows each setUser);
//   user colour a surface hook scaling the base colour by user.x = 0.5, against the factor halved.
// Every frame with a hook also checks that nothing compiled late (stats.lateCompiles).
// Statics are not merged in either scene, so the unhooked one draws the same way. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/hook-render-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { lookAt } from '../../src/scene/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FIXED_DT = 0.25, FRAMES = 4;

function grid(name: string, n: number, size: number): ReturnType<typeof buildMesh> {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { positions.push((i / n - 0.5) * size, (j / n) * size, 0); uvs.push(i / n, j / n); }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; indices.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1); }
  // Material 1, the flag's (a mesh's submeshes draw with material 0 unless they name one).
  return buildMesh({ name, positions, uvs, indices, material: 1 });
}

const ground = buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] });
const flag = grid('flag', 8, 1.5);

interface Placement { readonly y: number; readonly castShadows?: boolean; readonly user?: readonly number[] }

/** The scene: the ground, the flag as a static at x −1 and as a dynamic instance at x 1, a sun casting shadows. */
/** 8 × 8 RGBA, alternate columns opaque and clear: what a masked flag cuts out of itself and of its shadow. */
const STRIPES = { width: 8, height: 8, data: Uint8Array.from({ length: 8 * 8 * 4 }, (_, i) => ((i >> 2) % 8 < 4 ? (i % 4 === 3 ? 255 : 220) : (i % 4 === 3 ? 0 : 220))) };

function content(flagMaterial: Record<string, unknown>, at: Placement): SceneContent {
  return {
    textures: [{ name: 'stripes', usage: 'baseColor', image: STRIPES, mipmaps: false }],
    meshes: [ground, flag],
    materials: [{ name: 'ground', baseColorFactor: [0.6, 0.6, 0.6, 1], roughnessFactor: 0.8 }, { name: 'flag', doubleSided: true, baseColorFactor: [0.8, 0.3, 0.2, 1], ...flagMaterial }],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1, at.y, 0], ...(at.castShadows === false ? { castShadows: false } : {}), ...(at.user ? { user: at.user } : {}) }],
    lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
  } as unknown as SceneContent;
}

/**
 * One frame of a scene: a fresh engine at `tier`, FRAMES frames of FIXED_DT, the dynamic flag at y `dynamicY(frame)`
 * before each, and the canvas read right after the last.
 */
/** Pipelines the last render compiled inside a frame. */
let late = 0;

async function render(
  tier: 'low' | 'medium', c: SceneContent, options: SceneOptions, dynamicY: (time: number) => number, at: Placement,
  dynamicUser?: (time: number) => readonly number[],
): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, fixedDt: FIXED_DT, maxDpr: 1 } as Parameters<typeof createEngine>[1]);
  try {
    const scene = await engine.createScene(c, { mergeStatics: false, ...options });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    const h = scene.spawn(1, at.castShadows === false ? { castShadows: false } : {});
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
      // The time the frame draws with: the clock steps before drawing (src/core/clock.ts tick).
      scene.setPosition(h, 1, dynamicY((f + 1) * FIXED_DT), 0);
      if (dynamicUser !== undefined) { const u = dynamicUser((f + 1) * FIXED_DT); scene.setUser(h, u[0], u[1], u[2]); }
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

const vertex = (body: string): string => `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(${body}, v.normal, v.tangent); }`;

/** An alpha-masked flag: the stripes' alpha, cut at 0.5, sampled nearest so both scenes cut the same texels. */
const MASKED = { alphaMode: 'mask', alphaCutoff: 0.5, baseColorTexture: 0, sampler: { magFilter: 'nearest', minFilter: 'nearest' } };

interface Case {
  readonly name: string;
  /** The flag material's own fields, in both scenes (default none). */
  readonly flag?: Record<string, unknown>;
  readonly hook: HookDesc;
  /** The flag material of the scene without the hook. */
  readonly plain: Record<string, unknown>;
  /** Where the scene without the hook puts the flag, at a frame's time. */
  readonly y: (time: number) => number;
  /** The hooked scene's user values: the static's, and the dynamic instance's at a frame's time. */
  readonly user?: readonly number[];
  readonly dynamicUser?: (time: number) => readonly number[];
  readonly castShadows?: boolean;
}

const CASES: Case[] = [
  {
    name: 'identity', plain: {}, y: () => 0,
    hook: { name: 'identity', wgsl: `${vertex('v.position')}\nfn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }`, maxDisplacement: 0, castShadows: true },
  },
  { name: 'offset', plain: {}, y: () => 0.5, hook: { name: 'offset', wgsl: vertex('v.position + vec3f(0.0, 0.5, 0.0)'), maxDisplacement: 0.5, castShadows: true } },
  { name: 'animated', plain: {}, y: (t) => t * 0.5, hook: { name: 'animated', wgsl: vertex('v.position + vec3f(0.0, v.time * 0.5, 0.0)'), maxDisplacement: 1, castShadows: true } },
  {
    name: 'surface', plain: { baseColorFactor: [0.4, 0.15, 0.1, 1] }, y: () => 0,
    hook: { name: 'surface', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }', castShadows: true },
  },
  { name: 'no shadow', plain: {}, y: () => 0, castShadows: false, hook: { name: 'quiet', wgsl: vertex('v.position'), maxDisplacement: 0 } },
  {
    name: 'user', plain: {}, y: (t) => t * 0.5, user: [0, FRAMES * FIXED_DT * 0.5, 0], dynamicUser: (t) => [0, t * 0.5, 0],
    hook: { name: 'user', wgsl: vertex('v.position + vec3f(0.0, v.user.y, 0.0)'), maxDisplacement: 1, castShadows: true },
  },
  {
    name: 'user colour', plain: { baseColorFactor: [0.4, 0.15, 0.1, 1] }, y: () => 0, user: [0.5, 0, 0], dynamicUser: () => [0.5, 0, 0],
    hook: { name: 'tinted', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.user.x; return o; }', castShadows: true },
  },
  {
    name: 'masked', plain: MASKED, flag: MASKED, y: () => 0.5,
    hook: { name: 'masked', wgsl: vertex('v.position + vec3f(0.0, 0.5, 0.0)'), maxDisplacement: 0.5, castShadows: true },
  },
];

async function main(): Promise<void> {
  for (const tier of ['medium', 'low'] as const) {
    for (const c of CASES) {
      const at = (y: number): Placement => ({ y, ...(c.castShadows === false ? { castShadows: false } : {}) });
      const hooked = await render(tier, content({ ...c.flag, hook: c.hook.name }, { y: 0, ...(c.user ? { user: c.user } : {}) }), { hooks: [c.hook] }, () => 0, { y: 0 }, c.dynamicUser);
      check(`${tier}: ${c.name}: nothing compiled inside a frame`, late === 0, { lateCompiles: late });
      const plain = await render(tier, content(c.plain, at(c.y(FRAMES * FIXED_DT))), {}, c.y, at(0));
      const d = diffImages(hooked, plain, W);
      check(`${tier}: ${c.name}`, d.pixels === 0, { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at });
    }
  }
  // The checks would pass on frames that never show a hooked flag: the flag, its colour and its shadow must be in view.
  const none = await render('medium', content({}, { y: 0 }), {}, () => 0, { y: 0 });
  const moved = await render('medium', content({}, { y: 0.5 }), {}, () => 0.5, { y: 0 });
  const d = diffImages(none, moved, W);
  check('the fixture shows a move of 0.5', d.pixels > 500, { pixels: d.pixels });
  // The flags draw with the flag's material (reddish), not the ground's.
  let red = 0;
  for (let i = 0; i < none.length; i += 4) if (none[i] > 1.6 * none[i + 1] && none[i] > 40) red++;
  check('the flags show the flag material', red > 2000, { red });
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
