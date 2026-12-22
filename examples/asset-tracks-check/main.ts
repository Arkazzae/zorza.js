// GPU check of KHR_animation_pointer property tracks and EXT_texture_avif, read back from the canvas. One GLB
// (fixture.ts) is packed in the page and drawn three ways:
//   reference  plain descriptions with the values each time should have, textures given as pixels;
//   placement  addAuthoredModel with bindProperties: a colour, a light's intensity and a visibility switch at 1 s,
//              at 1.75 s and after stop();
//   instance   scene.add on the model: its material plays with no binding code.
// The values: the colour goes linearly from (1,0,0) to (0,0,1), the intensity from 0 to 4 and a camera's ymag from 1 to 2 over 2 s; the switch turns
// its quad off at 1.5 s; at rest they are (1,0,0), 1 and on.
// ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/asset-tracks-check/index.html --frames 3 [--url-params backend=webgl2]

import { bindProperties, createAnimPlayers, loadAnimModel } from '../../src/anim/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { addAuthoredModel, createEngine, openPack, type Engine, type SceneContent } from '../../src/index.ts';
import { buildPack } from '../../src/pack/index.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, readCanvas } from '../lifecycle/harness.ts';
import { showGlb } from './fixture.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 500, H = 100;

type Pixel = [number, number, number];
/** The centre of quad i (−2 … 2 from the left), `dx` pixels aside. */
const at = (pixels: Uint8ClampedArray, i: number, dx = 0): Pixel => {
  const o = ((H / 2) * W + (i + 2) * 100 + 50 + dx) * 4;
  return [pixels[o], pixels[o + 1], pixels[o + 2]];
};
/** Between the first two quads, where only the background is. */
const background = (pixels: Uint8ClampedArray): Pixel => at(pixels, -2, 50);
const same = (a: Pixel, b: Pixel): boolean => a.every((v, i) => Math.abs(v - b[i]) <= 2);

interface Rig {
  engine: Engine;
  canvas: HTMLCanvasElement;
}

async function rig(): Promise<Rig & { camera: ReturnType<Engine['createCamera']> }> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  engine.post.directOutput = false;
  engine.post.dither = 0;
  const camera = engine.createCamera({ projection: 'orthographic', height: 2 });
  lookAt(camera, 0, 0, 10, 0, 0, 0);
  return { engine, canvas, camera };
}

/** Texels of one of the fixture's images: `left` and `right` halves of a 16 × 8 image. */
function texels(left: number[], right: number[]): { data: Uint8Array; width: number; height: number } {
  const data = new Uint8Array(16 * 8 * 4);
  for (let i = 0; i < 16 * 8; i++) data.set(i % 16 < 8 ? left : right, i * 4);
  return { data, width: 16, height: 8 };
}

