import { createEngine, type SceneContent, type SceneOptions } from 'zorzajs';
import { box, buildMesh } from 'zorzajs/geometry';
import { check, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';

import { monitorMips, observedMipChain, roughLod, spatialError, spatialGlass } from './nonuniform.ts';

const args = new URLSearchParams(location.search);
const backend = args.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const canvas = document.createElement('canvas');
canvas.width = 288;
canvas.height = 192;
document.body.append(canvas);
const extinction = 0.6;
const source = [0.65, 0.35, 0.19] as const;
const attenuation = [0.2, 0.35, 0.55] as const;
const background = [0.09, 0.19, 0.29] as const;
const density = new Uint8Array(32 ** 3).fill(255);
const smoke: SceneOptions = { ambient: { sky: [0, 0, 0], ground: [0, 0, 0] }, volumes: [{
  size: { width: 32, height: 32, depth: 32 }, halfSize: [2.4, 1.65, 1], position: [0, 0, 0],
  density, glass: true, medium: { scattering: [0, 0, 0], extinction, emission: source.map(c => c * extinction) },
}] };

function cube(name: string, width: number, height: number, depth: number) {
  const shape = box(width, height, depth);
  return buildMesh({ name, positions: shape.positions, indices: shape.indices, normals: shape.normals });
}

const display = (linear: number) => 255 * (linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055);
function reference(front: number, channel: number): number {
  const near = Math.exp(-extinction * front);
  const far = Math.exp(-extinction * (2 - front));
  const fogBehindPane = far * background[channel] + (1 - far) * source[channel];
  return display((1 - near) * source[channel] + near * attenuation[channel] * fogBehindPane);
}

function finish(images: Uint8ClampedArray[]): void {
  const strip = document.createElement('canvas');
  strip.width = images.length * canvas.width;
  strip.height = canvas.height;
  const context = strip.getContext('2d')!;
  images.forEach((image, i) => context.putImageData(new ImageData(new Uint8ClampedArray(image), canvas.width, canvas.height), i * canvas.width, 0));
  canvas.replaceWith(strip);
  finishChecks();
  function tick() { harness.frame++; requestAnimationFrame(tick); }
  requestAnimationFrame(tick);
}

async function spatial(engine: Awaited<ReturnType<typeof createEngine>>, camera: ReturnType<Awaited<ReturnType<typeof createEngine>>['createCamera']>,
  gl: WebGL2RenderingContext | null, renderer: string | null): Promise<void> {
  const cases = [
    { name: 'fog only', gradient: 0.38, rough: false, noPane: true },
    { name: 'clear', gradient: 0, rough: false },
    { name: 'rough', gradient: 0, rough: true },
    { name: 'axial gradient behind clear pane', gradient: 0.38, rough: false },
  ];
  const probes = [], images = [];
  let now = 0;
  for (const { name, gradient, rough, noPane } of cases) {
    const { content, options } = spatialGlass(gradient, rough, noPane);
    const scene = await engine.createScene(content, options);
    try {
      check(`${name}: requested backend and transport capability`, engine.backend === backend && (scene.volumeCaps?.glass ?? false) === !noPane,
        { backend: engine.backend, volumeGlass: scene.volumeCaps?.glass ?? false });
      scene.envIntensity = 0;
      const { levels, image } = monitorMips(backend, gl, () => {
        engine.frame(scene, camera, now += 16);
        return readCanvas(canvas);
      });
      images.push(image);
      const fullMipChain = observedMipChain(backend, levels);
      check(`${name}: roughness selects the full mip chain only for rough glass`, fullMipChain === rough, { fullMipChain, roughLod });
      const inside = spatialError(image, 105, 183, gradient, rough, !noPane);
      const outside = spatialError(image, 90, 96, gradient, rough, !noPane);
      const insideEdge = spatialError(image, 96, 102, gradient, rough, !noPane);
      const homogeneousSplit = spatialError(image, 105, 183, gradient, rough, !noPane, true);
      const clearReference = rough ? spatialError(image, 105, 183, gradient, rough, true, false, true) : null;
      const physicalPass = inside.rmse <= 3 && inside.max <= 5 && insideEdge.rmse <= 3 && insideEdge.max <= 5;
      check(`${name}: unobstructed pixels adjacent to pane edge`, outside.rmse <= 3 && outside.max <= 5, outside);
      if (gradient === 0 || noPane || args.has('require-physical')) {
        check(`${name}: independent segmented transport reference`, physicalPass, { ...inside, insideEdgeMax: insideEdge.max });
      }
      if (clearReference) {
        check('rough pane is closer to its mip reference than to a clear pane',
          clearReference.rmse >= inside.rmse * 2 + 3, { mipRmse: inside.rmse, clearRmse: clearReference.rmse });
      }
      probes.push({ name, gradient, rough, noPane: !!noPane, inside, outside, insideEdge, homogeneousSplit, clearReference, physicalPass, fullMipChain, levels });
    } finally { scene.destroy(); }
  }
  const { gpuErrors, lateCompiles } = engine.stats;
  check('glass scenes report no GPU errors or late compiles', gpuErrors === 0 && lateCompiles === 0, { gpuErrors, lateCompiles });
  harness.stats.glass = { backend: engine.backend, renderer, gpuErrors, lateCompiles, roughLod, probes };
  finish(images);
}

async function main() {
  const engine = await createEngine(canvas, { backend, tier: 'medium' });
  try {
    engine.post.directOutput = false;
    engine.post.dither = 0;
    engine.post.toneMapper = 'none';
    engine.post.renderScale = 1;
    engine.post.taa = false;
    const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
    const glInfo = gl?.getExtension('WEBGL_debug_renderer_info');
    const renderer = gl && glInfo ? String(gl.getParameter(glInfo.UNMASKED_RENDERER_WEBGL)) : null;
    const camera = engine.createCamera({ position: [0, 0, 8], target: [0, 0, 0], projection: 'orthographic',
      height: 4, near: 0.1, far: 20 });
    if (args.get('case') === 'spatial') {
      await spatial(engine, camera, gl, renderer);
      return;
    }
    const pane = cube('pane', 1.18, 1.1, 0.02);
    const rear = cube('opaque background', 20, 20, 0.02);
    const content: SceneContent = {
      meshes: [pane, rear],
      materials: [
        { name: 'uniform backdrop', unlit: true, baseColorFactor: [...background, 1] },
        ...[0.01, 0.5].map(roughnessFactor => ({ name: 'transmitting pane', roughnessFactor, ior: 1.01, glass: {
          transmissionFactor: 1, thicknessFactor: 0.2, attenuationColor: attenuation, attenuationDistance: 0.2,
        } })),
      ],
      statics: [{ mesh: 1, position: [0, 0, -4], materials: [0] }],
    };
    const probes = [];
    const images = [];
    let now = 0;
    const sample = (pixels: Uint8ClampedArray, x: number, y: number, front: number) => {
      const col = Math.round(canvas.width / 2 + x * 48), row = Math.round(canvas.height / 2 - y * 48);
      const measured = [0, 0, 0];
      const expected = measured.map((_, channel) => reference(front, channel));
      let sq = 0, max = 0;
      for (let dy = -10; dy <= 10; dy++) for (let dx = -10; dx <= 10; dx++) for (let c = 0; c < 3; c++) {
        const value = pixels[((row + dy) * canvas.width + col + dx) * 4 + c];
        measured[c] += value / 441;
        const error = Math.abs(value - expected[c]);
        sq += error ** 2;
        max = Math.max(max, error);
      }
      return { x, y, front, measured, expected, rmse: Math.sqrt(sq / (441 * 3)), max };
    };
    const draw = (scene: Awaited<ReturnType<typeof engine.createScene>>) => {
      scene.envIntensity = 0;
      engine.frame(scene, camera, now += 16);
      return readCanvas(canvas);
    };
    for (const [level, material] of ['clear', 'rough'].entries()) {
      const panes = await engine.createScene(content, smoke);
      const positions = [-1.5, 0, 1.5];
      positions.forEach((x, i) => panes.spawn(0, { position: [x, 0, [1.3, 0, -1.3][i]], materials: [level + 1] }));
      const image = draw(panes);
      for (const [i, x] of positions.entries()) probes.push({
        name: `${material} ${['in front of', 'inside', 'behind'][i]} smoke`,
        ...sample(image, x, 0, [0, 0.99, 2][i]),
      });
      images.push(image);
      panes.destroy();
    }

    const house = await engine.createScene({
      ...content,
      meshes: [pane, rear, cube('house front and back', 3.2, 2.4, 0.02), cube('house side', 0.02, 2.4, 1.4),
        cube('house roof', 3.2, 0.02, 1.4)],
    }, smoke);
    for (const z of [-0.7, 0.7]) house.spawn(2, { position: [0, 0, z], materials: [2] });
    for (const x of [-1.6, 1.6]) house.spawn(3, { position: [x, 0, 0], materials: [2] });
    house.spawn(4, { position: [0, 1.2, 0], materials: [2] });
    const houseImage = draw(house);
    // Exact transmission samples the opaque scene. At this normal view the
    // foremost pane covers the rear pane, whose contribution is outside the reference.
    probes.push({ name: 'glasshouse front in mist', ...sample(houseImage, 0, 0, 0.29) });
    images.push(houseImage);
    check('glass scenes enable volume transport on the requested backend', engine.backend === backend && house.volumeCaps?.glass === true,
      { backend: engine.backend, volumeGlass: house.volumeCaps?.glass ?? false });
    house.destroy();

    for (const { name, rmse, max } of probes) {
      check(name, rmse <= 3 && max <= 5, { rmse, max });
    }
    const { gpuErrors, lateCompiles } = engine.stats;
    check('glass scenes report no GPU errors or late compiles', gpuErrors === 0 && lateCompiles === 0, { gpuErrors, lateCompiles });
    harness.stats.glass = { backend: engine.backend, renderer, gpuErrors, lateCompiles, probes };
    finish(images);
  } finally {
    engine.destroy();
  }
}
main().catch(error => fail(String(error)));
