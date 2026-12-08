// GPU check of custom material definitions (RFC 20 rung 2, slice 2.1; src/render/material-shaders.ts): each case draws
// a scene whose materials name a definition and a scene of engine materials that should give the same image, from
// fresh engines on canvases of their own, at tiers medium (MSAA, shadow maps) and low, and the frames must agree to
// the bit. The cases:
//   lit         every material (ground, boxes, a ball, spawned boxes) a definition rebuilding the engine's factor-only
//               material through shade(), against those materials: a caster and a receiver under a shadowed
//               directional light and a point light;
//   fog         the same in a scene with fog;
//   blended     a premultiplied definition, (shade · a, a), against the engine's blended material of alpha 0.5;
//   displaced   a definition whose vertex program lifts every vertex 0.5, against the boxes placed 0.5 higher: the
//               shadow follows (the depth pass runs the vertex program with the light's view);
//   (and in each, a double-sided card seen from behind, a definition with cull 'none' against a double-sided material)
//   draws       four spawned boxes on two materials of one definition with other values draw as many draws as four
//               on two engine materials.
// At tier medium the frames agree to the bit. At tier low (no MSAA, the scene upscaled from 0.85 with sharpening) the
// ball's curved surface differs by up to 4 in 8 bits on a few pixels (at most 16 of 76 800 measured): the compiler
// rounds the definition's world, normal and clip position, the same expressions as the engine's in other functions,
// differently by an ulp there, which flat faces never show. Low allows that much (LOW_SLACK) and no more; every fault
// the page was run against differs far more. Every frame with a definition also checks that nothing compiled late. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/material-shader-check/index.html --frames 3

import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { ShaderDesc } from '../../src/render/material-shaders.ts';
import { lookAt } from '../../src/scene/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FIXED_DT = 0.25, FRAMES = 3;
type Tier = 'low' | 'medium';

const geometryMesh = (name: string, g: ReturnType<typeof box>): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material: 1 });

