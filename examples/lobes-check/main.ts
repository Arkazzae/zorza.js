// GPU check of the KHR material lobes (materials.ts FEATURE_LOBES; shaders/lobes.wgsl.ts, shaders/gl/lobes.glsl.ts): a
// sphere and a floor under a shadowed directional light and a point light, with the default environment and with a
// custom HDR one (medium and low tiers). For each lobe:
//   off      the lobe declared with its factor at 0 (with its maps), against the material without it: to the bit;
//   white    the lobe with white maps against the same factors without maps: within two 8-bit steps on at most 64 pixels;
//   channels maps whose four channels differ against the factors they stand for (the colour decoded from sRGB, the
//            alpha linear), with two textures and with one for both: the same bound;
//   on       the lobe against the plain material, under each environment: it must change the frame;
//   head on  a sheen surface met and lit along its normal, in 90 orientations: one colour (N·V, N·L round past 1);
//   combined every lobe with a normal map, a coat and fog: it draws, with nothing compiled late and no GPU error.
// ?show=1 leaves one labelled canvas per lobe on the page to look at. ?backend=webgl2 runs on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/lobes-check/index.html --frames 3

import { sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { environmentFixture } from '../environment/fixture.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240;
const PARAMS = new URLSearchParams(location.search);
const BACKEND = PARAMS.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
type Tier = 'low' | 'medium';
type Environment = 'default' | 'hdr';

const solid = (r: number, g: number, b: number): { width: number; height: number; data: Uint8Array } =>
  ({ width: 2, height: 2, data: Uint8Array.from({ length: 16 }, (_, k) => [r, g, b, 255][k % 4]) });

const BASE: MaterialDesc = { name: 'blue cloth', color: [0.05, 0.08, 0.3], roughness: 0.8, metallic: 0 };
const LACQUER: MaterialDesc = { name: 'lacquer', color: [0.02, 0.02, 0.025], roughness: 0.25, metallic: 0 };
const STEEL: MaterialDesc = { name: 'steel', color: [0.6, 0.6, 0.62], roughness: 0.3, metallic: 1 };
const CLAY: MaterialDesc = { name: 'clay', color: [0.55, 0.3, 0.18], roughness: 0.95, metallic: 0 };

// Texture indices of content(): 0 white sRGB, 1 white linear, 2 a bumpy normal map, then the rows below.
/** An sRGB texel (188, 128, 255) with alpha 64, and a linear one with alpha 128: four channels that differ. */
const srgb = (v: number): number => (v / 255 <= 0.04045 ? v / 255 / 12.92 : (((v / 255) + 0.055) / 1.055) ** 2.4);
const rgba = (r: number, g: number, b: number, a: number): { width: number; height: number; data: Uint8Array } =>
  ({ width: 2, height: 2, data: Uint8Array.from({ length: 16 }, (_, k) => [r, g, b, a][k % 4]) });
const TINT = [srgb(188), srgb(128), srgb(255)] as const;

interface Lobe {
  readonly name: string;
  readonly base: MaterialDesc;
  readonly on: Partial<MaterialDesc>;
  readonly off: Partial<MaterialDesc>;
  readonly white: Partial<MaterialDesc>;
  /** Pairs of a textured material and the factors it must draw as: its channels and colour spaces. */
  readonly channels: readonly (readonly [string, Partial<MaterialDesc>, Partial<MaterialDesc>])[];
}

const LOBES: readonly Lobe[] = [
  {
    name: 'sheen', base: BASE,
    on: { sheen: { color: [0.9, 0.5, 0.2], roughness: 0.4 } },
    off: { sheen: { color: [0, 0, 0], roughness: 0.4, colorTexture: 0, roughnessTexture: 1 } },
    white: { sheen: { color: [0.9, 0.5, 0.2], roughness: 0.4, colorTexture: 0, roughnessTexture: 1 } },
    channels: [
      ['two textures', { sheen: { color: [0.9, 0.8, 0.7], roughness: 0.8, colorTexture: 3, roughnessTexture: 4 } },
        { sheen: { color: [0.9 * TINT[0], 0.8 * TINT[1], 0.7 * TINT[2]], roughness: 0.8 * 128 / 255 } }],
      ['one texture', { sheen: { color: [0.9, 0.8, 0.7], roughness: 0.8, colorTexture: 3, roughnessTexture: 3 } },
        { sheen: { color: [0.9 * TINT[0], 0.8 * TINT[1], 0.7 * TINT[2]], roughness: 0.8 * 64 / 255 } }],
    ],
  },
  {
    name: 'diffuse roughness', base: CLAY,
    on: { diffuseRoughness: { roughness: 1 } },
    off: { diffuseRoughness: { roughness: 0, texture: 5 } },
    white: { diffuseRoughness: { roughness: 1, texture: 1 } },
    channels: [
      ['red, linear', { diffuseRoughness: { roughness: 1, texture: 5 } }, { diffuseRoughness: { roughness: 51 / 255 } }],
    ],
  },
  {
    name: 'iridescence', base: LACQUER,
    on: { iridescence: { strength: 1, thicknessMaximum: 420 } },
    off: { iridescence: { strength: 0, strengthTexture: 5, thicknessTexture: 5 } },
    white: { iridescence: { strength: 1, thicknessMaximum: 420, strengthTexture: 1, thicknessTexture: 1 } },
    channels: [
      // 'linear quad' holds R 0.2 (the strength) and G 0.4 (the thickness between the two ends).
      ['one texture', { iridescence: { strength: 1, thicknessMinimum: 200, thicknessMaximum: 700, strengthTexture: 5, thicknessTexture: 5 } },
        { iridescence: { strength: 0.2, thicknessMaximum: 200 + 500 * 0.4 } }],
      ['two textures', { iridescence: { strength: 1, thicknessMinimum: 200, thicknessMaximum: 700, strengthTexture: 1, thicknessTexture: 5 } },
        { iridescence: { strength: 1, thicknessMaximum: 200 + 500 * 0.4 } }],
    ],
  },
  {
    name: 'anisotropy', base: STEEL,
    // The neutral direction of an 8-bit map is (1, 1/255): the factors turn by that much to match texture 6.
    on: { anisotropy: { strength: 0.9, rotation: Math.atan2(1 / 255, 1) } },
    off: { anisotropy: { strength: 0, rotation: 1, texture: 5 } },
    // Texture 6 holds +X as nearly as 8 bits can, and full strength.
    white: { anisotropy: { strength: 0.9, texture: 6 } },
    channels: [
      // 'linear quad' decodes to the direction (-0.6, -0.2) and holds the strength in B (0.8).
      ['direction and strength', { anisotropy: { strength: 1, texture: 5 } },
        { anisotropy: { strength: 0.8, rotation: Math.atan2(-0.2, -0.6) } }],
      ['turned on top of the map', { anisotropy: { strength: 1, rotation: 0.7, texture: 5 } },
        { anisotropy: { strength: 0.8, rotation: Math.atan2(-0.2, -0.6) + 0.7 } }],
      ['the opposite direction', { anisotropy: { strength: 0.9, rotation: Math.PI + 0.5 } }, { anisotropy: { strength: 0.9, rotation: 0.5 } }],
    ],
  },
];

/** `mirrored`: the ball's instance mirrored in x, which mirrors its tangent frame. */
function content(material: MaterialDesc, mirrored = false): SceneContent {
  const ball = sphere(1, 64, 48);
  return {
    textures: [
      { name: 'white', usage: 'color', image: solid(255, 255, 255), mipmaps: false },
      { name: 'white linear', usage: 'orm', image: solid(255, 255, 255), mipmaps: false },
      { name: 'bumps', usage: 'normal', image: { width: 2, height: 2, data: Uint8Array.from([170, 110, 0, 255, 90, 150, 0, 255, 128, 128, 0, 255, 150, 110, 0, 255]) }, mipmaps: false },
      { name: 'tint', usage: 'color', image: rgba(188, 128, 255, 64), mipmaps: false },
      { name: 'half alpha', usage: 'orm', image: rgba(0, 0, 0, 128), mipmaps: false },
      { name: 'linear quad', usage: 'orm', image: rgba(51, 102, 204, 255), mipmaps: false },
      { name: 'along x', usage: 'orm', image: rgba(255, 128, 255, 255), mipmaps: false },
    ],
    meshes: [
      buildMesh({ name: 'floor', positions: [-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5], indices: [0, 2, 1, 0, 3, 2] }),
      buildMesh({ name: 'ball', positions: ball.positions, normals: ball.normals, uvs: ball.uvs, indices: ball.indices, material: 1, stretch: true }),
    ],
    materials: [{ name: 'floor', color: [0.4, 0.4, 0.4], roughness: 0.9 }, material],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 1.05, 0], ...(mirrored ? { scale: [-1, 1, 1] } : {}) }],
    lights: [
      { kind: 'directional', direction: [-0.5, -0.8, -0.3], color: [1, 0.97, 0.92], intensity: 3, castShadows: true },
      { kind: 'point', position: [2.2, 1.5, 1], color: [1, 1, 1], intensity: 12, range: 12 },
    ],
  } as unknown as SceneContent;
}

