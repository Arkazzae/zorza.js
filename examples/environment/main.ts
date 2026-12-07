import { buildMesh, createEngine, geometry, lookAt, type Stats, type Tier } from '../../src/index.ts';
import { addMaterial, addMesh, addStatic, contentBuilder, finishContent } from '../shared/content.ts';
import { EYE_Z, FOV_Y, PROBES, RADIUS, cubeFixture, environmentFixture } from './fixture.ts';

const canvas = document.querySelector('canvas')!;
const errorView = document.querySelector('#error')!;
const params = new URLSearchParams(location.search);
const harness = { ready: false, error: null as string | null, frame: 0, stats: null as Stats | null };
Object.assign(globalThis, { __zorza: harness });

function showError(message: string): void {
  harness.error = message;
  errorView.textContent = message;
  console.error(message);
}

async function main(): Promise<void> {
  const source = params.get('source');
  if (source === 'furnace' || source === 'terrain') {
    const test = source === 'furnace'
      ? await (await import('./furnace.ts')).renderFurnace(canvas, showError, params.get('verify') !== '0')
      : await (await import('./terrain.ts')).renderTerrain(canvas, showError, params);
    canvas.setAttribute('aria-label', source === 'terrain' ? 'Grass and soil terrain probes at two distances' : 'White-metal furnace probes');
    harness.stats = test.stats;
    const animate = (): void => {
      test.frame(++harness.frame);
      harness.ready = harness.frame >= 3;
      requestAnimationFrame(animate);
    };
    requestAnimationFrame(animate);
    return;
  }
  const backend = params.get('backend');
  const engine = await createEngine(canvas, {
    tier: (params.get('tier') ?? 'high') as Tier, fixedDt: 1 / 60, onError: showError,
    backend: backend === 'webgl2' || backend === 'auto' ? backend : 'webgpu',
  });
  const resize = (): void => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  resize();
  window.addEventListener('resize', resize);
  const environment = source === 'studio' ? engine.defaultEnvironment : await engine.createEnvironment(source === 'cube' ? cubeFixture() : environmentFixture(source === 'constant'), {
    rotation: Number(params.get('rotation') ?? 0),
  });
  const content = contentBuilder();
  const sphere = geometry.sphere(RADIUS, 64, 32);
  for (const probe of PROBES) {
    const material = addMaterial(content, {
      name: probe.name, baseColorFactor: [probe.base, probe.base, probe.base, 1],
      roughnessFactor: probe.roughness, metallicFactor: probe.metallic,
    });
    const mesh = addMesh(content, buildMesh({
      name: probe.name, ...sphere,
      submeshes: [{ firstIndex: 0, indexCount: sphere.indices.length, material }],
    }));
    addStatic(content, { mesh, position: [probe.x, 0, 0], castShadows: false });
  }
  const scene = await engine.createScene(finishContent(content), { environment });
  scene.envIntensity = Number(params.get('intensity') ?? 1);
  scene.clearColor.fill(0);
  engine.post.toneMapper = 'neutral';
  // Keep the frame comparable with the same materials, camera and source in another renderer.
  engine.post.bloom = 0;
  engine.post.dither = 0;
  const camera = engine.createCamera(FOV_Y, 0.1);
  lookAt(camera, 0, 0, EYE_Z, 0, 0, 0);
  harness.stats = engine.stats;
  engine.start(scene, camera, undefined, () => {
    harness.frame = engine.clock.frame;
    if (engine.clock.frame >= 3) harness.ready = true;
  });
}

void main().catch(error => showError(error instanceof Error ? error.message : String(error)));
