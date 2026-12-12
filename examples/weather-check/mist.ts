// Through two intersecting plumes. With the sun straight above and the camera on -Z, the view and
// light integrals each have constant density along the ray. This gives a closed-form temporal control.
import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { lookAt, type Engine, type VolumeDesc } from '../../src/engine.ts';
import { check } from '../lifecycle/harness.ts';
import { toSrgbByte } from '../volume-check/reference.ts';
import { H, W, panel, ppm, type Capture, type Show } from './shared.ts';

const centres = [0, -3], slices = 8, sigma = 0.23, width = 4.5;
const density = (x: number) => 0.65 + 0.29 * Math.sin(3 * x);
const sweep = (i: number, f: number) => (i ? -1 : 1) * (f - 7) * 0.04;
const branch = box(0.33, 0.1, 8);
const paths = [-1.8, -0.8, -0.45, 0.45, 0.8, 1.8];
const probe = (x: number) => (H / 2 * W + W / 2 + Math.floor(x * ppm)) * 4;

function reference(x: number, f: number, nearZ: number): number {
  let radiance = 0, transmission = 1;
  for (const [i, z] of centres.entries()) {
    const k = sigma * density(x - sweep(i, f)), sun = 0.6 * Math.exp(-k * (H + 1) / (2 * ppm));
    const t = Math.exp(-k * Math.max(0, Math.min(4, nearZ - z + 2)));
    radiance += transmission * sun * (1 - t);
    transmission *= t;
  }
  return toSrgbByte(radiance);
}

const shaft = {
  name: 'mistSlice', params: { drift: 'f32' } as const,
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  let x = s.world.x;
  let k = 0.23 * (0.65 + 0.29 * sin(3.0 * (x - s.params.drift)));
  let edge = min(abs(x), abs(abs(x) - 1.25));
  o.base = vec3f(0.6 * exp(-k * (2.25 - s.world.y)) * smoothstep(0.14, 0.19, edge));
  o.alpha = 1.0 - exp(-k * 0.5);
  return o;
}`,
};

export async function mist(engine: Engine, capture: Capture, show: Show): Promise<void> {
  const camera = engine.createCamera({ projection: 'orthographic', height: H / ppm, near: 0.1, far: 20 });
  const grid = new Uint8Array(128 * 2 * 4);
  for (let i = 0; i < grid.length; i++) grid[i] = Math.round(255 * density(width * ((i % 128 + 0.5) / 64 - 1)));
  const halfSize = [width, H / (2 * ppm), 2];
  const metrics = [];
  for (const mode of ['slices', 'unshadowed', 'shadowed'] as const) {
    const cards = mode === 'slices';
    const volumes: VolumeDesc[] = cards ? [] : centres.map(z => ({
      position: [0, 0, z], halfSize, size: { width: 128, height: 2, depth: 4 }, density: grid,
      medium: { scattering: [1, 1, 1], extinction: sigma }, receiveShadows: mode === 'shadowed', glass: true,
    }));
    const scene = await engine.createScene({
      meshes: [panel('stone', 0.5, 1.3), panel('glass', 0.5, 1.3, 1),
        buildMesh({ name: 'branch', positions: branch.positions, indices: branch.indices }),
        ...(cards ? [panel('spray', width, H / (2 * ppm), 2)] : [])],
      materials: [
        { unlit: true, baseColorFactor: [0, 0, 0, 1] },
        { roughnessFactor: 0, ior: 1.01, glass: { transmissionFactor: 1, thicknessFactor: 0.25,
          attenuationColor: [0.1, 1, 1], attenuationDistance: 0.25 } },
        ...(cards ? centres.map(() => ({ unlit: true, hook: shaft.name, hookParams: { drift: 0 }, alphaMode: 'blend' as const })) : []),
      ],
      statics: [{ mesh: 0, position: [-2.6, 0, 0.25], castShadows: false },
        { mesh: 1, position: [2.6, 0, 0.25], castShadows: false },
        ...[-1.25, 0, 1.25].map(x => ({ mesh: 2, position: [x, 2.65, -1.5] })),
        ...(cards ? centres.flatMap((z, i) => Array.from({ length: slices }, (_, j) =>
          ({ mesh: 3, materials: [2 + i], position: [0, 0, z - 2 + (j + 0.5) * 4 / slices], castShadows: false }))) : [])],
      lights: [{ kind: 'directional', direction: [0, -1, 0], intensity: 2.4 * Math.PI, color: [1, 1, 1], castShadows: true }],
    }, { volumes, mergeStatics: false, hooks: cards ? [shaft] : [] });
    scene.clearColor.fill(0); scene.envIntensity = 0;
    const prev = paths.map(() => 0);
    let absolute = 0, temporal = 0, peak = 0, live = 0;
    for (let f = 0; f < 15; f++) {
      const nearZ = 2.45 - f / 8;
      lookAt(camera, 0, 0, nearZ + camera.near, 0, 0, -6);
      for (const [i, z] of centres.entries()) {
        if (cards) scene.setHookParam(2 + i, 'drift', sweep(i, f));
        else scene.setVolumePose(i, { position: [sweep(i, f), 0, z], halfSize });
        for (let j = 0; j < slices; j++) if (z - 2 + (j + 0.5) * 4 / slices < nearZ) live++;
      }
      if (!f) capture('', scene, camera);
      const frame = capture(mode, scene, camera);
      if (f === 7) show(mode, frame);
      if (f === 0) {
        const branch = frame[probe(0)], open = frame[probe(0.6)], blocked = frame[probe(-2.6)];
        const glass = frame[probe(2.6) + 1] - frame[probe(2.6)];
        const shadow = mode === 'unshadowed' ? branch > 60 : branch < open / 2;
        check(mode + ' canopy, stone and glass', shadow && open > 80 && blocked < open && (cards || glass > 0),
          { branch, open, blocked, glass, transport: scene.volumeCaps?.glass ?? false });
      }
      for (const [i, x] of paths.entries()) {
        const error = frame[probe(x)] - reference((Math.floor(x * ppm) + 0.5) / ppm, f, nearZ);
        absolute += Math.abs(error);
        if (f) temporal += Math.abs(error - prev[i]);
        peak = Math.max(peak, Math.abs(error));
        prev[i] = error;
      }
    }
    const result = { mean: absolute / (15 * paths.length), delta: temporal / (14 * paths.length), peak,
      // Projected screen equivalents before opaque rejection. At medium each field uses 1/4 + 1.
      coverage: cards ? live / 15 : centres.length * 1.25 };
    metrics.push(result);
    check(mode + ' moving spray and near plane', peak < 30, result);
    scene.destroy();
  }
  const [cards, , field] = metrics;
  check('continuous density at a slice crossing', field.delta < cards.delta && field.peak < cards.peak,
    { sliceDelta: cards.delta, fieldDelta: field.delta });
}
