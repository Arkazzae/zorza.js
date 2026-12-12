// GPU check of custom material definitions (RFC 20 rung 2, slices 2.1, 2.2 and 2.3; src/render/material-shaders.ts): each case draws
// a scene whose materials name a definition and a scene of engine materials that should give the same image, from
// fresh engines on canvases of their own, at tiers medium (MSAA, shadow maps) and low, and the frames must agree to
// the bit. The cases:
//   lit         every material (ground, boxes, a ball, spawned boxes) a definition rebuilding the engine's factor-only
//               material through shade(), against those materials: a caster and a receiver under a shadowed
//               directional light and a point light;
//   fog         the same in a scene with fog;
//   blended     a premultiplied definition, (shade · a, a), against the engine's blended material of alpha 0.5;
//   displaced   a definition whose vertex program lifts every vertex by one unit, against the meshes placed one unit higher: the
//               shadow follows (the depth pass runs the vertex program with the light's view);
//   (and in each, a double-sided card seen from behind, a definition with cull 'none' against a double-sided material)
//   draws       four spawned boxes on two materials of one definition with other values draw as many draws as four
//               on two engine materials;
//   masked      a panel in front of the boxes, a masked definition (blend 'mask') whose coverage is a texture's alpha
//               (graded, sampled with the material's filtering sampler) against the engine's mask material with that
//               texture: the same pixels are cut out of the panel and of its shadow, and the panel is lit alike;
//   dissolve    a panel of 6 × 4 cells whose masked definition dissolves cells by a hash of the cell its uv falls in
//               against a parameter, against a mesh of only the cells it keeps, with the engine's material: holes in
//               the panel and its shadow where the cells went;
//   tinted      the masked panel with an instance tint, a definition reading MaterialFragmentIn.tint into its colour
//               and coverage against the engine's mask material, which multiplies the tint into both.
// With ?backend=webgl2 the page checks the compat stand-in instead (slice 2.3; WebGL 2 draws no definition's program):
//   compat      every material naming a definition whose compat is a material hook, against the same scene with the
//               materials naming that hook directly, with the values it declares: to the bit;
//   omit        the lamp box's material naming a definition whose compat is 'omit', against the scene without the
//               lamp box: to the bit, shadow included; the omission is reported once (EngineOptions.onError).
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
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FIXED_DT = 0.25, FRAMES = 3;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
type Tier = 'low' | 'medium';

const geometryMesh = (name: string, g: ReturnType<typeof box>): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material: 1 });

/** Match the stock factor-only path including interpolated instance tint, even for white instances. */
const PLAIN: ShaderDesc = {
  name: 'plain', maxDisplacement: 0, castShadows: true, compat: 'omit',
  params: { base: 'vec4f', pbr: 'vec2f', emissive: 'vec3f' },
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
  let world = toWorld(v.position);
  return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal));
}
fn fragment(f: MaterialFragmentIn) -> vec4f {
  let p = f.params;
  let base = p.base * f.tint;
  return vec4f(shade(f, MaterialSurface(base.rgb, f.normal, p.pbr.x, p.pbr.y, 1.0, p.emissive)), 1.0);
}`,
};
const CLEAR: ShaderDesc = {
  ...PLAIN, name: 'clear', blend: 'premultiplied', castShadows: false,
  wgsl: PLAIN.wgsl.replace('return vec4f(shade(f, MaterialSurface(base.rgb, f.normal, p.pbr.x, p.pbr.y, 1.0, p.emissive)), 1.0);',
    'let a = base.a;\n  return vec4f(shade(f, MaterialSurface(base.rgb, f.normal, p.pbr.x, p.pbr.y, 1.0, p.emissive)) * a, a);'),
};
/** Both faces: the card behind the boxes shows its back face, whose normal the entry point turns to the viewer. */
const SIDED: ShaderDesc = { ...PLAIN, name: 'sided', cull: 'none' };
const LIFT_DISTANCE = 1;
const LIFT: ShaderDesc = {
  ...PLAIN, name: 'lift', maxDisplacement: LIFT_DISTANCE,
  wgsl: PLAIN.wgsl.replace('let world = toWorld(v.position);', `let world = toWorld(v.position + vec3f(0.0, ${LIFT_DISTANCE}.0, 0.0));`),
};
/** PLAIN's vertex program handing on the uv. */
const UV_VERTEX = `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
  let world = toWorld(v.position);
  return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal), MaterialVaryings(v.uv));
}`;
/**
 * The engine's mask material with a base colour texture, rebuilt: the colour is the texture's times the base colour
 * (sampled after a fragment may have been discarded), the coverage its alpha times the base alpha.
 */
const MASKED: ShaderDesc = {
  ...PLAIN, name: 'masked', blend: 'mask', textures: ['holes'], varyings: { uv: 'vec2f' },
  wgsl: `${UV_VERTEX}
