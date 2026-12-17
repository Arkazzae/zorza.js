import { buildMesh, lookAt, sceneColorForDisplay } from '../../src/index.ts';
import { createGpu } from '../../src/gpu/gpu.ts';
import { release } from '../../src/gpu/resources.ts';
import { createBuffer } from '../../src/gpu/resources-webgpu.ts';
import { knobsFor } from '../../src/render/quality.ts';
import { createRenderer, createRenderScene, renderFrame } from '../../src/render/renderer.ts';
import { createCamera } from '../../src/scene-contract/camera.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, srgb } from '../shared/content.ts';
import {
  caseFrom, ENV_INTENSITY, EXPOSURE, EYE, fogDensity, FOG_COLOR, FOV, HEMISPHERE, NEAR, sampleLinear, TARGET,
  terrainEnvironment, terrainMaterials, TERRAIN_PROBES, TILE,
} from './terrain-fixture.ts';

const linearHex = (hex: number): number[] => srgb((hex >> 16) & 255, (hex >> 8) & 255, hex & 255).slice(0, 3);

export async function renderTerrain(canvas: HTMLCanvasElement, onError: (message: string) => void, params: URLSearchParams) {
  const stage = caseFrom(params);
  const [gpu, source, materials] = await Promise.all([
    createGpu(canvas, { onError, disableFeatures: ['rg11b10ufloat-renderable'] }),
    terrainEnvironment(params), terrainMaterials(params.has('textures'), canvas.clientHeight),
  ]);
  // Both renderers use a one-sample, full-size linear target so derivatives have identical pixel footprints.
  const renderer = await createRenderer(gpu, { ...knobsFor('low'), minRenderScale: 1, maxRenderScale: 1 });
  canvas.width = canvas.clientWidth;
  canvas.height = canvas.clientHeight;
  const environment = await renderer.environments.create(source, { size: 256 });
  const content = contentBuilder();
  for (const mat of materials) {
    const albedo = addTexture(content, { name: mat.name, usage: 'baseColor', colorSpace: 'srgb', image: mat.albedo });
    const useRelief = stage !== 'hdr' && stage !== 'hemisphere';
    const normal = useRelief ? addTexture(content, { name: `${mat.name} normal`, usage: 'normal', colorSpace: 'linear', image: mat.normal }) : undefined;
    addMaterial(content, { name: mat.name, baseColorTexture: albedo, normalTexture: normal, normalScale: mat.normalScale, roughnessFactor: 1 });
  }
  for (const probe of TERRAIN_PROBES) {
    const mesh = addMesh(content, buildMesh({
      name: probe.name, ...TILE, submeshes: [{ firstIndex: 0, indexCount: TILE.indices.length, material: probe.material }],
    }));
    addStatic(content, { mesh, position: [probe.x, 0, probe.z], castShadows: false });
  }

  const density = fogDensity(stage);
  const displayFog = params.get('fogSpace') === 'srgb';
  const scene = await createRenderScene(renderer, finishContent(content), {
    environment,
    ambient: { sky: linearHex(HEMISPHERE.sky), ground: linearHex(HEMISPHERE.ground), intensity: stage === 'hdr' ? 0 : HEMISPHERE.intensity },
    fog: density === 0 ? undefined : displayFog ? { space: 'srgb', color: FOG_COLOR, density }
      : { color: sceneColorForDisplay(new Float64Array(3), FOG_COLOR, 'aces', EXPOSURE), density },
  });
  scene.clearColor.fill(0);
  scene.envIntensity = ENV_INTENSITY;
  scene.exposure = EXPOSURE;
  renderer.post.settings.toneMapper = 'aces';
  renderer.post.settings.dither = 0;
  const camera = createCamera(FOV, NEAR);
  lookAt(camera, ...EYE, ...TARGET);
  const frame = (i: number): void => renderFrame(renderer, scene, camera, { frame: i, time: i / 60, dt: 1 / 60 });
  frame(1);

  // Fog compares display values because WebGL places fog after the output conversion.
  let linear: ReturnType<typeof sampleLinear> | null = null;
  if (density === 0) {
    const { scene: texture, renderWidth: width, renderHeight: height } = renderer.targets;
    if (texture?.format !== 'rgba16float') throw new Error('Terrain comparison requires a readable rgba16float scene target');
    const bytesPerRow = Math.ceil(width * 8 / 256) * 256;
    const buffer = createBuffer(gpu.device, renderer.mem, 'terrain readback', bytesPerRow * height, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const encoder = gpu.device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow, rowsPerImage: height }, [width, height]);
    gpu.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    linear = sampleLinear(new Uint16Array(buffer.getMappedRange()), width, height, bytesPerRow / 2, false);
    buffer.unmap();
    release(renderer.mem, buffer);
  }
  return { stats: { ...renderer.stats, linear }, frame };
}
