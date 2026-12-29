// createOutline (zorzajs/editing) on a GPU, by readback. The mask each case expects is computed here on the CPU: the box, quad and
// morphed or skinned corners projected with the camera's own matrix, and the ring around it by the documented rule
// (a pixel outside the mask with a mask pixel closer than width + 0.5). The pure outline colour is read back and must
// lie within one pixel of that ring, both ways: no drawn pixel farther than one from it, none of it farther than one
// from a drawn pixel.
// node tools/build.ts && node tools/shot.ts --page examples/outline-check/index.html --url-params "backend=webgl2"
import {
  addMany, createEngine, lookAt, type Camera, type Engine, type Scene, type SceneContent,
  type SceneOptions,
} from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { createOutline, type Outline, type OutlineSet } from '../../src/scene/editing.ts';
import { contactLighting } from '../../src/materials/interior.ts';
import { createWaters } from '../../src/water/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
let width = 320, height = 240;
const LINE = 3;

type V3 = [number, number, number];
type P2 = [number, number];

/** A box from lo to hi, faces counter-clockwise from outside. */
function box(name: string, lo: V3, hi: V3, material: number, extra: { joints?: boolean } = {}) {
  const positions: number[] = [], indices: number[] = [];
  for (let axis = 0; axis < 3; axis++) for (const side of [0, 1]) {
    const u = (axis + 1) % 3, v = (axis + 2) % 3, at = positions.length / 3;
    for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      const p = [0, 0, 0];
      p[axis] = side ? hi[axis] : lo[axis]; p[u] = a ? hi[u] : lo[u]; p[v] = b ? hi[v] : lo[v];
      positions.push(...p);
    }
    indices.push(...(side ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]).map((i) => at + i));
  }
  const count = positions.length / 3;
  return buildMesh({
    name, material, positions, indices,
    ...(extra.joints ? { joints: new Array(count * 4).fill(0), weights: Array.from({ length: count * 4 }, (_, i) => i % 4 === 0 ? 1 : 0) } : {}),
  });
}
const corners = (lo: V3, hi: V3): V3[] => Array.from({ length: 8 }, (_, i) => [i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]]);
const DOOR_LO: V3 = [-0.6, 0, -0.08], DOOR_HI: V3 = [0.6, 2, 0.08];

/** A point through the camera's unjittered view-projection, to pixels from the top left of a w × h rectangle. */
function project(camera: Camera, p: V3, w: number, h: number): P2 {
  const m = camera.viewProj;
  const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const q = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  return [(x / q + 1) / 2 * w, (1 - y / q) / 2 * h];
}

/** The convex hull of the points (the silhouette of a convex solid wholly in front of the camera). */
function hull(points: P2[]): P2[] {
  const s = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: P2, a: P2, b: P2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list: P2[]) => {
    const out: P2[] = [];
    for (const p of list) { while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop(); out.push(p); }
    out.pop();
    return out;
  };
  return [...half(s), ...half([...s].reverse())];
}
const inside = (poly: P2[], x: number, y: number): boolean => {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const s = Math.sign((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]));
    if (s !== 0) { if (sign !== 0 && s !== sign) return false; sign = s; }
  }
  return true;
};

interface Rect { x: number; y: number; w: number; h: number }
type Mask = Uint8Array;

/** The mask of shapes (each a convex silhouette, holes taken out) in a view rectangle of the canvas. */
function maskOf(shapes: { solid: P2[]; hole?: P2[] }[], rect: Rect, into: Mask = new Uint8Array(width * height)): Mask {
  for (let y = 0; y < rect.h; y++) for (let x = 0; x < rect.w; x++) {
    for (const s of shapes) if (inside(s.solid, x + 0.5, y + 0.5) && !(s.hole && inside(s.hole, x + 0.5, y + 0.5))) into[(y + rect.y) * width + x + rect.x] = 1;
  }
  return into;
}
function dilate(mask: Mask, radius: number, test: (dx: number, dy: number) => boolean): Mask {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (mask[y * width + x] === 0) continue;
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
      const px = x + dx, py = y + dy;
      if (px >= 0 && py >= 0 && px < width && py < height && test(dx, dy)) out[py * width + px] = 1;
    }
  }
  return out;
}
const square = () => true;
function ringOf(mask: Mask, line = LINE): Mask {
  const out = dilate(mask, line + 1, (dx, dy) => dx * dx + dy * dy < (line + 0.5) ** 2);
  for (let i = 0; i < out.length; i++) if (mask[i]) out[i] = 0;
  return out;
}

