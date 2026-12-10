import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type VolumeDesc } from '../../src/engine.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const tier = params.get('tier') === 'low' ? 'low' : 'medium';
const canvas = document.createElement('canvas');
canvas.width = 256;
canvas.height = 192;
document.body.append(canvas);

function sample(data: Uint8ClampedArray, x: number, y: number): readonly [number, number, number] {
  const offset = (y * canvas.width + x) * 4;
  return [data[offset], data[offset + 1], data[offset + 2]];
}

async function main(): Promise<void> {
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.toneMapper = 'none';
  engine.post.renderScale = 1;
  const size = { width: 7, height: 5, depth: 3 };
  const fog: VolumeDesc = { size, position: [0, 0, 0], halfSize: [1, 1, 1], medium: {
    scattering: [0, 0, 0], extinction: 1, emission: [0.6, 0.1, 0.03],
  } };
  const shape = box(0.35, 1.5, 0.25);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'pillar', positions: shape.positions, indices: shape.indices, normals: shape.normals })],
    materials: [{ name: 'green', unlit: true, baseColorFactor: [0, 0.5, 0, 1] }],
    statics: [{ mesh: 0, position: [0.55, 0, 1.5] }],
  }, { volumes: [fog], ambient: { sky: [0, 0, 0], ground: [0, 0, 0] } });
  scene.clearColor.fill(0);
  scene.envIntensity = 0;
  const camera = engine.createCamera({ position: [0, 0, 6], target: [0, 0, 0], height: 5, near: 0.1, far: 20 });
  const bytes = new Uint8Array(105).fill(255);
  scene.writeVolume(0, bytes);
  let frame = 0;
  const bounds = [145, 147, 151];
  for (const projection of ['perspective', 'orthographic'] as const) {
    camera.projection = projection;
    engine.frame(scene, camera, frame++ * 16);
    const pixels = readCanvas(canvas), center = sample(pixels, canvas.width / 2, canvas.height / 2);
    check(`${projection} emission through a homogeneous box`, center[0] > 170 && center[0] < 210 && center[1] > 60 && center[1] < 100,
      { r: center[0], g: center[1], b: center[2] });
    const occluded = bounds.map(x => sample(pixels, x, canvas.height / 2));
    check(`${projection} opaque pillar blocks volume emission`, occluded.some(([r, g]) => r < 5 && g > 150),
      { occluded: JSON.stringify(occluded) });
  }
  const baselineUpload = engine.stats.uploadBytes;
  scene.writeVolumeRegion(0, new Uint8Array(44), { x: 4, y: 3, z: 1, width: 3, height: 2, depth: 2, byteOffset: 4, bytesPerRow: 8, bytesPerSlice: 29 });
  engine.frame(scene, camera, frame++ * 16);
  check('strided region counts only its R8 texels', engine.stats.uploadBytes - baselineUpload === 12,
    { upload: engine.stats.uploadBytes - baselineUpload });
  lookAt(camera, 0, 0, 0, 0, 0, -1);
  camera.projection = 'perspective';
  engine.frame(scene, camera, frame++ * 16);
  const inside = sample(readCanvas(canvas), canvas.width / 2, canvas.height / 2);
  check('camera inside the volume', inside[0] > 130 && inside[0] < 180, { r: inside[0] });
  check('zero GPU errors and late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  lookAt(camera, 0, 0, 6, 0, 0, 0);
  harness.stats.checks = checks;
  harness.stats.backend = engine.backend;
  harness.stats.tier = tier;
  finishChecks();
  const tick = (): void => {
    engine.frame(scene, camera, frame++ * 16);
    harness.frame++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));
