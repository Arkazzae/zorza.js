// GPU check of compact hook vertex attributes (src/core/attribute-format.ts, HookDesc.attributes): the same two meshes
// with the same values, their hook's stream declared float32 and then unorm8x4 and float16. A compact stream must draw
// exactly what float32 values of that precision draw, hold values within half a step of the float32 ones (at most three
// levels of the picture away) and take the bytes of its format; so must a mesh stored compactly (compactAttributes) and
// read by a float32 hook. Two meshes, so the second draws from a base vertex.
// ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/attribute-format-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { attributeValues, compactAttributes } from '../../src/asset/vertex-attributes.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { MeshDesc, VertexAttributeFormat } from '../../src/scene-contract/content-types.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 200, SIDE = 17, VERTICES = SIDE * SIDE;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

/** A flat grid facing the camera whose `tint` rises across it and whose `wave` differs from vertex to vertex. */
function grid(name: string, shift: number): MeshDesc {
  const positions: number[] = [], indices: number[] = [], tint: number[] = [], wave: number[] = [];
  for (let j = 0; j < SIDE; j++) for (let i = 0; i < SIDE; i++) {
    positions.push((i / (SIDE - 1) - 0.5) * 2, (j / (SIDE - 1) - 0.5) * 2, 0);
    tint.push(0.2 + 0.8 * i / (SIDE - 1), 0.2 + 0.8 * j / (SIDE - 1), 0.2 + 0.8 * ((i * 7 + j * 3 + shift) % SIDE) / SIDE);
    wave.push(0.3 + 0.6 * ((i + j + shift) % 3) / 2, 0.3 + 0.6 * ((i * j + shift) % 5) / 4);
  }
  for (let j = 0; j < SIDE - 1; j++) for (let i = 0; i < SIDE - 1; i++) {
    const a = j * SIDE + i;
    indices.push(a, a + 1, a + SIDE + 1, a, a + SIDE + 1, a + SIDE);
  }
  return buildMesh({ name, positions, indices, attributes: [{ name: 'tint', size: 3, values: tint }, { name: 'wave', size: 2, values: wave }] });
}

const hook = (name: string, tint: VertexAttributeFormat, wave: VertexAttributeFormat): HookDesc => ({
  name,
  attributes: { tint: { type: 'vec3f', format: tint }, wave: { type: 'vec2f', format: wave } },
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = vec3f(0.0); o.emissive = s.attributes.tint * vec3f(s.attributes.wave, 1.0); return o; }',
});

/** The mesh with its compact attributes back as float32. */
function decodedCopy(mesh: MeshDesc): MeshDesc {
  return { ...mesh, attributes: mesh.attributes!.map((a) => ({ name: a.name, size: a.size, data: new Uint8Array(attributeValues(mesh, a.name)!.buffer) })) };
}

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  engine.post.directOutput = false;
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 3.2, 0, 0, 0);
  const meshes = [grid('left', 0), grid('right', 5)];
  const draw = async (h: HookDesc, ms: readonly MeshDesc[]): Promise<{ pixels: Uint8ClampedArray; bytes: number }> => {
    const content = {
      textures: [], meshes: ms, materials: [{ name: 'm', hook: h.name }],
      statics: [{ mesh: 0, position: [-1.1, 0, 0] }, { mesh: 1, position: [1.1, 0, 0] }], lights: [],
    } as unknown as SceneContent;
    const before = engine.stats.bufferBytes;
    const scene = await engine.createScene(content, { hooks: [h], mergeStatics: false });
    engine.frame(scene, camera, 0);
    engine.frame(scene, camera, 16);
    const out = { pixels: readCanvas(canvas), bytes: engine.stats.bufferBytes - before };
    scene.destroy();
    return out;
  };
  try {
    // What the engine makes once is made before the bytes are read.
    await draw(hook('warm', 'float32', 'float32'), meshes);
    const full = await draw(hook('full', 'float32', 'float32'), meshes);
    let lit = 0;
    for (let i = 0; i < full.pixels.length; i += 4) if (full.pixels[i] > 40) lit++;
    check('the float32 picture holds the meshes', lit > 10000, { lit });
    // Both meshes are one layout's stream, of 2 × VERTICES vertices; float32 takes 12 + 8 bytes each.
    const cases: [string, HookDesc, readonly MeshDesc[], number][] = [
      ['unorm8x4 streams', hook('bytes', 'unorm8x4', 'unorm8x4'), meshes, 4 + 4],
      ['float16 streams', hook('halves', 'float16x4', 'float16x2'), meshes, 8 + 4],
      ['unorm8x4 meshes under a float32 hook', hook('full', 'float32', 'float32'), meshes.map((m) => compactAttributes(m, { tint: 'unorm8x4', wave: 'unorm8x4' })), 12 + 8],
      ['unorm8x4 meshes and streams', hook('bytes', 'unorm8x4', 'unorm8x4'), meshes.map((m) => compactAttributes(m, { tint: 'unorm8x4', wave: 'unorm8x4' })), 4 + 4],
    ];
    // Control: the same float32 values under another hook name, and drawn again.
    for (const [name, h] of [['again', hook('full', 'float32', 'float32')], ['other name', hook('twin', 'float32', 'float32')]] as const) {
      const d = diffImages((await draw(h, meshes)).pixels, full.pixels, W);
      check(`control ${name}`, d.maxDiff === 0, { pixels: d.pixels, maxDiff: d.maxDiff });
    }
    for (const [name, h, ms, perVertex] of cases) {
      const got = await draw(h, ms);
      // What a float32 hook draws from the values the compact format holds: the GPU reads them as the CPU decodes them.
      const format = name.includes('float16') ? { tint: 'float16x4', wave: 'float16x2' } as const : { tint: 'unorm8x4', wave: 'unorm8x4' } as const;
      const decoded = meshes.map((m) => decodedCopy(compactAttributes(m, format)));
      const reference = diffImages(got.pixels, (await draw(hook('full', 'float32', 'float32'), decoded)).pixels, W);
      check(`${name}: the same picture as float32 values of that precision`, reference.maxDiff === 0, { pixels: reference.pixels, maxDiff: reference.maxDiff });
      // The values are within half a step of float32's: 1/255 for unorm8x4, 2^-11 of the value for the half formats.
      const step = name.includes('float16') ? 2 ** -11 : 1 / 255;
      let error = 0;
      meshes.forEach((m, k) => {
        for (const attribute of ['tint', 'wave']) {
          const exact = attributeValues(m, attribute)!, stored = attributeValues(decoded[k]!, attribute)!;
          for (let i = 0; i < exact.length; i++) error = Math.max(error, Math.abs(stored[i]! - exact[i]!));
        }
      });
      check(`${name}: values within half a step`, error <= step / 2 + 1e-7, { error, step });
      // The output's curve turns that into a few levels of the picture where it is steep.
      const d = diffImages(got.pixels, full.pixels, W);
      check(`${name}: within three levels of float32`, d.maxDiff <= 3, { pixels: d.pixels, maxDiff: d.maxDiff });
      const saved = full.bytes - got.bytes, expected = 2 * VERTICES * (20 - perVertex);
      check(`${name}: the stream's bytes`, saved === expected, { saved, expected });
    }
    // The check can fail: other values give another picture.
    const other = await draw(hook('full', 'float32', 'float32'), [grid('left', 3), grid('right', 9)]);
    const d = diffImages(other.pixels, full.pixels, W);
    check('other values draw another picture', d.maxDiff > 8, { pixels: d.pixels, maxDiff: d.maxDiff });
  } finally {
    engine.destroy();
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
