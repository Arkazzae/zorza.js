// One deterministic camera and material layout for the interior controls. Read back only after timing.
import { createEngine, type Engine } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { plane, sphere } from '../../src/asset/primitives.ts';
import { buildClusterMesh } from '../../src/cluster-lod/index.ts';
import { createDiffuseGi } from '../../src/gi/index.ts';
import { contactLighting, localReflection, wetSurface } from '../../src/materials/index.ts';
import { createWater } from '../../src/render/water.ts';
import { timer } from '../lifecycle/gpu-timer.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

function quantiles(samples: number[]) {
  samples.sort((a, b) => a - b);
  return samples.length ? { n: samples.length, p50: samples[samples.length >> 1],
    p95: samples[Math.floor(samples.length * 0.95)] } : null;
}

function difference(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let total = 0, changed = 0, peak = 0;
  for (let i = 0; i < a.length; i += 4) {
    let high = 0;
    for (let c = 0; c < 3; c++) {
      const d = a[i + c] - b[i + c];
      total += d * d;
      high = Math.max(high, Math.abs(d));
    }
    peak = Math.max(peak, high);
    if (high > 1) changed++;
  }
  return { changed, peak, rms: Math.sqrt(total / (0.75 * a.length)) };
}

export async function profile(backend: 'webgl2' | 'webgpu'): Promise<void> {
  const tiles = wetSurface(), reflection = localReflection();
  const meshes = [buildMesh({ ...plane(5,2.7), name: 'tiles' }),
    buildClusterMesh({ ...sphere(0.55, 96, 48), name: 'sphere', material: 1 }),
    buildMesh({ ...plane(0.18,2.7), name: 'edge', material: 2 })];
  const spot = { kind: 'spot' as const, color: [0.65,0.85,1], position: [-0.5,0.85,2.2],
    direction: [0.25,-0.4,-1], range: 6, intensity: 10, innerAngle: 0.25, outerAngle: 0.66 };
  const indirect = createDiffuseGi({ meshes: [{ ...plane(5,2.7), albedo: [0.6,0.5,0.4] }],
    lights: [spot], bounds: { min: [-2,-1,0.01], max: [2,1.3,1.7] }, size: [6,4,4],
    maxRayDistance: 6, raysPerProbe: 64 }).bake();
  const width = innerWidth, height = innerHeight;
  const results: Record<string, unknown> = {};
  harness.stats.backend = backend;
  harness.stats.results = results;
  let reference: Uint8ClampedArray | undefined, dry: Uint8ClampedArray | undefined;
  async function measure(engine: Engine, canvas: HTMLCanvasElement, off: string) {
    engine.post.renderScale = 1;
    engine.post.autoExposure = false;
    engine.post.taa = false;
    engine.post.directOutput = false;
    engine.post.dither = 0;
    const wet = off !== 'wet';
    const camera = engine.createCamera({ position: [0,0.58,4], target: [0,0,0], fovY: 0.66 });
    const scene = await engine.createScene({ meshes,
      lights: [{ kind: 'directional', direction: [0.6,-0.6,-1], color: [1,0.83,0.5], intensity: 2.8,
        castShadows: off !== 'shadows', shadow: { fixedSphere: [0,0,0,3] } },
        { ...spot, intensity: off === 'spot' ? 0 : spot.intensity }],
      textures: [{ usage: 'color', image: { width: 2, height: 1, data: Uint8Array.of(255,97,23,255,41,188,255,255) } }],
      materials: [
        { color: [0.22,0.36,0.45], roughness: 0.7, hook: wet ? tiles.name : undefined,
          hookParams: wet ? { tile: [16,9,0.095,0.48], water: [0,0.3,0.92,off === 'caustics' ? 0 : 0.8] } : undefined },
        { color: [0.8,0.8,0.8], metallic: 0.7, roughness: 0.17, hook: reflection.name, hookTextures: { localRadiance: 0 },
          hookParams: { boxMin: [-3,-2,-1,off === 'probe' ? 0 : 0.8], boxMax: [3,2,4,0], capture: [0,0,0.6,0.12] } },
        { color: [0.82,0.23,0.07], roughness: 0.34 },
      ],
      statics: [{ mesh: 0 }, { mesh: 1, position: [-0.54,0.14,0.6] }, { mesh: 2, position: [0.78,0,0.09] }],
      water: off === 'water' ? createWater({ bounds: [-3,-1,3,3], height: -0.15, waves: 0.03 }) : undefined,
    }, { hooks: [tiles, reflection], irradianceGrid: off === 'gi' ? undefined : indirect,
      screen: off === 'contacts' || off === 'water' ? undefined : contactLighting(),
      screenParams: off === 'contacts' || off === 'water' ? undefined : { contact: [8,0.33,1.2,0.7] },
      volumes: off === 'haze' ? undefined : [{ size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64).fill(210),
        position: [0,0,1.5], halfSize: [2.4,1.2,1.4], medium: { scattering: [0.09,0.11,0.12], extinction: 0.14 },
        receiveShadows: true, localLights: true }] });
    scene.envIntensity = 0;
    scene.exposure = off === 'exposure' ? 0.5 : 1;
    const clock = timer(canvas, engine), cpu: number[] = [];
    let errors = 0, late = 0;
    try {
      const start = engine.stats.frame + 1;
      for (let i = 0; i < 40; i++) {
        await new Promise(requestAnimationFrame);
        clock.begin(start + i);
        engine.frame(scene, camera, (i + 1) * 1000 / 60);
        clock.end();
        errors += engine.stats.gpuErrors;
        if (i >= 8 && i < 32) { cpu.push(engine.stats.cpuMs.total); late += engine.stats.lateCompiles; }
      }
      const gpu = clock.result.samples.filter(s => s.frame >= start + 8 && s.frame < start + 32).map(s => s.ms);
      const image = readCanvas(canvas);
      reference ??= image;
      // Water and contact shading occupy the same hook. Compare water against a dry view with contacts off.
      if (off === 'contacts') dry = image;
      const control = off === 'water' ? dry : reference;
      if (!control) throw new Error('Run the dry no-contact control before water');
      const delta = difference(control, image);
      const s = engine.stats;
      results[off] = { reference: off === 'water' ? 'contacts' : 'combined', cpu: quantiles(cpu), gpu: quantiles(gpu), targets: s.targetBytes, textures: s.textureBytes,
        buffers: s.bufferBytes, draws: s.drawCalls, triangles: s.triangles, ...delta, errors, late };
      check(off + ' renders at the required size', !errors && !late && s.renderWidth === width && s.renderHeight === height &&
        (off === 'combined' || delta.changed > 0), { errors, late, ...delta });
    } finally { clock.close(); scene.destroy(); }
  }
  for (const off of ['combined','shadows','spot','gi','wet','caustics','probe','contacts','haze','exposure','water']) {
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    document.body.replaceChildren(canvas);
    const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60, timestamps: true });
    try { await measure(engine, canvas, off); } finally { engine.destroy(); }
  }
  finishChecks();
}
