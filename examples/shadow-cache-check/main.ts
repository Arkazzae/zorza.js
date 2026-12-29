// The static shadow cache on both backends: two engines draw the same scene through the same steps, one with the cache
// off, and every picture is compared byte for byte. Movers alone, a moved light, static casters added and removed by
// edits, a shadow slot handed to another light, a camera that scrolls the cascades, and statics a vertex hook moves
// with time.
//   node tools/build.ts && node tools/shot.ts --page examples/shadow-cache-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { moveShadow } from '../../src/scene/shadow-slots.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 200;

const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });

const SWAY = {
  name: 'sway', castShadows: true,
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.6 * sin(v.time * 9.0) * step(0.0, v.position.y), 0.0, 0.0), v.normal, v.tangent); }', maxDisplacement: 0.6,
};

function content(sway: boolean): SceneContent {
  return {
    meshes: [geometry('floor', box(24, 0.2, 18)), geometry('post', box(0.4, 1.6, 0.4)), geometry('crate', box(0.8, 0.8, 0.8))],
    materials: [
      { name: 'm', color: [0.8, 0.8, 0.8], roughness: 1 }, { name: 'sway', color: [0.8, 0.5, 0.3], roughness: 1, ...(sway ? { hook: 'sway' } : {}) },
    ],
    lights: [
      { kind: 'directional', name: 'sun', direction: [-0.4, -1, -0.3], intensity: 1, castShadows: true, shadow: { cascades: 2, distance: 40 } },
      { kind: 'spot', name: 'spot', position: [-2, 5, 2], direction: [0.2, -1, -0.3], range: 14, intensity: 60, innerAngle: 0.6, outerAngle: 0.8, castShadows: true },
      { kind: 'point', name: 'a', position: [-4, 2.5, 0], range: 9, intensity: 14, castShadows: true },
      { kind: 'point', name: 'b', position: [4, 2.5, 0], range: 9, intensity: 14 },
    ],
    statics: [
      { mesh: 0, materials: [0], position: [0, -0.1, 0] },
      ...[-5, -3, -1, 1, 3, 5].flatMap(x => [-2, 1.5].map(z => ({ mesh: 1, materials: [x === 1 ? 1 : 0], position: [x, 0.8, z] }))),
    ],
  };
}

async function run(sway: boolean): Promise<void> {
  const side = async (cached: boolean) => {
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    document.body.append(canvas);
    const engine: Engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
    if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
    Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa: false });
    const camera = engine.createCamera({ position: [0, 9, 9], target: [0, 0, 0], fovY: 0.8 });
    const options: SceneOptions = { ambient: { intensity: 0.05 }, editable: true, ...(sway ? { hooks: [SWAY] } : {}) };
    const scene: Scene = await engine.createScene(content(sway), options);
    scene.envIntensity = 0;
    const shadows = scene.internal.shadows as unknown as { cacheEnabled: boolean; cache?: { on: boolean; texture: unknown; held: Uint8Array } };
    if (!cached) {
      if (shadows.cache !== undefined) shadows.cache.on = false;
      else shadows.cacheEnabled = false;
    }
    let now = 0, errors = 0;
    return {
      engine, scene, camera, shadows, mover: null as ReturnType<Scene['add']> | null,
      draw: (): Uint8ClampedArray => {
        engine.frame(scene, camera, now += 1000 / 60);
        errors += engine.stats.gpuErrors;
        return readCanvas(canvas);
      },
      errors: () => errors,
      close: () => { scene.destroy(); engine.destroy(); canvas.remove(); },
    };
  };
  const on = await side(true), off = await side(false), sides = [on, off];
  type Side = typeof on;
  const label = (name: string) => (sway ? `statics moved by time: ${name}` : name);
  let step = 0, last = on.draw();
  off.draw();
  /** `frames` pictures of both sides after `change`, each pair compared; `moves`: the mover steps before every frame. */
  const compare = (name: string, change: (s: Side) => void = () => {}, moves = true, frames = 4): void => {
    for (const s of sides) change(s);
    const before = last;
    let worst = 0;
    for (let f = 0; f < frames; f++) {
      step++;
      if (moves) for (const s of sides) s.mover?.position.set(-3 + (step % 12) * 0.5, 0.4, 0);
      last = on.draw();
      worst = Math.max(worst, diffImages(last, off.draw(), W).pixels);
    }
    check(label(name), worst === 0 && on.errors() + off.errors() === 0, { pixels: worst, changed: diffImages(before, last, W).pixels, errors: on.errors() + off.errors() });
  };
  const edit = async (change: (s: Side) => void): Promise<void> => {
    await Promise.all(sides.map(async (s) => {
      const done = (change(s), pending.get(s)!);
      let settled = false;
      void done.then(() => { settled = true; });
      for (let f = 0; f < 600 && !settled; f++) { s.draw(); await new Promise(requestAnimationFrame); }
      await done;
    }));
  };
  const pending = new Map<Side, Promise<unknown>>();

  compare('the same without a mover', () => {}, false);
  compare('a mover over still casters', s => { s.mover = s.scene.add('crate'); });
  compare('the mover at rest', () => {}, false);
  compare('a moved light', s => { s.scene.lights.spot.position.set(1, 5, 2.5); });
  let added = -1;
  await edit(s => {
    const e = s.scene.edit();
    added = (e.addStatics([{ mesh: 1, materials: [0], position: [-2, 0.8, 0] }, { mesh: 1, materials: [1], position: [2, 0.8, 0] }]));
    pending.set(s, e.commit());
  });
  compare('static casters added by an edit');
  await edit(s => {
    const e = s.scene.edit();
    e.removeStatics(added);
    pending.set(s, e.commit());
  });
  compare('static casters removed by an edit');
  compare('a shadow slot handed to another light', s => { moveShadow(s.scene, s.scene.lights.a, s.scene.lights.b); });
  compare('a camera that scrolls the cascades', s => { lookAt(s.camera, 3, 9, 11, 3, 0, 1); });
  for (let k = 1; k <= 3; k++) compare(`the camera still again, after scroll ${k}`, s => { lookAt(s.camera, 3 - k * 2, 9, 11 - k, 3 - k * 2, 0, 1); }, true, 3);
  compare('the mover gone', s => { s.mover?.remove(); s.mover = null; }, false);
  compare('and back', s => { s.mover = s.scene.add('crate'); });
  if (backend === 'webgl2') {
    const cache = on.shadows.cache!;
    check(label('the cache was made and holds views, and only where it is on'), cache.texture !== null && cache.held.some(h => h !== 0) && off.shadows.cache!.texture === null,
      { held: cache.held.join(''), bytes: on.engine.stats.shadowBytes, without: off.engine.stats.shadowBytes, added });
  }
  for (const s of sides) s.close();
}

async function main(): Promise<void> {
  await run(false);
  await run(true);
  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
