// zorzajs/occlusion must never change the picture. Two engines draw the same scene, one without it and one with
// it, and every frame's canvas must be byte-identical, the first frame of the culling and the first after each change
// included: a jump with and without engine.cut(), a slit narrower than a pixel (at an odd size, so that one sample of a pixel may see through it), a door
// moved and removed, hooked materials, an object spawned, a lower render scale, temporal antialiasing, a view's cut, a background added and removed, glass that splits the main pass, sun shadows cast by hidden boxes (and the shadow maps themselves, texel by texel), two views
// taking turns, a resize to odd sizes, several commits in one frame, the culling made during play, remove(); with 4 samples (tier medium) and 1 (low). WebGL 2 draws the ordinary
// way and says so. The last check drops every instance on purpose, to show that the comparison sees a missing object.
import { createEngine, lookAt, type Tier } from '../../src/index.ts';
import { createOcclusionCulling, type OcclusionCulling } from '../../src/occlusion/index.ts';
import { createBackground } from '../../src/render/background.ts';
import { freezeCulling } from '../../src/devtools/index.ts';
import { moveShadow } from '../../src/scene/shadow-slots.ts';
import { compareShadowAtlases } from '../shared/shadow-atlas.ts';
import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

/** A square grid of holes, for the alpha-masked panel. */
async function holes(): Promise<ImageBitmap> {
  const size = 64, pixels = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    pixels.set([200, 200, 60, ((x >> 3) + (y >> 3)) % 2 ? 255 : 0], (y * size + x) * 4);
  }
  return createImageBitmap(new ImageData(pixels, size, size), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
}

/** A box whose middle lies `x` to the side of the mesh's origin. */
function cube(width = 1, height = 1, depth = 1, x = 0) {
  const shape = box(width, height, depth), positions = shape.positions.map((v, i) => (i % 3 === 0 ? v + x : v));
  return buildMesh({ name: `box ${width} ${height} ${depth} ${x}`, positions, indices: shape.indices, normals: shape.normals, uvs: shape.uvs });
}

const PALETTE: readonly [number, number, number][] = [[0.9, 0.1, 0.1], [0.1, 0.9, 0.1], [0.15, 0.25, 0.95], [0.9, 0.1, 0.9], [0.1, 0.9, 0.9]];
// Materials after the palette: floor, wall, mask, glass.
const FLOOR = PALETTE.length, WALL = FLOOR + 1, MASK = WALL + 1, GLASS = MASK + 1;

type Vec = [number, number, number];
type Boxes = { mesh: number; position: Vec; scale: Vec | number; materials: number[] }[];

function statics(): Boxes {
  const list: Boxes = [];
  const put = (position: Vec, scale: Vec | number, material: number) => list.push({ mesh: 0, position, scale, materials: [material] });
  put([0, -0.5, -20], [80, 1, 80], FLOOR);
  // A wall with a doorway from x = −1 to 1, and left of it a slit 4 cm wide at x = −5.
  put([-7.52, 2.5, -5], [4.96, 5, 0.4], WALL);
  put([-2.99, 2.5, -5], [3.98, 5, 0.4], WALL);
  put([5.5, 2.5, -5], [9, 5, 0.4], WALL);
  // Boxes behind the wall, seen only through the doorway, the slit and from above.
  for (let i = 0; i < 400; i++) {
    put([(i % 20) * 0.9 - 8.5, 0.3 + (i % 3) * 0.31, -7 - Math.floor(i / 20) * 1.1], 0.6, i % PALETTE.length);
  }
  // In front of the wall.
  for (let i = 0; i < 5; i++) put([i * 2 - 4, 0.4, -2.5], 0.8, i % PALETTE.length);
  put([7, 1.5, -2], [3, 3, 0.1], MASK);
  put([7, 0.5, -3.5], 1, 0);
  put([-4, 1.2, -1.2], [2, 2, 0.05], GLASS);
  // Mirrored, per-axis scaled: its mesh lies 3 m to one side of the origin and the mirror puts it on the other, in the
  // doorway, while the unmirrored box would be behind the wall.
  list.push({ mesh: 2, position: [3, 2.6, -6], scale: [-1, 0.5, 1], materials: [1] });
  return list;
}

