// Decals beside what else changes the forward shader or draws the scene: a surface hook, a light hook, a shader
// definition, a depth bias, a shaped light, camera views prepared before createDecals and a view target.
import { lookAt, type Camera, type Engine, type LightDesc, type SceneContent, type SceneOptions } from '../../src/index.ts';
import { createDecals, type DecalMaterialDesc } from '../../src/decals/index.ts';
import { areaLight } from '../../src/lights/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { check, readCanvas } from '../lifecycle/harness.ts';

const RED: readonly DecalMaterialDesc[] = [{ name: 'red', color: [1, 0, 0, 1], roughness: 0.8 }];
const square = (name: string, x: number, y: number, half: number, z: number) => buildMesh({
  name, positions: [x - half, y - half, z, x + half, y - half, z, x + half, y + half, z, x - half, y + half, z],
  uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3],
});

const HOOKS: NonNullable<SceneOptions['hooks']> = [
  { name: 'half', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }' },
];
const LIT: NonNullable<SceneOptions['hooks']> = [
  { name: 'lit', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * (l.color * l.shadow); }' },
];
const SHADERS: NonNullable<SceneOptions['shaders']> = [{
  name: 'grey', maxDisplacement: 0, compat: 'half',
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
  let world = toWorld(v.position);
  return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal));
}
fn fragment(f: MaterialFragmentIn) -> vec4f {
  return vec4f(shade(f, MaterialSurface(vec3f(0.5), f.normal, 0.8, 0.0, 1.0, vec3f(0.0))), 1.0);
}`,
}];

export async function checkOthers(engine: Engine, camera: Camera, canvas: HTMLCanvasElement, size: number): Promise<void> {
  let time = 100000;
  const at = (p: Uint8ClampedArray, x: number, y: number): number[] => {
    const o = (Math.round(size / 2 - y * 50) * size + Math.round(size / 2 + x * 50)) * 4;
    return [p[o], p[o + 1], p[o + 2]];
  };
  const red = (c: readonly number[]): boolean => c[0] > 40 && c[0] > 3 * c[1];
  const grey = (c: readonly number[]): boolean => c[1] > 20 && c[0] < 2 * c[1];
  const clean = (): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;
  lookAt(camera, 0, 0, 5, 0, 0, 0);

  /** A square per material in a row, one box across the middle of all: red inside it, grey above it. */
  const row = async (what: string, materials: readonly Record<string, unknown>[], light: LightDesc, options: SceneOptions): Promise<void> => {
    const scene = await engine.createScene({
      meshes: materials.map((_, i) => square(`q${i}`, i - 1.5, 0, 0.45, 0)),
      materials: materials.map((m, i) => ({ name: `m${i}`, ...m })), textures: [], lights: [light],
      statics: materials.map((_, i) => ({ mesh: i, materials: [i] })),
    } as unknown as SceneContent, options);
    const decals = await createDecals(scene, { materials: RED, textureSize: 16 });
    decals.add({ material: 'red', position: [0, 0, 0], normal: [0, 0, 1], size: [4, 0.4, 0.5] });
    engine.frame(scene, camera, time += 16);
    const p = readCanvas(canvas);
    const xs = materials.map((_, i) => i - 1.5);
    check(what, xs.every((x) => red(at(p, x, 0)) && grey(at(p, x, 0.3))) && clean(),
      { inside: xs.map((x) => at(p, x, 0).join()).join(' | '), outside: xs.map((x) => at(p, x, 0.3).join()).join(' | ') });
    scene.destroy();
  };
  const sun: LightDesc = { kind: 'directional', direction: [0, -0.3, -1], intensity: 2 };
  const plain = { color: [0.5, 0.5, 0.5], roughness: 0.8 };
  await row('a surface hook, a shader definition, a depth bias and an unlit surface take it',
    [{ ...plain, hook: 'half' }, { shader: 'grey' }, { ...plain, depthBias: 4 }, { ...plain, unlit: true }], sun, { hooks: HOOKS, shaders: SHADERS });
  await row('under a shaped light', [plain, plain, plain, plain],
    areaLight({ position: [0, 0, 2], direction: [0, 0, -1], width: 3, height: 1, intensity: 20, range: 8 }), {});
  await row('with a light hook', [{ ...plain, hook: 'lit' }, plain, { ...plain, hook: 'lit' }, plain], sun, { hooks: LIT });

  // Views prepared before createDecals, one into a view target that a monitor beside the wall samples.
  const viewed = await engine.createScene({
    meshes: [square('wall', 0, 0, 2, 0), square('monitor', 1.2, 1.2, 0.5, 1)],
    textures: [{ name: 'map', usage: 'color', target: { width: 64, height: 64 } }],
    materials: [{ name: 'wall', unlit: true, color: [0, 0, 1] }, { name: 'monitor', unlit: true, colorTexture: 0 }],
    lights: [], statics: [{ mesh: 0, materials: [0], visibility: 1 }, { mesh: 1, materials: [1], visibility: 2 }],
  } as unknown as SceneContent);
  const map = engine.createCamera({ projection: 'orthographic', height: 4 });
  lookAt(map, 0, 0, 5, 0, 0, 0);
  const views = await engine.prepareViews(viewed, [{ camera: map, destination: 0, mask: 1 }, { camera }]);
  const decals = await createDecals(viewed, { materials: RED, textureSize: 16 });
  decals.add({ material: 'red', position: [0, 0, 0], normal: [0, 0, 1], size: [1.6, 1.6, 0.4] });
  engine.frameViews(viewed, views, time += 16);
  engine.frameViews(viewed, views, time += 16);
  const p = readCanvas(canvas);
  check('views prepared before the decals show them, and so does a view target', red(at(p, 0, 0)) && red(at(p, 1.2, 1.2))
    && !red(at(p, 1.55, 1.55)) && !red(at(p, -1.2, -1.2)) && clean(), { got: [at(p, 0, 0), at(p, 1.2, 1.2), at(p, 1.55, 1.55)].join(' | ') });
  viewed.destroy();
}