async function reference(color: Pixel, intensity: number, on: boolean): Promise<Uint8ClampedArray> {
  const r = await rig();
  const quad = (material: number): ReturnType<typeof buildMesh> => buildMesh({
    name: `q${material}`, positions: [-0.8, -0.8, 0, 0.8, -0.8, 0, 0.8, 0.8, 0, -0.8, 0.8, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material,
  });
  const content: SceneContent = {
    meshes: [0, 1, 2, 3, 4].map(quad),
    materials: [
      { color, unlit: true }, { color: [1, 1, 1], metallic: 0, roughness: 1 }, { color: [0, 1, 0], unlit: true },
      { unlit: true, colorTexture: 0 }, { unlit: true, colorTexture: 1, alphaMode: 'blend' },
    ],
    textures: [
      { usage: 'color', colorSpace: 'srgb', image: texels([200, 100, 50, 255], [20, 40, 220, 255]) },
      { usage: 'color', colorSpace: 'srgb', image: texels([40, 200, 120, 255], [40, 200, 120, 0]) },
    ],
    statics: [0, 1, 2, 3, 4].filter((i) => on || i !== 2).map((mesh) => ({ mesh, position: [(mesh - 2) * 2, 0, 0] })),
    lights: [{ kind: 'point', position: [-2, 0, 1.2], color: [1, 1, 1], intensity, range: 3 }],
  };
  const scene = await r.engine.createScene(content);
  r.engine.frame(scene, r.camera, 0);
  r.engine.frame(scene, r.camera, 16);
  const pixels = readCanvas(r.canvas);
  scene.destroy(); r.engine.destroy(); r.canvas.remove();
  return pixels;
}

async function main(): Promise<void> {
  const built = buildPack([{ file: 'show.glb', bytes: await showGlb(), authored: true }]);
  check('packs without a warning', built.warnings.length === 0, { warnings: built.warnings.join('; ') });
  check('AVIF bytes are stored', built.toc.textures.every((t) => t.mimeType === 'image/avif' && t.width === 16 && t.height === 8), { textures: JSON.stringify(built.toc.textures) });
  const pack = await openPack(built.bytes);

  const want = {
    rest: await reference([1, 0, 0], 1, true),
    one: await reference([0.5, 0, 0.5], 2, true),
    late: await reference([0.125, 0, 0.875], 3.5, false),
  };
  // The references differ where the animation must show, or the comparisons below would prove nothing.
  check('references differ', !same(at(want.rest, -2), at(want.one, -2)) && !same(at(want.one, -1), at(want.late, -1)) && !same(at(want.one, -1), at(want.rest, -1))
    && !same(at(want.one, 0), background(want.one)) && same(at(want.late, 0), background(want.late)), {
    rest: [at(want.rest, -2), at(want.rest, -1)].join(' | '), one: [at(want.one, -2), at(want.one, -1), at(want.one, 0)].join(' | '),
    late: [at(want.late, -2), at(want.late, -1), at(want.late, 0)].join(' | '),
  });

  const compare = (label: string, pixels: Uint8ClampedArray, ref: Uint8ClampedArray, quads: number[]): void => {
    const got = quads.map((i) => at(pixels, i)), expected = quads.map((i) => at(ref, i));
    check(label, got.every((p, i) => same(p, expected[i])), { got: got.join(' | '), expected: expected.join(' | ') });
  };

  // A placement of the authored scene, bound by hand.
  {
    const content = await pack.content();
    const r = await rig();
    const scene = await r.engine.createScene({ meshes: content.meshes, materials: content.materials, textures: content.textures }, { maxLights: 2 });
    const placement = addAuthoredModel(scene, content, 'show');
    const model = await loadAnimModel(pack, 'show', 'show', []);
    const players = createAnimPlayers();
    const player = players.add(model, null);
    const entry = content.models.get('show')!;
    // A camera of the engine that draws nothing here: its view height follows the file camera's ymag, 1 to 2 over 2 s.
    const eye = r.engine.createCamera({ projection: 'orthographic', height: 2 });
    const binding = bindProperties(players.world, player.instance, model,
      { materials: scene.materials, materialMap: entry.materials, authored: entry.authored, placement, cameras: { 0: eye } });
    check('every property is bound', binding.unbound.length === 0, { unbound: binding.unbound.join(', ') });
    let t = 0;
    const draw = (): Uint8ClampedArray => { r.engine.frame(scene, r.camera, t += 16); return readCanvas(r.canvas); };
    const seek = (time: number): Uint8ClampedArray => {
      player.play('show', { fade: 0, loop: false, restart: true });
      players.update(time);
      return draw();
    };
    const first = draw();
    compare('before playing: the file values', first, want.rest, [-2, -1, 0]);
    compare('at 1 s', seek(1), want.one, [-2, -1, 0]);
    check('camera height at 1 s', Math.abs(eye.height - 3) < 1e-5, { height: eye.height });
    compare('at 1.75 s', seek(1.75), want.late, [-2, -1, 0]);
    player.stop({ fade: 0 });
    players.update(0.1);
    compare('after stop()', draw(), want.rest, [-2, -1, 0]);
    check('camera height after stop()', eye.height === 2, { height: eye.height });

    const opaque = draw();
    const colours = [at(opaque, 1, -20), at(opaque, 1, 20), at(opaque, 2, -20), at(opaque, 2, 20)];
    const expected = [at(want.rest, 1, -20), at(want.rest, 1, 20), at(want.rest, 2, -20), background(want.rest)];
    check('AVIF colours and alpha match the same texels given as pixels', colours.every((p, i) => same(p, expected[i])) && same(at(want.rest, 2, 20), expected[3]),
      { got: colours.join(' | '), expected: expected.join(' | ') });
    scene.destroy(); r.engine.destroy(); r.canvas.remove();
  }

  // An AVIF file whose header reads and whose coded picture is zeroed: the browser refuses it and the error says which.
  {
    const content = await pack.content();
    const bytes = new Uint8Array(content.textures[0].bytes!);
    const mdat = bytes.findIndex((b, i) => b === 0x6d && bytes[i + 1] === 0x64 && bytes[i + 2] === 0x61 && bytes[i + 3] === 0x74);
    bytes.fill(0, mdat + 4);
    const r = await rig();
    let message = 'no error';
    try {
      await r.engine.createScene({ meshes: content.meshes, materials: content.materials, textures: [{ ...content.textures[0], bytes } as (typeof content.textures)[number], content.textures[1]] });
    } catch (e) {
      message = (e as Error).message;
    }
    check('undecodable AVIF is refused by name', mdat > 0 && message.includes('could not read its image/avif bytes'), { message });
    r.engine.destroy(); r.canvas.remove();
  }

  // The same model placed with scene.add: its material animates with no binding code.
  {
    const r = await rig();
    const scene = await r.engine.createScene({
      models: { show: { name: 'show', pack, events: [], warnings: [] } },
      lights: [{ kind: 'point', position: [-2, 0, 1.2], color: [1, 1, 1], intensity: 1, range: 3 }],
    });
    const show = scene.add('show');
    // One frame of 1/60 s at speed 60 t lands on time t.
    show.play('show', { fade: 0, loop: false, speed: 60 });
    r.engine.frame(scene, r.camera, 0);
    compare('scene.add: colour at 1 s', readCanvas(r.canvas), want.one, [-2]);
    check('scene.add: clean', r.engine.stats.gpuErrors === 0, { gpu: r.engine.stats.gpuErrors });
    show.remove();
    check('scene.add: removal restores the colour', Math.abs(scene.materials['show/paint'].color[0] - 1) < 1e-6 && scene.materials['show/paint'].color[2] === 0,
      { color: scene.materials['show/paint'].color.join(' ') });
    // This rig stays on the page for the screenshot.
    scene.add('show');
    r.engine.frame(scene, r.camera, 16);
    check('clean', r.engine.stats.gpuErrors === 0, { gpu: r.engine.stats.gpuErrors });
  }

  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