/** `mirror`: a texture a camera draws into, shown on a panel that the camera's own mask leaves out. */
async function open(tier: Tier, occlusion: boolean, mirror = false, editable = false, lamps = false) {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 180;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  Object.assign(engine.post, { toneMapper: 'none', dither: 0, sharpen: 0, renderScale: 1, bloom: 0, dynamicResolution: false, autoExposure: false, depthOfField: false });
  const scene = await engine.createScene({
    // The door is a mesh of its own: an instance takes no unequal scale without SceneOptions.stretch.
    meshes: [cube(), cube(2, 5, 0.3), cube(0.8, 0.8, 0.8, 3)],
    textures: [
      { name: 'holes', usage: 'color', colorSpace: 'srgb', image: await holes() },
      ...(mirror ? [{ name: 'mirror', usage: 'color' as const, target: { width: 96, height: 64 } }] : []),
    ],
    materials: [
      // Hooked: the first colour and the wall by a surface hook (culled, the wall hiding), the second colour by a
      // vertex hook (drawn as without the culling), the mask by the surface hook (culled, hiding nothing).
      ...PALETTE.map((color, i) => ({ color, unlit: true, ...(i === 0 ? { hook: 'shade' } : i === 1 ? { hook: 'lift' } : {}) })),
      { color: [0.5, 0.5, 0.5], roughness: 0.9 }, { color: [0.7, 0.6, 0.5], roughness: 0.8, hook: 'shade' },
      { colorTexture: 0, alphaMode: 'mask' as const, alphaCutoff: 0.5, hook: 'shade' },
      { color: [0.8, 0.9, 1], roughness: 0, glass: { transmission: 1 } },
      ...(mirror ? [{ colorTexture: 1, unlit: true }] : []),
    ],
    statics: mirror ? [...statics(), { mesh: 0, position: [-3, 1.6, -1] as Vec, scale: [2.4, 1.6, 0.05] as Vec, materials: [GLASS + 1], visibility: 2 }] : statics(),
    lights: [
      { name: 'sun', kind: 'directional', direction: [0.4, -1, -0.5], color: [1, 1, 1], intensity: 2, castShadows: true, shadow: { cascades: 2, distance: 40 } },
      // Behind the wall, among boxes the camera in front of it does not see; `spare` takes the shadow over.
      ...(lamps ? [
        { name: 'lamp', kind: 'point' as const, position: [-2, 2.5, -10] as Vec, range: 9, color: [1, 0.8, 0.6] as Vec, intensity: 8, castShadows: true },
        { name: 'spare', kind: 'point' as const, position: [4, 2.5, -12] as Vec, range: 9, color: [0.6, 0.8, 1] as Vec, intensity: 8 },
      ] : []),
    ],
  }, {
    chunkSize: 6, mergeStatics: false, editable,
    hooks: [
      { name: 'shade', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.8; return o; }', castShadows: true },
      {
        name: 'lift', maxDisplacement: 0.4, castShadows: true,
        wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, 0.4, 0.0), v.normal, v.tangent); }',
      },
    ],
  });
  const culling: OcclusionCulling | null = occlusion ? await createOcclusionCulling(scene, { counters: true }) : null;
  scene.clearColor.fill(0.05);
  const camera = engine.createCamera({ fovY: Math.PI / 3, near: 0.05 });
  const second = engine.createCamera({ fovY: Math.PI / 3, near: 0.05 });
  let time = 0;
  return { engine, scene, culling, camera, second, canvas, tick: () => (time += 16), close: () => { engine.destroy(); canvas.remove(); } };
}

type Pose = readonly [Vec, Vec];