interface Shot { pixels: Uint8ClampedArray; late: number; errors: number }

async function shot(tier: Tier, environment: Environment, material: MaterialDesc, fog = false, show: string | null = null, mirrored = false): Promise<Shot> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { tier, fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    const custom = environment === 'hdr' ? { environment: await engine.createEnvironment(environmentFixture(false)) } : {};
    const scene = await engine.createScene(content(material, mirrored), { mergeStatics: false, ...custom, ...(fog ? { fog: { color: [0.5, 0.6, 0.7], density: 0.05 } } : {}) });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 3.6, 0, 1, 0);
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < 3; f++) {
      engine.frame(scene, camera, f * 250);
      if (f !== 2) continue;
      pixels = readCanvas(canvas);
      if (show !== null) keep(pixels, show);
    }
    const late = engine.stats.lateCompiles;
    await new Promise(resolve => setTimeout(resolve, 150));
    engine.frame(scene, camera, 750);
    await new Promise(resolve => setTimeout(resolve, 150));
    const errors = engine.stats.gpuErrors;
    scene.destroy();
    return { pixels: pixels!, late, errors };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** For ?show=1: the frames side by side, labelled, on one sheet. */
const SHEET_COLUMNS = 3;
let sheet: HTMLCanvasElement | null = null, kept = 0;
function keep(pixels: Uint8ClampedArray, label: string): void {
  if (sheet === null) {
    sheet = document.createElement('canvas');
    sheet.width = W * SHEET_COLUMNS; sheet.height = H * 7;
    document.body.append(sheet);
  }
  const c = sheet.getContext('2d', { willReadFrequently: true })!, x = (kept % SHEET_COLUMNS) * W, y = Math.floor(kept / SHEET_COLUMNS) * H;
  kept++;
  c.putImageData(new ImageData(pixels.map((v, i) => (i % 4 === 3 ? 255 : v)), W, H), x, y);
  c.fillStyle = '#fff';
  c.font = '14px monospace';
  c.fillText(label, x + 8, y + 18);
}

