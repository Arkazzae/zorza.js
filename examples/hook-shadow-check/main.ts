// Shadows of hooked materials on both backends (HookDesc.castShadows, from 0.9.0). Four casters over one floor under one
// sun, seen from above: a merged static box, a box of its own, a box with a masked texture and a dynamic instance. A
// surface hook that says nothing of shadows draws the picture plain materials draw; castShadows false takes the shadows
// away; a vertex hook casts only when it says so. The same with occlusion culling, and with the materials and statics
// added by a scene edit. Pictures are compared after one frame and after several (the static shadow cache).
//   node tools/build.ts && node tools/shot.ts --page examples/hook-shadow-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type MaterialDesc } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 400, H = 200;

const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals, uvs: g.uvs });

const warnings: string[] = [];
const warn = console.warn.bind(console);
console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); warn(...args); };

const SURFACE = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }';
const VERTEX = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }';

async function holes(): Promise<ImageBitmap> {
  const size = 64, pixels = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    pixels.set([220, 220, 220, ((x >> 4) + (y >> 4)) % 2 ? 255 : 0], (y * size + x) * 4);
  }
  return createImageBitmap(new ImageData(pixels, size, size), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
}

interface Variant {
  /** The hook of the casters' materials; none draws them plain. */
  readonly hook?: Omit<HookDesc, 'name'>;
  /** The casters' placements cast no shadow. */
  readonly unlitPlacements?: boolean;
  readonly occlusion?: boolean;
  /** The casters' materials and statics arrive by a scene edit. */
  readonly edit?: boolean;
}

async function main(): Promise<void> {
  harness.stats.backend = backend;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 8, near: 0.1, far: 60, position: [0, 30, 0.01], target: [0, 0, 0] });
  let now = 0, errors = 0;

  // A hook keeps its name for the engine's life, so each description takes one of its own.
  const names = new Map<string, string>();
  const nameOf = (hook: Omit<HookDesc, 'name'>): string => {
    const key = JSON.stringify(hook);
    let name = names.get(key);
    if (name === undefined) names.set(key, name = `h${names.size}`);
    return name;
  };

  /** The picture after one frame and after eight. */
  const shot = async (v: Variant): Promise<[Uint8ClampedArray, Uint8ClampedArray]> => {
    const name = v.hook ? nameOf(v.hook) : '';
    const hooked = v.hook ? { hook: name } : {};
    const casters: MaterialDesc[] = [{ name: 'solid', color: [0.8, 0.5, 0.3], roughness: 1, ...hooked },
      { name: 'holed', colorTexture: 0, alphaMode: 'mask', alphaCutoff: 0.5, roughness: 1, ...hooked }];
    const own = v.unlitPlacements ? { castShadows: false } : {};
    const floor = { mesh: 0, materials: [0], position: [0, -0.1, 0] as [number, number, number] };
    const statics = (first: number) => [
      { mesh: 1, materials: [first], position: [-6, 1, 0] as [number, number, number], ...own },
      { mesh: 1, materials: [first], position: [-2, 1, 0] as [number, number, number], ...own },
      { mesh: 2, materials: [first + 1], position: [2, 1.2, 0] as [number, number, number], ...own },
    ];
    const scene = await engine.createScene({
      meshes: [geometry('floor', box(20, 0.2, 10)), geometry('post', box(1, 0.5, 1)), geometry('plate', box(2.4, 0.1, 2.4))],
      textures: [{ name: 'holes', usage: 'color', colorSpace: 'srgb', image: await holes() }],
      materials: [{ name: 'floor', color: [0.8, 0.8, 0.8], roughness: 1 }, ...(v.edit ? [] : casters)],
      statics: [floor, ...(v.edit ? [] : statics(1))],
      lights: [{ kind: 'directional', direction: [0.5, -1, 0.3], color: [1, 1, 1], intensity: 2.5, castShadows: true, shadow: { cascades: 1, distance: 40 } }],
    }, { ambient: { intensity: 0.15 }, editable: v.edit === true, ...(v.hook ? { hooks: [{ name, ...v.hook }] } : {}) });
    // The culling goes with its scene.
    if (v.occlusion) await createOcclusionCulling(scene);
    if (v.edit) {
      const edit = scene.edit();
      const first = edit.addMaterials(casters);
      edit.addStatics(statics(first));
      await edit.commit();
    }
    scene.add(1, { position: [6, 1, 0], materials: [1], ...own });
    const draw = () => { engine.frame(scene, camera, now += 1000 / 60); errors += engine.stats.gpuErrors; };
    draw();
    const first = readCanvas(canvas);
    for (let i = 0; i < 7; i++) draw();
    const later = readCanvas(canvas);
    scene.destroy();
    return [first, later];
  };

  const plain = await shot({});
  const bare = await shot({ unlitPlacements: true });
  const shadow = diffImages(plain[1], bare[1], W, 6).pixels;
  check('the casters shadow the floor', shadow > 500, { pixels: shadow });
  const same = (name: string, got: [Uint8ClampedArray, Uint8ClampedArray], want: [Uint8ClampedArray, Uint8ClampedArray]) => {
    for (const [i, when] of ['first frame', 'eighth frame'].entries()) {
      const d = diffImages(got[i], want[i], W, 2);
      check(`${name}, ${when}`, d.pixels === 0, { pixels: d.pixels, max: d.maxDiff, at: d.at });
    }
  };

  const said: string[] = [];
  for (const v of [{ label: '', base: {} }, { label: 'occlusion culling: ', base: { occlusion: true } }, { label: 'added by an edit: ', base: { edit: true } }]) {
    warnings.length = 0;
    same(`${v.label}a surface hook that says nothing casts as plain materials do`, await shot({ ...v.base, hook: { wgsl: SURFACE } }), plain);
    same(`${v.label}castShadows false casts nothing`, await shot({ ...v.base, hook: { wgsl: SURFACE, castShadows: false } }), bare);
    check(`${v.label}no warning for hooks that move nothing`, !warnings.some(w => /castShadows/.test(w)), { said: warnings.join(' | ') });
    same(`${v.label}a vertex hook with castShadows casts`, await shot({ ...v.base, hook: { wgsl: VERTEX, maxDisplacement: 0, castShadows: true } }), plain);
    same(`${v.label}a vertex hook that says nothing casts nothing`, await shot({ ...v.base, hook: { wgsl: VERTEX, maxDisplacement: 0 } }), bare);
    said.push(...warnings.filter(w => /castShadows/.test(w)));
  }
  // Once a hook for the engine's life, however many scenes and edits draw with it.
  check('the vertex hook that says nothing is named once', said.length === 1, { said: said.join(' | ') });
  check('no GPU errors', errors === 0, { errors });
  engine.destroy();

  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
