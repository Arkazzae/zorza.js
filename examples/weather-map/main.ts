import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, frameBounds, type CameraProjection, type SceneContent, type StaticInstanceDesc, type VolumeDesc, type VolumeGridSize } from '../../src/engine.ts';
import { applyOrbit, attachOrbit, createOrbit, updateOrbit } from '../../src/scene/orbit.ts';
import { fail, harness } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const panel = document.querySelector<HTMLElement>('#weather')!;
const toggle = document.querySelector<HTMLButtonElement>('#toggle')!;
const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

function terrainHeight(x: number, z: number): number {
  return Math.max(0.3, 0.45 + 1.8 * Math.exp(-((x + 7) ** 2 + (z + 4) ** 2) / 35)
    + 3.1 * Math.exp(-((x - 6) ** 2 + (z - 4) ** 2) / 24) + 0.26 * Math.sin(x * 0.62) * Math.cos(z * 0.54));
}

function mapContent(): SceneContent {
  const block = box(1, 1, 1);
  const materials: SceneContent['materials'] = [
    { name: 'grass', baseColorFactor: [0.20, 0.31, 0.19, 1], roughnessFactor: 0.93 },
    { name: 'heath', baseColorFactor: [0.32, 0.35, 0.22, 1], roughnessFactor: 0.95 },
    { name: 'rock', baseColorFactor: [0.36, 0.40, 0.35, 1], roughnessFactor: 0.86 },
    { name: 'water', baseColorFactor: [0.09, 0.24, 0.27, 1], roughnessFactor: 0.48 },
    { name: 'road', baseColorFactor: [0.32, 0.30, 0.22, 1], roughnessFactor: 0.83 },
    { name: 'buildings', baseColorFactor: [0.56, 0.34, 0.21, 1], roughnessFactor: 0.88 },
  ];
  const meshes = materials.map(({ name }, material) => buildMesh({
    name: name ?? `tile-${material}`, material, positions: block.positions, normals: block.normals, indices: block.indices,
  }));
  const statics: StaticInstanceDesc[] = [];
  for (let z = -10; z <= 10; z++) {
    for (let x = -13; x <= 13; x++) {
      const px = x * 1.2, pz = z * 1.2;
      const river = Math.abs(px - 1.3 * Math.sin(pz * 0.28)) < 1.15;
      const h = river ? 0.18 : Math.round(terrainHeight(px, pz) * 5) / 5;
      const land = h > 2.8 ? 2 : h > 1.45 ? 1 : 0;
      const road = !river && (z === 0 || (x === -6 && z > -5 && z < 5));
      statics.push({ mesh: river ? 3 : road ? 4 : land, position: [px, h * 0.5 - 0.35, pz], scale: [1.2, h, 1.2] });
      if (!river && !road && h < 1.8 && Math.abs(z) <= 3 && Math.abs(x + 5) <= 4 && (7 * x + 3 * z) % 4 === 0) {
        const height = 0.6 + Math.abs(x % 3) * 0.32;
        statics.push({ mesh: 5, position: [px, h - 0.35 + height * 0.5, pz], scale: [0.6, height, 0.75] });
      }
    }
  }
  return {
    meshes, materials, statics,
    lights: [{ kind: 'directional', direction: [0.75, -0.48, 0.33], color: [1, 0.88, 0.69], intensity: 3.8, castShadows: true }],
  };
}

function density(size: VolumeGridSize, cloud: boolean): Uint8Array {
  const values = new Uint8Array(size.width * size.height * size.depth);
  let i = 0;
  for (let z = 0; z < size.depth; z++) {
    for (let y = 0; y < size.height; y++) {
      for (let x = 0; x < size.width; x++) {
        const u = (x + 0.5) * 2 / size.width - 1;
        const v = (y + 0.5) * 2 / size.height - 1;
        const w = (z + 0.5) * 2 / size.depth - 1;
        const noise = Math.sin(u * 7 - w * 4) * Math.cos(v * 7 + w * 9) * 0.25
          + Math.sin(u * 11 + w * 13 + v * 3) * 0.1;
        const d = cloud
          ? (1 - (u * u + w * w + v * v * 0.9)) * 0.7 + noise - 0.15
          : Math.max(0, 1 - u * u - w * w) * Math.max(0, 0.68 - v * 0.62 + noise);
        values[i++] = Math.round(Math.max(0, Math.min(1, d)) * 255);
      }
    }
  }
  return values;
}