/** Pixels of the exact outline colour (magenta). */
function drawn(pixels: Uint8ClampedArray): Mask {
  const out = new Uint8Array(width * height);
  for (let i = 0; i < out.length; i++) out[i] = pixels[i * 4] >= 253 && pixels[i * 4 + 1] <= 2 && pixels[i * 4 + 2] >= 253 ? 1 : 0;
  return out;
}

interface Ring { expected: number; drawn: number; stray: number; missing: number }
function compare(expected: Mask, got: Mask): Ring {
  const e = dilate(expected, 1, square), g = dilate(got, 1, square);
  const r: Ring = { expected: 0, drawn: 0, stray: 0, missing: 0 };
  for (let i = 0; i < e.length; i++) {
    if (expected[i]) { r.expected++; if (!g[i]) r.missing++; }
    if (got[i]) { r.drawn++; if (!e[i]) r.stray++; }
  }
  return r;
}
const clean = (engine: Engine): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;

function ringCheck(name: string, engine: Engine, pixels: Uint8ClampedArray, mask: Mask): void {
  const r = compare(ringOf(mask), drawn(pixels));
  check(name, r.expected > 100 && r.stray === 0 && r.missing === 0 && clean(engine),
    { ...r, gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles });
}

const grey = [{ name: 'door', unlit: true, color: [0.35, 0.35, 0.35] as V3 }, { name: 'floor', unlit: true, color: [0.1, 0.12, 0.1] as V3 },
  { name: 'wall', unlit: true, color: [0.05, 0.2, 0.3] as V3 }];

/** A 64 × 64 white texture with a transparent square in its middle. */
function holed(): ImageData {
  const image = new ImageData(64, 64);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) image.data.set([90, 90, 90, x >= 16 && x < 48 && y >= 16 && y < 48 ? 0 : 255], (y * 64 + x) * 4);
  return image;
}

/** A box with one morph target that doubles its height: positions only, snorm16 of the scale. */
function morphBox(name: string): ReturnType<typeof box> {
  const mesh = box(name, [-0.4, 0, -0.4], [0.4, 0.5, 0.4], 0);
  const lo: number[] = [];
  // The corner order of box(): the deltas lift every vertex whose height is the top.
  const heights: number[] = [];
  for (let axis = 0; axis < 3; axis++) for (const side of [0, 1]) for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
    const u = (axis + 1) % 3, v = (axis + 2) % 3, p = [0, 0, 0];
    p[axis] = side; p[u] = a; p[v] = b;
    heights.push(p[1]);
  }
  const deltas = new Int16Array(heights.length * 4);
  heights.forEach((h, i) => { deltas[i * 4 + 1] = h * 32767; });
  lo.push(...Array.from(mesh.aabbMin));
  return {
    ...mesh,
    morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(deltas.buffer), scales: [0.5, 0, 0], weights: [0] },
    boundsMin: lo, boundsMax: [0.4, 1, 0.4],
  };
}

