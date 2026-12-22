// PackInput.sharedGeometry against the baked pack of the same GLB: 125 turned, unequally scaled and mirrored copies of
// a box under a directional light with shadows, placed with placeSharedModel and with scene.add, must show the same picture on
// this backend with fewer buffer bytes. ?backend=webgl2 runs the other backend; the figures are in the printed checks.

import { createEngine, openPack, placeSharedModel, type Engine, type Scene, type SceneContent } from '../../src/index.ts';
import { buildPack } from '../../src/pack/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { check, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const WIDTH = 640, HEIGHT = 400, COPIES = 125;

/** A GLB of one box instanced COPIES times: a 5 × 5 × 5 grid, turned by k, some unequally scaled or mirrored. */
function glb(): Uint8Array {
  const positions: number[] = [], normals: number[] = [], indices: number[] = [];
  for (let axis = 0; axis < 3; axis++) for (const side of [-1, 1]) {
    const u = (axis + 1) % 3, v = (axis + 2) % 3, at = positions.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const p = [0, 0, 0], n = [0, 0, 0];
      p[axis] = side * 0.4; p[u] = a * 0.4; p[v] = b * 0.4; n[axis] = side;
      positions.push(...p); normals.push(...n);
    }
    indices.push(...(side > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]).map((i) => at + i));
  }
  const t: number[] = [], r: number[] = [], s: number[] = [];
  for (let k = 0; k < COPIES; k++) {
    t.push((k % 5 - 2) * 1.6, Math.floor(k / 25) * 1.6, (Math.floor(k / 5) % 5 - 2) * 1.6);
    const a = k * 0.3, q = [0, 0, 0, Math.cos(a / 2)];
    q[k % 3] = Math.sin(a / 2);
    r.push(...q);
    s.push(...(k % 3 === 0 ? [0.6, 1, 1.4] : [1, 1, 1]).map((v, i) => (k % 7 === 3 && i === 1 ? -v : v)));
  }
  const data = [new Float32Array(positions), new Float32Array(normals), new Uint16Array(indices), new Float32Array(t), new Float32Array(r), new Float32Array(s)];
  let length = 0;
  const views = data.map((d) => {
    const view = { buffer: 0, byteOffset: length, byteLength: d.byteLength };
    length += Math.ceil(d.byteLength / 4) * 4;
    return view;
  });
  const accessor = (bufferView: number, componentType: number, count: number, type: string) => ({ bufferView, componentType, count, type });
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], extensionsUsed: ['EXT_mesh_gpu_instancing'],
    nodes: [{ name: 'boxes', mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 3, ROTATION: 4, SCALE: 5 } } } }],
    meshes: [{ name: 'box', primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{ name: 'clay', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.45, 0.25, 1], metallicFactor: 0, roughnessFactor: 0.6 } }],
    accessors: [
      { ...accessor(0, 5126, 24, 'VEC3'), min: [-0.4, -0.4, -0.4], max: [0.4, 0.4, 0.4] }, accessor(1, 5126, 24, 'VEC3'),
      accessor(2, 5123, 36, 'SCALAR'), accessor(3, 5126, COPIES, 'VEC3'), accessor(4, 5126, COPIES, 'VEC4'), accessor(5, 5126, COPIES, 'VEC3'),
    ],
    bufferViews: views, buffers: [{ byteLength: length }],
  };
  let text = JSON.stringify(json);
  text += ' '.repeat((4 - (text.length % 4)) % 4);
  const out = new Uint8Array(28 + text.length + length), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, text.length, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(new TextEncoder().encode(text), 20);
  dv.setUint32(20 + text.length, length, true); dv.setUint32(24 + text.length, 0x004e4942, true);
  data.forEach((d, i) => out.set(new Uint8Array(d.buffer), 28 + text.length + views[i].byteOffset));
  return out;
}

const positions = [-8, -1, -8, -8, -1, 8, 8, -1, 8, 8, -1, -8], indices = [0, 1, 2, 0, 2, 3];
const floorMaterial = { name: 'floor', color: [0.35, 0.4, 0.45], roughness: 0.9 };
const lights = [{ kind: 'directional' as const, direction: [-0.4, -1, -0.3], intensity: 3, color: [1, 1, 1], castShadows: true }];

