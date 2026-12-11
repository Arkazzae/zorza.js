import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { fetchPackStream } from '../../src/asset/pack-reader.ts';
import { rayFromCss } from '../../src/input/picking.ts';
import { createMeshHit } from '../../src/index.ts';
import { anchorOffset, applyAnchorElements, bindAnchorElement, createAnchorElements, createEngine, frameBounds, type CameraProjection, type SceneContent, type StaticInstanceDesc, type VolumeDesc, type VolumeGridSize } from '../../src/engine.ts';
import { applyOrbit, attachOrbit, createOrbit, updateOrbit } from '../../src/scene/orbit.ts';
import { fail, harness } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const panel = document.querySelector<HTMLElement>('#weather')!;
const toggle = document.querySelector<HTMLButtonElement>('#toggle')!;
const params = new URLSearchParams(location.search);
const focus = document.querySelector<HTMLButtonElement>('#focus')!;
const tag = document.querySelector<HTMLElement>('#glasshouse-tag')!;
const houseX = -4.8, houseZ = 3.6;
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
    { name: 'glasshouse frame', baseColorFactor: [0.23, 0.34, 0.29, 1], roughnessFactor: 0.68 },
    { name: 'glasshouse clear walls', baseColorFactor: [0.85, 0.95, 0.93, 1], roughnessFactor: 0.04, ior: 1.45,
      glass: { transmissionFactor: 0.96, thicknessFactor: 0.06, attenuationColor: [0.47, 0.8, 0.72], attenuationDistance: 1.1 } },
    { name: 'glasshouse roof', baseColorFactor: [0.81, 0.91, 0.86, 1], roughnessFactor: 0.45, ior: 1.45,
      glass: { transmissionFactor: 0.94, thicknessFactor: 0.05 } },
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
  const x = houseX, z = houseZ;
  const ground = Math.round(terrainHeight(x, z) * 5) / 5 - 0.35;
  const h = ground + 1.55, waist = ground + 0.8;
  statics.push({ mesh: 6, position: [x, ground + 0.1, z], scale: [2.4, 0.2, 1.8] });
  for (const dx of [-1.12, 1.12]) {
    for (const dz of [-0.82, 0.82]) statics.push({ mesh: 6, position: [x + dx, waist, z + dz], scale: [0.11, 1.5, 0.11] });
    statics.push({ mesh: 7, position: [x + dx, waist, z], scale: [0.07, 1.4, 1.6] });
  }
  for (const dz of [-0.82, 0.82]) {
    statics.push({ mesh: 7, position: [x, waist, z + dz], scale: [2.2, 1.4, 0.07] });
    statics.push({ mesh: 6, position: [x, h, z + dz], scale: [2.4, 0.1, 0.11] });
  }
  statics.push({ mesh: 8, position: [x, h, z], scale: [2.2, 0.06, 1.6] });
  return {
    meshes, materials, statics,
    lights: [
      { kind: 'directional', direction: [0.75, -0.48, 0.33], color: [1, 0.88, 0.69], intensity: 3.8, castShadows: true },
      { kind: 'point', position: [x, waist + 0.36, z], color: [1, 0.62, 0.26], intensity: 3.5, range: 3 },
    ],
  };
}

function valleyMist(size: VolumeGridSize): Uint8Array {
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
        const d = Math.max(0, 1 - u * u - w * w) * Math.max(0, 0.68 - v * 0.62 + noise);
        values[i++] = Math.round(Math.max(0, Math.min(1, d)) * 255);
      }
    }
  }
  return values;
}

function smokeFrames(size: VolumeGridSize): Uint8Array[] {
  return Array.from({ length: 8 }, (_, frame) => {
    const bytes = new Uint8Array(size.width * size.height * size.depth);
    let at = 0;
    for (let z = 0; z < size.depth; z++) for (let y = 0; y < size.height; y++) for (let x = 0; x < size.width; x++) {
      const t = (y + 0.5) / size.height;
      const u = (x + 0.5) * 2 / size.width - 1 - 0.45 * t + 0.12 * Math.sin(t * 5 + frame * Math.PI / 4);
      const w = (z + 0.5) * 2 / size.depth - 1;
      const radius = 0.2 + 0.65 * t;
      const density = Math.max(0, 1 - (u * u + w * w) / (radius * radius)) * (1 - t);
      bytes[at++] = Math.round(density * 255);
    }
    return bytes;
  });
}