fn fragment(f: MaterialFragmentIn) -> vec4f {
  let p = f.params;
  let base = textureSample(holes, hookSampler, f.varyings.uv).rgb * p.base.rgb;
  return vec4f(shade(f, MaterialSurface(base, f.normal, p.pbr.x, p.pbr.y, 1.0, p.emissive)), 1.0);
}
fn coverage(f: MaterialFragmentIn) -> f32 {
  return textureSample(holes, hookSampler, f.varyings.uv).a * f.params.base.a;
}`,
};
/** MASKED reading the instance's tint as the engine's mask material does: into the colour and the coverage. */
const TINTED: ShaderDesc = {
  ...MASKED, name: 'tinted',
  wgsl: MASKED.wgsl.replace('.rgb * p.base.rgb;', '.rgb * p.base.rgb * f.tint.rgb;').replace('* f.params.base.a;', '* f.params.base.a * f.tint.a;'),
};
/** The dissolve's cells: the panel's uv is the centre of its cell on every vertex of the cell (cellsMesh). */
const CELLS_X = 6, CELLS_Y = 4, CUT = 0.6;
/** An integer hash (PCG's output permutation), the same in WGSL and here. */
function cellHash(n: number): number {
  let h = (Math.imul(n, 747796405) + 2891336453) >>> 0;
  h = Math.imul(((h >>> ((h >>> 28) + 4)) ^ h) >>> 0, 277803737) >>> 0;
  return ((h >>> 22) ^ h) >>> 0;
}
const cellValue = (i: number, j: number): number => Math.fround(Math.fround(cellHash(i + j * CELLS_X) & 65535) / 65535);
const DISSOLVE: ShaderDesc = {
  ...PLAIN, name: 'dissolve', blend: 'mask', params: { ...PLAIN.params, cut: 'f32' }, varyings: { uv: 'vec2f' },
  wgsl: `${UV_VERTEX}
