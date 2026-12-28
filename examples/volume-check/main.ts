import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type LightDesc, type Scene, type Tier, type VolumeDesc } from '../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { densityIntegral, toSrgbByte, transportChannel } from './reference.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const requestedTier = params.get('tier');
const tier: Tier = requestedTier === 'low' || requestedTier === 'high' || requestedTier === 'ultra' ? requestedTier : 'medium';
const sdr = params.has('sdr');
const canvas = document.createElement('canvas');
canvas.width = 256;
canvas.height = 192;
document.body.append(canvas);

function sample(data: Uint8ClampedArray, x: number, y: number): readonly [number, number, number] {
  const offset = (y * canvas.width + x) * 4;
  return [data[offset], data[offset + 1], data[offset + 2]];
}

async function shadowFixture(engine: Engine, size: VolumeDesc['size']): Promise<void> {
  const tower = box(0.35, 3, 2.8);
  const mesh = buildMesh({ name: 'shadow tower', positions: tower.positions, normals: tower.normals, indices: tower.indices });
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 20, height: 5 });
  const pixels: number[] = [];
  for (const receiveShadows of [false, true]) {
    const scene = await engine.createScene({
      meshes: [mesh],
      materials: [{ name: 'tower', unlit: true, color: [0.2, 0.2, 0.2] }],
      statics: [{ mesh: 0, position: [-2, 0, 0] }],
      lights: [{ kind: 'directional', direction: [1, 0, 0], color: [1, 1, 1], intensity: 30, castShadows: true }],
    }, { volumes: [{ size, position: [0, 0, 0], halfSize: [1, 1, 1], medium: { scattering: [1, 1, 1], extinction: 0.5 },
      density: new Uint8Array(size.width * size.height * size.depth).fill(255), receiveShadows }] });
    scene.clearColor.fill(0);
    scene.envIntensity = 0;
    check('volume reports its tier shadow capability', scene.volumeCaps?.receiveShadows === (tier !== 'low'), { tier });
    for (const projection of ['perspective', 'orthographic'] as const) {
      camera.projection = projection;
      engine.frame(scene, camera, 0);
      engine.frame(scene, camera, 16);
      pixels.push(sample(readCanvas(canvas), canvas.width / 2, canvas.height / 2)[0]);
    }
    scene.destroy();
  }
  for (let i = 0; i < 2; i++) {
    check(`${i === 0 ? 'perspective' : 'orthographic'} volume cascade shaft`,
      pixels[i] > 170 && (tier === 'low' ? pixels[i] === pixels[i + 2] : pixels[i + 2] < pixels[i] * 0.65),
      { unshadowed: pixels[i], shadowed: pixels[i + 2] });
  }
}

async function localLightFixture(engine: Engine, size: VolumeDesc['size']): Promise<void> {
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 20, height: 5 });
  for (const count of [4, 16, 64]) {
    const lights: LightDesc[] = [
      { kind: 'spot', position: [0, 0, 1.65], direction: [0, 0, -1], innerAngle: 0.11, outerAngle: 0.2, range: 3,
        color: [1, 0.8, 0.5], intensity: 4, layer: 3 },
    ];
    for (let i = 1; i < count; i++) lights.push({ kind: 'point', position: [5 + i * 0.3, 0, -8], range: 0.6, intensity: 3 });
    const scene = await engine.createScene({ meshes: [], lights }, {
      lightCulling: 'clustered',
      volumes: [{ size, position: [0, 0, 0], halfSize: [1, 1, 1], medium: { scattering: [1, 1, 1], extinction: 0.5 },
        density: new Uint8Array(size.width * size.height * size.depth).fill(255), localLights: true }],
    });
    scene.clearColor.fill(0);
    scene.envIntensity = 0;
    const capture = (): Uint8ClampedArray => {
      engine.frame(scene, camera, 0);
      return readCanvas(canvas);
    };
    const center = (p: Uint8ClampedArray) => sample(p, canvas.width / 2, canvas.height / 2)[0];
    scene.lightCulling = 'flat';
    const flat = capture();
    scene.lightCulling = 'clustered';
    const clustered = capture();
    const enabled = engine.stats.clustered;
    scene.setLayerIntensity(3, 0);
    const unlit = capture();
    const cone = center(flat), clusteredCone = center(clustered), offCone = sample(flat, canvas.width / 2 + 38, canvas.height / 2)[0];
    check(`${count} local lights: spot contributes only inside its cone and follows layer intensity`,
      cone > 35 && cone < 230 && offCone < 10 && center(unlit) < 3, { cone, offCone, unlit: center(unlit) });
    check(`${count} local lights: clustered and flat volume samples agree`,
      Math.abs(cone - clusteredCone) <= 1 && (backend === 'webgl2' || enabled === 1), { flat: cone, clustered: clusteredCone, enabled });
    scene.destroy();
  }
}

