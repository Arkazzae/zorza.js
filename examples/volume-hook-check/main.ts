// zorzajs/volume-hooks on both backends: media that are functions. A hook that returns a constant draws as the plain
// volume of the same numbers, a 3D texture read by a hook draws as the same bytes in a density grid, and the hooked
// boxes are ordered with the others, stop at solid things, take lamps and their shadows, and keep their own values.
// The last canvas stays running: a candle on a log, a second flame and smoke under a lamp with a shutter.
//   node tools/build.ts && node tools/shot.ts --page examples/volume-hook-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions, type VolumeDesc } from '../../src/engine.ts';
import { addVolume } from '../../src/scene/add-volume.ts';
import { texelTexture, writeTextureLayer } from '../../src/texels/index.ts';
import { volumeHook } from '../../src/volume-hooks/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 400, H = 240, FOV = 0.8, EYE: [number, number, number] = [0, 1, 6];
type Pixels = Uint8ClampedArray;

const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });

/** A wall far behind, a floor, and what a case adds. */
function content(extra: Partial<SceneContent> = {}, statics: NonNullable<SceneContent['statics']> = []): SceneContent {
  return {
    meshes: [geometry('floor', box(20, 0.2, 14)), geometry('wall', box(16, 8, 0.2)), geometry('log', box(1.6, 0.35, 0.5)), geometry('plate', box(0.9, 0.08, 0.9))],
    materials: [{ name: 'grey', color: [0.45, 0.45, 0.45], roughness: 1 }, { name: 'bark', color: [0.25, 0.13, 0.06], roughness: 1 }],
    statics: [{ mesh: 0, materials: [0], position: [0, -0.6, 0] }, { mesh: 1, materials: [0], position: [0, 2, -3] }, ...statics],
    ...extra,
  };
}

/** The pixel of a world point under the straight camera of this page. */
function at(x: number, y: number, z: number): [number, number] {
  const scale = H / 2 / Math.tan(FOV / 2) / (EYE[2] - z);
  return [W / 2 + (x - EYE[0]) * scale, H / 2 - (y - EYE[1]) * scale];
}
function around(px: Pixels, point: [number, number, number], r = 4): [number, number, number] {
  const [cx, cy] = at(...point);
  const sum: [number, number, number] = [0, 0, 0];
  let n = 0;
  for (let y = Math.round(cy) - r; y <= cy + r; y++) {
    for (let x = Math.round(cx) - r; x <= cx + r; x++, n++) for (let c = 0; c < 3; c++) sum[c] += px[(y * W + x) * 4 + c];
  }
  return [sum[0] / n, sum[1] / n, sum[2] / n];
}
const luma = (c: [number, number, number]): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const round = (v: number): number => Math.round(v * 10) / 10;

const CONSTANT = `fn medium(c: MediumIn) -> Medium {
  return Medium(c.params.extinction * c.density, c.params.albedo, c.params.glow * c.density);
}`;
const constant = volumeHook({ name: 'constant', wgsl: CONSTANT, params: { extinction: 'f32', albedo: 'vec3f', glow: 'vec3f' } });

// A flame: a teardrop of glow that flickers, its foot soft. `offset` moves it sideways inside the box.
const FLAME = `fn hash(p: vec3f) -> f32 {
  return fract(sin(dot(p, vec3f(12.9898, 78.233, 37.719))) * 43758.5453);
}
fn noise(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (vec3f(3.0) - 2.0 * f);
  let a = mix(mix(hash(i), hash(i + vec3f(1.0, 0.0, 0.0)), u.x), mix(hash(i + vec3f(0.0, 1.0, 0.0)), hash(i + vec3f(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(hash(i + vec3f(0.0, 0.0, 1.0)), hash(i + vec3f(1.0, 0.0, 1.0)), u.x), mix(hash(i + vec3f(0.0, 1.0, 1.0)), hash(i + vec3f(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
fn medium(c: MediumIn) -> Medium {
  var p = c.uvw * 2.0 - vec3f(1.0);
  p.x -= c.params.offset;
  let lick = noise(vec3f(p.x * 3.0, p.y * 3.0 - c.time * 4.0 * c.params.speed, p.z * 3.0 + c.params.phase)) - 0.5;
  let radius = (0.55 - 0.45 * c.uvw.y) * c.params.width;
  let body = clamp(1.0 - length(vec2f(p.x + lick * c.uvw.y * 0.6, p.z)) / radius, 0.0, 1.0)
    * smoothstep(0.0, 0.12, c.uvw.y) * (1.0 - smoothstep(0.6, 1.0, c.uvw.y - lick * 0.3));
  let hot = mix(vec3f(1.0, 0.18, 0.02), vec3f(1.0, 0.75, 0.3), body);
  return Medium(body * 0.8, vec3f(0.0), hot * body * c.params.heat);
}`;
const flame = volumeHook({
  name: 'flame', wgsl: FLAME, params: { heat: 'f32', phase: 'f32', speed: 'f32', width: 'f32', offset: 'f32' },
  values: { heat: 14, speed: 1, width: 1 }, stepLength: 0.03, maxSteps: 96,
});