const FRONT: Pose = [[0.3, 1.6, 6], [0, 1.4, -5]];
const STEPS: readonly { name: string; pose: Pose; door?: 'shut' | 'open' | 'gone'; spawn?: boolean; size?: [number, number]; slit?: boolean; cut?: boolean; scale?: number }[] = [
  { name: 'the wall from the front, door shut', pose: FRONT, door: 'shut' },
  { name: 'door opens', pose: FRONT, door: 'open' },
  { name: 'door shuts', pose: FRONT, door: 'shut' },
  { name: 'door removed', pose: FRONT, door: 'gone' },
  { name: 'over the wall (jump, no cut)', pose: [[0, 14, 4], [0, 0, -16]] },
  { name: 'fast turn away', pose: [[0, 14, 4], [30, 0, 6]] },
  { name: 'and back', pose: FRONT },
  { name: 'a cut to over the wall', pose: [[0, 14, 4], [0, 0, -16]], cut: true },
  { name: 'a cut back', pose: FRONT, cut: true },
  { name: 'through the slit', pose: [[-5, 1.5, -0.5], [-5, 1.3, -10]] },
  { name: 'behind the wall', pose: [[0, 2, -30], [0, 1, -5]] },
  { name: 'spawned behind the wall', pose: FRONT, spawn: true },
  { name: 'seen from the side', pose: [[14, 2, -8], [0, 1, -8]] },
  { name: 'resized', pose: FRONT, size: [256, 144] },
  { name: 'a slit narrower than a pixel, odd size', pose: [[-5, 1.5, 20], [-5, 1.3, -10]], size: [321, 181], slit: true },
  { name: 'odd size, the wall from the front', pose: FRONT, size: [255, 143] },
  { name: 'resized back', pose: [[-2, 1.6, 5], [1, 1, -8]], size: [320, 180] },
  { name: 'at a lower render scale', pose: FRONT, scale: 0.7 },
  { name: 'at full scale again', pose: [[0, 2, 5], [-1, 1, -8]], scale: 1 },
];

function differing(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
  return n;
}

/** Rows where the middle column, on which the slit lies, differs from the wall beside it. */
function seenThrough(image: Uint8ClampedArray, width: number, height: number): number {
  let rows = 0;
  for (let y = height >> 2; y < height - (height >> 2); y++) {
    let differs = false;
    for (let x = (width >> 1) - 1; x <= (width >> 1) + 1; x++) {
      const at = (y * width + x) * 4, beside = (y * width + (width >> 1) - 6) * 4;
      if (Math.abs(image[at] - image[beside]) + Math.abs(image[at + 1] - image[beside + 1]) + Math.abs(image[at + 2] - image[beside + 2]) > 24) differs = true;
    }
    if (differs) rows++;
  }
  return rows;
}

