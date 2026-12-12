import { createEngine, type IrradianceGridDesc, type SceneContent } from '../../../src/index.ts';
import { box, buildMesh } from '../../../src/asset/geometry.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';

const args = new URLSearchParams(location.search);
const backend = args.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 65;
document.body.append(canvas);

async function main() {
  const engine = await createEngine(canvas, { tier: 'medium', backend, onError: fail,
    gpu: { disableFeatures: args.has('limited') ? [backend === 'webgpu' ? 'float32-filterable' : 'EXT_color_buffer_float'] : [] } });
  engine.post.directOutput = false;
  engine.post.renderScale = 1;
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.dither = 0;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [0, 0, 4], target: [0, 0, 0], projection: 'orthographic',
    height: 2, near: 0.05, far: 20 });
  const reverseCamera = engine.createCamera({ position: [0, 0, -4], target: [0, 0, 0], projection: 'orthographic',
    height: 2, near: 0.05, far: 20 });
  const receiver = box(1, 1, 0.25);
  const content: SceneContent = {
    meshes: [buildMesh({ name: 'receiver', positions: receiver.positions, normals: receiver.normals, indices: receiver.indices })],
    materials: [{ name: 'white receiver', metallicFactor: 0, baseColorFactor: [1, 1, 1, 1] }],
    lights: [],
    statics: [{ mesh: 0, materials: [0], position: [0, 0, -0.125] }],
  };
  const irradiance = Float32Array.from({ length: 8 * 18 }, (_, i) => [0.25, 0.5, 0.125][i % 3]);
  const visibility = new Float32Array(8 * 12).fill(1);
  const grid: IrradianceGridDesc = { bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, size: [2, 2, 2],
    irradiance, visibility, maxRayDistance: 4 };
  const ambient = { intensity: 0 };
  const off = await engine.createScene(content, { ambient });
  off.envIntensity = 0;
  const draw = async (scene: typeof off, view = camera) => {
    await new Promise<void>(resolve => requestAnimationFrame(now => { engine.frame(scene, view, now); resolve(); }));
    const data = readCanvas(canvas);
    const center = 4 * (32 + 65 * 32);
    return [...data.slice(center, center + 3)];
  };
  const black = await draw(off);
  const memory = () => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes].join(',');
  const before = memory();
  const scene = await engine.createScene(content, { ambient, irradianceGrid: grid });
  scene.envIntensity = 0;
  const caps = scene.irradianceGridCaps;
  check('requested bounded receiver is supported', caps?.supported === true && caps.probes === 8, { caps: JSON.stringify(caps) });
  if (!caps?.supported) {
    scene.destroy(); engine.destroy(); harness.stats.checks = checks; finishChecks(); return;
  }
  const bytesBefore = caps.uploadBytes;
  const clear = await draw(scene);
  check('constant field preserves indirect diffuse energy', clear.every((code, i) => Math.abs(code - [137, 188, 99][i]) <= 2),
    { rgb: clear.join(',') });

  // The four rear corners lie across the opaque receiver. A dark rear field must leave its front unchanged.
  scene.updateIrradianceGrid({ irradiance: new Float32Array(4 * 18), visibility: visibility.subarray(0, 4 * 12) });
  const frontOnly = await draw(scene);
  check('darker rear probes do not dilute the receiving side',
    frontOnly.every((code, i) => Math.abs(code - clear[i]) <= 2), { rgb: frontOnly.join(',') });
  const reverse = await draw(scene, reverseCamera);
  check('the reverse face receives no light from the opposite side of the slab',
    reverse.every((code, i) => Math.abs(code - black[i]) <= 1), { rgb: reverse.join(',') });

  // Of eight equal-weight corners, the last is clear. All other rays hit a near blocker.
  visibility.fill(0, 0, 7 * 12);
  scene.updateIrradianceGrid({ irradiance, visibility });
  const partial = await draw(scene);
  check('a credible visible corner preserves constant indirect illumination',
    partial.every((code, i) => Math.abs(code - clear[i]) <= 2), { rgb: partial.join(',') });
  visibility.fill(0);
  scene.updateIrradianceGrid({ firstProbe: 7, irradiance: irradiance.subarray(7 * 18), visibility: visibility.subarray(7 * 12) });
  const blocked = await draw(scene);
  check('all blocked corners stay at the direct-only floor', blocked.every((code, i) => Math.abs(code - black[i]) <= 1),
    { rgb: blocked.join(','), black: black.join(',') });
  check('only the edited probe ranges were uploaded', caps.uploadBytes - bytesBefore === 13 * 128, { bytes: caps.uploadBytes - bytesBefore });
  scene.destroy();

  // The receiving plane is 0.10 from the dark layer and 1.90 from the white layer.
  // The dark layer has a 0.5 side weight halfway through the 0.20 transition band.
  const tangentIrradiance = new Float32Array(8 * 18).fill(0.25, 4 * 18);
  const tangent = await engine.createScene(content, { ambient, irradianceGrid: {
    bounds: { min: [-1, -1, -0.10], max: [1, 1, 1.90] }, size: [2, 2, 2], irradiance: tangentIrradiance,
  } });
  tangent.envIntensity = 0;
  const tangentRgb = await draw(tangent);
  const expected = 255 * (1.055 * (0.25 * 0.05 / (0.95 * 0.5 + 0.05)) ** (1 / 2.4) - 0.055);
  check('near-tangent probes fade continuously with a neutral field',
    tangentRgb.every(code => Math.abs(code - expected) <= 2), { rgb: tangentRgb.join(','), expected });
  tangent.destroy();
  check('scene disposal releases receiver resources', before === memory(), { before, after: memory() });
  check('grid frame has no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  harness.stats.backend = engine.backend;
  harness.stats.irradiance = { black, clear, frontOnly, reverse, partial, blocked, tangentRgb, caps: { ...caps } };
  harness.stats.checks = checks;
  finishChecks();
  const animate = (now: number): void => {
    engine.frame(off, camera, now);
    harness.frame++;
    requestAnimationFrame(animate);
  };
  requestAnimationFrame(animate);
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));