async function pointAndOverlapFixture(engine: Engine, size: VolumeDesc['size']): Promise<void> {
  const density = new Uint8Array(size.width * size.height * size.depth).fill(255);
  const camera = engine.createCamera({ position: [0, 0, 6], target: [0, 0, 0], projection: 'orthographic', height: 5, near: 0.1, far: 20 });
  const point = await engine.createScene({
    meshes: [], lights: [{ kind: 'point', position: [0, 0, 0], range: 0.8, intensity: 1 }],
  }, {
    ambient: { sky: [0, 0, 0], ground: [0, 0, 0] },
    volumes: [{ size, position: [0, 0, 0], halfSize: [2, 1, 1], density, localLights: true,
      medium: { scattering: [1, 1, 1], extinction: 0.5 } }],
  });
  point.clearColor.fill(0);
  point.envIntensity = 0;
  engine.frame(point, camera, 0);
  const lit = readCanvas(canvas);
  const inside = sample(lit, canvas.width / 2, canvas.height / 2)[0];
  const outside = sample(lit, canvas.width / 2 + 55, canvas.height / 2)[0];
  check('point light attenuates to zero beyond its range inside a cloud', inside > 40 && outside === 0, { inside, outside });
  point.destroy();
  const deck = await engine.createScene({ meshes: [] }, {
    ambient: { sky: [0, 0, 0], ground: [0, 0, 0] },
    volumes: [[0.16, 0, 0], [0, 0, 0.16]].map((emission, i) => ({
      size, position: [0, 0, 1 - 2 * i], halfSize: [1, 1, 0.65], density,
      medium: { scattering: [0, 0, 0], extinction: 0.5, emission },
    })),
  });
  deck.clearColor.fill(0);
  deck.envIntensity = 0;
  engine.frame(deck, camera, 16);
  const [red, , blue] = sample(readCanvas(canvas), canvas.width / 2, canvas.height / 2);
  const srgb = (x: number): number => Math.round((1.055 * x ** (1 / 2.4) - 0.055) * 255);
  const transmittance = Math.exp(-0.65), scatter = 0.32 * (1 - transmittance);
  check('overlapping screen projections compose both density boxes back to front',
    Math.abs(red - srgb(scatter)) <= 2 && Math.abs(blue - srgb(scatter * transmittance)) <= 2, { red, blue });
  deck.destroy();
}

/** A box and its camera moved together far from the origin look as at the origin: the view rays keep their direction. */
async function farFixture(engine: Engine, size: VolumeDesc['size']): Promise<void> {
  const density = new Uint8Array(size.width * size.height * size.depth).fill(255);
  const shot = async (x: number, z: number): Promise<Uint8ClampedArray> => {
    const scene = await engine.createScene({ meshes: [] }, {
      ambient: { sky: [0, 0, 0], ground: [0, 0, 0] },
      volumes: [{ size, position: [x, 0, z], halfSize: [1, 1, 1], density, medium: { scattering: [0, 0, 0], extinction: 0.5, emission: [0.3, 0.3, 0.3] } }],
    });
    scene.clearColor.fill(0);
    scene.envIntensity = 0;
    engine.frame(scene, engine.createCamera({ position: [x, 0, z + 4], target: [x, 0, z], near: 0.1 }), 0);
    const pixels = readCanvas(canvas);
    scene.destroy();
    return pixels;
  };
  const home = await shot(0, 0), away = await shot(5000, 3500);
  const d = diffImages(home, away, canvas.width, 8), centre = sample(home, canvas.width / 2, canvas.height / 2)[0];
  check('a volume far from the origin looks as at the origin', centre > 60 && d.pixels <= 64, { centre, pixels: d.pixels, maxDiff: d.maxDiff });
}

