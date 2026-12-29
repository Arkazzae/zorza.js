// GPU check of the recipe for clip planes (docs/guides/materials.md, Cutting at planes): a surface hook that clears the
// alpha of a masked material beyond its planes, against a mesh that was really cut at the plane. It records what agrees
// and what does not: the depth passes and the motion vectors draw the mesh uncut. ?backend=webgl2 runs on WebGL 2.
//   node tools/build.ts && node tools/shot.ts --page examples/clip-hook-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import {
  createEngine, type Engine, type LightDesc, type Scene, type SceneContent, type SceneOptions,
} from '../../src/engine.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

/** The guide's hook: three planes (nx, ny, nz, d), each keeping n·p + d >= 0. A plane left at zero cuts nothing. */
const CLIP = {
  name: 'clip',
  params: { plane0: 'vec4f', plane1: 'vec4f', plane2: 'vec4f' },
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  let p = vec4f(s.world, 1.0);
  if (dot(s.params.plane0, p) < 0.0 || dot(s.params.plane1, p) < 0.0 || dot(s.params.plane2, p) < 0.0) { o.alpha = 0.0; }
  return o;
}`,
} as const;

/** A square facing +z from x0 to x1, both −1 to 1. */
const square = (name: string, x0: number, x1: number) => buildMesh({
  name, pick: true, positions: [x0, 1, 0, x1, 1, 0, x1, -1, 0, x0, -1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
});
/** Meshes: the whole square, its left half as really cut at x = 0, and a stripe of the wall. */
const WHOLE = 0, HALF = 1;

const SUN: LightDesc = { kind: 'directional', direction: [0.9, 0, -1], color: [1, 1, 1], intensity: 3, castShadows: true, shadow: { cascades: 1, distance: 10 } };
const LAMP: LightDesc = { kind: 'point', position: [-1.5, 0, 3], color: [1, 1, 1], range: 12, intensity: 40, castShadows: true };

/** A wall of horizontal stripes; the square is added by the case. */
const content = (cut: boolean, lit: boolean, lights: LightDesc[]): SceneContent => ({
  textures: [], meshes: [square('whole', -1, 1), square('half', -1, 0), square('stripe', -1, 1)], lights,
  materials: [
    { name: 'card', unlit: true, color: [0.9, 0.2, 0.1], alphaMode: 'mask', doubleSided: true, ...(cut ? {} : { hook: 'clip', hookParams: { plane0: [-1, 0, 0, 0] } }) },
    { name: 'pale', unlit: !lit, color: [0.7, 0.7, 0.7] },
    { name: 'dark', unlit: !lit, color: lit ? [0.7, 0.7, 0.7] : [0.2, 0.2, 0.2] },
  ],
  statics: Array.from({ length: 24 }, (_, i) => ({ mesh: 2, materials: [1 + (i & 1)], position: [0, -2.3 + i * 0.2, 0], scale: [3, 0.1, 1] })),
}) as unknown as SceneContent;

interface Run { engine: Engine; scene: Scene; canvas: HTMLCanvasElement; card: Instance; frame(n?: number): Uint8ClampedArray; close(): void }

let gpuErrors = 0, late = 0;

async function run(cut: boolean, o: { lit?: boolean; lights?: LightDesc[]; msaa?: 1 } = {}): Promise<Run> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, msaa: o.msaa, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  Object.assign(engine.post, { dither: 0, grain: 0, vignette: 0, bloom: 0, sharpen: 0, taa: false, toneMapper: 'none', autoExposure: false, renderScale: 1 });
  const options = (cut ? {} : { hooks: [CLIP] }) as SceneOptions;
  const scene = await engine.createScene(content(cut, o.lit ?? false, o.lights ?? []), options);
  const card = scene.add(cut ? HALF : WHOLE, { position: [0, 0, 1], scale: 0.6, materials: [0] });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 4, 0, 0, 0);
  let time = 0;
  const frame = (n = 2): Uint8ClampedArray => {
    for (let i = 0; i < n; i++) engine.frame(scene, camera, time += 16);
    return readCanvas(canvas);
  };
  return {
    engine, scene, canvas, card, frame,
    close: () => { gpuErrors += engine.stats.gpuErrors; late += engine.stats.lateCompiles; engine.destroy(); canvas.remove(); },
  };
}

const wait = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 150));

/** Pixels of the columns from x0 that differ by more than 24 in some channel. */
function differing(a: Uint8ClampedArray, b: Uint8ClampedArray, x0 = 0): number {
  let n = 0;
  for (let y = 0; y < H; y++) for (let x = x0; x < W; x++) {
    const i = (y * W + x) * 4;
    if (Math.abs(a[i] - b[i]) > 24 || Math.abs(a[i + 1] - b[i + 1]) > 24 || Math.abs(a[i + 2] - b[i + 2]) > 24) n++;
  }
  return n;
}

/** The picture of a still scene, hooked and really cut. */
async function still(o: { lit?: boolean; lights?: LightDesc[] } = {}): Promise<[Uint8ClampedArray, Uint8ClampedArray]> {
  const out: Uint8ClampedArray[] = [];
  for (const cut of [false, true]) {
    const r = await run(cut, o);
    r.frame();
    await wait();
    out.push(r.frame());
    r.close();
  }
  return [out[0], out[1]];
}

/** The last frame of the square moving up past the plane's edge, under `post` or the upscaler. */
async function moving(cut: boolean, upscale: boolean, taa = !upscale): Promise<Uint8ClampedArray> {
  // The upscaler takes a scene drawn with one sample.
  const r = await run(cut, upscale ? { msaa: 1 } : {});
  if (upscale) r.engine.post.renderScale = 0.5;
  r.engine.post.taa = taa;
  const upscaler = upscale ? await createUpscaler(r.scene) : null;
  for (let i = 0; i < 4 || (upscaler !== null && !upscaler.active && i < 40); i++) { r.frame(1); await wait(); }
  if (upscaler !== null) console.warn(`upscaler active ${upscaler.active}`);
  let pixels = r.frame(1);
  for (let i = 0; i <= 20; i++) {
    r.card.position.set(0, -0.6 + i * 0.03, 1);
    pixels = r.frame(1);
  }
  upscaler?.remove();
  r.close();
  return pixels;
}

/** Pixels of the outline's colour in the columns right of the cut. */
async function outlined(cut: boolean): Promise<number> {
  const r = await run(cut);
  const outline = await createOutline(r.scene);
  outline.createSet({ color: [1, 0, 1], width: 3, occluded: 1 }).select(r.card);
  r.frame();
  await wait();
  const p = r.frame();
  outline.destroy();
  r.close();
  let n = 0;
  for (let y = 0; y < H; y++) for (let x = W / 2 + 8; x < W; x++) {
    const i = (y * W + x) * 4;
    if (p[i] > 220 && p[i + 1] < 40 && p[i + 2] > 220) n++;
  }
  return n;
}

async function main(): Promise<void> {
  const [hooked, real] = await still();
  console.warn(`still picture: ${differing(hooked, real)} pixels`);
  check('the picture agrees with a mesh cut at the plane', differing(hooked, real) < 200, { differing: differing(hooked, real) });

  // The wall right of the card, where only the part that was cut away can cast.
  const at = (p: Uint8ClampedArray, x: number): number => p[(H / 2 * W + x) * 4];
  for (const [name, light] of [['the sun\'s', SUN], ['a lamp\'s', LAMP]] as const) {
    const [h, c] = await still({ lit: true, lights: [light] });
    const probe = W / 2 + 77;
    console.warn(`${name} shadow: hooked ${at(h, probe)}, cut ${at(c, probe)}, ${differing(h, c, W / 2 + 8)} pixels`);
    check(`${name} shadow is that of the whole mesh`, at(c, probe) - at(h, probe) > 30, { hooked: at(h, probe), cut: at(c, probe), differing: differing(h, c, W / 2 + 8) });
  }

  // Without a history the same frames are alike, so what differs under one comes from the motion vectors.
  const plain = differing(await moving(false, false, false), await moving(true, false, false));
  console.warn(`no history: ${plain} pixels in all`);
  check('without a history the moving mesh agrees', plain < 200, { differing: plain });

  // The upscaler draws on WebGPU only.
  // One thing a game can do about it: the cut object casts nothing.
  {
    const out: number[] = [];
    for (const castShadows of [true, false]) {
      const r = await run(false, { lit: true, lights: [SUN] });
      r.card.castShadows = castShadows;
      r.frame();
      await wait();
      out.push(at(r.frame(), W / 2 + 77));
      r.close();
    }
    console.warn(`castShadows: probe ${out[0]} casting, ${out[1]} not`);
    check('with castShadows false the cut object shadows nothing', out[1] - out[0] > 30, { casting: out[0], not: out[1] });
  }

  for (const [name, upscale] of [['temporal antialiasing', false], ['the upscaler', true]] as const) {
    if (upscale && BACKEND !== 'webgpu') continue;
    const h = await moving(false, upscale), c = await moving(true, upscale);
    const n = differing(h, c, W / 2 + 8);
    console.warn(`${name}: ${n} pixels right of the cut, ${differing(h, c)} in all`);
    check(`under ${name} a moving cut mesh is not as a really cut one`, n > 0, { differing: n });
  }

  const ring = [await outlined(false), await outlined(true)];
  console.warn(`outline pixels right of the cut: hooked ${ring[0]}, cut ${ring[1]}`);
  check('the outline goes round the whole mesh', ring[0] > 50 && ring[1] === 0, { hooked: ring[0], cut: ring[1] });

  // Picking hits the part that is cut away; a game goes on from such a hit.
  const r = await run(false);
  r.frame();
  const hit = createMeshHit();
  const ray = [0.3, 0, 4, 0, 0, -1];
  const cutAway = (p: Float32Array): boolean => -p[0] < 0;
  let found = r.scene.pick(ray, hit);
  const first = hit.object === r.card;
  while (found && cutAway(hit.point)) {
    for (let k = 0; k < 3; k++) ray[k] = hit.point[k] + ray[3 + k] * 1e-3;
    found = r.scene.pick(ray, hit);
  }
  r.close();
  check('a pick hits the cut-away part, and the next one goes past it', first && !(found && hit.object !== null), { first, staticIndex: hit.staticIndex, found });

  check('no late compiles or GPU errors', late === 0 && gpuErrors === 0, { late, gpuErrors });
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? e.stack ?? e.message : String(e);
  harness.ready = true;
});
