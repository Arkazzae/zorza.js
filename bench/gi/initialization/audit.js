import { createEngine } from 'zorzajs';
import { box, buildMesh } from 'zorzajs/geometry';

const params = new URLSearchParams(location.search);
const backend = params.get('backend');
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 65;
document.body.append(canvas);
const output = globalThis.__zorza = { ready: false, error: null, frame: 0, stats: { checks: [], backend } };
const errors = [];
let lastDevice;
if (backend === 'webgpu') {
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (...args) {
    lastDevice = await requestDevice.apply(this, args);
    return lastDevice;
  };
}
const sceneOptions = { ambient: { intensity: 0 } };
const grid = {
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, size: [2, 2, 2],
  irradiance: new Float32Array(144).fill(0.25),
};
const receiver = box(1, 1, 0.25);
const mesh = buildMesh({ name: 'receiver', positions: receiver.positions, normals: receiver.normals, indices: receiver.indices });
const lit = { name: 'receiver', metallicFactor: 0, baseColorFactor: [1, 1, 1, 1] };
const offResources = () => performance.getEntriesByType('resource').filter(r => /irradiance-grid/.test(r.name)).map(r => r.name.split('/').slice(-3).join('/'));
const black = rgb => rgb.every(c => c <= 1);
const equal = (left, right) => left.every((c, i) => Math.abs(c - right[i]) <= 1);
const white = rgb => rgb.every(c => Math.abs(c - 137) <= 2);
const check = (name, pass, detail = '') => output.stats.checks.push({ name, pass, detail });
const sample = new OffscreenCanvas(65, 65).getContext('2d', { willReadFrequently: true });
function draw(engine, scene, camera) {
  return new Promise(resolve => requestAnimationFrame(now => {
    engine.frame(scene, camera, now);
    sample.clearRect(0, 0, 65, 65);
    sample.drawImage(canvas, 0, 0);
    output.frame++;
    resolve([...sample.getImageData(32, 32, 1, 1).data.slice(0, 3)]);
  }));
}
async function start() {
  const disableFeatures = params.has('limited') ? [backend === 'webgpu' ? 'float32-filterable' : 'EXT_color_buffer_float'] : [];
  const engine = await createEngine(canvas, { tier: 'medium', backend, onError: message => errors.push(message), gpu: { disableFeatures } });
  engine.post.directOutput = false;
  engine.post.renderScale = 1;
  engine.post.dynamicResolution = false;
  engine.post.bloom = 0;
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.dither = 0;
  engine.post.taa = false;
  return engine;
}
async function scene(engine, material, gi) {
  const content = {
    meshes: [mesh], materials: [material], lights: [],
    statics: [{ mesh: 0, materials: [0], position: [0, 0, -0.125] }],
  };
  const entry = await engine.createScene(content, gi ? { ...sceneOptions, irradianceGrid: grid } : sceneOptions);
  entry.envIntensity = 0;
  return entry;
}
const cameraFor = engine => engine.createCamera({ position: [0, 0, 4], target: [0, 0, 0], projection: 'orthographic', height: 2, near: 0.05, far: 20 });
async function main() {
  const engine = await start();
  check('fixture uses the requested hardware backend', engine.backend === backend && !engine.caps.isFallbackAdapter,
    { backend: engine.backend, fallback: engine.caps.isFallbackAdapter, vendor: engine.caps.vendor, architecture: engine.caps.architecture });
  const camera = cameraFor(engine);
  const off = await scene(engine, lit, false);
  const offBefore = await draw(engine, off, camera);
  if (params.has('limited')) {
    check('disabled optional capability was honored', backend === 'webgpu' ? !engine.caps.floatFilter : engine.stats.colorFormat === 'rgba8unorm-srgb',
      { floatFilter: engine.caps.floatFilter, colorFormat: engine.stats.colorFormat });
  }
  const before = offResources();
  check('GI off keeps shader unloaded', black(offBefore) && off.irradianceGridCaps === null && before.every(p => !/shaders/.test(p)), before);
  const alpha = { ...lit, alphaMode: 'blend', baseColorFactor: [1, 1, 1, 0.8] };
  const blendOff = await scene(engine, alpha, false);
  const blendBaseline = await draw(engine, blendOff, camera);
  const blend = await scene(engine, alpha, true);
  const firstOn = await draw(engine, blend, camera);
  check('blended material stays dark when GI is first enabled', equal(firstOn, blendBaseline) && blend.irradianceGridCaps?.supported === true, { firstOn, blendBaseline });
  const on = await scene(engine, lit, true);
  const onRgb = await draw(engine, on, camera);
  if (params.has('direct')) {
    engine.post.directOutput = true;
    const directRgb = await draw(engine, on, camera);
    check('opaque GI draws through the direct canvas pass', engine.stats.direct && white(directRgb), { direct: engine.stats.direct, rgb: directRgb });
    engine.post.directOutput = false;
  }
  check('opaque receiver gets GI after a blending scene used the same frame set', white(onRgb), onRgb);
  const alternation = [await draw(engine, off, camera), await draw(engine, on, camera), await draw(engine, blend, camera), await draw(engine, off, camera)];
  check('alternating scenes retains the right light and stock output', alternation.every((rgb, i) => i === 1 ? white(rgb) : i === 2 ? equal(rgb, blendBaseline) : black(rgb)), alternation);
  const mask = await scene(engine, { ...lit, alphaMode: 'mask', alphaCutoff: 0.5 }, true);
  const maskRgb = await draw(engine, mask, camera);
  check('masked receiver gets GI', white(maskRgb), maskRgb);
  const after = offResources();
  check('GI shader is loaded on demand', after.some(p => /shaders/.test(p)), after);
  check('initial frames are free of errors and late compiles', errors.length === 0 && engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0, { errors: [...errors], lateCompiles: engine.stats.lateCompiles });
  if (backend === 'webgl2') {
    const gl = canvas.getContext('webgl2');
    const ext = gl.getExtension('WEBGL_lose_context');
    const lost = new Promise(resolve => canvas.addEventListener('webglcontextlost', resolve, { once: true }));
    const restored = new Promise(resolve => canvas.addEventListener('webglcontextrestored', resolve, { once: true }));
    ext.loseContext();
    await lost;
    await new Promise(resolve => setTimeout(resolve, 25));
    ext.restoreContext();
    await restored;
    engine.destroy();
    check('an expected WebGL context loss is reported', errors.length === 1 && /lost/i.test(errors[0]), [...errors]);
  } else {
    const device = lastDevice;
    device.destroy();
    const loss = await device.lost;
    engine.destroy();
    check('an intentionally lost GPU device settles with the destroyed reason', loss.reason === 'destroyed', loss.reason);
  }
  errors.length = 0;
  const replacement = await start();
  const replacementCamera = cameraFor(replacement);
  const freshOn = await scene(replacement, lit, true);
  const freshOff = await scene(replacement, alpha, true);
  const replacementRgb = [await draw(replacement, freshOn, replacementCamera), await draw(replacement, freshOff, replacementCamera)];
  check('rebuilt engine renders GI and excludes blend with inverted material load order', white(replacementRgb[0]) && equal(replacementRgb[1], blendBaseline), replacementRgb);
  check('rebuilt engine is free of errors and late compiles', errors.length === 0 && replacement.stats.gpuErrors === 0 && replacement.stats.lateCompiles === 0, { errors: [...errors], lateCompiles: replacement.stats.lateCompiles });
  const failed = output.stats.checks.filter(row => !row.pass);
  output.stats.checksDone = true;
  if (failed.length) output.error = JSON.stringify(failed);
  output.ready = true;
  const tick = () => { output.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(error => { output.error = String(error.stack ?? error); });