/** The engine's factor-only material rebuilt: base colour (with alpha), roughness and metallic, emissive. */
const PLAIN: ShaderDesc = {
  name: 'plain', maxDisplacement: 0, castShadows: true, compat: 'omit',
  params: { base: 'vec4f', pbr: 'vec2f', emissive: 'vec3f' },
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
  let world = toWorld(v.position);
  return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal));
}
fn fragment(f: MaterialFragmentIn) -> vec4f {
  let p = f.params;
  return vec4f(shade(f, MaterialSurface(p.base.rgb, f.normal, p.pbr.x, p.pbr.y, 1.0, p.emissive)), 1.0);
}`,
};
const CLEAR: ShaderDesc = {
  ...PLAIN, name: 'clear', blend: 'premultiplied', castShadows: false,
  wgsl: PLAIN.wgsl.replace('return vec4f(shade(f, MaterialSurface(p.base.rgb, f.normal, p.pbr.x, p.pbr.y, 1.0, p.emissive)), 1.0);',
    'let a = p.base.a;\n  return vec4f(shade(f, MaterialSurface(p.base.rgb, f.normal, p.pbr.x, p.pbr.y, 1.0, p.emissive)) * a, a);'),
};
/** Both faces: the card behind the boxes shows its back face, whose normal the entry point turns to the viewer. */
const SIDED: ShaderDesc = { ...PLAIN, name: 'sided', cull: 'none' };
const LIFT: ShaderDesc = {
  ...PLAIN, name: 'lift', maxDisplacement: 0.5,
  wgsl: PLAIN.wgsl.replace('let world = toWorld(v.position);', 'let world = toWorld(v.position + vec3f(0.0, 0.5, 0.0));'),
};

interface Look { readonly color: readonly number[]; readonly roughness: number; readonly metallic: number; readonly emissive?: readonly number[] }
const LOOKS: readonly Look[] = [
  { color: [0.6, 0.6, 0.6, 1], roughness: 0.8, metallic: 0 },
  { color: [0.8, 0.25, 0.15, 1], roughness: 0.45, metallic: 0 },
  { color: [0.2, 0.35, 0.85, 1], roughness: 0.3, metallic: 0.6 },
  { color: [0.9, 0.8, 0.2, 1], roughness: 0.6, metallic: 0, emissive: [0.2, 0.1, 0] },
];

/** A look as an engine material, or as a material naming definition `shader` with the look's values. */
function material(name: string, look: Look, shader: string | null, alpha = 1): Record<string, unknown> {
  const base = [look.color[0], look.color[1], look.color[2], alpha];
  if (shader === null) {
    return { name, baseColorFactor: base, roughnessFactor: look.roughness, metallicFactor: look.metallic, emissiveFactor: look.emissive ?? [0, 0, 0], ...(alpha < 1 ? { alphaMode: 'blend' } : {}) };
  }
  return { name, shader, hookParams: { base, pbr: [look.roughness, look.metallic], emissive: look.emissive ?? [0, 0, 0] } };
}

interface Shot {
  readonly tier: Tier;
  /** The definition each material names, or null for engine materials. */
  readonly shader: string | null;
  readonly groundShader?: string | null;
  readonly lift?: number;
  readonly alpha?: number;
  readonly options?: SceneOptions;
  /** Spawn this many boxes on materials 1 and 2 in turn. */
  readonly spawns?: number;
}

let late = 0, dynamicDraws = 0;

async function shot(s: Shot): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: s.tier, fixedDt: FIXED_DT, maxDpr: 1 } as Parameters<typeof createEngine>[1]);
  // The frames this page compares are drawn different ways otherwise (direct-pass.ts): keep every one HDR.
  engine.post.directOutput = false;
  try {
    const y = 0.5 + (s.lift ?? 0), alpha = s.alpha ?? 1;
    const groundShader = s.groundShader === undefined ? s.shader : s.groundShader;
    const content = {
      textures: [],
      meshes: [
        buildMesh({ name: 'ground', positions: [-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], indices: [0, 2, 1, 0, 3, 2] }),
        geometryMesh('box', box(1, 1, 1)), geometryMesh('ball', sphere(0.55, 32, 16)),
        // A card whose front faces away from the camera (clockwise from it), drawn double-sided: its back face shows.
        buildMesh({ name: 'card', positions: [-0.7, 0, 0, 0.7, 0, 0, 0.7, 1.4, 0, -0.7, 1.4, 0], normals: [0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1], indices: [0, 2, 1, 0, 3, 2], material: 4 }),
      ],
      materials: [
        material('ground', LOOKS[0], groundShader), material('red', LOOKS[1], s.shader, alpha),
        material('blue', LOOKS[2], s.shader, alpha), material('lamp', LOOKS[3], s.shader, alpha),
        s.shader === null ? { ...material('card', LOOKS[1], null), doubleSided: true } : material('card', LOOKS[1], 'sided'),
      ],
      statics: [
        { mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1.3, y, 0], materials: [1] }, { mesh: 1, position: [0.2, y, -1], materials: [2] },
        { mesh: 1, position: [1.5, y, 0.6], rotation: [0, 0.38268343, 0, 0.92387953], materials: [3] },
        // Curved, so the specular footprint the entry point takes (shaderFootprint) is not 0.
        { mesh: 2, position: [-0.2, y + 0.05, 1.1], materials: [2] },
        { mesh: 3, position: [-2.4, 0, -1.6] },
      ],
      lights: [
        { kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true },
        { kind: 'point', position: [0, 2, 2], color: [0.4, 0.6, 1], intensity: 8, range: 8 },
      ],
    } as unknown as SceneContent;
    const shaders = [PLAIN, CLEAR, LIFT, SIDED].filter((d) => s.options?.shaders === undefined && JSON.stringify(content.materials).includes(`"shader":"${d.name}"`));
    const scene = await engine.createScene(content, { mergeStatics: false, ...(shaders.length > 0 ? { shaders } : {}), ...s.options });
    for (let k = 0; k < (s.spawns ?? 0); k++) {
      const h = scene.spawn(1, { materials: [1 + (k % 2)], position: [-2 + k * 1.2, y, 1.8] } as never);
      void h;
    }
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 6.5, 0, 0.5, 0);
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
      engine.frame(scene, camera, f * 1000 * FIXED_DT);
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
    }
    late = engine.stats.lateCompiles;
    dynamicDraws = engine.stats.dynamicDraws;
    scene.destroy();
    return pixels!;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** Distinct colours: a check that a frame is a scene, not a cleared canvas. */
function colours(a: Uint8ClampedArray): number {
  const seen = new Set<number>();
  for (let i = 0; i < a.length; i += 4) seen.add((a[i] << 16) | (a[i + 1] << 8) | a[i + 2]);
  return seen.size;
}

/** What tier low allows (see the header): 4 in 8 bits on at most 0.05 % of the pixels. */
const LOW_SLACK = { diff: 4, pixels: Math.ceil(W * H * 0.0005) };

/** The frames agree: to the bit at tier medium, within LOW_SLACK at tier low. */
function agree(tier: Tier, a: Uint8ClampedArray, b: Uint8ClampedArray): { pass: boolean; pixels: number; maxDiff: number; at: string } {
  const d = diffImages(a, b, W);
  return { ...d, pass: tier === 'medium' ? d.pixels === 0 : d.maxDiff <= LOW_SLACK.diff && d.pixels <= LOW_SLACK.pixels };
}

async function main(): Promise<void> {
  for (const tier of ['medium', 'low'] as const) {
    const plain = await shot({ tier, shader: null, spawns: 2 });
    const lit = await shot({ tier, shader: 'plain', spawns: 2 });
    const dl = agree(tier, lit, plain);
    check(`lit ${tier}`, dl.pass && late === 0 && colours(plain) > 500, { ...dl, late, colours: colours(plain) });

    const fog = { fog: { color: [0.55, 0.6, 0.7], density: 0.08 } } as unknown as SceneOptions;
    const foggy = await shot({ tier, shader: null, options: fog });
    const foggyDef = await shot({ tier, shader: 'plain', options: fog });
    const df = agree(tier, foggyDef, foggy);
    // With fog, medium within one 8-bit step on at most 8 pixels: the definition's program and the engine's round the
    // fogged sum apart there (measured since frame-set pipelines: 1 pixel by 1).
    const fogPass = tier === 'medium' ? df.maxDiff <= 1 && df.pixels <= 8 : df.pass;
    check(`fog ${tier}`, fogPass && late === 0 && diffImages(foggy, plain, W).pixels > 1000, { ...df, pass: fogPass, late });

    const blended = await shot({ tier, shader: null, groundShader: null, alpha: 0.5 });
    const blendedDef = await shot({ tier, shader: 'clear', groundShader: null, alpha: 0.5 });
    const db = agree(tier, blendedDef, blended);
    check(`blended ${tier}`, db.pass && late === 0 && diffImages(blended, plain, W).pixels > 1000, { ...db, late });

    const placed = await shot({ tier, shader: null, groundShader: null, lift: 0.5 });
    const lifted = await shot({ tier, shader: 'lift', groundShader: null });
    const dd = agree(tier, lifted, placed);
    check(`displaced ${tier}`, dd.pass && late === 0 && diffImages(placed, plain, W).pixels > 1000, { ...dd, late });

    await shot({ tier, shader: null, groundShader: null, spawns: 4 });
    const plainDraws = dynamicDraws;
    await shot({ tier, shader: 'plain', groundShader: null, spawns: 4 });
    check(`draws ${tier}`, dynamicDraws === plainDraws && late === 0, { dynamicDraws, plainDraws, late });
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
