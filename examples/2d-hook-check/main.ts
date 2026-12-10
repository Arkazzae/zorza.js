import { createEngine2D, type BackendPreference, type SpriteHookDesc2D } from '../../src/2d/index.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const backend = (new URLSearchParams(location.search).get('backend') ?? 'webgpu') as BackendPreference;
const spriteHooks: SpriteHookDesc2D[] = [
  { name: 'identity', wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { return textureSample(source, spriteSampler, i.uv); }' },
  {
    name: 'pressureContours', sourceFormat: 'r32float', textures: { ramp: 'rgba8' }, params: { gain: 'f32' },
    wgsl: `fn sprite(i: SpriteHookIn) -> vec4f {
      let size = vec2f(textureDimensions(source));
      let pressure = textureLoad(source, vec2i(i.uv * size), 0).r;
      let band = step(0.5, fract(pressure * i.params.gain));
      return textureSample(ramp, spriteSampler, vec2f(band, 0.5));
    }`,
  },
  {
    name: 'water', params: { phase: 'f32', dark: 'vec3f', light: 'vec3f' },
    wgsl: `fn sprite(i: SpriteHookIn) -> vec4f {
      let ripple = step(0.5, fract(i.uv.x * 2.0 + i.uv.y * 2.0 + i.params.phase));
      return vec4f(mix(i.params.dark, i.params.light, ripple), 1.0);
    }`,
  },
  {
    name: 'uintData', sourceFormat: 'r16uint',
    wgsl: `fn sprite(i: SpriteHookIn) -> vec4f {
      let size = vec2f(textureDimensions(source));
      let v = textureLoad(source, vec2i(i.uv * size), 0).r;
      return vec4f(f32(v & 1u), 0.0, 0.0, 1.0);
    }`,
  },
  { name: 'derivatives', wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { return vec4f(step(0.0, dpdy(i.uv.y)), 0.0, 0.0, 1.0); }' },
];

async function main(): Promise<void> {
  const engine = await createEngine2D(canvas, { backend, spriteHooks, onError: message => { throw new Error(message); } });
  engine.resize(16, 8);
  const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 2, blendModes: ['add'], emission: true });
  const camera = engine.createCamera({ x: 8, y: 4 });
  const texture = engine.createTexture({ width: 2, height: 2, data: new Uint8Array([
    221, 12, 72, 220, 4, 140, 161, 255, 24, 200, 190, 160, 177, 80, 12, 112,
  ]) });
  const out = { width: 16, height: 8 };
  const make = { texture, width: 16, height: 8, tint: [0.85, 0.92, 0.76, 0.8] as const };
  const plain = scene.addSprite(make);
  const expected = await engine.capture(scene, camera, out);
  scene.remove(plain);
  const identity = scene.addSprite({ ...make, hook: { name: 'identity' } });
  const same = await engine.capture(scene, camera, out);
  check('identity hook reproduces stock RGBA output', same.every((v, i) => v === expected[i]), {});
  scene.remove(identity);

  const ramp = engine.createTexture({ width: 2, height: 1, data: new Uint8Array([0, 0, 255, 255, 255, 0, 0, 255]) });
  const pressure = engine.createTexture({ width: 2, height: 1, format: 'r32float', data: new Float32Array([0.1, 0.4]) });
  const field = scene.addSprite({ texture: pressure, width: 16, height: 8, hook: {
    name: 'pressureContours', params: { gain: 2 }, textures: { ramp },
  } });
  const contours = await engine.capture(scene, camera, out);
  check('float data and an extra palette texture produce sandbox contours', contours[2] === 255 && contours[15 * 4] === 255, {});
  let blocked = false;
  try { engine.destroyTexture(ramp); } catch { blocked = true; }
  check('hook texture references protect palette lifetime', blocked, {});
  scene.remove(field);
  engine.destroyTexture(ramp);

  const water = scene.addSprite({ texture, width: 16, height: 8, blend: 'add', hook: {
    name: 'water', params: { phase: 0, dark: [0, 0, 1], light: [0, 1, 1] },
  } });
  const one = await engine.capture(scene, camera, out);
  scene.setSpriteHook(water, { name: 'water', params: { phase: 0.5, dark: [0, 0, 1], light: [0, 1, 1] } });
  const two = await engine.capture(scene, camera, out);
  check('strategy water animates with packed parameters and optional blend state', one[1] === 0 && two[1] === 255 && two[2] === 255,
    { start: one[1], end: two[1] });
  scene.remove(water);

  const ids = engine.createTexture({ width: 2, height: 1, format: 'r16uint', data: new Uint16Array([65535, 32768]) });
  const integers = scene.addSprite({ texture: ids, width: 16, height: 8, hook: { name: 'uintData' } });
  const integer = await engine.capture(scene, camera, out);
  check('integer texture load retains all index bits', integer[0] === 255 && integer[15 * 4] === 0, {});
  scene.remove(integers);

  const deriv = scene.addSprite({ texture, width: 16, height: 8, hook: { name: 'derivatives' } });
  engine.render(scene, camera);
  const raster = readCanvas(canvas);
  const offscreen = new Uint8ClampedArray(await engine.capture(scene, camera, out));
  const diff = diffImages(raster, offscreen, out.width);
  check('derivative orientation agrees in canvas and offscreen views', diff.pixels === 0 && raster[0] === 255, { pixels: diff.pixels, red: raster[0] });
  let late = false;
  try { scene.setSpriteHook(deriv, { name: 'unregistered' }); } catch { late = true; }
  check('an item cannot select an unregistered hook', late, {});
  check('hook draws emit no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
main().catch(error => { harness.error = String(error); });