async function run(tier: Tier, taa = false): Promise<void> {
  const off = await open(tier, false), on = await open(tier, true);
  const players = [off, on], label = taa ? `${tier} with temporal antialiasing` : tier;
  for (const p of players) p.engine.post.taa = taa;
  const doors = players.map(p => p.scene.add(1, { position: [0, 2.5, -5], material: WALL }));
  const draw = async (pose: Pose): Promise<[Uint8ClampedArray, Uint8ClampedArray]> => {
    await new Promise(requestAnimationFrame);
    const images = players.map((p) => {
      lookAt(p.camera, ...pose[0], ...pose[1]);
      p.engine.frame(p.scene, p.camera, p.tick());
      return readCanvas(p.canvas);
    });
    return images as [Uint8ClampedArray, Uint8ClampedArray];
  };
  // The culling's first frames: the one that makes the depth readable, then the first that culls, with no history.
  // Temporal antialiasing loads on its own time, so each engine's history starts at a frame of its own: its run waits
  // until both resolve and then cuts both, which starts the two histories together.
  if (taa) {
    for (let i = 0; i < 600 && !players.every(p => p.engine.stats.taa.historyFrames > 8); i++) await draw(FRONT);
    check(`${label}: both engines resolve temporally`, players.every(p => p.engine.stats.taa.historyFrames > 8), {
      history: players.map(p => p.engine.stats.taa.historyFrames).join(' '),
    });
    for (const p of players) p.engine.cut();
  }
  let first = 0;
  for (let i = 0; i < 4; i++) {
    const [a, b] = await draw(FRONT);
    first = Math.max(first, differing(a, b));
  }
  check(`${label}: the first frames: same picture`, first === 0, { differing: first });
  let hidden = 0, drawn = 0, outside = 0, near = 0;
  for (const step of STEPS) {
    players.forEach((p, i) => {
      const door = doors[i];
      if (step.door === 'open') door.position.x = 2.2;
      else if (step.door === 'shut') door.position.x = 0;
      else if (step.door === 'gone') door.remove();
      if (step.cut) p.engine.cut();
      if (step.scale !== undefined) p.engine.post.renderScale = step.scale;
      if (step.spawn) p.scene.add(0, { position: [0, 3, -9], scale: 2, material: 3 });
      if (step.size) { p.canvas.width = step.size[0]; p.canvas.height = step.size[1]; }
    });
    let worst = 0, through = 0;
    // The first frame of the change, then two more.
    for (let frame = 0; frame < 3; frame++) {
      const [a, b] = await draw(step.pose);
      worst = Math.max(worst, differing(a, b));
      if (step.slit) through = seenThrough(a, off.canvas.width, off.canvas.height);
    }
    if (step.slit) check(`${label}: ${step.name}: something shows through it`, through > 0, { rows: through });
    check(`${label}: ${step.name}: same picture`, worst === 0, { differing: worst });
    const s = on.culling!.stats;
    hidden = Math.max(hidden, s.hidden); drawn = Math.max(drawn, s.drawnEarly);
    outside = Math.max(outside, s.outside); near = Math.max(near, s.keptNear);
  }
  const state = on.culling!.stats;
  if (backend === 'webgl2') {
    check(`${label}: WebGL 2 says it draws the ordinary way`, !state.active && state.reason === 'webgl2', { reason: state.reason });
  } else {
    check(`${label}: instances were hidden and drawn early`, hidden > 100 && drawn > 0, { hidden, drawn, groups: state.groups });
    // The floor reaches behind the camera, so its box has no rectangle on the screen: it is kept, and the picture has it.
    check(`${label}: instances were outside the view, and kept at the near plane`, outside > 0 && near > 0, { outside, near });
  }

  // What the diagnostics are given: the records the late cull counted as hidden, once the picture stands still.
  if (backend === 'webgpu') {
    for (let i = 0; i < 8; i++) await draw(FRONT);
    const occluded = await on.culling!.readHidden();
    const listed = freezeCulling(on.scene, on.camera, { occluded }).rejected.filter(r => r.rejection.reason === 'occluded').length;
    check(`${label}: the hidden instances are read back and listed`, // The counters are of a frame a few back: under temporal antialiasing its jitter is another, and a box or two differ.
      occluded.length > 0 && Math.abs(occluded.length - state.hidden) <= (taa ? 4 : 0) && listed === occluded.length, {
      read: occluded.length, counted: state.hidden, listed,
    });
    // In a still picture each instance counts once: outside the view, hidden, or drawn in one of the two phases.
    const { admitted, drawnEarly, drawnLate } = state, counted = state.outside + state.hidden + drawnEarly + drawnLate;
    check(`${label}: the counters add up`, admitted > 0 && Math.abs(admitted - counted) <= (taa ? 4 : 0), {
      admitted, outside: state.outside, hidden: state.hidden, drawnEarly, drawnLate,
    });
    // The tier low draws below the canvas's size.
    const { renderWidth, renderHeight } = on.engine.stats, width = (renderWidth + 1) >> 1, height = (renderHeight + 1) >> 1;
    check(`${label}: the pyramid goes from half the drawn size to one cell`,
      state.pyramidWidth === width && state.pyramidHeight === height && state.pyramidLevels === 1 + Math.ceil(Math.log2(Math.max(width, height))), {
        width: state.pyramidWidth, height: state.pyramidHeight, levels: state.pyramidLevels,
      });
  }

  // A background is drawn in the main pass, over what the two phases left uncovered.
  const image = { width: 2, height: 2, data: Uint8Array.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]) };
  const backgrounds = await Promise.all(players.map(p => createBackground(p.scene, { image })));
  let behind = 0;
  for (let i = 0; i < 4; i++) { const [a, b] = await draw(FRONT); behind = Math.max(behind, differing(a, b)); }
  check(`${label}: with a background: same picture`, behind === 0, { differing: behind });
  for (const background of backgrounds) background.remove();

  // Two cameras sharing the canvas, one wider than the other, turning against each other.
  const lists = await Promise.all(players.map(p => p.engine.prepareViews(p.scene, [
    { camera: p.camera, rect: { x: 0, y: 0, width: 208, height: 180 } },
    { camera: p.second, rect: { x: 208, y: 0, width: 112, height: 180 } },
  ])));
  let worst = 0;
  for (let i = 0; i < 8; i++) {
    await new Promise(requestAnimationFrame);
    if (i === 5) lists.forEach(list => list.cut(1));
    const [a, b] = players.map((p, k) => {
      lookAt(p.camera, i % 2 ? -5 : 0, 1.6, 5, i % 2 ? -5 : 0, 1, -8);
      lookAt(p.second, i % 4 < 2 ? 0 : 6, 12, -35, 0, 0, -8);
      p.engine.frameViews(p.scene, lists[k], p.tick());
      return readCanvas(p.canvas);
    });
    worst = Math.max(worst, differing(a, b));
  }
  check(`${label}: two views: same picture`, worst === 0, { differing: worst });
  // The views' depth pyramids are of other sizes than the single camera's, which is not made anew.
  let back = 0;
  for (let i = 0; i < 4; i++) { const [a, b] = await draw(FRONT); back = Math.max(back, differing(a, b)); }
  check(`${label}: the single camera after two views: same picture`, back === 0, { differing: back });
  const errors = players.reduce((n, p) => n + p.engine.stats.gpuErrors + p.engine.stats.lateCompiles, 0);
  check(`${label}: no GPU errors or late compiles`, errors === 0, { errors });

  if (backend === 'webgpu') {
    const { culling } = on.culling as OcclusionCulling & { culling: { fault: { limit: number; row: number } } };
    // Records past one dimension of a dispatch are culled in rows: here rows of 2 groups, as past 4.2 million of them.
    for (let i = 0; i < 8; i++) await draw(FRONT);
    const inOneRow = on.culling!.stats.hidden;
    culling.fault.row = 2;
    let rows = 0;
    for (let i = 0; i < 8; i++) { const [a, b] = await draw(FRONT); rows = Math.max(rows, differing(a, b)); }
    check(`${label}: culled in rows of groups: same picture, as many hidden`,
      rows === 0 && inOneRow > 100 && Math.abs(on.culling!.stats.hidden - inOneRow) <= (taa ? 4 : 0), { differing: rows, hidden: on.culling!.stats.hidden, inOneRow });
    culling.fault.row = 65535;
    culling.fault.limit = 0;
    let caught = 0;
    for (let i = 0; i < 3; i++) { const [a, b] = await draw(FRONT); caught = Math.max(caught, differing(a, b)); }
    check(`${label}: a dropped instance would be seen`, caught > 100, { differing: caught });
    on.culling!.remove();
    // The dropped instances are in the one engine's temporal history; a cut drops both histories.
    if (taa) for (const p of players) p.engine.cut();
    let after = 0;
    for (let i = 0; i < 3; i++) { const [a, b] = await draw(FRONT); after = Math.max(after, differing(a, b)); }
    check(`${label}: after remove(): same picture`, after === 0 && on.culling!.stats.reason === 'removed', { differing: after });
  }
  off.close();
  on.close();
}