fn fragment(f: MaterialFragmentIn) -> vec4f {
  let p = f.params;
  return vec4f(shade(f, MaterialSurface(p.base.rgb, f.normal, p.pbr.x, p.pbr.y, 1.0, p.emissive)), 1.0);
}
fn cellHash(n: u32) -> u32 {
  var h = n * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (h >> 22u) ^ h;
}
fn coverage(f: MaterialFragmentIn) -> f32 {
  let cell = vec2u(floor(f.varyings.uv * vec2f(${CELLS_X}.0, ${CELLS_Y}.0)));
  let value = f32(cellHash(cell.x + cell.y * ${CELLS_X}u) & 65535u) / 65535.0;
  return select(0.0, 1.0, value >= f.params.cut);
}`,
};

/** 16 × 16 RGBA: white, its alpha graded over the whole range, so the cutoff falls inside texels and between them. */
const HOLES = { width: 16, height: 16, data: Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => (i % 4 === 3 ? ((i >> 2) * 37 + ((i >> 2) >> 4) * 91) % 256 : 255)) };
/** The panel: 1.6 × 1.2, facing the camera (+z), standing on the ground in front of the boxes; uv 0–2 across. */
const PANEL_AT = [1, 0.25, 2.3];
const panelMesh = buildMesh({
  name: 'panel', positions: [-0.8, 0, 0, 0.8, 0, 0, 0.8, 1.2, 0, -0.8, 1.2, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  uvs: [0, 2, 2, 2, 2, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 5,
});
/** The panel as CELLS_X × CELLS_Y cells of their own vertices, each with its centre's uv; `keep` picks the cells. */
function cellsMesh(name: string, keep: (i: number, j: number) => boolean): ReturnType<typeof buildMesh> {
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j < CELLS_Y; j++) {
    for (let i = 0; i < CELLS_X; i++) {
      if (!keep(i, j)) continue;
      const x0 = -0.8 + (1.6 * i) / CELLS_X, x1 = -0.8 + (1.6 * (i + 1)) / CELLS_X, y0 = (1.2 * j) / CELLS_Y, y1 = (1.2 * (j + 1)) / CELLS_Y;
      const n = positions.length / 3, u = (i + 0.5) / CELLS_X, v = (j + 0.5) / CELLS_Y;
      positions.push(x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y1, 0);
      for (let k = 0; k < 4; k++) { normals.push(0, 0, 1); uvs.push(u, v); }
      indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
    }
  }
  return buildMesh({ name, positions, normals, uvs, indices, material: 5 });
}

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

interface Panel {
  readonly mesh: ReturnType<typeof buildMesh>;
  readonly material: Record<string, unknown>;
  /** The panel's instance tint (StaticInstanceDesc.tint). */
  readonly tint?: readonly number[];
}

/** The stand-in hook of the compat cases: the base colour from its parameters, the rest as the engine's surface. */
const STANDIN = {
  name: 'standin', params: { base: 'vec4f' },
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn {\n  var o = s;\n  o.base = s.params.base.rgb;\n  return o;\n}',
};

interface Shot {
  readonly tier: Tier;
  /** A panel in front of the boxes, with its material (index 5) and texture 0 (HOLES). */
  readonly panel?: Panel;
  /** The definition each material names, or null for engine materials. */
  readonly shader: string | null;
  readonly groundShader?: string | null;
  readonly lift?: number;
  readonly alpha?: number;
  readonly options?: SceneOptions;
  /** Spawn this many boxes on materials 1 and 2 in turn. */
  readonly spawns?: number;
  /** Changes the scene's content before it is built. */
  readonly edit?: (c: { materials: Record<string, unknown>[]; statics: Record<string, unknown>[] }) => void;
}

let late = 0, dynamicDraws = 0, gpuErrors = 0;
/** What the engines reported through EngineOptions.onError. */
const reported: string[] = [];

async function shot(s: Shot): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  // The backend the page asks for, or a failure: a start on another backend must not pass in its place.
  const engine = await createEngine(canvas, { backend: BACKEND, tier: s.tier, fixedDt: FIXED_DT, maxDpr: 1, onError: (m: string) => { reported.push(m); } } as Parameters<typeof createEngine>[1]);
  if (engine.backend !== BACKEND) { engine.destroy(); throw new Error(`material-shader-check?backend=${BACKEND} started ${engine.backend}`); }
  // The frames this page compares are drawn different ways otherwise (direct-pass.ts): keep every one HDR.
  engine.post.directOutput = false;
  try {
    // With no initial Y translation, the test adds the same displacement once in each shader path.
    // This keeps the dequantized sphere's curved surface in the same f32 position down to the last bit.
    const displacementCase = s.lift !== undefined || s.shader === 'lift';
    const y = displacementCase ? s.lift ?? 0 : 0.5, alpha = s.alpha ?? 1;
    const groundShader = s.groundShader === undefined ? s.shader : s.groundShader;
    const content = {
      textures: s.panel === undefined ? [] : [{ name: 'holes', usage: 'baseColor', image: HOLES }],
      meshes: [
        buildMesh({ name: 'ground', positions: [-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], indices: [0, 2, 1, 0, 3, 2] }),
        geometryMesh('box', box(1, 1, 1)), geometryMesh('ball', sphere(0.55, 32, 16)),
        // A card whose front faces away from the camera (clockwise from it), drawn double-sided: its back face shows.
        buildMesh({ name: 'card', positions: [-0.7, 0, 0, 0.7, 0, 0, 0.7, 1.4, 0, -0.7, 1.4, 0], normals: [0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1], indices: [0, 2, 1, 0, 3, 2], material: 4 }),
        ...(s.panel === undefined ? [] : [s.panel.mesh]),
      ],
      materials: [
        material('ground', LOOKS[0], groundShader), material('red', LOOKS[1], s.shader, alpha),
        material('blue', LOOKS[2], s.shader, alpha), material('lamp', LOOKS[3], s.shader, alpha),
        s.shader === null ? { ...material('card', LOOKS[1], null), doubleSided: true } : material('card', LOOKS[1], 'sided'),
        ...(s.panel === undefined ? [] : [s.panel.material]),
      ],
      statics: [
        { mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1.3, y, 0], materials: [1] }, { mesh: 1, position: [0.2, y, -1], materials: [2] },
        { mesh: 1, position: [1.5, y, 0.6], rotation: [0, 0.38268343, 0, 0.92387953], materials: [3] },
        // Curved, so the specular footprint the entry point takes (shaderFootprint) is not 0.
        { mesh: 2, position: [-0.2, y + (displacementCase ? 0 : 0.05), 1.1], materials: [2] },
        { mesh: 3, position: [-2.4, 0, -1.6] },
        ...(s.panel === undefined ? [] : [{ mesh: 4, position: PANEL_AT, ...(s.panel.tint === undefined ? {} : { tint: s.panel.tint }) }]),
      ],
      lights: [
        { kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true },
        { kind: 'point', position: [0, 2, 2], color: [0.4, 0.6, 1], intensity: 8, range: 8 },
      ],
    } as unknown as SceneContent;
    s.edit?.(content as unknown as Parameters<NonNullable<Shot['edit']>>[0]);
    const shaders = [PLAIN, CLEAR, LIFT, SIDED, MASKED, TINTED, DISSOLVE].filter((d) => s.options?.shaders === undefined && JSON.stringify(content.materials).includes(`"shader":"${d.name}"`));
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
    gpuErrors = engine.stats.gpuErrors;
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

/** WebGL 2: the compat stand-in (slice 2.3). */
async function compatCases(): Promise<void> {
  for (const tier of ['medium', 'low'] as const) {
    // Compat: the materials of a definition whose compat is STANDIN, against the materials naming STANDIN directly.
    const standIn = { ...PLAIN, name: 'plainstand', compat: 'standin' }, sidedStand = { ...SIDED, name: 'sidedstand', compat: 'standin' };
    const naming = (shader: boolean) => (c: Parameters<NonNullable<Shot['edit']>>[0]): void => {
      for (const m of c.materials) {
        if (m.shader === undefined) continue;
        const base = (m.hookParams as { base: number[] }).base;
        if (shader) m.shader = m.name === 'card' ? 'sidedstand' : 'plainstand';
        else { delete m.shader; m.hook = 'standin'; m.hookParams = { base }; if (m.name === 'card') m.doubleSided = true; }
      }
    };
    const viaCompat = await shot({ tier, shader: 'plain', spawns: 2, edit: naming(true), options: { mergeStatics: false, hooks: [STANDIN], shaders: [standIn, sidedStand] } as unknown as SceneOptions });
    const compatLate = late;
    const viaHook = await shot({ tier, shader: 'plain', spawns: 2, edit: naming(false), options: { mergeStatics: false, hooks: [STANDIN] } as unknown as SceneOptions });
    const engineMaterials = await shot({ tier, shader: null, spawns: 2 });
    const dc = diffImages(viaCompat, viaHook, W);
    check(`compat ${tier}`, dc.pixels === 0 && compatLate === 0 && diffImages(viaHook, engineMaterials, W).pixels > 1000, { ...dc, late: compatLate });

    // Omit: the lamp box's material names a definition whose compat is 'omit', against the scene without the lamp box.
    const gone = { ...PLAIN, name: 'gone', compat: 'omit' };
    reported.length = 0;
    const omitted = await shot({ tier, shader: null, edit: (c) => { c.materials[3] = { name: 'lamp', shader: 'gone', hookParams: { base: [1, 1, 1, 1] } }; }, options: { mergeStatics: false, shaders: [gone] } as unknown as SceneOptions });
    const omittedLate = late, omittedErrors = gpuErrors;
    const without = await shot({ tier, shader: null, edit: (c) => { c.statics.splice(3, 1); } });
    const withLamp = await shot({ tier, shader: null });
    const dm = diffImages(omitted, without, W);
    const once = reported.filter((m) => m.includes("compat is 'omit'")).length;
    check(`omit ${tier}`, dm.pixels === 0 && omittedLate === 0 && omittedErrors === 0 && once === 1 && diffImages(without, withLamp, W).pixels > 500,
      { ...dm, late: omittedLate, once, gpuErrors: omittedErrors });
  }
}

async function main(): Promise<void> {
  if (BACKEND === 'webgl2') {
    await compatCases();
    finishChecks();
    const g = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
    const tock = (): void => { g.frame++; requestAnimationFrame(tock); };
    requestAnimationFrame(tock);
    return;
  }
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

    const placed = await shot({ tier, shader: null, groundShader: null, lift: LIFT_DISTANCE });
    const lifted = await shot({ tier, shader: 'lift', groundShader: null });
    const dd = agree(tier, lifted, placed);
    check(`displaced ${tier}`, dd.pass && late === 0 && diffImages(placed, plain, W).pixels > 1000, { ...dd, late });

    await shot({ tier, shader: null, groundShader: null, spawns: 4 });
    const plainDraws = dynamicDraws;
    await shot({ tier, shader: 'plain', groundShader: null, spawns: 4 });
    check(`draws ${tier}`, dynamicDraws === plainDraws && late === 0, { dynamicDraws, plainDraws, late });

    // Masked: the panel's material is the engine's mask material or the definition rebuilding it; the rest as plain.
    const factors = { base: [0.85, 0.8, 0.35, 1], pbr: [0.5, 0], emissive: [0, 0, 0] };
    const engineMask = { name: 'panel', baseColorTexture: 0, baseColorFactor: factors.base, roughnessFactor: 0.5, metallicFactor: 0, alphaMode: 'mask', alphaCutoff: 0.5 };
    const maskedEngine = await shot({ tier, shader: null, panel: { mesh: panelMesh, material: engineMask } });
    const maskedDef = await shot({ tier, shader: null, panel: { mesh: panelMesh, material: { name: 'panel', shader: 'masked', hookParams: factors, hookTextures: { holes: 0 }, alphaCutoff: 0.5 } } });
    const maskedLate = late;
    const solid = await shot({ tier, shader: null, panel: { mesh: panelMesh, material: { ...engineMask, alphaMode: 'opaque' } } });
    const dm = agree(tier, maskedDef, maskedEngine);
    const bare = await shot({ tier, shader: null });
    const holes = diffImages(maskedEngine, solid, W).pixels, panelShown = diffImages(maskedEngine, bare, W).pixels;
    check(`masked ${tier}`, dm.pass && maskedLate === 0 && holes > 1000 && panelShown > 3000, { ...dm, late: maskedLate, holes, panelShown });

    // Tinted: the panel's instance tint, which the engine's mask material multiplies into its colour and coverage and
    // a definition applies where it reads MaterialFragmentIn.tint.
    const tint = [0.9, 0.75, 1, 0.8];
    const tintedEngine = await shot({ tier, shader: null, panel: { mesh: panelMesh, material: engineMask, tint } });
    const tintedDef = await shot({ tier, shader: null, panel: { mesh: panelMesh, material: { name: 'panel', shader: 'tinted', hookParams: factors, hookTextures: { holes: 0 }, alphaCutoff: 0.5 }, tint } });
    const tintedLate = late;
    const dt = agree(tier, tintedDef, tintedEngine);
    const tinted = diffImages(tintedEngine, maskedEngine, W).pixels;
    check(`tinted ${tier}`, dt.pass && tintedLate === 0 && tinted > 1000, { ...dt, late: tintedLate, tinted });

    // Dissolve: the definition on all cells against the engine's material on the cells it keeps.
    const kept = (i: number, j: number): boolean => cellValue(i, j) >= Math.fround(CUT);
    let margin = 1, keptCells = 0;
    for (let j = 0; j < CELLS_Y; j++) for (let i = 0; i < CELLS_X; i++) { margin = Math.min(margin, Math.abs(cellValue(i, j) - CUT)); keptCells += kept(i, j) ? 1 : 0; }
    const flat = { name: 'panel', baseColorFactor: factors.base, roughnessFactor: 0.5, metallicFactor: 0 };
    const cut = await shot({ tier, shader: null, panel: { mesh: cellsMesh('cut', kept), material: flat } });
    const dissolved = await shot({ tier, shader: null, panel: { mesh: cellsMesh('cells', () => true), material: { name: 'panel', shader: 'dissolve', hookParams: { ...factors, cut: CUT } } } });
    const dissolvedLate = late;
    const whole = await shot({ tier, shader: null, panel: { mesh: cellsMesh('whole', () => true), material: flat } });
    const dv = agree(tier, dissolved, cut);
    const gone = diffImages(cut, whole, W).pixels;
    check(`dissolve ${tier}`, dv.pass && dissolvedLate === 0 && gone > 1000 && margin > 1e-3 && keptCells > 4 && keptCells < CELLS_X * CELLS_Y - 4,
      { ...dv, late: dissolvedLate, gone, margin, keptCells });
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