async function content(shared: boolean) {
  const packed = buildPack([{ file: 'boxes.glb', bytes: glb(), sharedGeometry: shared }]);
  const pack = await openPack(packed.bytes);
  const c = await pack.content();
  const bytes = packed.toc.sections.filter((s) => /^mesh\//.test(s.name)).reduce((n, s) => n + s.rawLength, 0);
  return { pack, c, bytes };
}

/** A scene of the floor, the sun and `statics`, or the model added by `add`. */
async function shot(engine: Engine, canvas: HTMLCanvasElement, name: string, input: Parameters<Engine['createScene']>[0], add?: (scene: Scene) => void) {
  const camera = engine.createCamera({ position: [9, 10, 14], target: [0, 2, 0] });
  const scene = await engine.createScene(input, { maxInstances: 512 });
  add?.(scene);
  let time = 0;
  for (let i = 0; i < 90; i++) {
    engine.frame(scene, camera, time += 16);
    await new Promise(requestAnimationFrame);
  }
  engine.frame(scene, camera, time += 16);
  const pixels = readCanvas(canvas);
  const s = engine.stats;
  const figures = {
    drawCalls: s.drawCalls, triangles: s.triangles, bufferBytes: s.bufferBytes, gpuMs: +s.gpuMsMean.toFixed(3), cpuMs: +s.cpuMean.total.toFixed(3),
    gpuErrors: s.gpuErrors,
  };
  check(`${name}: drawn without GPU errors`, s.gpuErrors === 0, figures);
  scene.destroy();
  return { pixels, figures };
}

async function run() {
  const canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const engine = await createEngine(canvas, { backend, tier: 'high' });
  const baked = await content(false), shared = await content(true);
  check('one mesh of 24 vertices and 125 placements', shared.c.meshes.length === 1 && shared.c.meshes[0].vertexCount === 24
    && shared.c.meshes[0].placements?.length === COPIES, { meshes: shared.c.meshes.length, vertices: shared.c.meshes[0].vertexCount });
  check('fewer geometry and transform bytes in the pack', shared.bytes < baked.bytes, { baked: baked.bytes, shared: shared.bytes });
  const scene = (c: typeof baked.c): SceneContent => ({
    meshes: [...c.meshes, buildMesh({ name: 'floor', positions, indices, material: c.materials.length })],
    materials: [...c.materials, floorMaterial], textures: c.textures,
    statics: [...placeSharedModel(c, 'boxes', [0, 0, 0]), { mesh: c.meshes.length }], lights,
  });
  const a = await shot(engine, canvas, 'baked', scene(baked.c));
  const b = await shot(engine, canvas, 'shared, static', scene(shared.c));
  const c = await shot(engine, canvas, 'shared, scene.add', {
    models: { boxes: { name: 'boxes', pack: shared.pack, warnings: [], events: [] } },
    meshes: [buildMesh({ name: 'floor', positions, indices })], materials: [floorMaterial], statics: [{ mesh: 0 }], lights,
  }, (s) => { s.add('boxes'); });
  // The two quantisation grids differ, so edge pixels may; nothing else does.
  for (const [name, other] of [['static', b], ['scene.add', c]] as const) {
    const d = diffImages(a.pixels, other.pixels, WIDTH, 12);
    check(`shared ${name} shows the baked picture`, d.pixels < WIDTH * HEIGHT * 0.004, { ...d, of: WIDTH * HEIGHT });
  }
  const lit = a.pixels.filter((v, i) => i % 4 === 0 && v > 90).length;
  check('the picture holds the lit copies', lit > 4000, { lit });
  check('fewer GPU buffer bytes', b.figures.bufferBytes < a.figures.bufferBytes, { baked: a.figures.bufferBytes, shared: b.figures.bufferBytes });
  Object.assign(harness.stats, { figures: { pack: { baked: baked.bytes, shared: shared.bytes }, baked: a.figures, sharedStatic: b.figures, sharedAdd: c.figures } });
  engine.destroy();
  // The three pictures, for a person to look at: baked, shared as statics, shared through scene.add.
  canvas.remove();
  const sheet = document.body.appendChild(document.createElement('canvas'));
  sheet.width = WIDTH * 3; sheet.height = HEIGHT;
  sheet.style.width = `${WIDTH * 3}px`;
  // In software: the GPU's 2D canvas comes out blank under Chrome's Vulkan here.
  const g = sheet.getContext('2d', { willReadFrequently: true })!;
  [a, b, c].forEach((x, i) => {
    // The captured alpha is the canvas's, which a 2D canvas would blend by.
    const rgba = new Uint8ClampedArray(x.pixels);
    for (let at = 3; at < rgba.length; at += 4) rgba[at] = 255;
    g.putImageData(new ImageData(rgba, WIDTH, HEIGHT), i * WIDTH, 0);
  });
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

run().catch((e) => fail(String(e?.stack ?? e)));
