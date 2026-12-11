import { createEngine } from 'zorzajs';
import { box, buildMesh } from 'zorzajs/geometry';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { bytes, fixtureOccupancy, gridCenter, halfSize, size, smokeDensity } from './grid.ts';
import { composition, configureOutput } from './composition.ts';

const args = new URLSearchParams(location.search);
const backend = args.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const sdr = args.has('sdr');
const canvas = document.createElement('canvas');
canvas.width = 256;
canvas.height = 192;
document.body.append(canvas);

function mesh(name: string, w: number, h: number, d: number) {
  const shape = box(w, h, d);
  return buildMesh({ name, positions: shape.positions, normals: shape.normals, indices: shape.indices });
}

function value(pixels: Uint8ClampedArray, x: number, y: number, channel: number): number {
  return pixels[(y * canvas.width + x) * 4 + channel];
}

async function main() {
  const engine = await createEngine(canvas, {
    backend, tier: 'medium', gpu: { disableFeatures: sdr ? ['EXT_color_buffer_float'] : [] },
  });
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const rendererInfo = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = gl && rendererInfo ? String(gl.getParameter(rendererInfo.UNMASKED_RENDERER_WEBGL)) : null;
  configureOutput(engine);
  const scene = await engine.createScene({
    meshes: [mesh('opaque section of corridor', 4, 4, 0.2), mesh('decorative FX marker', 0.9, 0.9, 0.03)],
    materials: [
      { name: 'wall', unlit: true, baseColorFactor: [0.10, 0.11, 0.12, 1] },
      { name: 'alpha FX', unlit: true, baseColorFactor: [0.0, 0.0, 0.78, 0.7], alphaMode: 'blend', volumeFade: true },
      { name: 'additive FX', unlit: true, baseColorFactor: [0.0, 0.0, 0.78, 0.7], alphaMode: 'additive', volumeFade: true },
    ],
    statics: [{ mesh: 0, position: [-2, 0, 5], materials: [0] }],
  }, {
    ambient: { sky: [0, 0, 0], ground: [0, 0, 0] },
    volumes: [{ size, position: gridCenter(-10.4, -4, -10.4), halfSize,
      medium: { scattering: [0, 0, 0], extinction: 0.48, emission: [0.22, 0.16, 0.04] } }],
  });
  scene.envIntensity = 0;
  scene.clearColor.fill(0);
  const outside = engine.createCamera({ position: [0, 0, 14], target: [0, 0, 0], projection: 'orthographic', height: 9, near: 0.05, far: 40 });
  const inside = engine.createCamera({ position: [2, 0, 0], target: [2, 0, -1], near: 0.05, far: 40 });
  const effects = engine.createCamera({ position: [2, 0, 14], target: [2, 0, 0], projection: 'orthographic', height: 9, near: 0.05, far: 40 });
  let clock = 0;
  const frame = (camera: typeof outside) => {
    engine.frame(scene, camera, clock += 16);
    return readCanvas(canvas);
  };
  const blank = frame(outside);
  const density = smokeDensity(fixtureOccupancy());
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(density)));
  const densityHash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  scene.writeVolume(0, density);
  const visible = frame(outside), uploadWithDensity = engine.stats.uploadBytes;
  frame(outside);
  const uploadBytes = uploadWithDensity - engine.stats.uploadBytes;
  check('voxel slab uploads once in tightly packed R8 game order', uploadBytes === bytes, { uploadBytes, densityHash });
  const left = value(visible, 85, 96, 0), wall = value(blank, 85, 96, 0);
  const right = value(visible, 172, 96, 0), empty = value(blank, 172, 96, 0);
  check('opaque scene depth stops smoke at the wall', left === wall && wall > 45 && right > empty + 55, { left, wall, right, empty });
  const insideFrame = frame(inside);
  const insideSmoke = value(insideFrame, 128, 96, 0);
  check('a perspective viewer inside the authored density sees smoke', insideSmoke > 45, { insideSmoke });
  const asymmetric = value(visible, 220, 96, 0);
  check('asymmetric horizontal lobe keeps the authored axis mapping', asymmetric > empty + 30 && asymmetric < right - 5, { asymmetric, right });

  check('transparent FX use depth-aware volume ordering',
    scene.volumeCaps?.beforeBlended === true && scene.volumeCaps.hdr === !sdr && scene.volumeCaps.fade === !sdr,
    { beforeBlended: scene.volumeCaps?.beforeBlended ?? false, fade: scene.volumeCaps?.fade ?? false });
  let overlap = visible;
  for (const [i, name] of ['alpha', 'additive'].entries()) {
    const fx = scene.spawn(1, { materials: [i + 1] });
    const rgb = [];
    for (const z of [6, 0, -6]) {
      scene.setPosition(fx, 2, 0, z);
      const pixels = frame(effects);
      if (i === 0 && z === 0) overlap = pixels;
      rgb.push(value(pixels, 128, 96, 2));
    }
    check(`${name} foreground, interior and background markers follow smoke transport`,
      rgb[0] > 145 && (sdr ? rgb[0] === rgb[1] && rgb[1] === rgb[2] : rgb[0] > rgb[1] + 25 && rgb[1] > rgb[2] + 15),
      { front: rgb[0], inside: rgb[1], behind: rgb[2] });
    scene.setPosition(fx, -2, 0, 0);
    const hidden = value(frame(outside), 85, 96, 2);
    const wallBlue = value(blank, 85, 96, 2);
    check(`${name} FX still depth-test against opaque geometry`, hidden === wallBlue, { hidden, wallBlue });
    scene.despawn(fx);
  }
  let panels = [visible, insideFrame, overlap];
  if (args.has('composition')) {
    const fx = scene.spawn(1, { position: [0, 0, 0], materials: [1] });
    panels = await composition(canvas, backend, sdr, (toneMapper, showFx) => {
      scene.setVisible(fx, showFx);
      engine.post.toneMapper = toneMapper;
      engine.frame(scene, outside, clock += 16);
    });
    scene.despawn(fx);
    engine.post.toneMapper = 'none';
  }
  frame(outside);
  const counters = () => ({ buffers: engine.stats.bufferBytes, textures: engine.stats.textureBytes, targets: engine.stats.targetBytes });
  const held = counters(), lateCompiles = engine.stats.lateCompiles, gpuErrors = engine.stats.gpuErrors;
  const caps = scene.volumeCaps;
  scene.destroy();
  const after = counters();
  check('volume-scene teardown frees the density, mesh and volume targets',
    after.textures < held.textures && after.buffers < held.buffers && after.targets < held.targets,
    { held: JSON.stringify(held), after: JSON.stringify(after) });
  check('no GPU errors or first-frame volume compile', !lateCompiles && !gpuErrors, { lateCompiles, gpuErrors });
  harness.stats.smoke = { backend: engine.backend, glRenderer, densityHash, uploadBytes, lateCompiles, gpuErrors,
    caps, probes: checks.map(item => [item.name, item.measured]) };

  const snapshots = document.createElement('canvas');
  snapshots.width = 3 * canvas.width;
  snapshots.height = canvas.height;
  const context = snapshots.getContext('2d')!;
  panels.forEach((pixels, i) =>
    context.putImageData(new ImageData(new Uint8ClampedArray(pixels), canvas.width, canvas.height), i * canvas.width, 0));
  canvas.replaceWith(snapshots);
  engine.destroy();
  finishChecks();
  function tick() { harness.frame++; requestAnimationFrame(tick); }
  requestAnimationFrame(tick);
}
main().catch(error => fail(String(error)));
