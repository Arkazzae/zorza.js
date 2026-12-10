import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { applyOrbit, createOrbit } from '../../src/scene/orbit.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 320, height = 240, largeWidth = 448, largeHeight = 352;
const area = { x: 0, y: 30, width: 220, height: 190 };
const orbit = createOrbit(0.6, 0.55, 22);
const shape = box(1, 1, 1);
const meshes = Array.from({ length: 3 }, (_, i) => buildMesh({
  name: `building-${i}`, positions: shape.positions, indices: shape.indices, normals: shape.normals, material: i,
}));
const content: SceneContent = {
  meshes,
  materials: [
    { name: 'brick', unlit: true, baseColorFactor: [0.7, 0.25, 0.12, 1] },
    { name: 'glass', unlit: true, baseColorFactor: [0.15, 0.58, 0.74, 1] },
    { name: 'metal', unlit: true, baseColorFactor: [0.77, 0.68, 0.18, 1] },
  ],
  statics: Array.from({ length: 81 }, (_, i) => ({
    mesh: i % 3, position: [((i % 9) - 4) * 1.5, (i % 5) * 0.2, (Math.floor(i / 9) - 4) * 1.5],
  })),
};

async function render(w: number, h: number, shifted: boolean) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    engine.post.directOutput = false;
    engine.post.dither = 0;
    const scene = await engine.createScene(content);
    const camera = engine.createCamera({ safeArea: shifted ? area : undefined, near: 0.1, far: 100 });
    const output = [];
    for (const projection of ['perspective', 'orthographic'] as const) {
      camera.projection = projection;
      camera.fovY = Math.PI / 3;
      applyOrbit(orbit, camera);
      if (!shifted) {
        camera.fovY = 2 * Math.atan(Math.tan(camera.fovY * 0.5) * h / height);
        camera.height *= h / height;
      }
      engine.frame(scene, camera, 0);
      engine.frame(scene, camera, 16);
      output.push({ projection, pixels: readCanvas(canvas), late: engine.stats.lateCompiles, errors: engine.stats.gpuErrors });
    }
    scene.destroy();
    return output;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

async function main(): Promise<void> {
  const centred = await render(largeWidth, largeHeight, false);
  const shifted = await render(width, height, true);
  const x = largeWidth / 2 - area.x - area.width / 2, y = largeHeight / 2 - area.y - area.height / 2;
  for (let i = 0; i < centred.length; i++) {
    const crop = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      const start = ((y + row) * largeWidth + x) * 4;
      crop.set(centred[i].pixels.subarray(start, start + width * 4), row * width * 4);
    }
    const diff = diffImages(crop, shifted[i].pixels, width, 1);
    check(`${shifted[i].projection} matches the centred crop`, diff.pixels === 0, diff);
    check(`${shifted[i].projection} GPU errors and late compiles`, shifted[i].errors === 0 && shifted[i].late === 0
      && centred[i].errors === 0 && centred[i].late === 0, { errors: shifted[i].errors + centred[i].errors, late: shifted[i].late + centred[i].late });
  }
  const preview = document.createElement('canvas');
  preview.width = width;
  preview.height = height;
  document.body.append(preview);
  const image = new ImageData(width, height);
  image.data.set(shifted[0].pixels);
  preview.getContext('2d')!.putImageData(image, 0, 0);
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));