/**
 * A prepared list beside a view into a texture: the canvas views (one temporal, whose list moves the panel's material to
 * other programs after the culling was made; one with a mask) are culled, the texture's view is drawn whole.
 */
async function runMirror(tier: Tier): Promise<void> {
  const players = [await open(tier, false, true), await open(tier, true, true)], label = `${tier} beside a mirror`;
  const lists = await Promise.all(players.map(p => p.engine.prepareViews(p.scene, [
    { camera: p.second, destination: 0, mask: 1 },
    { camera: p.camera, temporalScale: 1, rect: { x: 0, y: 0, width: 160, height: 180 } },
    { camera: p.camera, rect: { x: 160, y: 0, width: 160, height: 180 }, mask: 1 },
  ])));
  let first = 0, worst = 0, hidden = 0;
  for (let i = 0; i < 40; i++) {
    await new Promise(requestAnimationFrame);
    if (i === 30) lists.forEach(list => list.cut(1));
    const [a, b] = players.map((p, k) => {
      const swing = Math.sin(i / 5);
      lookAt(p.camera, i === 30 ? -9 : swing * 3, 1.6, 6, 0, 1.4, -5);
      lookAt(p.second, swing * -6, 3, 4, 0, 1, -10);
      p.engine.frameViews(p.scene, lists[k], p.tick());
      return readCanvas(p.canvas);
    });
    const n = differing(a, b);
    if (i < 4) first = Math.max(first, n); else worst = Math.max(worst, n);
    hidden = Math.max(hidden, players[1].culling!.stats.hidden);
  }
  check(`${label}: the first frames: same picture`, first === 0, { differing: first });
  check(`${label}: moving views: same picture`, worst === 0, { differing: worst });
  if (backend === 'webgpu') check(`${label}: instances were hidden`, hidden > 50, { hidden });
  const errors = players.reduce((n, p) => n + p.engine.stats.gpuErrors + p.engine.stats.lateCompiles, 0);
  check(`${label}: no GPU errors or late compiles`, errors === 0, { errors });
  for (const list of lists) list.release();
  for (const p of players) p.close();
}