const content = (): SceneContent => ({
  textures: [{ name: 'holed', image: holed(), usage: 'color' }],
  materials: [...grey, { name: 'leaves', unlit: true, colorTexture: 0, alphaMode: 'mask', doubleSided: true }],
  meshes: [
    // The door is selected as a static too, which takes its picking copy.
    { ...box('door', DOOR_LO, DOOR_HI, 0), pick: true }, box('floor', [-4, -0.6, -4], [4, -0.4, 4], 1), box('wall', [-1.6, -0.4, -0.1], [0, 2.6, 0.1], 2),
    buildMesh({ name: 'card', material: 3, positions: [-0.8, 0, 0, 0.8, 0, 0, 0.8, 1.6, 0, -0.8, 1.6, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] }),
    box('arm', [0, -0.15, -0.15], [1.2, 0.15, 0.15], 0, { joints: true }),
    morphBox('bulb'),
  ],
  statics: [{ mesh: 1 }],
});

const options: SceneOptions = { keepMergedSources: true };

async function makeEngine(): Promise<{ engine: Engine; canvas: HTMLCanvasElement }> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
  return { engine, canvas };
}

let time = 0;
function draw(engine: Engine, canvas: HTMLCanvasElement, scene: Scene, camera: Camera, frames = 2): Uint8ClampedArray {
  for (let i = 0; i < frames; i++) engine.frame(scene, camera, time += 16);
  return readCanvas(canvas);
}

const DOOR_AT: V3 = [0.3, -0.4, 0];
const at = (p: V3, o: V3): V3 => [p[0] + o[0], p[1] + o[1], p[2] + o[2]];
const doorShape = (camera: Camera, w = width, h = height, o: V3 = DOOR_AT) => ({ solid: hull(corners(DOOR_LO, DOOR_HI).map((p) => project(camera, at(p, o), w, h))) });
const full = (): Rect => ({ x: 0, y: 0, w: width, h: height });

const view = (engine: Engine): Camera => {
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(camera, 1.8, 1.9, 4.2, 0, 0.6, 0);
  return camera;
};

async function setUp(engine: Engine, sceneOptions: SceneOptions = options, source = content()): Promise<{ scene: Scene; outline: Outline; set: OutlineSet }> {
  const scene = await engine.createScene(source, sceneOptions);
  const outline = await createOutline(scene);
  const set = outline.createSet({ color: [1, 0, 1], width: LINE, occluded: 1 });
  return { scene, outline, set };
}

