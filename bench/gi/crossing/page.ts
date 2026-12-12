import { createEngine, lookAt, type IrradianceGridSetDesc, type SceneContent } from '../../../src/index.ts';
import { buildMesh } from '../../../src/asset/geometry.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 129, center = 4 * (width * width - 1) / 2;
const canvas = document.createElement('canvas');
canvas.width = canvas.height = width;
document.body.append(canvas);

// Two 4,032-probe fields. The green channel is constant across the overlap even though the relative weights differ.
const size = [28, 12, 12] as const, probes = size[0] * size[1] * size[2];
const field = (r: number, g: number, b: number) => Float32Array.from({ length: probes * 18 }, (_, i) => [r, g, b][i % 3]);
const grids: IrradianceGridSetDesc['grids'] = [
  { id: 'valley', fade: 1, weight: 0.5, size, bounds: { min: [-5, -2, -2], max: [1, 2, 2] }, irradiance: field(0.25, 0.0625, 0) },
  { id: 'islands', fade: 1, size, bounds: { min: [-1, -2, -2], max: [5, 2, 2] }, irradiance: field(0, 0.0625, 0.25),
    visibility: new Float32Array(probes * 12).fill(1), maxRayDistance: 10 },
];
const identity = { name: 'identity', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }', receiveIrradianceGrid: true };
const content: SceneContent = {
  meshes: [buildMesh({ name: 'white wall', positions: [-8, -2, 0, 8, -2, 0, 8, 2, 0, -8, 2, 0], indices: [0, 1, 2, 0, 2, 3] })],
  materials: [{ name: 'stock', metallicFactor: 0 }, { name: 'hook', metallicFactor: 0, hook: identity.name }],
};

function smooth(x: number) {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
}
function srgb(linear: number) {
  return Math.round(255 * (linear < 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055));
}
function expected(x: number) {
  const left = smooth(Math.min(x + 5, 1 - x)), right = smooth(Math.min(x + 1, 5 - x));
  const total = left * 0.5 + right, edge = Math.min(1, left + right);
  return total === 0 ? [0, 0, 0] : [0.25 * left * 0.5 / total, 0.0625, 0.25 * right / total].map(v => srgb(v * edge));
}

async function main() {
  const engine = await createEngine(canvas, { tier: 'medium', backend, onError: fail });
  engine.post.directOutput = false;
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.dither = 0;
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.05, far: 20 });
  const scene = await engine.createScene(content, { hooks: [identity], ambient: { intensity: 0 }, irradianceGrid: { grids } });
  scene.envIntensity = 0;
  scene.clearColor.fill(0);
  const object = scene.spawn(0);
  const caps = scene.irradianceGridCaps!;
  check('valley and islands share receiver storage', caps.supported && caps.probes === 8064 && caps.activeGrids === 2
    && caps.allocatedGrids === 2 && caps.supportedGrids === 2, { caps: JSON.stringify(caps) });
  const draw = async (x: number, material = 0) => {
    lookAt(camera, x, 0, 4, x, 0, 0);
    scene.setMaterial(object, material);
    await new Promise<void>(resolve => requestAnimationFrame(now => { engine.frame(scene, camera, now); resolve(); }));
    return readCanvas(canvas);
  };
  const path = [-5.25, -5, -4.75, -4.5, -4.25, -4, -2, -1, -0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75, 1, 2, 4, 4.25, 4.5, 4.75, 5, 5.25];
  const samples = [];
  let worst = 0, changed = 0;
  for (const x of path) {
    const plain = await draw(x);
    changed += diffImages(plain, await draw(x, 1), width).pixels;
    const rgb = [...plain.slice(center, center + 3)], target = expected(x);
    worst = Math.max(worst, ...rgb.map((v, i) => Math.abs(v - target[i])));
    samples.push({ x, rgb, target });
  }
  check('identity and stock agree during the crossing', changed === 0, { changed });
  check('overlap weights preserve energy and exterior edges fade to zero', worst <= 2, { worst, samples: JSON.stringify(samples) });

  // Replace only the front half of one grid. The receiving plane is at z=0. Only those probes contribute.
  const before = caps.uploadBytes;
  scene.updateIrradianceGrid({ gridId: 'islands', firstProbe: probes / 2, probeCount: probes / 2,
    irradiance: field(0, 0.25, 0), visibility: grids[1].visibility });
  const east = await draw(2), west = await draw(-2);
  check('one local range changes only its own field', east[center + 1] === srgb(0.25) && east[center + 2] === 0
    && west[center] === srgb(0.25) && caps.uploadBytes - before === 128 * probes / 2, { bytes: caps.uploadBytes - before });
  scene.updateIrradianceGrid({ gridId: 'islands', weight: 0 });
  const one = await draw(0, 1);
  check('zero weight removes a grid from normalization', one[center] === srgb(0.25) && one[center + 2] === 0
    && caps.activeGrids === 1 && caps.allocatedGrids === 2, { active: caps.activeGrids ?? -1 });
  scene.updateIrradianceGrid({ gridId: 'valley', weight: 0 });
  const dark = await draw(0);
  check('two metadata writes disable both grids without replacing the probes', caps.activeGrids === 0
    && !dark.slice(center, center + 3).some(Boolean) && caps.uploadBytes - before === 128 * probes / 2 + 32, { bytes: caps.uploadBytes - before });
  scene.updateIrradianceGrid({ gridId: 'valley', weight: 0.5 });
  scene.updateIrradianceGrid({ gridId: 'islands', weight: 1 });
  const restored = await draw(0);
  check('restoring the weights keeps the partial update', restored[center + 1] > restored[center] && restored[center + 2] === 0,
    { rgb: restored.slice(center, center + 3).join(',') });
  check('no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { gpuErrors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  harness.stats.backend = engine.backend;
  harness.stats.crossing = { samples, caps: { ...caps } };
  harness.stats.checks = checks;
  finishChecks();
  const animate = (now: number) => {
    engine.frame(scene, camera, now);
    harness.frame++;
    requestAnimationFrame(animate);
  };
  requestAnimationFrame(animate);
}

void main().catch(e => fail(e instanceof Error ? e.message : String(e)));