/**
 * From straight above next to nothing hides anything: the culling is put aside, counts now and then, and is taken up
 * again at the wall. No frame on the way may differ, under either turn.
 */
async function runIdle(tier: Tier): Promise<void> {
  const off = await open(tier, false), on = await open(tier, true);
  const label = `${tier} with little hidden`;
  let worst = 0;
  const until = async (pose: Pose, frames: number, done: () => boolean): Promise<number> => {
    let n = 0;
    while (n < frames && !done()) {
      await new Promise(requestAnimationFrame);
      const [a, b] = [off, on].map((p) => {
        // A little sway, so that a stale history or pyramid would have something to get wrong.
        lookAt(p.camera, pose[0][0] + Math.sin(n / 7), pose[0][1], pose[0][2], ...pose[1]);
        p.engine.frame(p.scene, p.camera, p.tick());
        return readCanvas(p.canvas);
      });
      worst = Math.max(worst, differing(a, b));
      n++;
    }
    return n;
  };
  const suspended = () => on.culling!.stats.suspended;
  const ABOVE: Pose = [[0, 45, -14], [0, 0, -15]];
  if (backend === 'webgpu') {
    const took = await until(ABOVE, 120, suspended);
    check(`${label}: put aside`, suspended(), { frames: took, hidden: on.culling!.stats.hidden });
    await until(ABOVE, 70, () => false);
    check(`${label}: stays aside from above`, suspended(), { hidden: on.culling!.stats.hidden });
    const back = await until(FRONT, 60, () => !suspended());
    check(`${label}: taken up at the wall`, !suspended() && back <= 45, { frames: back });
    await until(FRONT, 8, () => false);
    check(`${label}: hides again`, on.culling!.stats.hidden > 100, { hidden: on.culling!.stats.hidden });
  }
  check(`${label}: same picture in every frame`, worst === 0, { differing: worst });
  const errors = [off, on].reduce((n, p) => n + p.engine.stats.gpuErrors + p.engine.stats.lateCompiles, 0);
  check(`${label}: no GPU errors or late compiles`, errors === 0, { errors });
  off.close();
  on.close();
}

// Cubes in rows behind the wall, and every tenth before it. Each commit stands a little higher and further than the
// one before it, so that no two faces of different colours share a plane, where the order of drawing would show.
const cubes = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({
  mesh: 0, scale: 0.15, materials: [(from + i) % PALETTE.length], group: from,
  position: [
    ((i % 40) - 20) * 0.25 + from * 0.3, 0.2 + (i % 7) * 0.2 + from * 0.013,
    (i % 10 === 0 ? -2 - from * 0.2 : -6 - Math.floor(i / 280) * 0.3) - from * 0.017,
  ] as Vec,
}));
/**
 * Several commits between two drawn frames, small ones that fit the culling's pool and then one that does not: the
 * frame that takes them in lays the pool out anew while it still has the small ones' boxes to compute.
 */
async function runEdits(tier: Tier): Promise<void> {
  const off = await open(tier, false, false, true), on = await open(tier, true, false, true);
  const players = [off, on], label = `${tier} with several commits in a frame`;
  // Everything waiting is taken in by the one frame.
  if (backend === 'webgpu') (on.culling as OcclusionCulling & { culling: { budget: number } }).culling.budget = Infinity;
  let worst = 0;
  const draw = async (frames: number): Promise<void> => {
    for (let i = 0; i < frames; i++) {
      await new Promise(requestAnimationFrame);
      const [a, b] = players.map((p) => {
        lookAt(p.camera, ...FRONT[0], ...FRONT[1]);
        p.engine.frame(p.scene, p.camera, p.tick());
        return readCanvas(p.canvas);
      });
      worst = Math.max(worst, differing(a, b));
    }
  };
  await draw(6);
  const layouts = on.culling!.stats.layouts;
  // No frame is drawn while these are pending, so each publishes on the engine's timer.
  for (const p of players) {
    for (const [from, count] of [[1, 40], [2, 40], [3, 40], [4, 40], [5, 6000]]) {
      const edit = p.scene.edit();
      edit.addStatics(cubes(from, count));
      await edit.commit();
    }
  }
  await draw(8);
  check(`${label}: same picture`, worst === 0, { differing: worst });
  if (backend === 'webgpu') check(`${label}: the pool was laid out anew`, on.culling!.stats.layouts > layouts, { layouts: on.culling!.stats.layouts });
  await new Promise(resolve => setTimeout(resolve, 200));
  const errors = players.reduce((n, p) => n + p.engine.stats.gpuErrors, 0);
  check(`${label}: no GPU errors`, errors === 0, { errors });
  off.close();
  on.close();
}

