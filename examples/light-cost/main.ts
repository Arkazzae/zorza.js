// What the parts of the main pass cost on either backend: a floor and 2,000 crates, drawn 3840 wide, with lamps, a
// shadowed sun, material textures and a surface hook switched on one at a time. Not a check: stats.gpu holds the GPU
// p50 of 200 frames (docs/development/measurement-tracks.md).
//   node tools/build.ts && node tools/shot.ts --page examples/light-cost/index.html --url-params "backend=webgl2&lamps=64"
// Parameters: lamps (default 0; over 64 they stand on a square grid), range (metres, default 14, or 6 over 64 lamps, so
// that the clusters' index list holds them), flat=1 (no light clusters), sun=1, tex=1, hook=1,
// w=1920 (the canvas width, 16:9), move=1 (a swaying camera, so the grid is built and written every frame), views=2
// (two camera views side by side, two cameras; same=1 gives both the same one, so the second writes nothing),
// volume=1 (a box of medium over the floor with the lamps and their shadows, 16 samples; every 16th lamp casts).
// stats.cpu holds the medians of the frame's CPU times and what the light clusters wrote.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type LightDesc, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { fail, harness } from '../lifecycle/harness.ts';

const q = new URLSearchParams(location.search);
const backend = q.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const lamps = Number(q.get('lamps') ?? 0), sun = q.get('sun') === '1', tex = q.get('tex') === '1', hook = q.get('hook') === '1';
const width = Number(q.get('w') ?? 3840), move = q.get('move') === '1', views = q.get('views') === '2', same = q.get('same') === '1';
const volume = q.get('volume') === '1';
const range = Number(q.get('range') ?? (lamps > 64 ? 6 : 14));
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
  canvas.width = width; canvas.height = width * 9 / 16;
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh';
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });
  const columns = lamps > 64 ? Math.ceil(Math.sqrt(lamps)) : 16, along = lamps > 64 ? 75 / (columns - 1) : 5;
  const lights: LightDesc[] = Array.from({ length: lamps }, (_, i) => ({
    kind: 'point', position: [-37.5 + (i % columns) * along, 2.5, -37.5 + Math.floor(i / columns) * (lamps > 64 ? along : 10)], range, intensity: 8,
    ...(volume && i % 16 === 0 ? { castShadows: true } : {}),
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
  const scene = await engine.createScene(content, {
    lightCulling: q.get('flat') === '1' ? 'flat' : 'auto', ...(hook ? { hooks: [NOISE] } : {}),
    ...(volume ? { volumes: [{
      size: { width: 4, height: 4, depth: 4 }, position: [0, 4, 0], halfSize: [42, 4, 42], localLights: true, localLightShadows: true, localLightSteps: 16,
      medium: { scattering: [0.05, 0.05, 0.05], extinction: 0.01 }, density: new Uint8Array(64).fill(255),
    }] } : {}),
  });
  const second = engine.createCamera({ position: same ? [0, 14, 40] : [40, 14, 0], target: [0, 0, 0], fovY: 0.9 });
  const half = canvas.width / 2;
  const list = views ? await engine.prepareViews(scene, [
    { camera, rect: { x: 0, y: 0, width: half, height: canvas.height } },
    { camera: second, rect: { x: half, y: 0, width: half, height: canvas.height } },
  ]) : null;
  const cpu: Record<'cluster' | 'render', number[]> = { cluster: [], render: [] };
  const median = (values: number[]): number => values.sort((a, b) => a - b)[values.length >> 1];
  let errors = 0;
  const frame = (time: number): void => {
    if (move) lookAt(camera, Math.sin(harness.frame * 0.05) * 3, 14, 40, 0, 0, 0);
    if (list === null) engine.frame(scene, camera, time);
    else engine.frameViews(scene, list, time);
    harness.frame++;
    errors += engine.stats.gpuErrors;
    cpu.cluster.push(engine.stats.cpuMs.cluster);
    cpu.render.push(engine.stats.cpuMs.render);
    if (harness.frame === 200) {
      harness.stats.gpu = {
        p50: engine.stats.gpuMsP50, triangles: engine.stats.triangles, samples: engine.stats.gpuSamples, errors, views: engine.stats.gpuSampleView,
        clusterMs: median(cpu.cluster), renderMs: median(cpu.render), clustered: engine.stats.clustered,
        entries: engine.stats.clusterEntries, overflow: engine.stats.clusterOverflow, uploadBytes: engine.stats.clusterUploadBytes,
      };
      harness.ready = true;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
