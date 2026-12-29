// GPU check of MaterialDesc.bump (EXT_materials_bump): a quad with a height map that is a linear ramp, so the normal the
// extension asks for is one vector over the whole quad. Each case draws the quad with the height map, and the same quad
// without it whose vertex normals are that vector, worked out in the mesh's space as the extension defines it: the two
// frames must be equal within two 8-bit steps, under a light and a view that change them by much more.
// ?backend=webgl2 runs on WebGL 2.
//   node tools/build.ts && node tools/shot.ts --page examples/bump-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, TEXELS = 52;
const PARAMS = new URLSearchParams(location.search);
const BACKEND = PARAMS.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const BASE: MaterialDesc = { name: 'clay', color: [0.7, 0.5, 0.35], roughness: 0.45, metallic: 0 };
/** dh/du of the ramp between its first and last texel centres, for heights 0, 5/255, 10/255, …. */
const RAMP = (TEXELS * 5) / 255;

type Vec = readonly [number, number, number];
const unit = (a: Vec): Vec => { const l = Math.hypot(...a); return [a[0] / l, a[1] / l, a[2] / l]; };
const add = (a: Vec, b: Vec, s = 1): Vec => [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2]];
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** The quad's frame: it is turned by `tilt` about y in the mesh's own space; u runs along `east`, v along `south`. */
function frame(tilt: number): { east: Vec; south: Vec; normal: Vec } {
  const c = Math.cos(tilt), s = Math.sin(tilt);
  return { east: [c, 0, -s], south: [0, -1, 0], normal: [s, 0, c] };
}

interface Case {
  readonly tilt?: number;
  readonly scale?: Vec;
  /** A turn about y after the scale, radians. */
  readonly turn?: number;
  readonly factor: number;
  readonly space?: 'object' | 'world';
  /** The ramp runs along v, not u. */
  readonly down?: boolean;
  readonly secondSet?: boolean;
  /** A constant normal map's texel. */
  readonly map?: Vec;
  readonly back?: boolean;
}

/** The normal the extension asks for, in the mesh's space. */
function expected(k: Case): Vec {
  const { east, south, normal } = frame(k.tilt ?? 0), scale = k.scale ?? [1, 1, 1];
  const along = k.down ? south : east;
  // Object units from one end of the quad to the other along the ramp: 2; in the world, that edge scaled.
  const edge: Vec = [along[0] * scale[0] * 2, along[1] * scale[1] * 2, along[2] * scale[2] * 2];
  let tilted: Vec;
  if (k.space === 'world') {
    // In the world the surface gradient is along the scaled edge; back to the mesh's space by the transpose of the scale.
    const n = unit([normal[0] / scale[0], normal[1] / scale[1], normal[2] / scale[2]]);
    const length = Math.hypot(...edge), slope = (k.factor * RAMP) / length;
    const world = unit(add(n, unit(edge), -slope));
    tilted = unit([world[0] * scale[0], world[1] * scale[1], world[2] * scale[2]]);
  } else {
    tilted = unit(add(normal, along, -(k.factor * RAMP) / 2));
  }
  if (k.map === undefined) return tilted;
  // Reoriented normal mapping: the bump normal turned by the turn that takes the surface normal to the mapped one.
  const [x, y, z] = [k.map[0] / 127.5 - 1, k.map[1] / 127.5 - 1, 0];
  const up: Vec = [-south[0], -south[1], -south[2]];
  const mapped = unit(add(add([east[0] * x, east[1] * x, east[2] * x], up, y), normal, Math.sqrt(Math.max(0, 1 - x * x - y * y - z))));
  const t = add(mapped, normal), u = add([-tilted[0], -tilted[1], -tilted[2]], normal, 2 * dot(tilted, normal));
  return unit(add([-u[0], -u[1], -u[2]], t, dot(t, u) / dot(t, normal)));
}

const texture = (name: string, usage: 'orm' | 'normal', width: number, height: number, texel: (x: number, y: number) => readonly number[]) => ({
  name, usage, mipmaps: false,
  image: { width, height, data: Uint8Array.from(Array.from({ length: width * height }, (_, i) => texel(i % width, Math.floor(i / width))).flat()) },
});

