// What the parts of the main pass cost on either backend: a floor and 2,000 crates, drawn 3840 wide, with lamps, a
// shadowed sun, material textures and a surface hook switched on one at a time. Not a check: stats.gpu holds the GPU
// p50 of 200 frames (docs/development/measurement-tracks.md).
//   node tools/build.ts && node tools/shot.ts --page examples/light-cost/index.html --url-params "backend=webgl2&lamps=64"
// Parameters: lamps (default 0), flat=1 (no light clusters), sun=1, tex=1, hook=1.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type LightDesc, type SceneContent } from '../../src/engine.ts';
import { fail, harness } from '../lifecycle/harness.ts';

const q = new URLSearchParams(location.search);
const backend = q.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const lamps = Number(q.get('lamps') ?? 0), sun = q.get('sun') === '1', tex = q.get('tex') === '1', hook = q.get('hook') === '1';
const SIDE = 1024;

const noise = (seed: number): Uint8Array => {
  const d = new Uint8Array(SIDE * SIDE * 4);
  for (let i = 0, n = seed; i < d.length; i++) {
    n = Math.imul(n, 1103515245) + 12345 | 0;
    d[i] = i % 4 === 3 ? 255 : 100 + (n >>> 24) % 100;
  }
  return d;
};

/** Four octaves of value noise from a sheet: eight texture samples a fragment. */
const NOISE = { name: 'noise', textures: ['sheet'], wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s; var sum = 0.0;
  for (var k = 0; k < 4; k++) {
    let p = s.world * f32(1 << u32(k)) * 0.13; let z = floor(p.y);
    let a = textureSample(sheet, hookSampler, p.xz + vec2f(z * 0.37, z * 0.17)).r;
    let b = textureSample(sheet, hookSampler, p.xz + vec2f((z + 1.0) * 0.37, (z + 1.0) * 0.17)).r;
    sum += mix(a, b, fract(p.y)) / f32(1 << u32(k));
  }
  o.base = s.base * sum; return o;
}` };

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = 3840; canvas.height = 2160;
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh';
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });
  const lights: LightDesc[] = Array.from({ length: lamps }, (_, i) => ({
    kind: 'point', position: [-37.5 + (i % 16) * 5, 2.5, -37.5 + Math.floor(i / 16) * 10], range: 14, intensity: 8,
  }));
  if (sun) lights.push({ kind: 'directional', direction: [0.4, -1, 0.3], intensity: 3, castShadows: true });
  const content: SceneContent = {
    meshes: [geometry('floor', box(90, 1, 90)), geometry('crate', box(1, 1, 1))],
    textures: (['color', 'normal', 'orm'] as const).map((usage, i) => ({ name: usage, usage, image: { width: SIDE, height: SIDE, data: noise(i + 1) } })),
    materials: [{
      name: 'm', color: [0.5, 0.5, 0.5], roughness: 0.7,
      ...(tex ? { colorTexture: 0, normalTexture: 1, ormTexture: 2 } : {}), ...(hook ? { hook: 'noise', hookTextures: { sheet: 0 } } : {}),
    }],
    statics: [
      { mesh: 0, materials: [0], position: [0, -0.5, 0] },
      ...Array.from({ length: 2000 }, (_, i) => ({ mesh: 1, materials: [0], position: [-39 + (i % 50) * 1.6, 0.5, -39 + Math.floor(i / 50) * 2] })),
    ],
    lights,
  };
  const camera = engine.createCamera({ position: [0, 14, 40], target: [0, 0, 0], fovY: 0.9 });
  const scene = await engine.createScene(content, { lightCulling: q.get('flat') === '1' ? 'flat' : 'auto', ...(hook ? { hooks: [NOISE] } : {}) });
  let errors = 0;
  engine.start(scene, camera, () => {
    harness.frame++;
    errors += engine.stats.gpuErrors;
    if (harness.frame === 200) {
      harness.stats.gpu = { p50: engine.stats.gpuMsP50, triangles: engine.stats.triangles, samples: engine.stats.gpuSamples, errors };
      harness.ready = true;
    }
  });
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