/** Compares measured emission and background transmission to a CPU integral through an R8 gradient. */
async function referenceFixture(engine: Engine): Promise<void> {
  const size = { width: 3, height: 3, depth: 4 };
  const slices = Uint8Array.of(255, 192, 64, 0); // ray order: from +z to -z
  const area = size.width * size.height, density = new Uint8Array(area * size.depth);
  for (let z = 0; z < size.depth; z++) density.fill(slices[size.depth - 1 - z], z * area, (z + 1) * area);
  const emission = [0.35, 0, 0] as const, extinction = 0.6;
  const background = [0.08, 0.25, 0.45] as const;
  const plane = buildMesh({ name: 'clipping plane', positions: [0, -2, 0, 2, -2, 0, 2, 2, 0, 0, 2, 0], indices: [0, 1, 2, 0, 2, 3] });
  const scene = await engine.createScene({
    meshes: [plane],
    materials: [{ name: 'background', unlit: true, color: background }],
    statics: [{ mesh: 0, position: [0, 0, 0] }],
  }, {
    ambient: { sky: [0, 0, 0], ground: [0, 0, 0] },
    volumes: [{ size, position: [0, 0, 0], halfSize: [1, 1, 1], density, medium: { scattering: [0, 0, 0], extinction, emission } }],
  });
  scene.clearColor.set(background);
  scene.envIntensity = 0;
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], projection: 'orthographic', height: 5, near: 0.1, far: 20 });
  try {
    engine.frame(scene, camera, 0);
    const pixels = readCanvas(canvas), x = canvas.width / 2, y = canvas.height / 2;
    for (const [label, dx, stop] of [['unoccluded', -19, 2], ['opaque depth through the midpoint', 19, 1]] as const) {
      const expected = background.map((c, i) => toSrgbByte(transportChannel(densityIntegral(slices, 2, 0, stop), extinction, emission[i], c)));
      const actual = sample(pixels, x + dx, y);
      // The reference integrates the entire linear field; the shader samples a jittered discrete march.
      check(`volume matches CPU transport: ${label}`, actual.every((c, i) => Math.abs(c - expected[i]) <= 3), {
        actual: actual.join(','), expected: expected.join(','),
      });
    }
  } finally {
    scene.destroy();
  }
}

