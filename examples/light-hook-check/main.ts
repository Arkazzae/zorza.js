// GPU check of light hooks (RFC 20 rung 1 `light`; src/render/hooks.ts): each case draws a scene whose flag material
// has a hook with `fn light` and a scene that gets the same image without it, and the frames must agree to the bit,
// shadows included, at tier medium (MSAA, a shadowed directional and spot light) and tier low (no shadow maps). The
// scene's lights reach both loops of shadeSurface: a directional light, a spot and a point light. The cases:
//   engine term   l.brdf × (l.color × l.shadow), against no hook;
//   NoL gate      the same × (NoL > 0), against no hook (lights behind the surface never reach the hook);
//   specular      the engine term on a KHR_materials_specular material (the brdfSpecular text), against no hook;
//   coated        the engine term on a KHR_materials_clearcoat material, against no hook: the coat's lobe, added after
//                 the light term, must see the shadowed radiance;
//   zero          a hook returning 0, against the flags placed with lightMask 0 (no light reaches them), no shadows;
//   inputs one    the engine term × a parameter × user.x, both 1, against no hook;
//   inputs zero   the same with the parameter 0, against lightMask 0, no shadows;
//   surface too   a surface hook halving the base and the engine term, against the base colour factor halved;
//   consistent    the engine term, zeroed unless NoL and NoV are the cosines of the normal with the direction and the
//                 view (NoV clamped at 1e-4, as the engine clamps it), against no hook: a wrong cosine darkens it.
// And a toon ramp, which must differ from no hook and draw the same image twice, and an unlit material naming a light
// hook, which createScene refuses. Every hooked frame checks that nothing compiled late. ?backend=webgl2 runs every
// case on WebGL 2 (src/render/gl/hooks.ts withLightHook). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/light-hook-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FIXED_DT = 0.25, FRAMES = 3;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
// WebGL 2 compiles the hooked program and the plain one apart, and its shader compiler may round the same arithmetic
// of the two a last bit apart: on Apple M5 one pixel off by 1 in some cases whose hook recomputes the engine's term,
// and the same with the engine's own term written into the hooked program, so it is not the hook's composition. There
// those cases allow RECOMPUTE_PIXELS pixels off by at most 1; WebGPU, and the cases against lightMask 0, stay exact.
const RECOMPUTE_PIXELS = BACKEND === 'webgl2' ? 4 : 0;
/** Cases WebGL 2 skips for now, published as the harness's `skipped`. */
const skipped: string[] = [];

function grid(name: string, n: number, size: number): ReturnType<typeof buildMesh> {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { positions.push((i / n - 0.5) * size, (j / n) * size, 0.3 * Math.sin(i / n * 3)); uvs.push(i / n, j / n); }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; indices.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1); }
  return buildMesh({ name, positions, uvs, indices, material: 1 });
}

const ground = buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] });
const flag = grid('flag', 12, 1.6);
const FLAG = { name: 'flag', doubleSided: true, baseColorFactor: [0.8, 0.35, 0.2, 1], roughnessFactor: 0.45, metallicFactor: 0.1 };

function content(flagMaterial: Record<string, unknown>, lightMask?: number, shadows = true): SceneContent {
  return {
    textures: [], meshes: [ground, flag],
    materials: [{ name: 'ground', baseColorFactor: [0.6, 0.6, 0.6, 1], roughnessFactor: 0.8 }, { ...FLAG, ...flagMaterial }],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1, 0, 0], user: [1, 0, 0], ...(lightMask !== undefined ? { lightMask } : {}) }],
    lights: [
      { kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 2.5, castShadows: shadows },
      { kind: 'spot', position: [2, 3, 2], direction: [-0.5, -0.8, -0.6], innerAngle: 0.3, outerAngle: 0.6, range: 12, intensity: 30, color: [0.6, 0.8, 1], castShadows: shadows },
      { kind: 'point', position: [-2, 1.5, 1.5], range: 6, intensity: 6, color: [1, 0.5, 0.3] },
    ],
  } as unknown as SceneContent;
}

let late = 0;

