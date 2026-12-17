// Read the forward pass in linear HDR, before the output pass or tone mapping.
import { buildMesh, lookAt } from '../../src/index.ts';
import { createGpu } from '../../src/gpu/gpu.ts';
import { release } from '../../src/gpu/resources.ts';
import { createBuffer } from '../../src/gpu/resources-webgpu.ts';
import { MIN_ROUGHNESS } from '../../src/render/brdf.ts';
import { knobsFor } from '../../src/render/quality.ts';
import { createRenderer, createRenderScene, renderFrame } from '../../src/render/renderer.ts';
import { createCamera } from '../../src/scene-contract/camera.ts';
import { addMaterial, addMesh, addStatic, contentBuilder, finishContent } from '../shared/content.ts';
import { halfToNumber } from './half-float.ts';

const ROUGHNESSES = [MIN_ROUGHNESS, 0.16, 0.35, 0.62, 0.8, 1];
const VIEWS = [1, 0.5, 0.2, 0.05];
const FOV = Math.PI / 3;
const EYE = 5;

type Probe = { x: number; y: number; roughness: number; NoV: number; expected: number };

export async function renderFurnace(canvas: HTMLCanvasElement, onError: (message: string) => void, verify: boolean) {
  const gpu = await createGpu(canvas, { onError, disableFeatures: ['rg11b10ufloat-renderable'] });
  const renderer = await createRenderer(gpu, knobsFor('low'));
  canvas.width = canvas.clientWidth;
  canvas.height = canvas.clientHeight;
  const environment = await renderer.environments.create({ width: 1, height: 1, data: new Float32Array([1, 1, 1]) });
  const content = contentBuilder();
  const probes: Probe[] = [];
  for (const [row, NoV] of VIEWS.entries()) {
    for (const [column, roughness] of ROUGHNESSES.entries()) {
      const x = (column - (ROUGHNESSES.length - 1) / 2) * 0.8;
      const y = ((VIEWS.length - 1) / 2 - row) * 0.8;
      const invLength = 1 / Math.hypot(x, y, EYE);
      const invTangent = Math.sqrt(1 - NoV * NoV) / Math.hypot(EYE, x);
      const normal = [-x * NoV * invLength + EYE * invTangent, -y * NoV * invLength, EYE * NoV * invLength + x * invTangent];
      const name = `r${roughness}-v${NoV}`;
      const material = addMaterial(content, { name, baseColorFactor: [1, 1, 1, 1], roughnessFactor: roughness, metallicFactor: 1 });
      const mesh = addMesh(content, buildMesh({
        name, positions: [-0.32, -0.32, 0, 0.32, -0.32, 0, 0.32, 0.32, 0, -0.32, 0.32, 0],
        normals: [...normal, ...normal, ...normal, ...normal], indices: [0, 1, 2, 0, 2, 3],
        submeshes: [{ firstIndex: 0, indexCount: 6, material }],
      }));
      addStatic(content, { mesh, position: [x, y, 0], castShadows: false });
      probes.push({ x, y, roughness, NoV, expected: 1 });
    }
  }
  const scene = await createRenderScene(renderer, finishContent(content), { environment });
  scene.clearColor.fill(0);
  const camera = createCamera(FOV, 0.1);
  lookAt(camera, 0, 0, EYE, 0, 0, 0);
  renderFrame(renderer, scene, camera, { time: 0, dt: 1 / 60, frame: 1 });

  const target = renderer.targets;
  if (target.scene?.format !== 'rgba16float') throw new Error('white furnace requires a readable rgba16float scene target');
  const buffer = createBuffer(gpu.device, renderer.mem, 'furnace readback', probes.length * 8, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const encoder = gpu.device.createCommandEncoder();
  const halfHeightAtZ = EYE * Math.tan(FOV / 2);
  const aspect = canvas.width / canvas.height;
  for (const [i, probe] of probes.entries()) {
    const x = Math.floor((0.5 + 0.5 * probe.x / (aspect * halfHeightAtZ)) * target.renderWidth);
    const y = Math.floor((0.5 - 0.5 * probe.y / halfHeightAtZ) * target.renderHeight);
    encoder.copyTextureToBuffer({ texture: target.scene, origin: [x, y] }, { buffer, offset: i * 8 }, [1, 1]);
  }
  gpu.device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const mapped = new Uint16Array(buffer.getMappedRange());
  const furnace = probes.map(({ roughness, NoV, expected }, i) => ({
    roughness, NoV, expected, rgb: [halfToNumber(mapped[i * 4]), halfToNumber(mapped[i * 4 + 1]), halfToNumber(mapped[i * 4 + 2])],
  }));
  buffer.unmap();
  release(renderer.mem, buffer);
  const maxError = Math.max(...furnace.flatMap(probe => probe.rgb.map(c => Math.abs(c - probe.expected))));
  if (verify && !(maxError <= 0.004)) throw new Error(`white furnace max linear RGB error ${maxError} exceeds 0.004`);

  return {
    stats: { ...renderer.stats, furnace, maxError },
    frame(frame: number): void { renderFrame(renderer, scene, camera, { time: frame / 60, dt: 1 / 60, frame }); },
  };
}