// Poles thinner than the march spacing: all four low-resolution taps around one of their pixels can lie on the smoke's
// far side. The composite then takes the tap nearest in depth for a pole inside the smoke instead of dropping the
// smoke, and nothing for a pole in front of the smoke, which that tap's entry into it lies behind.
async function thinFeatureFixture(engine: Engine, size: VolumeDesc['size']): Promise<void> {
  const inner = box(0.028, 1, 0.028), outer = box(0.021, 0.8, 0.021);
  const content = {
    meshes: [
      buildMesh({ name: 'pole', positions: inner.positions, indices: inner.indices, normals: inner.normals }),
      buildMesh({ name: 'front pole', positions: outer.positions, indices: outer.indices, normals: outer.normals }),
    ],
    materials: [{ name: 'blue', unlit: true, color: [0, 0, 1] }],
  };
  const ambient = { sky: [0, 0, 0], ground: [0, 0, 0] };
  const camera = engine.createCamera({ position: [0, 0, 6], target: [0, 0, 0], near: 0.1, far: 20 });
  // Each set about 0.96 px wide at the default 50° field of view and 4.125 px apart: across the sixteen, a pole's place
  // in its pixel steps by 1/8 px over two pixels, so some fall between the half- and quarter-resolution taps. The
  // inner set stands in the smoke's upper half (6 m away), the front set 0.5 m before it, below (4.5 m away).
  const place = (scene: Scene): void => {
    for (let i = 0; i < 16; i++) {
      scene.add(0, { position: [(i - 7.5) * 0.12023, 0.5, 0] });
      scene.add(1, { position: [(i - 7.5) * 0.09018, -0.45, 1.5] });
    }
  };
  // The poles alone: which pixels they cover, and which wholly. WebGL 2 reads one sample's depth of an antialiased
  // pixel (gl/renderer.ts), so a pixel the front set only partly covers may take the smoke behind it as WebGPU's
  // nearest sample would not; the front check looks at wholly covered pixels.
  const bareScene = await engine.createScene(content, { ambient });
  bareScene.clearColor.fill(0);
  bareScene.envIntensity = 0;
  place(bareScene);
  engine.frame(bareScene, camera, 0);
  const bare = readCanvas(canvas);
  bareScene.destroy();
  const scene = await engine.createScene(content, {
    ambient,
    volumes: [{ size, position: [0, 0, 0], halfSize: [1, 1, 1], density: new Uint8Array(size.width * size.height * size.depth).fill(255),
      medium: { scattering: [0, 0, 0], extinction: 1, emission: [0.6, 0.1, 0.03] } }],
  });
  scene.clearColor.fill(0);
  scene.envIntensity = 0;
  place(scene);
  engine.frame(scene, camera, 16);
  const poles = readCanvas(canvas);
  const row = (worldY: number, distance: number): number =>
    Math.round(canvas.height / 2 - worldY * canvas.height / (2 * distance * Math.tan(camera.fovY / 2)));
  const scan = (rows: readonly number[], covered: number, wrong: (red: number) => boolean): { polePixels: number; wrong: string } => {
    const found: string[] = [];
    let polePixels = 0;
    for (const y of rows) {
      for (let x = 0; x < canvas.width; x++) {
        if (sample(bare, x, y)[2] < covered) continue;
        polePixels++;
        const [red, , blue] = sample(poles, x, y);
        if (wrong(red)) found.push(`${x},${y}: ${red}/${blue}`);
      }
    }
    return { polePixels, wrong: found.join(', ') };
  };
  // The smoke behind a front pole takes red near 190 there. Below the full render scale (the low tier's 0.85) the
  // upscale lets a few percent of it into a wholly covered pixel, under 60.
  const front = row(-0.45, 4.5);
  const inside = scan([row(0.5, 6)], 30, red => red < 60), before = scan([front - 1, front, front + 1], 250, red => red > 90);
  check('poles thinner than the march spacing keep the smoke in front of them', inside.polePixels >= 12 && inside.wrong === '',
    inside);
  check('poles thinner than the march spacing in front of the smoke take none of it', before.polePixels >= 6 && before.wrong === '',
    before);
  scene.destroy();
}

// A fade scene's first frames on an engine with its volume out of view: the pass clears the coverage while no volume
// has marched, so the scene depth is not readable yet below the high tier with TAA off. A bind group over it would
// fail validation (the final GPU error check).
async function fadeOutOfViewFixture(engine: Engine, size: VolumeDesc['size']): Promise<void> {
  const shape = box(0.65, 0.65, 0.02);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'sprite', positions: shape.positions, indices: shape.indices, normals: shape.normals })],
    materials: [{ name: 'blue blend', unlit: true, color: [0, 0, 0.8], alpha: 0.65, alphaMode: 'blend', volumeFade: true }],
  }, {
    volumes: [{ size, position: [0, 0, 40], halfSize: [1, 1, 1], density: new Uint8Array(size.width * size.height * size.depth).fill(210),
      medium: { scattering: [0, 0, 0], extinction: 0.6, emission: [0.5, 0, 0] } }],
  });
  scene.add(0, { position: [0, 0, 0] });
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 20 });
  for (let frame = 0; frame < 2; frame++) engine.frame(scene, camera, frame * 16);
  scene.destroy();
}