/** FRAMES frames of a fresh engine at `tier`, a dynamic flag beside the static one (its light mask too); the last read. */
async function render(tier: 'low' | 'medium', c: SceneContent, options: SceneOptions, lightMask?: number): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, fixedDt: FIXED_DT, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  // The frames this page compares are drawn different ways otherwise (direct-pass.ts): keep every one HDR.
  engine.post.directOutput = false;
  try {
    const scene = await engine.createScene(c, { mergeStatics: false, ...options });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    const h = scene.spawn(1, { ...(lightMask !== undefined ? { lightMask } : {}) });
    scene.setPosition(h, 1, 0, 0);
    scene.setUser(h, 1, 0, 0);
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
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

const ENGINE_TERM = 'l.brdf * (l.color * l.shadow)';
// castShadows: hooked meshes cast only when their hook says so (HookDesc.castShadows), and the plain scenes' flags cast.
const light = (name: string, body: string, extra: Partial<HookDesc> = {}): HookDesc => ({ name, wgsl: `fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return ${body}; }`, castShadows: true, ...extra });

interface Case {
  readonly name: string;
  readonly hook: HookDesc;
  /** The flag material's own fields in the hooked scene (besides the hook) and in the plain one. */
  readonly flag?: Record<string, unknown>;
  readonly plain?: Record<string, unknown>;
  /**
   * The plain scene's flags get no light (lightMask 0). An instance with lightMask 0 casts no shadow for those lights
   * either, so both scenes draw without shadow maps.
   */
  readonly dark?: boolean;
  /** Why WebGL 2 skips the case for now (it is listed in the harness's `skipped`). */
  readonly glSkip?: string;
}

const CASES: readonly Case[] = [
  { name: 'engine term', hook: light('engineTerm', ENGINE_TERM) },
  { name: 'NoL gate', hook: light('nolGate', `${ENGINE_TERM} * select(0.0, 1.0, l.NoL > 0.0)`) },
  { name: 'specular', hook: light('specTerm', ENGINE_TERM), flag: { specular: { factor: 0.7, colorFactor: [1, 0.6, 0.4] } }, plain: { specular: { factor: 0.7, colorFactor: [1, 0.6, 0.4] } } },
  // The coat's lobe reads the radiance after the light term: it must carry the shadow there, hooked or not.
  { name: 'coated', hook: light('coatTerm', ENGINE_TERM), flag: { clearcoat: { factor: 1, roughnessFactor: 0.6 } }, plain: { clearcoat: { factor: 1, roughnessFactor: 0.6 } } },
  { name: 'zero', hook: light('zero', 'vec3f(0.0)'), dark: true },
  { name: 'inputs one', hook: light('inputs', `${ENGINE_TERM} * s.params.k * s.user.x`, { params: { k: 'f32' } }), flag: { hookParams: { k: 1 } } },
  { name: 'inputs zero', hook: light('inputs', `${ENGINE_TERM} * s.params.k * s.user.x`, { params: { k: 'f32' } }), flag: { hookParams: { k: 0 } }, dark: true },
  {
    name: 'consistent',
    hook: light('consistent', `${ENGINE_TERM} * select(1.0, 0.0, abs(l.NoL - dot(l.normal, l.direction)) > 1e-5 || abs(l.NoV - max(dot(l.normal, l.view), 1e-4)) > 1e-5)`),
  },
  {
    name: 'surface too',
    hook: { name: 'halfLit', castShadows: true, wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }\nfn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return ${ENGINE_TERM}; }` },
    plain: { baseColorFactor: [0.4, 0.175, 0.1, 1] },
  },
];

const TOON = light('toon', 's.base * l.color * select(0.2, 1.0, l.NoL * l.shadow > 0.4)');

async function main(): Promise<void> {
  for (const tier of ['medium', 'low'] as const) {
    for (const c of CASES) {
      if (BACKEND === 'webgl2' && c.glSkip !== undefined) { skipped.push(`${tier}: ${c.name} (${c.glSkip})`); continue; }
      const shadows = c.dark !== true;
      const hooked = await render(tier, content({ ...(c.flag ?? {}), hook: c.hook.name }, undefined, shadows), { hooks: [c.hook] });
      const lateHooked = late;
      const plain = await render(tier, content(c.plain ?? {}, c.dark ? 0 : undefined, shadows), {}, c.dark ? 0 : undefined);
      const d = diffImages(hooked, plain, W);
      let big = '';
      for (let i = 0; i < hooked.length && big.length < 300; i += 4) {
        const x = Math.max(Math.abs(hooked[i] - plain[i]), Math.abs(hooked[i + 1] - plain[i + 1]), Math.abs(hooked[i + 2] - plain[i + 2]));
        if (x > 8) big += `${(i / 4) % W},${Math.floor(i / 4 / W)}:${hooked[i]},${hooked[i + 1]},${hooked[i + 2]}/${plain[i]},${plain[i + 1]},${plain[i + 2]} `;
      }
      const allowed = c.dark === true ? 0 : RECOMPUTE_PIXELS;
      check(`${c.name} ${tier}`, d.pixels <= allowed && (d.pixels === 0 || d.maxDiff <= 1) && lateHooked === 0, { ...d, big, late: lateHooked });
    }
    const plain = await render(tier, content({}), {});
    const toon = await render(tier, content({ hook: 'toon' }), { hooks: [TOON] });
    const again = await render(tier, content({ hook: 'toon' }), { hooks: [TOON] });
    const changed = diffImages(toon, plain, W, 8), stable = diffImages(toon, again, W);
    check(`toon ${tier}`, changed.pixels > 2000 && stable.pixels === 0 && late === 0, { changed: changed.pixels, stable: stable.pixels, late });
  }
  let refused = '';
  try {
    await render('low', content({ unlit: true, hook: 'toon' }), { hooks: [TOON] });
  } catch (e) {
    refused = String((e as Error).message);
  }
  check('unlit refused', /an unlit material draws its base colour without lights/.test(refused), { refused });
  (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza.stats.skipped = skipped;
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