/**
 * Culling switched on over a scene that is already being drawn: it records a step a frame (here the least there is), and
 * what it has not recorded yet is drawn as without the culling. Every frame on the way must be the picture without it.
 */
async function runLate(tier: Tier): Promise<void> {
  const off = await open(tier, false, false, true), on = await open(tier, false, false, true);
  const players = [off, on], label = `${tier} with the culling made during play`;
  let worst = 0, frames = 0;
  const draw = async (): Promise<void> => {
    await new Promise(requestAnimationFrame);
    const [a, b] = players.map((p) => {
      lookAt(p.camera, ...FRONT[0], ...FRONT[1]);
      p.engine.frame(p.scene, p.camera, p.tick());
      return readCanvas(p.canvas);
    });
    worst = Math.max(worst, differing(a, b));
    frames++;
  };
  // Every commit's chunks are recorded on their own, so there is something to spread.
  for (const p of players) {
    for (let from = 1; from <= 6; from++) {
      const edit = p.scene.edit();
      edit.addStatics(cubes(from, 40));
      await edit.commit();
    }
  }
  for (let i = 0; i < 6; i++) await draw();
  const culling = await createOcclusionCulling(on.scene, { counters: true });
  if (backend === 'webgpu') (culling as OcclusionCulling & { culling: { budget: number } }).culling.budget = 0;
  frames = 0;
  let waited = 0;
  do {
    await draw();
    waited = Math.max(waited, culling.stats.waiting);
    // The first frames may only make the depth readable, with nothing counted as waiting yet.
  } while (frames < 200 && (frames < 3 || culling.stats.waiting > 0));
  const took = frames;
  for (let i = 0; i < 8; i++) await draw();
  check(`${label}: same picture in every frame`, worst === 0, { differing: worst });
  if (backend === 'webgpu') {
    check(`${label}: taken in over frames, then all of it`, took > 4 && waited > 0 && culling.stats.waiting === 0, { frames: took, waited });
    check(`${label}: hides`, culling.stats.hidden > 100, { hidden: culling.stats.hidden });
  }
  const errors = players.reduce((n, p) => n + p.engine.stats.gpuErrors + p.engine.stats.lateCompiles, 0);
  check(`${label}: no GPU errors or late compiles`, errors === 0, { errors });
  off.close();
  on.close();
}

/**
 * The shadow maps themselves, both atlases and every page, texel by texel after each step: what the culling hides from
 * the camera casts as before. A lamp stands among the hidden boxes, a sun turns, an edit adds and removes casters the
 * camera does not see, the lamp's shadow is handed over, and a list draws a view into a texture beside the canvas.
 */