/** One stream of orientations over the calls, so each roughness meets its own. */
let seed = 7;
const random = (): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 2 ** 32; };

/**
 * A wall met head on by an orthographic camera and lit along the same line: N·V and N·L are 1 to rounding, above or
 * below as the orientation has it, so all orientations must give one colour. Returns how many gave each colour.
 */
async function headOn(roughness: number): Promise<{ colours: Record<string, number>; errors: number }> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { tier: 'medium', fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    const cross = (a: number[], b: number[]): number[] => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const unit = (a: number[]): number[] => a.map(v => v / Math.hypot(...a));
    const colours: Record<string, number> = {};
    for (let k = 0; k < 90; k++) {
      const n = unit([random() * 2 - 1, random() * 2 - 1, random() * 2 - 1]);
      const u = unit(cross(Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], n)), v = cross(n, u);
      const corners = [[-3, -3], [3, -3], [3, 3], [-3, 3]].flatMap(([a, b]) => [0, 1, 2].map(i => a * u[i] + b * v[i]));
      const scene = await engine.createScene({
        meshes: [buildMesh({ name: 'wall', positions: corners, indices: [0, 1, 2, 0, 2, 3] })],
        materials: [{ name: 'cloth', color: [0.2, 0.2, 0.2], roughness: 1, sheen: { color: [0.3, 0.3, 0.3], roughness } }],
        statics: [{ mesh: 0 }],
        lights: [{ kind: 'directional', direction: n.map(x => -x), intensity: 1.5 }],
      } as unknown as SceneContent);
      scene.envIntensity = 0;
      const camera = engine.createCamera({ projection: 'orthographic', height: 2 });
      lookAt(camera, n[0] * 5, n[1] * 5, n[2] * 5, 0, 0, 0);
      engine.frame(scene, camera, k * 16);
      const p = readCanvas(canvas);
      const seen = new Set<string>();
      for (let y = 20; y < H; y += 40) for (let x = 20; x < W; x += 40) seen.add([...p.subarray((y * W + x) * 4, (y * W + x) * 4 + 3)].join());
      for (const c of seen) colours[c] = (colours[c] ?? 0) + 1;
      scene.destroy();
    }
    return { colours, errors: engine.stats.gpuErrors };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