async function glassFixture(engine: Engine, size: VolumeDesc['size']): Promise<void> {
  const shape = box(1, 1, 0.02);
  const paneMaterial = (roughnessFactor: number) => ({
    name: roughnessFactor < 0.1 ? 'clear pane' : 'rough pane', roughness: roughnessFactor, ior: 1.01, glass: {
      transmission: 1, thickness: 0.2, attenuationColor: [0.2, 0.2, 0.2], attenuationDistance: 0.2,
    },
  });
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'pane', positions: shape.positions, indices: shape.indices, normals: shape.normals })],
    materials: [paneMaterial(0.01), paneMaterial(0.5)],
  }, {
    ambient: { sky: [0, 0, 0], ground: [0, 0, 0] },
    volumes: [{ size, position: [0, 0, 0], halfSize: [1, 1, 1], glass: true,
      density: new Uint8Array(size.width * size.height * size.depth).fill(255),
      medium: { scattering: [0, 0, 0], extinction: 0.6, emission: [0.5, 0, 0] } }],
  });
  scene.clearColor.fill(0);
  scene.envIntensity = 0;
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 20 });
  check('volume reports glass support', scene.volumeCaps?.glass === true, { glass: scene.volumeCaps?.glass ?? false });
  let frame = 0;
  for (const [material, label] of ['clear', 'rough'].entries()) {
    const pane = scene.add(0, { materials: [material] });
    const samples = [];
    for (const z of [1.3, 0, -1.3]) {
      pane.position.set(0, 0, z);
      engine.frame(scene, camera, frame++ * 16);
      samples.push(sample(readCanvas(canvas), canvas.width / 2, canvas.height / 2)[0]);
    }
    check(`volume transport through ${label} glass follows front, middle and back of the ray`,
      samples[0] > 45 && samples[1] > samples[0] + 25 && samples[2] > samples[1] + 10, { samples: JSON.stringify(samples) });
    pane.remove();
  }
  scene.destroy();
}

async function fadeFixture(engine: Engine): Promise<void> {
  const shape = box(0.65, 0.65, 0.02);
  const size = { width: 32, height: 32, depth: 32 };
  const density = new Uint8Array(32 ** 3).fill(210);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'sprite', positions: shape.positions, indices: shape.indices, normals: shape.normals })],
    materials: [
      { name: 'blue blend', unlit: true, color: [0, 0, 0.8], alpha: 0.65, alphaMode: 'blend', volumeFade: true },
      { name: 'blue additive', unlit: true, color: [0, 0, 0.8], alpha: 0.65, alphaMode: 'additive', volumeFade: true },
    ],
  }, {
    ambient: { sky: [0, 0, 0], ground: [0, 0, 0] },
    volumes: [{ size, position: [0, 0, 0], halfSize: [1, 1, 1], density,
      medium: { scattering: [0, 0, 0], extinction: 0.6, emission: [0.5, 0, 0] } }],
  });
  scene.envIntensity = 0;
  scene.clearColor.fill(0);
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 20 });
  check('volume reports blended coverage support', scene.volumeCaps?.fade === true, { fade: scene.volumeCaps?.fade ?? false });
  let frame = 0;
  for (const [material, label] of ['alpha', 'additive'].entries()) {
    const sprite = scene.add(0, { materials: [material] });
    const samples = [];
    for (const z of [1.3, 0, -1.3]) {
      density[frame] += 1;
      sprite.position.set(0, 0, z);
      engine.frame(scene, camera, frame++ * 16);
      scene.volumes[0].write(density);
      engine.frame(scene, camera, frame++ * 16);
      if (frame === 4) {
        const uploaded = engine.stats.uploadBytes;
        engine.frame(scene, camera, frame++ * 16);
        const bytes = uploaded - engine.stats.uploadBytes;
        check('32³ smoke uploads one byte per cell', bytes === density.length, { bytes });
      }
      samples.push(sample(readCanvas(canvas), canvas.width / 2, canvas.height / 2)[2]);
    }
    check(`volume attenuates ${label} sprites behind its entry`,
      samples[0] > 170 && samples[0] > samples[1] + 20 && samples[1] > samples[2] + 15, { samples: JSON.stringify(samples) });
    sprite.remove();
  }
  scene.destroy();
}