async function runShadows(tier: Tier): Promise<void> {
  const off = await open(tier, false, false, true, true), on = await open(tier, true, false, true, true);
  const players = [off, on], label = `${tier} shadow maps`;
  let pose: Pose = FRONT, last = 0, covered = 0;
  const draw = async (frames: number): Promise<void> => {
    for (let i = 0; i < frames; i++) {
      await new Promise(requestAnimationFrame);
      for (const p of players) {
        lookAt(p.camera, ...pose[0], ...pose[1]);
        p.engine.frame(p.scene, p.camera, p.tick());
      }
    }
  };
  /** Draws, then compares; `changes`: the step must have left other maps than the one before. */
  const step = async (name: string, frames = 3, changes = false): Promise<void> => {
    let differing = 0, sum = 0;
    for (let i = 0; i < frames; i++) {
      await draw(1);
      const d = await compareShadowAtlases(off.scene, on.scene);
      differing = Math.max(differing, d.differing);
      sum = d.sum;
      covered = d.covered;
    }
    check(`${label}: ${name}: every texel equal`, differing === 0 && covered > 0, { differing, covered });
    if (changes) check(`${label}: ${name}: the maps changed`, sum !== last, { sum });
    last = sum;
  };
  await step('the wall from the front', 8);
  check(`${label}: casters are hidden from the camera`, on.culling!.stats.hidden > 100, { hidden: on.culling!.stats.hidden });
  pose = [[0, 2, -30], [0, 1, -5]];
  await step('from behind the wall', 3, true);
  pose = [[0, 14, 4], [0, 0, -16]];
  await step('over the wall', 3, true);
  pose = FRONT;
  await step('in front again', 3, true);

  // Behind the wall and low, where the camera in front does not see them.
  for (const p of players) {
    const edit = p.scene.edit();
    edit.addStatics(Array.from({ length: 6 }, (_, i) => ({ mesh: 0, position: [-6 + i * 0.7, 0.6, -10] as Vec, scale: 0.8, materials: [i % PALETTE.length], group: 900 })));
    await edit.commit();
  }
  await step('an edit adds hidden casters', 6, true);
  for (const p of players) {
    const edit = p.scene.edit();
    edit.removeStatics(900);
    await edit.commit();
  }
  await step('an edit removes them', 6, true);

  for (let i = 1; i <= 8; i++) {
    for (const p of players) p.scene.lights.sun.direction.set(0.4 - i * 0.12, -1, -0.5 + i * 0.1);
    await step(`the sun turns, ${i} of 8`, 1, true);
  }
  for (const p of players) moveShadow(p.scene, p.scene.lights.lamp, p.scene.lights.spare);
  await step('the shadow handed to another lamp', 6, true);
  for (const p of players) moveShadow(p.scene, p.scene.lights.spare, p.scene.lights.lamp);
  await step('and back', 6, true);

  // The comparison must see a caster that one side lacks, hidden from the camera as it is.
  const extra = off.scene.add(0, { position: [-2, 1.2, -9], scale: 1.5, material: 0 });
  await draw(3);
  const caught = await compareShadowAtlases(off.scene, on.scene);
  check(`${label}: a caster on one side alone would be seen`, caught.differing > 0, { differing: caught.differing });
  extra.remove();
  const errors = players.reduce((n, p) => n + p.engine.stats.gpuErrors + p.engine.stats.lateCompiles, 0);
  check(`${label}: no GPU errors or late compiles`, errors === 0, { errors });
  off.close();
  on.close();

  // A view into a texture asks for its own instances; the canvas view beside it is culled.
  const beside = [await open(tier, false, true, false, true), await open(tier, true, true, false, true)];
  const lists = await Promise.all(beside.map(p => p.engine.prepareViews(p.scene, [
    { camera: p.second, destination: 0, mask: 1 },
    { camera: p.camera, rect: { x: 0, y: 0, width: 320, height: 180 } },
  ])));
  let differing = 0, drawn = 0;
  for (let i = 0; i < 16; i++) {
    await new Promise(requestAnimationFrame);
    beside.forEach((p, k) => {
      lookAt(p.camera, Math.sin(i / 3) * 3, 1.6, 6, 0, 1.4, -5);
      lookAt(p.second, Math.cos(i / 4) * -6, 3, 4, 0, 1, -10);
      p.engine.frameViews(p.scene, lists[k], p.tick());
    });
    const d = await compareShadowAtlases(beside[0].scene, beside[1].scene);
    differing = Math.max(differing, d.differing);
    drawn = d.covered;
  }
  check(`${label}: beside a view into a texture: every texel equal`, differing === 0 && drawn > 0, { differing, covered: drawn });
  check(`${label}: beside a view into a texture: casters are hidden`, beside[1].culling!.stats.hidden > 50, { hidden: beside[1].culling!.stats.hidden });
  for (const p of beside) p.close();
}

async function main(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  await run('medium');
  await run('low');
  await run('medium', true);
  await runMirror('medium');
  await runMirror('low');
  await runIdle('medium');
  await runIdle('low');
  await runEdits('medium');
  await runEdits('low');
  await runLate('medium');
  await runLate('low');
  // WebGL 2 has no culling to compare against, and the low tier no shadows.
  if (backend === 'webgpu') {
    await runShadows('medium');
    await runShadows('high');
  }
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