function content(k: Case, bumped: boolean, extra: Partial<MaterialDesc> = {}): SceneContent {
  const { east, south, normal } = frame(k.tilt ?? 0);
  const corners = [[-1, 1], [1, 1], [1, -1], [-1, -1]] as const; // (east, south) signs, counter-clockwise from the front
  const at = (a: number, b: number): Vec => [east[0] * a + south[0] * b, east[1] * a + south[1] * b, east[2] * a + south[2] * b];
  const uvs = corners.flatMap(([a, b]) => [(a + 1) / 2, (b + 1) / 2]);
  const own = bumped ? normal : expected(k);
  const quad = buildMesh({
    name: 'quad', positions: corners.flatMap(([a, b]) => at(a, b)), uvs, indices: [0, 2, 1, 0, 3, 2],
    normals: corners.flatMap(() => own),
  });
  // The second set exchanges u and v.
  const second = new Uint8Array(new Float32Array(corners.flatMap(([a, b]) => [(b + 1) / 2, (a + 1) / 2])).buffer);
  const sampler = { addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' } as const;
  // On the second set the ramp's axis is the other one.
  const rampDown = (k.down === true) !== (k.secondSet === true);
  const ramp = rampDown ? texture('ramp down', 'orm', 1, TEXELS, (_, y) => [y * 5, 0, 0, 255]) : texture('ramp', 'orm', TEXELS, 1, x => [x * 5, 0, 0, 255]);
  const half = (k.turn ?? 0) / 2;
  return {
    textures: [ramp, texture('one normal', 'normal', 1, 1, () => [k.map?.[0] ?? 128, k.map?.[1] ?? 128, 255, 255])],
    meshes: [k.secondSet ? { ...quad, secondaryUv: second } : quad],
    materials: [{
      ...BASE, doubleSided: true, ...(bumped && k.map !== undefined ? { normalTexture: 1 } : {}),
      ...(bumped ? { bump: { texture: 0, factor: k.factor, heightSpace: k.space, sampler }, ...(k.secondSet ? { secondaryUv: ['bump'] } : {}) } : {}),
      ...extra,
    }],
    statics: [{ mesh: 0, position: [0, 0, 0], rotation: [0, Math.sin(half), 0, Math.cos(half)], scale: k.scale ?? [1, 1, 1] }],
    lights: [{ kind: 'directional', direction: k.back ? [0.5, -0.3, 0.8] : [-0.6, -0.3, -0.75], color: [1, 1, 1], intensity: 3 }],
  } as unknown as SceneContent;
}

/** `world` with a wall behind its quad, and its sun casting shadows or not. */
function behind(world: SceneContent, castShadows: boolean): SceneContent {
  const wall = buildMesh({ name: 'wall', positions: [-4, -3, -1, 4, -3, -1, 4, 3, -1, -4, 3, -1], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: 1 });
  return {
    ...world, meshes: [...world.meshes, wall], materials: [...world.materials!, BASE],
    statics: [...world.statics!, { mesh: world.meshes.length, position: [0, 0, 0] }], lights: [{ ...world.lights![0]!, castShadows }],
  } as SceneContent;
}

interface Shot { pixels: Uint8ClampedArray; late: number; errors: number }

async function shot(world: SceneContent, back = false, merge = false): Promise<Shot> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { tier: 'medium', fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    const scene = await engine.createScene(world, { mergeStatics: merge });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, back ? -5 : 5, 0, 0, 0);
    engine.frame(scene, camera, 0);
    engine.frame(scene, camera, 250);
    const pixels = readCanvas(canvas);
    await new Promise(resolve => setTimeout(resolve, 100));
    engine.frame(scene, camera, 500);
    await new Promise(resolve => setTimeout(resolve, 100));
    const late = engine.stats.lateCompiles, errors = engine.stats.gpuErrors;
    scene.destroy();
    return { pixels, late, errors };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** The largest channel difference over the pixels well inside the quad of `a`: its outline and the ramp's ends left out. */
function inside(a: Shot, b: Shot): { worst: number; pixels: number } {
  const background = a.pixels[0];
  let worst = 0, pixels = 0;
  const R = 6;
  for (let y = R; y < H - R; y++) for (let x = R; x < W - R; x++) {
    const i = (y * W + x) * 4;
    const around = [i - R * 4, i + R * 4, i - R * W * 4, i + R * W * 4];
    if (around.some(j => a.pixels[j] === background) || around.some(j => b.pixels[j] === background)) continue;
    pixels++;
    for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(a.pixels[i + c] - b.pixels[i + c]));
  }
  return { worst, pixels };
}