/** The door through every change a view meets: camera cut, resize, temporal antialiasing, deselection. */
async function door(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const camera = view(engine);
  const scene = await engine.createScene(content(), options);
  const object = scene.add(0, { position: DOOR_AT });
  const plain = draw(engine, canvas, scene, camera, 3);
  const bytes = engine.stats.targetBytes;
  const outline = await createOutline(scene);
  const set = outline.createSet({ color: [1, 0, 1], width: LINE, occluded: 0.35 });
  set.add(object);
  let pixels = draw(engine, canvas, scene, camera);
  const mask = maskOf([doorShape(camera)], full());
  ringCheck('door ring', engine, pixels, mask);
  // Nothing but the ring's pixels may change.
  const allowed = dilate(ringOf(mask), 1, square);
  let elsewhere = 0;
  for (let i = 0; i < allowed.length; i++) {
    if (!allowed[i] && (pixels[i * 4] !== plain[i * 4] || pixels[i * 4 + 1] !== plain[i * 4 + 1] || pixels[i * 4 + 2] !== plain[i * 4 + 2])) elsewhere++;
  }
  check('nothing else changes', elsewhere === 0, { elsewhere });

  // The first frame after a cut.
  lookAt(camera, -2.6, 1.2, 3.4, 0.2, 0.7, 0);
  engine.cut();
  pixels = draw(engine, canvas, scene, camera, 1);
  ringCheck('after a camera cut, first frame', engine, pixels, maskOf([doorShape(camera)], full()));

  width = 400; height = 260;
  canvas.width = width; canvas.height = height;
  pixels = draw(engine, canvas, scene, camera, 1);
  ringCheck('after a resize, first frame', engine, pixels, maskOf([doorShape(camera)], full()));
  width = 320; height = 240;
  canvas.width = width; canvas.height = height;
  draw(engine, canvas, scene, camera);

  engine.post.renderScale = 0.5;
  pixels = draw(engine, canvas, scene, camera);
  ringCheck('render scale 0.5: the ring is in output pixels', engine, pixels, maskOf([doorShape(camera)], full()));
  check('the scene is drawn at half size', engine.stats.renderScale === 0.5, { renderScale: engine.stats.renderScale });
  engine.post.renderScale = 1;

  engine.post.taa = true;
  pixels = draw(engine, canvas, scene, camera, 12);
  const first = drawn(pixels);
  ringCheck('temporal antialiasing', engine, pixels, maskOf([doorShape(camera)], full()));
  const second = drawn(draw(engine, canvas, scene, camera, 1));
  let changed = 0;
  for (let i = 0; i < first.length; i++) if (first[i] !== second[i]) changed++;
  check('outline does not move with the jitter', changed === 0, { changed });
  // Moved with history: the ring is where the door is now, not where it was.
  object.position.set(DOOR_AT[0] - 0.8, DOOR_AT[1], DOOR_AT[2]);
  pixels = draw(engine, canvas, scene, camera, 1);
  ringCheck('temporal antialiasing, the frame the door moved', engine, pixels, maskOf([doorShape(camera, width, height, [-0.5, -0.4, 0])], full()));
  object.position.set(...DOOR_AT);
  engine.post.taa = false;

  set.clear();
  pixels = draw(engine, canvas, scene, camera, 3);
  const left = drawn(pixels).reduce((a, b) => a + b, 0);
  check('deselected', left === 0 && clean(engine), { left, targetBytes: engine.stats.targetBytes, before: bytes });
  outline.destroy();
  draw(engine, canvas, scene, camera);
  check('targets released', engine.stats.targetBytes - bytes <= (backend === 'webgl2' ? 0 : width * height * 4),
    { after: engine.stats.targetBytes, before: bytes });
  scene.destroy();
}

/** Alpha test, skinning, morphing, a block instance and a static. */
async function kinds(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(camera, 0, 0.8, 4.5, 0, 0.6, 0);
  const { scene, set } = await setUp(engine, options, { ...content(), statics: [{ mesh: 1 }, { mesh: 0, position: [-1.2, -0.2, -0.5] }] });
  const card = scene.add(3, { position: [0.4, 0, 0] });
  set.add(card);
  let pixels = draw(engine, canvas, scene, camera);
  const quad = (lo: P2, hi: P2): P2[] => hull([[lo[0], lo[1]], [hi[0], lo[1]], [hi[0], hi[1]], [lo[0], hi[1]]]
    .map(([x, y]) => project(camera, [x + 0.4, y, 0], width, height)));
  ringCheck('alpha test: the hole is outlined inside', engine, pixels, maskOf([{ solid: quad([-0.8, 0], [0.8, 1.6]), hole: quad([-0.4, 0.4], [0.4, 1.2]) }], full()));
  card.remove();

  const joint = scene.allocateJoints(1);
  const angle = 0.9, c = Math.cos(angle), s = Math.sin(angle);
  scene.joints.set([c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0], joint * 12);
  scene.markJoints(joint, 1);
  const arm = scene.add(4, { position: [-0.3, 0.3, 0], jointOffset: joint });
  set.select(arm);
  pixels = draw(engine, canvas, scene, camera);
  const bent = corners([0, -0.15, -0.15], [1.2, 0.15, 0.15]).map(([x, y, z]) => project(camera, [x * c - y * s - 0.3, x * s + y * c + 0.3, z], width, height));
  ringCheck('skinned: the outline follows the joint', engine, pixels, maskOf([{ solid: hull(bent) }], full()));
  arm.remove();

  const bulb = scene.add(5, { position: [0.2, 0.1, 0], morphWeights: [1] });
  set.select(bulb);
  pixels = draw(engine, canvas, scene, camera);
  const tall = corners([-0.2, 0.1, -0.4], [0.6, 1.1, 0.4]).map((p) => project(camera, p, width, height));
  ringCheck('morphed: the outline follows the weight', engine, pixels, maskOf([{ solid: hull(tall) }], full()));
  bulb.remove();

  const block = addMany(scene, 0, 3);
  for (let i = 0; i < 3; i++) block.transforms.set([(i - 1) * 1.4, -0.4, 0, 1, 0, 0, 0, 1], i * 8);
  block.changed();
  set.select({ block, index: 2 });
  pixels = draw(engine, canvas, scene, camera);
  ringCheck('one instance of addMany', engine, pixels, maskOf([doorShape(camera, width, height, [1.4, -0.4, 0])], full()));
  block.remove();

  set.select({ staticIndex: 1 });
  pixels = draw(engine, canvas, scene, camera);
  ringCheck('a static placement', engine, pixels, maskOf([doorShape(camera, width, height, [-1.2, -0.2, -0.5])], full()));
  scene.destroy();
}

