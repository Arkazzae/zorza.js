// GPU check of a surface hook's optional outputs, SurfaceHookIn.ambient and .reflection (src/render/hooks.ts
// withSurfaceOutputs; ?backend=webgl2 runs gl/hooks.ts'). Under an environment of one radiance C, the engine's ambient
// irradiance and reflected radiance are both C, so a hook writing them must draw the engine's own picture, one output at
// a time and both, on a plain, a coated and a KHR_materials_specular material (lobe and glass materials take no hook).
// With both written, the picture must not depend on the environment's light: an intensity of 0 draws the same, under the
// studio and under the constant one. Occlusion scales both outputs and not emissive. Also here: an additive material and an
// unlit one take hooks. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/surface-output-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { sphere } from '../../src/asset/geometry.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { environmentFixture } from '../environment/fixture.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 200;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
// The constant environment's radiance (environmentFixture(true)).
const C = 'vec3f(2.0, 1.0, 0.5)';
// A hooked program is compiled apart from the plain one and may round a level differently.
const LEVEL = 1;
// The engine's ambient light under the environment is an integral baked from it, C only to the bake's precision.
const BAKED = 2;

const hook = (name: string, body: string): HookDesc => ({ name, wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; ${body} return o; }` });
const HOOKS: HookDesc[] = [
  hook('ambient', `o.ambient = ${C};`),
  hook('reflection', `o.reflection = ${C};`),
  hook('both', `o.ambient = ${C}; o.reflection = ${C};`),
  hook('unset', 'o.ambient = vec3f(-1.0); o.reflection = vec3f(-1.0);'),
  hook('none', 'o.base = s.base;'),
  hook('room', 'o.ambient = vec3f(0.3, 0.2, 0.4); o.reflection = vec3f(0.1, 0.5, 0.2);'),
  hook('half', 'o.ambient = vec3f(0.3, 0.2, 0.4); o.reflection = vec3f(0.1, 0.5, 0.2); o.occlusion = 0.5; o.emissive = vec3f(0.2, 0.05, 0.0);'),
  hook('halved', 'o.ambient = vec3f(0.15, 0.1, 0.2); o.reflection = vec3f(0.05, 0.25, 0.1); o.emissive = vec3f(0.2, 0.05, 0.0);'),
  hook('shut', 'o.ambient = vec3f(0.3, 0.2, 0.4); o.reflection = vec3f(0.1, 0.5, 0.2); o.occlusion = 0.0; o.emissive = vec3f(0.2, 0.05, 0.0);'),
  hook('glow', 'o.ambient = vec3f(0.0); o.reflection = vec3f(0.0); o.emissive = vec3f(0.2, 0.05, 0.0);'),
];

const MATERIALS: Record<string, Omit<MaterialDesc, 'name'>> = {
  plain: { color: [0.6, 0.5, 0.4], roughness: 0.35, metallic: 0.3 },
  coated: { color: [0.2, 0.3, 0.5], roughness: 0.6, clearcoat: { strength: 1, roughness: 0.2 } },
  specular: { color: [0.5, 0.5, 0.5], roughness: 0.2, specular: { strength: 0.6, color: [1, 0.6, 0.4] } },
};

// The studio and a custom environment split the BRDF differently (customEnvironment), so each is compared with itself.
type Environment = 'constant' | 'studio' | 'off' | 'studio off';

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  engine.post.directOutput = false;
  const camera = engine.createCamera();
  lookAt(camera, 0, 1.2, 4, 0, 0, 0);
  const meshes = [buildMesh({ name: 'ball', ...sphere({ radius: 1, widthSegments: 48, heightSegments: 32 }) })];
  const constant = await engine.createEnvironment(environmentFixture(true));
  const draw = async (material: Omit<MaterialDesc, 'name'>, name: string | null, environment: Environment = 'constant'): Promise<Uint8ClampedArray> => {
    const content = {
      textures: [], meshes, materials: [{ name: 'm', ...material, ...(name === null ? {} : { hook: name }) }],
      statics: [{ mesh: 0, position: [0, 0, 0] }],
      lights: [{ kind: 'directional', direction: [-0.6, -1, -0.5], color: [1, 0.95, 0.9], intensity: 0.6 }],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { hooks: HOOKS.filter((h) => h.name === name), ...(environment.startsWith('studio') ? {} : { environment: constant }) });
    scene.envIntensity = environment.endsWith('off') ? 0 : environment === 'studio' ? 1 : 0.25;
    for (let f = 0; f < 3; f++) engine.frame(scene, camera, f * 16);
    const out = readCanvas(canvas);
    scene.destroy();
    return out;
  };
  const same = (label: string, a: Uint8ClampedArray, b: Uint8ClampedArray, level = LEVEL): void => {
    const d = diffImages(a, b, W);
    check(label, d.maxDiff <= level, { pixels: d.pixels, maxDiff: d.maxDiff });
  };
  const differs = (label: string, a: Uint8ClampedArray, b: Uint8ClampedArray): void => {
    const d = diffImages(a, b, W, 4);
    check(label, d.pixels > 1000, { pixels: d.pixels, maxDiff: d.maxDiff });
  };
  try {
    // The constant environment at intensity 0.25 reflects and fills C / 4.
    const quarter = HOOKS.map((h) => ({ ...h, wgsl: h.wgsl.replaceAll(C, '(0.25 * vec3f(2.0, 1.0, 0.5))') }));
    HOOKS.splice(0, HOOKS.length, ...quarter);
    for (const [name, material] of Object.entries(MATERIALS)) {
      const engineOwn = await draw(material, null);
      for (const h of ['ambient', 'reflection', 'both', 'unset']) same(`${name}: ${h} as the engine computes it`, await draw(material, h), engineOwn, h === 'ambient' || h === 'both' ? BAKED : LEVEL);
      const room = await draw(material, 'room');
      differs(`${name}: other ambient and reflection change the picture`, room, engineOwn);
      same(`${name}: written outputs do not read the studio environment`, await draw(material, 'room', 'studio'), await draw(material, 'room', 'studio off'));
      same(`${name}: written outputs apply with no environment`, await draw(material, 'room', 'off'), room);
      same(`${name}: occlusion scales both outputs and not emissive`, await draw(material, 'half'), await draw(material, 'halved'));
      same(`${name}: at occlusion 0 the emissive is left alone`, await draw(material, 'shut'), await draw(material, 'glow'));
    }
    const additive = { ...MATERIALS.plain, alphaMode: 'additive' } as Omit<MaterialDesc, 'name'>;
    const added = await draw(additive, null);
    same('additive: a hook that changes nothing', await draw(additive, 'none'), added);
    same('additive: both as the engine computes them', await draw(additive, 'both'), added, BAKED);
    differs('additive: other outputs change the picture', await draw(additive, 'room'), added);
    // `custom`: what the surface function writes is what the light function reads, and zero where nothing writes it.
    const lit = (name: string, body: string, light: string): HookDesc => ({ name, wgsl: `${body}\nfn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { ${light} }` });
    const keep = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }';
    HOOKS.push(
      lit('carry', 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.custom = s.custom + vec2f(0.75, 0.25); return o; }', 'return vec3f(s.custom, 0.0) * l.color;'),
      lit('given', keep, 'return vec3f(0.75, 0.25, 0.0) * l.color;'),
      lit('unwritten', keep, 'return vec3f(s.custom + vec2f(0.2, 0.4), 0.0) * l.color;'),
      lit('zero', keep, 'return vec3f(0.2, 0.4, 0.0) * l.color;'),
    );
    for (const [name, material] of Object.entries(MATERIALS)) {
      same(`${name}: a light function reads the custom values its surface function wrote`, await draw(material, 'carry'), await draw(material, 'given'));
      same(`${name}: custom is zero where nothing writes it`, await draw(material, 'unwritten'), await draw(material, 'zero'));
    }
    differs('custom values change the picture', await draw(MATERIALS.plain, 'carry'), await draw(MATERIALS.plain, 'zero'));
    const unlit = { color: [0.6, 0.5, 0.4], unlit: true } as Omit<MaterialDesc, 'name'>;
    HOOKS.push({ name: 'lit', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }\nfn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return vec3f(1.0, 0.0, 1.0); }' });
    same('unlit: a light function is left out', await draw(unlit, 'lit'), await draw(unlit, null));
    HOOKS.push(lit('keeps', 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.custom = vec2f(1.0); return o; }', 'return vec3f(s.custom, 1.0);'));
    same('unlit: custom is written and nothing reads it', await draw(unlit, 'keeps'), await draw(unlit, null));
    let refused = '';
    try { await draw(unlit, 'both'); } catch (e) { refused = String((e as Error).message); }
    check('unlit: outputs refused', /writes ambient or reflection light, and an unlit material/.test(refused), { refused });
  } finally {
    engine.destroy();
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