async function editRefusal(): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const engine: Engine = await createEngine(canvas, { backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    const scene = await engine.createScene(content(BASE), { editable: true, mergeStatics: false });
    const edit = scene.edit();
    try {
      edit.addMaterials([{ ...BASE, name: 'velvet', sheen: { color: [1, 1, 1] } }]);
      await edit.commit();
      return 'accepted';
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  } finally {
    engine.destroy();
  }
}

async function main(): Promise<void> {
  const show = PARAMS.has('show');
  const clean = (...shots: Shot[]): boolean => shots.every(s => s.late === 0 && s.errors === 0);
  for (const tier of show ? ['medium'] as const : ['medium', 'low'] as const) {
    for (const environment of ['default', 'hdr'] as const) {
      for (const lobe of LOBES) {
        const at = `${lobe.name} ${tier} ${environment}`;
        const plain = await shot(tier, environment, lobe.base, false, show ? `without ${lobe.name}, ${environment}` : null);
        const on = await shot(tier, environment, { ...lobe.base, ...lobe.on }, false, show ? `${lobe.name}, ${environment}` : null);
        const d = diffImages(on.pixels, plain.pixels, W);
        check(`on ${at}`, d.pixels > 500 && clean(plain, on), { ...d, errors: on.errors, late: on.late });
        if (show) continue;
        const off = await shot(tier, environment, { ...lobe.base, ...lobe.off });
        const dOff = diffImages(off.pixels, plain.pixels, W);
        check(`off ${at}`, dOff.pixels === 0 && clean(off), { ...dOff });
        const white = await shot(tier, environment, { ...lobe.base, ...lobe.white });
        const dWhite = diffImages(white.pixels, on.pixels, W);
        check(`white maps ${at}`, dWhite.maxDiff <= 2 && dWhite.pixels <= 64 && clean(white), { ...dWhite, errors: white.errors });
        for (const [what, textured, factors] of lobe.channels) {
          const a = await shot(tier, environment, { ...lobe.base, ...textured }), b = await shot(tier, environment, { ...lobe.base, ...factors });
          const dChannels = diffImages(a.pixels, b.pixels, W, 2);
          check(`channels, ${what}, ${at}`, dChannels.pixels <= 64 && clean(a, b), { ...dChannels });
        }
      }
    }
    // A mirrored instance mirrors the tangent frame: on a sphere the tangent turns over and the bitangent stays, so the
    // direction at θ on the mirrored ball is the direction at −θ on the plain one. The mirrored ball's triangles cut its
    // quads along the other diagonal on screen, which interpolates the frame a little differently, most at the pole: so
    // the bound is a fiftieth of the pixels that the unmirrored direction changes.
    const steel = (rotation: number): MaterialDesc => ({ ...STEEL, anisotropy: { strength: 0.9, rotation } });
    const flipped = await shot(tier, 'hdr', steel(0.6), false, null, true), same = await shot(tier, 'hdr', steel(-0.6)), other = await shot(tier, 'hdr', steel(0.6));
    const dm = diffImages(flipped.pixels, same.pixels, W, 2), dt = diffImages(other.pixels, same.pixels, W, 2);
    check(`a mirrored instance mirrors the anisotropy ${tier}`, dm.pixels * 50 < dt.pixels && dt.pixels > 500 && clean(flipped, same, other), { mirroredPixels: dm.pixels, mirroredMax: dm.maxDiff, unmirroredPixels: dt.pixels });
    // All lobes on one material by their factors alone, which no stage limit takes from it: each still shows. One of
    // metallic 0.5, so the sheen, the diffuse and both sides of the film have something to act on.
    const all: MaterialDesc = { name: 'all', color: [0.3, 0.2, 0.15], roughness: 0.35, metallic: 0.5 };
    const factors = (without: string): MaterialDesc => LOBES.reduce<MaterialDesc>((m, lobe) => (lobe.name === without ? m : { ...m, ...lobe.on }), all);
    const whole = await shot(tier, 'hdr', factors(''));
    for (const lobe of LOBES) {
      const rest = await shot(tier, 'hdr', factors(lobe.name));
      const d = diffImages(whole.pixels, rest.pixels, W, 2);
      check(`combined factors, ${lobe.name} shows, ${tier}`, d.pixels > 200 && clean(whole, rest), { pixels: d.pixels, maxDiff: d.maxDiff });
    }
    const every = LOBES.reduce<MaterialDesc>((m, lobe) => ({ ...m, ...lobe.white }), { ...BASE, normalTexture: 2, clearcoat: { strength: 0.6, roughness: 0.2 } } as MaterialDesc);
    const combined = await shot(tier, 'hdr', every, true, show ? 'every lobe, normal map, coat, fog' : null);
    const bare = await shot(tier, 'hdr', { ...BASE, normalTexture: 2, clearcoat: { strength: 0.6, roughness: 0.2 } } as MaterialDesc, true);
    const dc = diffImages(combined.pixels, bare.pixels, W);
    check(`combined ${tier}`, dc.pixels > 500 && clean(combined, bare), { ...dc, errors: combined.errors, late: combined.late });
  }
  for (const roughness of show ? [] : [1, 0.4]) {
    const { colours, errors } = await headOn(roughness);
    // One 8-bit step apart is rounding.
    const levels = Object.keys(colours).map(c => Number(c.split(',')[0]));
    check(`sheen of roughness ${roughness} is even over surfaces met head on`, Math.max(...levels) - Math.min(...levels) <= 1 && errors === 0, { colours: JSON.stringify(colours), errors });
  }
  // A lobe's parameter blocks and textures are a scene build's: an edit of a scene without one refuses it by name.
  const refusal = await editRefusal();
  check('an edit cannot add the first lobe', /needs parameter regions/.test(refusal), { refusal });
  const gl = document.createElement('canvas').getContext('webgl2');
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  harness.stats.renderer = info ? String(gl!.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  // For ?show=1, the sheet as a PNG data URL: a screenshot of the page can come out blank on a WebGPU surface.
  if (sheet !== null) harness.stats.sheet = sheet.toDataURL('image/png');
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