async function particleFadeFixture(engine: Engine, size: VolumeDesc['size']): Promise<void> {
  const scene = await engine.createScene({ meshes: [] }, {
    ambient: { sky: [0, 0, 0], ground: [0, 0, 0] },
    particles: [
      { name: 'mist sprite', capacity: 1, maxEmitters: 1, life: 3, size: 1, color: [0, 0, 0.8, 0.65],
        blend: 'premultiplied', volumeFade: true },
      { name: 'flare sprite', capacity: 1, maxEmitters: 1, life: 3, size: 1, color: [0, 0, 0.8, 0.65],
        blend: 'additive', volumeFade: true, soft: 0.1 },
    ],
    volumes: [{ size, position: [0, 0, 0], halfSize: [1, 1, 1],
      density: new Uint8Array(size.width * size.height * size.depth).fill(210),
      medium: { scattering: [0, 0, 0], extinction: 0.6, emission: [0.5, 0, 0] } }],
  });
  scene.envIntensity = 0;
  scene.clearColor.fill(0);
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0], near: 0.1, far: 20 });
  const particles = scene.particles;
  if (particles === null) throw new Error('particle system missing from volume scene');
  let frame = 0;
  for (const kind of ['mist sprite', 'flare sprite']) {
    const samples = [];
    for (const z of [1.3, 0, -1.3]) {
      const emitter = scene.addEmitter(kind, { position: [0, 0, z] });
      emitter.burst(1);
      engine.frame(scene, camera, frame++ * 16);
      samples.push(sample(readCanvas(canvas), canvas.width / 2, canvas.height / 2)[2]);
      emitter.remove({ now: true });
    }
    check(`volume attenuates ${kind} particles behind its entry`,
      samples[0] > 170 && samples[0] > samples[1] + 20 && samples[1] > samples[2] + 15, { samples: JSON.stringify(samples) });
  }
  scene.destroy();
}

async function churnFixture(engine: Engine, size: VolumeDesc['size']): Promise<void> {
  const shape = box(1, 1, 0.04);
  const content = {
    meshes: [buildMesh({ name: 'panes', positions: shape.positions, indices: shape.indices, normals: shape.normals })],
    materials: [
      { name: 'glass', glass: { transmission: 0.9 } },
      { name: 'fade', unlit: true, alphaMode: 'blend' as const, volumeFade: true },
    ],
  };
  const volumes: VolumeDesc[] = [{
    size, position: [0, 0, 0], halfSize: [1, 1, 1], glass: true, localLights: true, receiveShadows: true,
    density: new Uint8Array(size.width * size.height * size.depth).fill(200),
    medium: { scattering: [0, 0, 0], extinction: 0.5, emission: [0.35, 0.1, 0] },
  }];
  const camera = engine.createCamera({ position: [0, 0, 5], target: [0, 0, 0] });
  const memory = () => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
  // Warm the render-target cache for the optional glass capture before measuring scene lifetime.
  let baseline = '';
  for (let i = 0; i < 4; i++) {
    const scene = await engine.createScene(content, { volumes });
    scene.add(0, { position: [-0.5, 0, 0] });
    scene.add(0, { position: [0.5, 0, 0], materials: [1] });
    const caps = scene.volumeCaps;
    check('volume tier reports composite, shadows, glass and blend capabilities',
      caps?.hdr === !sdr && caps.receiveShadows === (tier !== 'low') && caps.beforeBlended && caps.glass === !sdr && caps.fade === !sdr,
      { tier, sdr, capabilities: JSON.stringify(caps) });
    engine.frame(scene, camera, i * 16);
    const used = memory();
    scene.destroy();
    const after = memory();
    if (i === 0) baseline = JSON.stringify(after);
    else check('destroy releases volume scene targets, textures and buffers',
      JSON.stringify(after) === baseline && used[0] + used[1] + used[2] > after[0] + after[1] + after[2],
      { before: baseline, after: JSON.stringify(after) });
  }
}