const unit = { width: 8, height: 8, depth: 8 };
const full = new Uint8Array(512).fill(255);
/** A plain box of the same numbers as `hooked` below. */
function plain(position: [number, number, number], halfSize: [number, number, number], extinction: number, scattering: number[], emission: number[], more: Partial<VolumeDesc> = {}): VolumeDesc {
  return { size: unit, density: full, position, halfSize, medium: { extinction, scattering, emission }, ...more };
}
function hooked(position: [number, number, number], halfSize: [number, number, number], extinction: number, albedo: number[], glow: number[], more: object = {}) {
  return constant.volume({ size: unit, density: full, position, halfSize, values: { extinction, albedo, glow }, ...more });
}

async function main(): Promise<void> {
  const session = async (c: SceneContent, options: SceneOptions = {}, taa = false) => {
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    document.body.append(canvas);
    const engine: Engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
    Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa });
    const camera = engine.createCamera({ position: EYE, target: [0, 1, 0], fovY: FOV });
    const scene: Scene = await engine.createScene(c, { ambient: { intensity: 0.15 }, ...options });
    let now = 0, errors = 0;
    const draw = (): Pixels => {
      engine.frame(scene, camera, now += 1000 / 60);
      errors += engine.stats.gpuErrors;
      return readCanvas(canvas);
    };
    const picture = (): Pixels => { draw(); return draw(); };
    return { engine, scene, camera, canvas, draw, picture, errors: () => errors + engine.stats.lateCompiles, close: () => { scene.destroy(); engine.destroy(); canvas.remove(); } };
  };
  const shot = async (c: SceneContent, options: SceneOptions = {}): Promise<{ pixels: Pixels; errors: number }> => {
    const s = await session(c, options);
    const pixels = s.picture(), errors = s.errors();
    s.close();
    return { pixels, errors };
  };
  const sun = { kind: 'directional', direction: [-0.3, -1, -0.4], color: [1, 0.95, 0.9], intensity: 2 } as const;
  const lamp = { kind: 'point', position: [-1.4, 2.6, 0.6], range: 8, intensity: 14, castShadows: true } as const;
  const lit = content({ lights: [sun, lamp] });

  // 1. A function that returns a constant is the constant medium: with the sun's shadow of itself, the lamp and fog.
  const numbers = [1.2, [0.8, 0.7, 0.6], [0.05, 0.02, 0.0]] as const;
  const options: SceneOptions = { fog: { color: [0.3, 0.35, 0.4], density: 0.03 } };
  const more = { receiveShadows: true, localLights: true, localLightShadows: true };
  const a = await shot(lit, { ...options, volumes: [plain([0, 1, 0], [1.2, 0.9, 0.8], numbers[0], [...numbers[1]], [...numbers[2]], more)] });
  const b = await shot(lit, { ...options, volumes: [hooked([0, 1, 0], [1.2, 0.9, 0.8], numbers[0], [...numbers[1]], [...numbers[2]], more)] });
  const none = await shot(lit, options);
  const same = diffImages(a.pixels, b.pixels, W, 1), seen = diffImages(a.pixels, none.pixels, W, 8);
  check('a constant function draws as the constant medium', same.pixels === 0 && seen.pixels > 3000 && a.errors + b.errors === 0,
    { differ: same.pixels, max: diffImages(a.pixels, b.pixels, W).maxDiff, at: same.at, volume: seen.pixels, errors: a.errors + b.errors });

  // 2. A 3D texture as the source: the same bytes as a density grid.
  const n = 16, ball = new Uint8Array(n * n * n);
  for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const d = Math.hypot(x - 5.5, y - 7.5, z - 7.5);
    ball[(z * n + y) * n + x] = d < 5 ? 255 : 0;
  }
  const sampled = volumeHook({
    name: 'sampled', params: { glow: 'vec3f' }, values: { glow: [0.9, 0.4, 0.1] }, textures: { field: 0 }, textureTypes: { field: '3d' },
    wgsl: `fn medium(c: MediumIn) -> Medium {
      let d = textureSampleLevel(field, fieldSampler, c.uvw, 0.0).r;
      return Medium(1.5 * d, vec3f(0.0), c.params.glow * d);
    }`,
  });
  const size = { width: n, height: n, depth: n };
  const textures = [texelTexture({ dimension: '3d', format: 'r8unorm', ...size, data: ball })];
  const grid = await shot(content(), { volumes: [plain([0, 1, 0], [1, 1, 1], 1.5, [0, 0, 0], [0.9, 0.4, 0.1], { size, density: ball })] });
  const source = await session(content({ textures }), { volumes: [sampled.volume({ size, position: [0, 1, 0], halfSize: [1, 1, 1] })] });
  const read = source.picture();
  const match = diffImages(grid.pixels, read, W, 2);
  check('a 3D texture read by a hook draws as the same density grid', match.pixels === 0 && source.errors() === 0,
    { differ: match.pixels, max: diffImages(grid.pixels, read, W).maxDiff, at: match.at, errors: source.errors() });
  // Written layer by layer while it plays: empty it.
  for (let z = 0; z < n; z++) writeTextureLayer(source.scene, 0, z, new Uint8Array(n * n));
  const emptied = source.picture();
  const gone = luma(around(read, [-0.3, 1, 0])), after = luma(around(emptied, [-0.3, 1, 0]));
  check('writing the texture changes the medium', gone - after > 40, { before: round(gone), after: round(after) });
  source.close();

  // 3. It stops at solid things: the log's front face cuts through the flame, which keeps only what is before the wood.
  const foot: [number, number, number] = [0, 0.28, 0.05];
  const candle = () => flame.volume({ position: [0, 0.75, 0], halfSize: [0.45, 0.75, 0.45], values: { speed: 0 } });
  const log = [{ mesh: 2, materials: [1], position: [0, 0.15, -0.2] }] as const;
  const [bare, logged, open] = [await shot(content({}, [...log])), await shot(content({}, [...log]), { volumes: [candle()] }), await shot(content(), { volumes: [candle()] })];
  const onTheLog = around(logged.pixels, foot, 2)[0] - around(bare.pixels, foot, 2)[0];
  const without = around(open.pixels, foot, 2)[0] - around(bare.pixels, foot, 2)[0];
  // Down the flame over the log's top and front edge, a pixel row at a time: the glow has no edge of its own there.
  const [column, from] = at(0, 0.7, 0.05), to = at(0, 0.15, 0.05)[1];
  let step = 0;
  for (let y = Math.round(from), last = -1; y < to; y++) {
    const i = (y * W + Math.round(column)) * 4;
    const v = logged.pixels[i] - bare.pixels[i];
    if (last >= 0) step = Math.max(step, Math.abs(v - last));
    last = v;
  }
  check('a flame ends softly at a log', onTheLog > 10 && without > onTheLog + 15 && step < 30, { onTheLog: round(onTheLog), withoutIt: round(without), largestStep: step });

  // 4. The lamp lights the smoke, and a plate under the lamp shades it.
  const smoke = () => hooked([0.2, 1, 0], [1.3, 0.8, 0.6], 0.7, [0.9, 0.9, 0.9], [0, 0, 0], { localLights: true, localLightShadows: true });
  const plate = [{ mesh: 3, materials: [0], position: [-0.7, 1.95, 0.3] }] as const;
  const lampOnly = { lights: [{ ...lamp, position: [-1.4, 2.8, 0.3] as [number, number, number] }] };
  const shaded = await shot(content(lampOnly, [...plate]), { volumes: [smoke()] });
  const clear = await shot(content(lampOnly), { volumes: [smoke()] });
  const dark = await shot(content({}, [...plate]), { volumes: [smoke()] });
  const under: [number, number, number] = [0.2, 0.9, 0.3];
  const l = luma(around(clear.pixels, under)), s = luma(around(shaded.pixels, under)), d = luma(around(dark.pixels, under));
  check('a lamp lights the smoke and a plate shades it', l > d + 15 && l - s > 10, { lit: round(l), shaded: round(s), noLamp: round(d) });

  // 5. Order: two hooked boxes and a plain one overlap; declaring them in another order changes nothing.
  const red = () => hooked([-0.5, 1, 0.8], [0.8, 0.6, 0.4], 2.5, [0, 0, 0], [2, 0, 0]);
  const blue = () => hooked([0.5, 1, -0.8], [0.8, 0.6, 0.4], 2.5, [0, 0, 0], [0, 0, 2]);
  const green = () => plain([0, 1, 0], [0.8, 0.6, 0.5], 2.5, [0, 0, 0], [0, 2, 0]);
  const one = await shot(content(), { volumes: [red(), green(), blue()] });
  const other = await shot(content(), { volumes: [blue(), red(), green()] });
  const order = diffImages(one.pixels, other.pixels, W);
  const leftOfMiddle = around(one.pixels, [-0.3, 1, 0.8]), rightOfMiddle = around(one.pixels, [0.3, 1, 0]);
  check('hooked and plain boxes are ordered along the ray', order.pixels === 0 && leftOfMiddle[0] > leftOfMiddle[1] && leftOfMiddle[1] > leftOfMiddle[2]
    && rightOfMiddle[1] > rightOfMiddle[2] && one.errors + other.errors === 0,
    { differ: order.pixels, redSide: leftOfMiddle.map(round).join(), greenOverBlue: rightOfMiddle.map(round).join() });

  // 6. Each box of one hook has its own values, changed live; a box added later draws as one loaded.
  const left = () => hooked([-1.1, 1, 0], [0.5, 0.5, 0.4], 2, [0, 0, 0], [1, 0.2, 0]);
  const right = hooked([1.1, 1, 0], [0.5, 0.5, 0.4], 2, [0, 0, 0], [1, 0.2, 0]);
  const two = await session(content(), { volumes: [left(), right] });
  const beforeSet = two.picture();
  right.set({ glow: [0, 0.2, 1] });
  const afterSet = two.picture();
  const unchanged = around(afterSet, [-1.1, 1, 0]), changed = around(afterSet, [1.1, 1, 0]);
  check('one box changes its values, the other keeps its own', unchanged.join() === around(beforeSet, [-1.1, 1, 0]).join() && changed[2] > changed[0] + 30,
    { kept: unchanged.map(round).join(), changed: changed.map(round).join() });
  two.close();
  const loadedBoth = await shot(content(), { volumes: [left(), hooked([1.1, 1, 0], [0.5, 0.5, 0.4], 2, [0, 0, 0], [1, 0.2, 0])] });
  const grown = await session(content(), { volumes: [left()] });
  grown.picture();
  await addVolume(grown.scene, hooked([1.1, 1, 0], [0.5, 0.5, 0.4], 2, [0, 0, 0], [1, 0.2, 0]));
  const added = grown.picture();
  check('a hooked box added to a running scene draws as one loaded', diffImages(added, loadedBoth.pixels, W).pixels === 0 && grown.errors() === 0,
    { differ: diffImages(added, loadedBoth.pixels, W).pixels, errors: grown.errors() });
  grown.close();

  // 7. A finer step is nearer the truth: a thin sheet that a coarse step jumps over.
  const sheet = volumeHook({ name: 'sheet', wgsl: `fn medium(c: MediumIn) -> Medium {
    let thin = select(0.0, 1.0, abs(c.uvw.z - 0.5) < 0.02);
    return Medium(0.0, vec3f(0.0), vec3f(10.0) * thin);
  }` });
  const sheetAt = async (stepLength: number): Promise<number> => luma(around((await shot(content(), {
    volumes: [sheet.volume({ position: [0, 1, 0], halfSize: [1, 1, 1], stepLength, maxSteps: 256 })],
  })).pixels, [0, 1, 0], 10));
  const [fine, coarse, bg] = [await sheetAt(0.008), await sheetAt(0.5), luma(around((await shot(content())).pixels, [0, 1, 0], 10))];
  check('the step length reaches the march', fine > bg + 30 && Math.abs(fine - coarse) > 10, { fine: round(fine), coarse: round(coarse), background: round(bg) });

  // 8. The temporal history: a flame that jumps sideways every 8 frames leaves no trail where it stood.
  const jumping = () => flame.volume({ position: [0, 1, 0], halfSize: [1, 0.6, 0.3], values: { offset: -0.6, speed: 0, width: 0.4 } });
  const box1 = jumping();
  const moving = await session(content(), { volumes: [box1] }, true);
  const base = (await shot(content())).pixels;
  const trail: number[] = [];
  let side = -0.6, now: Pixels = base;
  for (let frame = 0; frame < 33; frame++) {
    if (frame > 0 && frame % 8 === 0) box1.set({ offset: side = -side });
    now = moving.draw();
    // At the place the flame left, one and three frames after the jump, over the same scene without it.
    if (frame >= 16 && (frame % 8 === 0 || frame % 8 === 2)) trail.push(around(now, [-side, 0.85, 0], 3)[0] - around(base, [-side, 0.85, 0], 3)[0]);
  }
  const here = around(now, [side, 0.85, 0], 3)[0] - around(base, [side, 0.85, 0], 3)[0];
  const worst = Math.max(...trail.map(Math.abs));
  check('a flame that jumps leaves no trail', here > 40 && worst < 6, { flame: round(here), left: trail.map(round).join() });
  moving.close();

  // 9. A 2D texture as the source, with a blended surface in front of the box: what is drawn after the march reads its own
  // tables, not the hook's picture (WebGL 2 binds both to numbered units).
  const flatMap = volumeHook({
    name: 'flat-map', textures: { map: 0 },
    wgsl: `fn medium(c: MediumIn) -> Medium {
      let d = textureSampleLevel(map, mapSampler, c.uvw.xy, 0.0).r;
      return Medium(1.2 * d, vec3f(0.8), vec3f(0.3, 0.1, 0.0) * d);
    }`,
  });
  const veiled = (volume: VolumeDesc | null, textured: boolean) => shot(content({
    materials: [{ name: 'grey', color: [0.45, 0.45, 0.45], roughness: 1 }, { name: 'bark', color: [0.25, 0.13, 0.06], roughness: 1 },
      { name: 'veil', color: [0.1, 0.5, 0.9], alphaMode: 'blend', alpha: 0.5 }],
    ...(textured ? { textures: [{ name: 'white', usage: 'color' as const, image: { width: 4, height: 4, data: new Uint8Array(64).fill(255) } }] } : {}),
  }, [{ mesh: 2, materials: [2], position: [0.3, 1, 1.4] }]), volume ? { volumes: [volume] } : {});
  const asGrid = await veiled(plain([0, 1, 0], [1.2, 0.9, 0.8], 1.2, [0.8, 0.8, 0.8], [0.3, 0.1, 0]), false);
  const asMap = await veiled(flatMap.volume({ size: unit, density: full, position: [0, 1, 0], halfSize: [1.2, 0.9, 0.8] }), true);
  const unveiled = await shot(content(), { volumes: [plain([0, 1, 0], [1.2, 0.9, 0.8], 1.2, [0.8, 0.8, 0.8], [0.3, 0.1, 0])] });
  const veil = diffImages(asGrid.pixels, asMap.pixels, W, 2), there = diffImages(asGrid.pixels, unveiled.pixels, W, 8);
  check('a 2D texture read by a hook leaves a blended surface as it was', veil.pixels === 0 && there.pixels > 500 && asGrid.errors + asMap.errors === 0,
    { differ: veil.pixels, max: diffImages(asGrid.pixels, asMap.pixels, W).maxDiff, at: veil.at, veil: there.pixels, errors: asGrid.errors + asMap.errors });

  // What the page leaves running.
  const big = () => ({
    content: content({ lights: [{ ...lamp, position: [-1.6, 2.6, 0.5] as [number, number, number], intensity: 10 }] }, [...log, { mesh: 3, materials: [0], position: [-0.9, 2.05, 0.4] }]),
    volumes: [
      flame.volume({ position: [-0.35, 0.75, 0], halfSize: [0.3, 0.55, 0.3], values: { phase: 1 } }),
      flame.volume({ position: [0.4, 0.65, 0], halfSize: [0.2, 0.4, 0.2], values: { phase: 5, heat: 10 } }),
      hooked([0.2, 1.35, -0.3], [1.5, 0.5, 0.6], 0.6, [0.85, 0.85, 0.9], [0, 0, 0], { localLights: true, localLightShadows: true }),
      plain([1.5, 0.3, 0.3], [0.6, 0.35, 0.5], 1.2, [0.4, 0.8, 0.5], [0, 0.03, 0.01], { localLights: true }),
    ],
  });
  const show = big();
  const live = await session(show.content, { volumes: show.volumes }, true);
  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  let count = 0;
  const tick = (): void => {
    live.draw();
    if (++count === 30) finishChecks();
    harness.frame++;
    requestAnimationFrame(tick);
  };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
