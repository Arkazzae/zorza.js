// An environment read by parseExr must light a scene exactly as the same pixels built directly do.
// Run node tools/build.ts && node tools/shot.ts --page examples/exr-environment-check/index.html --url-params "backend=webgl2"
import { buildMesh, createEngine, geometry, lookAt, type EnvironmentImage } from '../../src/index.ts';
import { parseExr } from '../../src/asset/exr.ts';
import { addMaterial, addMesh, addStatic, contentBuilder, finishContent } from '../shared/content.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { HEIGHT, PANORAMA_EXR, WIDTH, panoramaPixels } from './fixture.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 480, H = 240;

async function render(source: EnvironmentImage, label: string): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  harness.stats.backend = engine.backend;
  const environment = await engine.createEnvironment(source);
  const content = contentBuilder();
  const sphere = geometry.sphere(0.8, 48, 24);
  [[1, 0.1], [0, 0.6]].forEach(([metallic, roughness], i) => {
    const material = addMaterial(content, { name: label + i, color: [0.8, 0.8, 0.8], metallic, roughness });
    const mesh = addMesh(content, buildMesh({ name: label + i, ...sphere, submeshes: [{ firstIndex: 0, indexCount: sphere.indices.length, material }] }));
    addStatic(content, { mesh, position: [i * 2 - 1, 0, 0], castShadows: false });
  });
  const scene = await engine.createScene(finishContent(content), { environment });
  engine.post.bloom = 0;
  engine.post.dither = 0;
  const camera = engine.createCamera(Math.PI / 5, 0.1);
  lookAt(camera, 0, 0, 6, 0, 0, 0);
  let time = 0;
  for (let i = 0; i < 3; i++) engine.frame(scene, camera, time += 17);
  const pixels = readCanvas(canvas);
  check(label + ' draws without GPU errors', engine.stats.gpuErrors === 0, { errors: engine.stats.gpuErrors });
  const shown = document.createElement('canvas');
  shown.width = W; shown.height = H;
  shown.getContext('2d', { willReadFrequently: true })!.putImageData(new ImageData(new Uint8ClampedArray(pixels), W, H), 0, 0);
  document.body.append(shown);
  engine.destroy();
  return pixels;
}

async function main(): Promise<void> {
  harness.stats.checks = checks;
  const image = await parseExr(Uint8Array.from(atob(PANORAMA_EXR), c => c.charCodeAt(0)));
  const direct = panoramaPixels();
  check('decoded size', image.width === WIDTH && image.height === HEIGHT, { width: image.width, height: image.height });
  let wrong = 0;
  for (let i = 0; i < direct.length; i++) if (image.data[i] !== direct[i]) wrong++;
  check('decoded pixels equal the formula', wrong === 0, { wrong });
  const fromFile = await render(image, 'exr');
  const fromArray = await render({ width: WIDTH, height: HEIGHT, data: direct }, 'array');
  const difference = diffImages(fromFile, fromArray, W);
  check('same picture from the file and from the array', difference.pixels === 0, { pixels: difference.pixels, maxDiff: difference.maxDiff });
  // The environment reaches the picture: the warm panel makes a spot far brighter than the gradient around it.
  let warm = 0;
  for (let i = 0; i < fromFile.length; i += 4) if (fromFile[i] > 200 && fromFile[i] > fromFile[i + 2] + 40) warm++;
  check('the warm panel is reflected', warm > 20, { warm });
  finishChecks();
  // A runner waits for a page that keeps its frame counter moving.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));