async function main(): Promise<void> {
  if (sdr && backend !== 'webgl2') throw new Error('SDR volume checks require --url-params backend=webgl2&sdr=1');
  const engine = await createEngine(canvas, {
    tier, backend, fixedDt: 1 / 60, timestamps: params.has('no-timers') ? false : undefined, gpu: { disableFeatures: sdr ? ['EXT_color_buffer_float'] : [] },
  });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.toneMapper = 'none';
  engine.post.renderScale = 1;
  engine.post.taa = params.has('taa');
  const size = { width: 7, height: 5, depth: 3 };
  // Before any volume marches on this engine.
  if (params.has('fade')) await fadeOutOfViewFixture(engine, size);
  const fog: VolumeDesc = { size, position: [0, 0, 0], halfSize: [1, 1, 1], medium: {
    scattering: [0, 0, 0], extinction: 1, emission: [0.6, 0.1, 0.03],
  } };
  const shape = box(0.35, 1.5, 0.25);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'pillar', positions: shape.positions, indices: shape.indices, normals: shape.normals })],
    materials: [{ name: 'green', unlit: true, color: [0, 0.5, 0] }],
    statics: [{ mesh: 0, position: [0.55, 0, 1.5] }],
  }, { volumes: [fog], ambient: { sky: [0, 0, 0], ground: [0, 0, 0] } });
  scene.clearColor.fill(0);
  scene.envIntensity = 0;
  const camera = engine.createCamera({ position: [0, 0, 6], target: [0, 0, 0], height: 5, near: 0.1, far: 20 });
  const bytes = new Uint8Array(105).fill(255);
  scene.volumes[0].write(bytes);
  let frame = 0;
  const bounds = [145, 147, 151];
  for (const projection of ['perspective', 'orthographic'] as const) {
    camera.projection = projection;
    engine.frame(scene, camera, frame++ * 16);
    if (engine.post.taa) engine.frame(scene, camera, frame++ * 16);
    const pixels = readCanvas(canvas), center = sample(pixels, canvas.width / 2, canvas.height / 2);
    check(`${projection} emission through a homogeneous box`, center[0] > 170 && center[0] < 210 && center[1] > 60 && center[1] < 100,
      { r: center[0], g: center[1], b: center[2] });
    const occluded = bounds.map(x => sample(pixels, x, canvas.height / 2));
    check(`${projection} opaque pillar blocks volume emission`, occluded.some(([r, g]) => r < 5 && g > 150),
      { occluded: JSON.stringify(occluded) });
  }
  const baselineUpload = engine.stats.uploadBytes;
  scene.volumes[0].write(new Uint8Array(44), { x: 4, y: 3, z: 1, width: 3, height: 2, depth: 2, byteOffset: 4, bytesPerRow: 8, bytesPerSlice: 29 });
  engine.frame(scene, camera, frame++ * 16);
  check('strided region counts only its R8 texels', engine.stats.uploadBytes - baselineUpload === 12,
    { upload: engine.stats.uploadBytes - baselineUpload });
  lookAt(camera, 0, 0, 0, 0, 0, -1);
  camera.projection = 'perspective';
  engine.frame(scene, camera, frame++ * 16);
  if (engine.post.taa) engine.frame(scene, camera, frame++ * 16);
  const inside = sample(readCanvas(canvas), canvas.width / 2, canvas.height / 2);
  check('camera inside the volume', inside[0] > 130 && inside[0] < 180, { r: inside[0] });
  if (engine.post.taa) check('volume frames used temporal antialiasing', engine.stats.taa.historyFrames > 0,
    { history: engine.stats.taa.historyFrames });
  if (params.has('churn')) await churnFixture(engine, size);
  if (params.has('shadow')) await shadowFixture(engine, size);
  if (params.has('glass')) await glassFixture(engine, size);
  if (params.has('fade')) {
    await fadeFixture(engine);
    await particleFadeFixture(engine, size);
  }
  if (!sdr && !engine.post.taa) await referenceFixture(engine);
  if (!sdr) {
    const taa = engine.post.taa;
    engine.post.taa = false;
    await farFixture(engine, size);
    engine.post.taa = taa;
  }
  if (params.has('locals')) {
    const taa = engine.post.taa;
    engine.post.taa = false;
    await localLightFixture(engine, size);
    await pointAndOverlapFixture(engine, size);
    engine.post.taa = taa;
  }
  if (params.has('thin')) {
    const taa = engine.post.taa;
    engine.post.taa = false;
    await thinFeatureFixture(engine, size);
    engine.post.taa = taa;
  }
  check('zero GPU errors and late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  lookAt(camera, 0, 0, 6, 0, 0, 0);
  harness.stats.checks = checks;
  harness.stats.backend = engine.backend;
  harness.stats.tier = tier;
  harness.stats.sdr = sdr;
  harness.stats.volumeCaps = scene.volumeCaps;
  finishChecks();
  const allocationWorkload = params.has('allocations');
  if (allocationWorkload) camera.safeArea = { x: 8, y: 8, width: canvas.width - 44, height: canvas.height - 16 };
  const tick = (): void => {
    if (allocationWorkload) scene.volumes[0].write(bytes);
    engine.frame(scene, camera, frame++ * 16);
    harness.frame++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));