/** A stretched and a mirrored mesh, a group, and a mesh a vertex hook moves. */
async function shapes(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(camera, 0, 1.2, 6, 0, 0.8, 0);
  const lift = {
    name: 'lift', params: { up: 'f32' as const }, maxDisplacement: 1,
    wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
      return VertexHookOut(v.position + vec3f(0.0, v.params.up, 0.0), v.normal, v.tangent);
    }`,
  };
  const source = content();
  // Longer to one side, so a mirrored one lands elsewhere.
  const LO: V3 = [0, -0.15, -0.15], HI: V3 = [1.2, 0.15, 0.15];
  const { scene, set } = await setUp(engine, { ...options, hooks: [lift], groups: true }, {
    ...source,
    materials: [...source.materials!, { name: 'lifted', unlit: true, color: [0.35, 0.35, 0.35] as V3, hook: 'lift', hookParams: { up: 0.6 } }],
    meshes: [...source.meshes, { ...box('bar', LO, HI, 0), stretch: true }, box('lifted', DOOR_LO, DOOR_HI, 4)],
  });
  const bar = (scale: V3, p: V3) => ({ solid: hull(corners(LO, HI).map(([x, y, z]) => project(camera, [x * scale[0] + p[0], y * scale[1] + p[1], z * scale[2] + p[2]], width, height))) });
  for (const [name, scale] of [['a stretched mesh', [1.6, 3, 1]], ['a mirrored mesh', [-1, 2, 1]]] as [string, V3][]) {
    const object = scene.add(6, { position: [0.1, 0.8, 0], scale });
    set.select(object);
    const pixels = draw(engine, canvas, scene, camera);
    ringCheck(name, engine, pixels, maskOf([bar(scale, [0.1, 0.8, 0])], full()));
    object.remove();
  }

  const group = scene.createGroup();
  const left = scene.add(0, { position: [-1.3, -0.3, 0] }), right = scene.add(0, { position: [1.3, -0.3, 0] });
  group.add(left);
  group.add(right);
  set.select(group);
  let pixels = draw(engine, canvas, scene, camera);
  ringCheck('a group', engine, pixels, maskOf([doorShape(camera, width, height, [-1.3, -0.3, 0]), doorShape(camera, width, height, [1.3, -0.3, 0])], full()));
  left.remove();
  right.remove();

  const lifted = scene.add(7, { position: [0, -0.3, 0] });
  set.select(lifted);
  pixels = draw(engine, canvas, scene, camera);
  ringCheck('a vertex hook: the outline follows what it moves', engine, pixels, maskOf([doorShape(camera, width, height, [0, 0.3, 0])], full()));
  scene.destroy();
}

/** A wall in front of the door's left part: the three settings of occluded. */
async function occlusion(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const camera = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(camera, 0, 1, 5, 0, 0.8, 0);
  await hidden(engine, canvas, camera, '');
  const ortho = engine.createCamera({ projection: 'orthographic', height: 3.6, position: [0, 1.6, 5], target: [0, 0.8, 0] });
  await hidden(engine, canvas, ortho, 'orthographic: ');
  engine.post.renderScale = 0.5;
  await hidden(engine, canvas, camera, 'render scale 0.5: ');
  engine.post.renderScale = 1;
}

async function hidden(engine: Engine, canvas: HTMLCanvasElement, camera: Camera, label: string): Promise<void> {
  const { scene, set } = await setUp(engine);
  const object = scene.add(0, { position: DOOR_AT });
  scene.add(2, { position: [0.3, 0, 1] });
  // A frame first: the engine writes the camera's matrices, which the expected shapes are projected with.
  draw(engine, canvas, scene, camera);
  const mask = maskOf([doorShape(camera)], full()), ring = ringOf(mask);
  const wall = maskOf([{ solid: hull(corners([-1.3, -0.4, 0.9], [0.3, 2.6, 1.1]).map((p) => project(camera, p, width, height))) }], full());
  // Ring pixels well over the wall, and well clear of it.
  const grown = dilate(wall, LINE + 2, square), shrunk = maskOf([], full());
  const outsideWall = new Uint8Array(wall.map((v) => v ? 0 : 1));
  const nearEdge = dilate(outsideWall, LINE + 2, square);
  for (let i = 0; i < wall.length; i++) shrunk[i] = wall[i] && !nearEdge[i] ? 1 : 0;
  const results: Record<string, { hiddenPure: number; hiddenTinted: number; hidden: number; visibleMissing: number; drawn: number; gpuErrors: number }> = {};
  set.clear();
  const plain = draw(engine, canvas, scene, camera);
  set.add(object);
  for (const occluded of [1, 0.35, 0]) {
    set.occluded = occluded;
    const pixels = draw(engine, canvas, scene, camera), got = dilate(drawn(pixels), 1, square);
    const r = { hiddenPure: 0, hiddenTinted: 0, hidden: 0, visibleMissing: 0 };
    const pure = drawn(pixels);
    for (let i = 0; i < ring.length; i++) {
      if (ring[i] && shrunk[i]) {
        r.hidden++;
        if (pure[i]) r.hiddenPure++;
        else if (pixels[i * 4] > plain[i * 4] + 20 && pixels[i * 4 + 2] > plain[i * 4 + 2]) r.hiddenTinted++;
      }
      if (ring[i] && !grown[i] && !got[i]) r.visibleMissing++;
    }
    results[occluded] = { ...r, drawn: pure.reduce((x, y) => x + y, 0), gpuErrors: engine.stats.gpuErrors };
  }
  const a = results[1], b = results[0.35], c = results[0];
  check(`${label}occluded 1: hidden parts as the rest`, a.hidden > 50 && a.hiddenPure === a.hidden && a.visibleMissing === 0 && clean(engine), a);
  check(`${label}occluded 0.35: hidden parts dimmer`, b.hiddenPure === 0 && b.hiddenTinted >= b.hidden * 0.95 && b.visibleMissing === 0, b);
  check(`${label}occluded 0: hidden parts not drawn`, c.hiddenPure === 0 && c.hiddenTinted === 0 && c.visibleMissing === 0, c);
  object.visible = false;
  const gone = drawn(draw(engine, canvas, scene, camera)).reduce((x, y) => x + y, 0);
  check(`${label}a hidden object has no outline`, gone === 0, { gone });
  scene.destroy();
}

/** The door standing in water with contact lighting on: both stay visible, and the ring stays on the door. */
async function water(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const camera = view(engine);
  const params = { contact: [14, 1.2, 1.6, 0] };
  const picture = async (wet: boolean, lit: boolean, outlined: boolean) => {
    const source = content();
    const scene = await engine.createScene(source,
      { ...options, ...(lit ? { screen: contactLighting(), screenParams: params } : {}) });
    if (wet) await createWaters(scene, [{ bounds: [-4, -4, 4, 4], height: 0, waves: 0, reflectance: 0.5 }]);
    const object = scene.add(0, { position: DOOR_AT });
    if (outlined) {
      const set = (await createOutline(scene)).createSet({ color: [1, 0, 1], width: LINE, occluded: 1 });
      set.add(object);
    }
    const pixels = draw(engine, canvas, scene, camera, 4);
    scene.destroy();
    return pixels;
  };
  const dry = await picture(false, true, false), flat = await picture(true, false, false), both = await picture(true, true, false);
  const pixels = await picture(true, true, true), again = await picture(true, true, false);
  const waterShows = diffImages(dry, both, width, 6).pixels, contactShows = diffImages(flat, both, width, 6).pixels;
  check('water and contact lighting visible', waterShows > 3000 && contactShows > 200, { waterShows, contactShows });
  const mask = maskOf([doorShape(camera)], full());
  ringCheck('door in water with contact lighting', engine, pixels, mask);
  const allowed = dilate(ringOf(mask), 1, square);
  // Away from the ring, the outlined picture differs from the plain one no more than two plain ones do from each other.
  const away = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
    let n = 0;
    for (let i = 0; i < allowed.length; i++) {
      if (!allowed[i] && Math.max(Math.abs(a[i * 4] - b[i * 4]), Math.abs(a[i * 4 + 1] - b[i * 4 + 1]), Math.abs(a[i * 4 + 2] - b[i * 4 + 2])) > 6) n++;
    }
    return n;
  };
  const elsewhere = away(pixels, both), baseline = away(again, both);
  check('water and contact lighting unchanged by the outline', elsewhere <= baseline, { elsewhere, baseline });
  // Ahead of the engine's canvas, so a screenshot shows the outlined picture.
  const show = document.createElement('canvas');
  show.width = width; show.height = height;
  document.body.prepend(show);
  show.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
}

/** Two canvas views side by side (perspective and orthographic), each with its own mask bits, in both orders. */
async function split(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const half = width / 2;
  const source: SceneContent = { ...content(), statics: [{ mesh: 1 }] };
  const { scene, set } = await setUp(engine, options, source);
  const left = scene.add(0, { position: [-0.5, -0.4, 0], visibility: 1 }), right = scene.add(0, { position: [0.7, -0.4, 0], visibility: 2 });
  set.add(left);
  set.add(right);
  const persp = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(persp, 0, 1.2, 5, 0, 0.7, 0);
  const ortho = engine.createCamera({ projection: 'orthographic', height: 3.4, position: [2, 2, 5], target: [0, 0.6, 0] });
  const views = [{ camera: persp, rect: { x: 0, y: 0, width: half, height }, mask: 1 }, { camera: ortho, rect: { x: half, y: 0, width: half, height }, mask: 2 }];
  const pictures: Uint8ClampedArray[] = [];
  for (const order of [views, [views[1], views[0]]]) {
    const list = await engine.prepareViews(scene, order);
    for (let i = 0; i < 3; i++) engine.frameViews(scene, list, time += 16);
    pictures.push(readCanvas(canvas));
    list.release();
  }
  const mask = maskOf([doorShape(persp, half, height, [-0.5, -0.4, 0])], { x: 0, y: 0, w: half, h: height });
  maskOf([doorShape(ortho, half, height, [0.7, -0.4, 0])], { x: half, y: 0, w: half, h: height }, mask);
  ringCheck('split screen, perspective and orthographic, view masks', engine, pictures[0], mask);
  const d = diffImages(pictures[0], pictures[1], width, 0);
  check('split screen in both orders', d.pixels === 0, { ...d });
  scene.destroy();
}

/** A view into a texture (a portal) and the canvas view, in both orders. */
async function portal(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const target = { width: 128, height: 96 };
  if ((engine.caps.viewTargetMaxSize ?? 0) < target.width) { harness.stats.skipped = ['view target unavailable']; return; }
  const source = content();
  const panel = buildMesh({ name: 'panel', material: 4, positions: [-0.8, -0.6, 0, 0.8, -0.6, 0, 0.8, 0.6, 0, -0.8, 0.6, 0],
    indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] });
  const scene = await engine.createScene({
    ...source, textures: [...source.textures!, { name: 'destination', target, usage: 'color' }],
    materials: [...source.materials!, { name: 'portal', unlit: true, colorTexture: 1 }],
    meshes: [...source.meshes, panel], statics: [{ mesh: 1, visibility: 3 }, { mesh: 6, position: [-1.6, 1.4, 0], visibility: 2 }],
  }, { mergeStatics: false });
  const object = scene.add(0, { position: DOOR_AT, visibility: 3 });
  const set = (await createOutline(scene)).createSet({ color: [1, 0, 1], width: LINE, occluded: 1 });
  set.add(object);
  const inner = view(engine), outer = engine.createCamera({ near: 0.1, far: 40 });
  lookAt(outer, 0, 1.2, 5, 0, 0.7, 0);
  const views = [{ camera: inner, destination: 0, mask: 1 }, { camera: outer, mask: 2 }];
  const pictures: Uint8ClampedArray[] = [];
  // Where the canvas view samples the target, only the order that draws the target first is accepted.
  let refused = 0;
  for (const order of [views, [views[1], views[0]]]) {
    const list = await engine.prepareViews(scene, order).catch(() => null);
    if (list === null) { refused++; continue; }
    for (let i = 0; i < 3; i++) engine.frameViews(scene, list, time += 16);
    pictures.push(readCanvas(canvas));
    list.release();
  }
  harness.stats.portalOrdersRefused = refused;
  if (pictures.length === 1) pictures.push(pictures[0]);
  // The door has all visibility bits, so the canvas view (mask 2) draws and outlines it.
  ringCheck('portal and main view: the canvas ring', engine, pictures[0], maskOf([doorShape(outer)], full()));
  const d = diffImages(pictures[0], pictures[1], width, 1);
  check('portal and main view in both orders', d.pixels === 0, { ...d });
  scene.destroy();
}

/** An identity pass chain under the outline gives the picture without one (as screen-stack-check asks of chains). */
async function chain(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const camera = view(engine);
  const same = { name: 'same', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' };
  const take = { name: 'take', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return fromAt(c.uv).rgb; }' };
  const shown = { name: 'shown', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }' };
  const takeShown = { name: 'takeShown', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return fromAt(c.uv).rgb; }' };
  const picture = async (screen: SceneOptions['screen']) => {
    const { scene, set } = await setUp(engine, { ...options, ...(screen ? { screen } : {}) });
    set.add(scene.add(0, { position: DOOR_AT }));
    const pixels = draw(engine, canvas, scene, camera, 3);
    scene.destroy();
    return pixels;
  };
  const plain = await picture(undefined);
  const chained = await picture([
    { name: 'colour', hook: same, output: {} }, { name: 'back', hook: take, inputs: { from: 'colour' } },
    { name: 'display', hook: shown, output: {}, stage: 'after-output' }, { name: 'displayBack', hook: takeShown, inputs: { from: 'display' }, stage: 'after-output' },
  ]);
  const d = diffImages(plain, chained, width, 1);
  check('identity chain under the outline', d.pixels === 0 && drawn(plain).some((v) => v === 1) && clean(engine), { ...d });
}

async function run(): Promise<void> {
  const { engine, canvas } = await makeEngine();
  try {
    harness.stats.backend = engine.backend;
    const only = new URLSearchParams(location.search).get('only');
    for (const step of [door, kinds, shapes, occlusion, split, portal, chain, water]) if (only === null || only === step.name) await step(engine, canvas);
  } finally {
    harness.stats.checks = checks;
  }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch((error: unknown) => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