async function main(): Promise<void> {
  const size = { width: 36, height: 12, depth: 26 };
  const scroll = new Float32Array(3);
  const cloudMedium = { scattering: [1, 1, 0.98], extinction: 0.55, anisotropy: 0.32, emission: [0.01, 0.012, 0.014] };
  const mistMedium = { scattering: [0.81, 0.94, 1], extinction: 0.22, anisotropy: 0.23 };
  const detailSize = { width: 16, height: 16, depth: 16 };
  const volumes: VolumeDesc[] = [
    { size, position: [0, 8.5, -2], halfSize: [19, 2.3, 13], density: density(size, true), medium: cloudMedium,
      detail: { size: detailSize, density: Uint8Array.from({ length: 4096 }, (_, i) => 144 + (((i * 97) ^ (i >>> 4)) & 95)),
        scale: 0.16, scroll } },
    { size, position: [-0.5, 1.4, -0.5], halfSize: [15, 1.3, 9.5], density: density(size, false), medium: mistMedium },
  ];
  const engine = await createEngine(canvas, { backend, tier: 'medium' });
  engine.post.dither = 0;
  const scene = await engine.createScene(mapContent(), {
    volumes, fog: { color: [0.32, 0.41, 0.44], density: 0.009 },
    ambient: { sky: [0.56, 0.72, 0.81], ground: [0.44, 0.39, 0.27], intensity: 1.25 },
  });
  scene.clearColor.set([0.27, 0.35, 0.38]);
  scene.envIntensity = 0.4;
  const safeArea = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  const camera = engine.createCamera({ safeArea, near: 0.2, far: 130, fovY: Math.PI / 3.5 });
  const orbit = createOrbit(0.52, 0.50, 37, { damping: 0.12, inertia: 0.25, minDistance: 12, maxDistance: 85 });
  const detach = attachOrbit(orbit, canvas);
  const projection = document.querySelector<HTMLSelectElement>('#projection')!;
  projection.onchange = () => { camera.projection = projection.value as CameraProjection; engine.cut(); };
  const changeDensity = (id: string, fn: (amount: number) => void): void => {
    const input = document.querySelector<HTMLInputElement>(`#${id}`)!;
    const label = document.querySelector<HTMLOutputElement>(`#${id}-value`)!;
    const apply = (): void => {
      label.value = `${input.valueAsNumber}%`;
      fn(input.valueAsNumber / 100);
    };
    input.oninput = apply;
    apply();
  };
  changeDensity('cloud', (amount) => {
    cloudMedium.extinction = 0.84 * amount;
    cloudMedium.emission[0] = 0.018 * amount; cloudMedium.emission[1] = 0.02 * amount; cloudMedium.emission[2] = 0.021 * amount;
    scene.setVolumeMedium(0, cloudMedium);
  });
  changeDensity('mist', (amount) => {
    mistMedium.extinction = 0.4 * amount;
    scene.setVolumeMedium(1, mistMedium);
  });
  let shown = params.get('panel') !== 'hidden', open = shown ? 1 : 0;
  const narrow = matchMedia('(max-width: 600px)');
  let dockWidth = 0, dockHeight = 0;
  const layout = (): void => {
    engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
    dockWidth = narrow.matches ? 0 : panel.offsetWidth / Math.max(1, canvas.clientWidth);
    dockHeight = narrow.matches ? panel.offsetHeight / Math.max(1, canvas.clientHeight) : 0;
  };
  const observer = new ResizeObserver(layout);
  observer.observe(canvas);
  layout();
  applyOrbit(orbit, camera);
  safeArea.width = Math.max(1, canvas.width * (1 - dockWidth));
  safeArea.height = Math.max(1, canvas.height * (1 - dockHeight));
  orbit.distance = frameBounds(camera, { min: [-16.5, -0.5, -13], max: [16.5, 6, 13] },
    { width: canvas.width, height: canvas.height, padding: 12 });
  orbit.target.set(camera.target);
  function showPanel(): void {
    toggle.textContent = shown ? 'Hide weather' : 'Show weather';
    toggle.setAttribute('aria-expanded', String(shown));
    panel.inert = !shown;
  }
  toggle.onclick = () => { shown = !shown; showPanel(); };
  showPanel();

  engine.start(scene, camera, (dt, time) => {
    updateOrbit(orbit, dt);
    applyOrbit(orbit, camera);
    scroll[0] = time * 0.027;
    scroll[2] = time * 0.009;
    const target = shown ? 1 : 0;
    open += (target - open) * (1 - Math.exp(-dt * 13));
    safeArea.width = Math.max(1, canvas.width * (1 - dockWidth * open));
    safeArea.height = Math.max(1, canvas.height * (1 - dockHeight * open));
    panel.style.transform = narrow.matches ? `translateY(${(1 - open) * 100}%)` : `translateX(${(1 - open) * 100}%)`;
  }, () => {
    harness.stats.backend = engine.backend;
    harness.stats.gpuErrors = engine.stats.gpuErrors;
    harness.stats.lateCompiles = engine.stats.lateCompiles;
    harness.frame = engine.stats.frame;
    harness.ready = true;
  });
  window.addEventListener('pagehide', () => { observer.disconnect(); detach(); engine.destroy(); }, { once: true });
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));