async function main(): Promise<void> {
  const url = new URL('./weather.zpack', import.meta.url);
  const loaded = await fetchPackStream(url.href);
  const cloud = await loaded.volume('cloud');
  const size = cloud.size;
  const smokeSize = { width: 16, height: 16, depth: 16 };
  const smoke = smokeFrames(smokeSize);
  const houseGround = Math.round(terrainHeight(houseX, houseZ) * 5) / 5 - 0.35;
  const scroll = new Float32Array(3);
  const cloudMedium = { scattering: [1, 1, 0.98], extinction: 0.55, anisotropy: 0.32, emission: [0.01, 0.012, 0.014] };
  const mistMedium = { scattering: [0.81, 0.94, 1], extinction: 0.22, anisotropy: 0.23 };
  const detailSize = { width: 16, height: 16, depth: 16 };
  const volumes: VolumeDesc[] = [
    { ...cloud, position: [0, 8.5, -2], halfSize: [19, 2.3, 13], medium: cloudMedium,
      detail: { size: detailSize, density: Uint8Array.from({ length: 4096 }, (_, i) => 144 + (((i * 97) ^ (i >>> 4)) & 95)),
        scale: 0.16, scroll } },
    { size, position: [-0.5, 1.4, -0.5], halfSize: [15, 1.3, 9.5], density: valleyMist(size), medium: mistMedium, receiveShadows: true, localLights: true, glass: true },
    { size: smokeSize, position: [houseX + 1.5, houseGround + 1.6, houseZ], halfSize: [1, 1.6, 1],
      density: smoke[0], medium: { scattering: [0.55, 0.45, 0.38], extinction: 0.82 } },
  ];
  const engine = await createEngine(canvas, { backend, tier: 'medium',
    ...(params.has('allocations') ? { fixedDt: 1 / 60, timestamps: false } : {}) });
  engine.post.dither = 0;
  const scene = await engine.createScene(mapContent(), {
    volumes, pick: { meshes: [6, 7, 8] }, fog: { color: [0.32, 0.41, 0.44], density: 0.009 },
    ambient: { sky: [0.56, 0.72, 0.81], ground: [0.44, 0.39, 0.27], intensity: 1.25 },
  });
  scene.clearColor.set([0.27, 0.35, 0.38]);
  scene.envIntensity = 0.4;
  const labels = createAnchorElements(scene.anchors, 1);
  bindAnchorElement(labels, scene.addAnchor(houseX, houseGround + 1.8, houseZ), tag);
  const orbitAnchor = scene.addAnchor(0, 0, 0);
  const targetOffset = anchorOffset(scene.anchors, orbitAnchor);
  const safeArea = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  const camera = engine.createCamera({ safeArea, projection: params.get('projection') === 'orthographic' ? 'orthographic' : 'perspective', near: 0.2, far: 130, fovY: Math.PI / 3.5 });
  const orbit = createOrbit(0.52, 0.50, 37, { damping: 0.12, inertia: 0.25, minDistance: 4, maxDistance: 85 });
  const detach = attachOrbit(orbit, canvas);
  const projection = document.querySelector<HTMLSelectElement>('#projection')!;
  projection.value = camera.projection;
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
  const exercise = params.has('exercise');
  const profileMode = params.get('allocations');
  const profiling = profileMode === 'motion' || profileMode === 'steady';
  const motion = profileMode === 'motion';
  const workload = profiling ? { mode: profileMode, panelChanges: 0, selections: 0, smokeWrites: 0,
    smokeSourceBytes: smoke[0].byteLength, panelStyleWrites: 0, labelWrites: 0, frameUploadMin: Infinity, frameUploadMax: 0 } : null;
  if (workload) {
    harness.stats.allocationWorkload = workload;
    if (engine.backend === 'webgl2') {
      const gl = canvas.getContext('webgl2');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      harness.stats.glRenderer = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
    }
  }
  let shown = !exercise && params.get('panel') !== 'hidden', open = shown ? 1 : 0;
  const narrow = matchMedia('(max-width: 600px)');
  let dockWidth = 0, dockHeight = 0, cssWidth = 0, cssHeight = 0;
  const layout = (): void => {
    cssWidth = canvas.clientWidth; cssHeight = canvas.clientHeight;
    engine.resize(cssWidth, cssHeight, devicePixelRatio);
    dockWidth = narrow.matches ? 0 : panel.offsetWidth / Math.max(1, cssWidth);
    dockHeight = narrow.matches ? panel.offsetHeight / Math.max(1, cssHeight) : 0;
  };
  const observer = new ResizeObserver(layout);
  observer.observe(canvas);
  layout();
  applyOrbit(orbit, camera);
  safeArea.width = Math.max(1, canvas.width * (1 - dockWidth));
  safeArea.height = Math.max(1, canvas.height * (1 - dockHeight));
  const mapBounds = { min: [-16.5, -0.5, -13], max: [16.5, 6, 13] };
  const houseBounds = { min: [houseX - 1.3, houseGround, houseZ - 0.9], max: [houseX + 1.3, houseGround + 1.7, houseZ + 0.9] };
  let bounds = profiling || params.get('focus') === 'glasshouse' ? houseBounds : mapBounds;
  const fitViewport = { width: canvas.width, height: canvas.height, padding: 12 };
  const fit = (): void => {
    fitViewport.width = canvas.width;
    fitViewport.height = canvas.height;
    orbit.distance = frameBounds(camera, bounds, fitViewport);
    orbit.target.set(camera.target);
    focus.textContent = bounds === mapBounds ? 'Focus glasshouse' : 'Show whole map';
  };
  fit();
  projection.onchange = () => {
    camera.projection = projection.value as CameraProjection;
    fit();
    engine.cut();
  };
  focus.onclick = () => { bounds = bounds === mapBounds ? houseBounds : mapBounds; fit(); engine.cut(); };
  const ray = new Float32Array(6), hit = createMeshHit();
  const pickOffset = exercise || profiling ? anchorOffset(scene.anchors, scene.addAnchor(houseX, houseGround + 0.9, houseZ)) : -1;
  let startX = 0, startY = 0, maximumError = 0, pickedHouse = false;
  canvas.addEventListener('pointerdown', e => { startX = e.clientX; startY = e.clientY; });
  function selectAt(x: number, y: number): boolean {
    rayFromCss(ray, x, y, cssWidth, cssHeight, camera.invViewProj);
    if (!scene.pick(ray, hit)) return false;
    bounds = houseBounds;
    fit();
    engine.cut();
    return true;
  }
  canvas.addEventListener('click', e => {
    if (Math.hypot(e.clientX - startX, e.clientY - startY) <= 4) selectAt(e.offsetX, e.offsetY);
  });
  function showPanel(): void {
    toggle.textContent = shown ? 'Hide weather' : 'Show weather';
    toggle.setAttribute('aria-expanded', String(shown));
    panel.inert = !shown;
  }
  function togglePanel(): void { shown = !shown; showPanel(); }
  toggle.onclick = togglePanel;
  showPanel();
  let lastPanelOffset = NaN, lastPanelNarrow = narrow.matches;
  function applyPanelTransform(): void {
    const offset = (1 - open) * 100;
    const isNarrow = narrow.matches;
    if (offset === lastPanelOffset && isNarrow === lastPanelNarrow) return;
    panel.style.transform = isNarrow ? `translateY(${offset}%)` : `translateX(${offset}%)`;
    if (workload) workload.panelStyleWrites++;
    lastPanelOffset = offset;
    lastPanelNarrow = isNarrow;
  }

  engine.start(scene, camera, function updateWeather(dt, time) {
    if (motion && workload && engine.stats.frame % 60 === 0) {
      togglePanel();
      workload.panelChanges++;
    }
    updateOrbit(orbit, dt);
    applyOrbit(orbit, camera);
    scene.setAnchorPosition(orbitAnchor, orbit.target[0], orbit.target[1], orbit.target[2]);
    scene.writeVolume(2, smoke[Math.floor(time * 16) % smoke.length]);
    if (workload) workload.smokeWrites++;
    scroll[0] = time * 0.027;
    scroll[2] = time * 0.009;
    const target = shown ? 1 : 0;
    open += (target - open) * (1 - Math.exp(-dt * 13));
    safeArea.width = Math.max(1, canvas.width * (1 - dockWidth * open));
    safeArea.height = Math.max(1, canvas.height * (1 - dockHeight * open));
    applyPanelTransform();
  }, function afterWeather() {
    const labelWrites = applyAnchorElements(labels);
    const out = scene.anchors.out;
    if (workload) {
      workload.labelWrites += labelWrites;
      workload.frameUploadMin = Math.min(workload.frameUploadMin, engine.stats.uploadBytes);
      workload.frameUploadMax = Math.max(workload.frameUploadMax, engine.stats.uploadBytes);
      if (motion && engine.stats.frame % 60 === 12) {
        if (!selectAt(out[pickOffset], out[pickOffset + 1])) fail('weather allocation profile missed the glasshouse');
        else workload.selections++;
      }
    }
    const projectedError = Math.hypot(out[targetOffset] - safeArea.width * 0.5 * cssWidth / canvas.width,
      out[targetOffset + 1] - safeArea.height * 0.5 * cssHeight / canvas.height);
    maximumError = Math.max(maximumError, projectedError);
    harness.stats.safeAreaErrorCss = maximumError;
    if (exercise && engine.stats.frame === 4) toggle.click();
    if (exercise && engine.stats.frame === 12) {
      rayFromCss(ray, out[pickOffset], out[pickOffset + 1], cssWidth, cssHeight, camera.invViewProj);
      pickedHouse = scene.pick(ray, hit);
      harness.stats.pickedGlasshouse = pickedHouse;
    }
    harness.stats.cloudPackBytes = cloud.density.length;
    harness.stats.backend = engine.backend;
    harness.stats.gpuErrors = engine.stats.gpuErrors;
    harness.stats.lateCompiles = engine.stats.lateCompiles;
    harness.stats.volumeGlass = scene.volumeCaps?.glass ?? false;
    harness.stats.projection = camera.projection;
    harness.frame = engine.stats.frame;
    if (!exercise || engine.stats.frame >= 18) {
      if (exercise) {
        harness.stats.exercise = maximumError <= 0.25 && pickedHouse;
        if (!harness.stats.exercise) fail('weather selection or safe-area probe failed');
      }
      harness.ready = true;
    }
  });
  window.addEventListener('pagehide', () => { observer.disconnect(); detach(); engine.destroy(); }, { once: true });
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));