async function main(): Promise<void> {
  const cases: [string, Case, boolean?][] = [
    ['object height, no scale', { factor: 0.6 }],
    ['object height, a tilted face scaled by axis', { tilt: 0.5, scale: [1.5, 1, 2.5], factor: 0.6 }],
    ['object height, scaled by axis and turned', { tilt: -0.4, scale: [1.3, 0.8, 2], turn: 0.35, factor: 0.5, down: true }],
    ['object height, mirrored', { tilt: 0.5, scale: [-1.5, 1, 2], factor: 0.6 }],
    ['object height under a uniform scale, statics merged', { tilt: 0.3, scale: [1.6, 1.6, 1.6], factor: 0.6 }, true],
    ['world height under a scale by axis', { tilt: 0.5, scale: [1.5, 1, 2.5], factor: 3, space: 'world' }],
    ['world height, statics merged', { scale: [1.6, 1.6, 1.6], factor: 1, space: 'world' }, true],
    ['a negative factor along v', { tilt: 0.2, factor: -0.6, down: true }],
    ['on the second UV set', { tilt: 0.3, factor: 0.6, secondSet: true }],
    ['with a normal map', { tilt: 0.2, factor: 0.6, map: [204, 128, 255] }],
    ['on the back of a double-sided face', { factor: 1.8, back: true }],
  ];
  const shots: Shot[] = [];
  for (const [name, k, merge] of cases) {
    const drawn = await shot(content(k, true), k.back, merge), reference = await shot(content(k, false), k.back, merge);
    const flat = await shot(content({ ...k, factor: 0, map: undefined }, false), k.back, merge);
    shots.push(drawn, reference);
    const d = inside(drawn, reference), moved = inside(reference, flat);
    check(`${name}: the frame is the reference's`, d.worst <= 2 && d.pixels > 2000 && moved.worst > 12, { ...d, moved: moved.worst });
  }
  const k: Case = { factor: 0.6 };
  const sheen = { sheen: { color: [0.4, 0.4, 0.4] as const }, clearcoat: { strength: 0.5 } };
  const both = await shot(content(k, true, sheen)), bare = await shot(content({ ...k, factor: 0 }, false, sheen));
  shots.push(both, bare);
  check('with sheen and a coat it still bends', diffImages(both.pixels, bare.pixels, W, 2).pixels > 2000, {});
  const occluded = await shot(content(k, true, { occlusion: { texture: 0, sampler: { addressModeU: 'clamp-to-edge' } } }));
  const lone = await shot(content(k, true));
  shots.push(occluded);
  check('beside a separate occlusion map', diffImages(occluded.pixels, lone.pixels, W, 2).pixels > 2000, {});
  // A height map or an occlusion map alone, on a caster in a shadow: the depth pass binds the material's plain group.
  for (const [name, world] of [
    ['a height map', content(k, true)],
    ['a separate occlusion map', content(k, false, { occlusion: { texture: 0, sampler: { addressModeU: 'clamp-to-edge' } } })],
  ] as const) {
    const shadowed = await shot(behind(world, true)), unshadowed = await shot(behind(world, false));
    shots.push(shadowed, unshadowed);
    const moved = diffImages(shadowed.pixels, unshadowed.pixels, W, 2).pixels;
    check(`${name} casts a shadow`, moved > 1000 && shadowed.errors === 0, { moved, errors: shadowed.errors });
  }
  check('no late compiles or GPU errors', shots.every(s => s.late === 0 && s.errors === 0), { errors: shots.map(s => s.errors).join(''), late: shots.map(s => s.late).join('') });
  let refusal = '';
  try {
    const world = content({ ...k, secondSet: true }, true) as unknown as { meshes: { secondaryUv?: unknown }[] };
    delete world.meshes[0].secondaryUv;
    await shot(world as unknown as SceneContent);
  } catch (e) {
    refusal = e instanceof Error ? e.message : String(e);
  }
  check('a mesh without the second set is refused', /material 0 needs the mesh's secondary UV stream/.test(refusal), { refusal });
  finishChecks();
  // tools/shot.ts waits for frames to pass.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? e.stack ?? e.message : String(e);
  harness.ready = true;
});
