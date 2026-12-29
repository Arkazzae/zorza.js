// Every pair of optional features drawn in one small scene, on either backend. A pair must be drawn without a thrown
// error, a GPU or WebGL error, a late compile or a pixel gone black, and each of the two must still show: the picture
// with both differs from the picture with the other alone in at least a quarter as many pixels as the feature changes by
// itself. A refusal with a clear message is not a failure: it is listed. A pair of two calls runs in both orders.
//   node tools/build.ts && node tools/shot.ts --page examples/compose-check/index.html --url-params "part=1/8" --timeout 260
//   quick=1       each feature in four pairs instead of all of them (the gpu pass)
//   only=a+b,c    these pairs and singles only
//   backend=webgl2
// A pixel that is not finite cannot be read from a canvas: bloom is on in every scene, which spreads one into a black
// patch, and that is what is counted.
import { createEngine, type Camera, type Engine, type Environment, type PostSettings, type SceneOptions } from '../../src/index.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { animate, base, Clash, Draft, FEATURES, place, SIZE, type Feature, type Stage } from './features.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const quick = params.get('quick') === '1';
const [part, parts] = (params.get('part') ?? '1/1').split('/').map(Number);
const only = params.get('only')?.split(',').map((s) => s.split(/[+ ]/));
/** Seconds after which no new pair is started. */
const LIMIT = 225;
const TOLERANCE = 6, FRAMES = 12, LEAST = 30;
/** In repair elsewhere: these share texture units on WebGL 2. */
const KNOWN_UNITS = ['decals', 'reflectionProbes', 'litParticles'];

/** Pairs where one feature hides the other by what it is: the one that may not show, and why. */
const EXPECTED: Readonly<Record<string, string>> = {
  'screenReflections+autoExposure': 'screenReflections', // the exposure darkens it below the tolerance
  'screenReflections+exposureMeter': 'screenReflections',
  // A camera view without a temporalScale has no temporal antialiasing and no motion blur.
  'viewTexture+taa': 'taa', 'viewClipped+taa': 'taa', 'viewCanvas+taa': 'taa',
  'viewTexture+motionBlur': 'motionBlur', 'viewClipped+motionBlur': 'motionBlur', 'viewCanvas+motionBlur': 'motionBlur',
  'taa+upscaler': 'taa', // the upscaler is the temporal resolve
  'smaa+depthOfField': 'smaa', // a blurred picture has few edges left
  'taa+depthOfField': 'taa', // as above
  'smaa+exposureMeter': 'smaa', // the exposure darkens the edges below the tolerance
  'motionBlur+depthOfField': 'motionBlur', // the moving box is out of focus already
};

interface Player { readonly engine: Engine; readonly canvas: HTMLCanvasElement; readonly post: PostSettings; environment: Promise<Environment> | null }
type Result =
  | { kind: 'ok'; pixels: Uint8ClampedArray; black: number; problems: string[] }
  | { kind: 'refused' | 'thrown'; message: string }
  | { kind: 'clash' };

const players = new Map<number, Player>();
let said: string[] = [];
const hear = (...args: unknown[]): void => { if (said.length < 8) said.push(args.map(String).join(' ').slice(0, 300)); };
/** What the engines reported as errors during the draw: every uncaptured GPU error comes this way. */
let errors: string[] = [];
const warn = console.warn.bind(console), error = console.error.bind(console);
console.warn = hear;
console.error = hear;
window.addEventListener('unhandledrejection', (event) => { hear(`unhandled: ${String(event.reason)}`); event.preventDefault(); });

async function player(msaa: 1 | 4): Promise<Player> {
  let made = players.get(msaa);
  if (made) return made;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  canvas.style.width = canvas.style.height = `${SIZE}px`;
  document.body.append(canvas);
  const engine = await createEngine(canvas, {
    backend, tier: 'high', fixedDt: 1 / 60, ...(msaa === 1 ? { msaa: 1 as const } : {}), onError: (message) => { errors.push(message.slice(0, 260)); },
  });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, vignette: 0, bloom: 0.15, autoExposure: false, taa: false, directOutput: false });
  made = { engine, canvas, post: { ...engine.post }, environment: null };
  players.set(msaa, made);
  return made;
}

function discard(msaa: number): void {
  const made = players.get(msaa);
  players.delete(msaa);
  try { made?.engine.destroy(); } catch (e) { hear(`destroy: ${String(e)}`); }
  made?.canvas.remove();
}

const environment = (made: Player): Promise<Environment> => made.environment ??= made.engine.createEnvironment({
  faces: [[1, 0.1, 0.1], [0.1, 1, 0.1], [0.1, 0.1, 1], [0.2, 0.2, 0.2], [1, 1, 0.1], [1, 0.1, 1]].map((rgb) => ({
    width: 16, height: 16, data: Float32Array.from({ length: 16 * 16 * 3 }, (_, i) => rgb[i % 3]),
  })) as never,
}, { size: 64 });

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

/** The errors of this draw, once those on their way have arrived. */
async function arrived(): Promise<string[]> {
  await nextFrame();
  await nextFrame();
  return errors;
}

async function draw(made: Player, features: readonly Feature[]): Promise<Result> {
  const { engine, canvas } = made;
  Object.assign(engine.post, made.post, ...features.map((f) => f.post ?? {}));
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2')! : null;
  const draft = new Draft();
  let scene: Awaited<ReturnType<Engine['createScene']>> | null = null, stage: Stage | null = null;
  let step = 'building';
  try {
    base(draft);
    for (const feature of features) feature.build?.(draft);
    const options: SceneOptions = { ...draft.options, ...(draft.screen.length > 0 ? { screen: draft.screen } : {}) };
    step = 'createScene';
    scene = await engine.createScene(draft.content(), options);
    const camera: Camera = engine.createCamera({ fovY: 0.9 });
    place(camera);
    const late = engine.stats.lateCompiles;
    let now = 0, glError = 0;
    const each: ((frame: number) => void)[] = [];
    const frame = (n: number): void => {
      for (const run of each) run(n);
      if (stage!.viewList) engine.frameViews(scene!, stage!.viewList, now += 16); else engine.frame(scene!, camera, now += 16);
      if (gl) { const code = gl.getError(); if (code !== gl.NO_ERROR) glError = code; }
    };
    stage = {
      engine, scene, camera, draft, each, views: [], viewList: null,
      environment: () => environment(made),
      drive: async <T>(work: Promise<T>): Promise<T> => {
        let settled = false;
        work.then(() => { settled = true; }, () => { settled = true; });
        for (let i = 0; !settled && i < 600; i++) { frame(0); await (i < 20 ? tick() : nextFrame()); }
        return work;
      },
    };
    animate(stage);
    for (const feature of features) {
      step = `attach ${feature.id}`;
      await feature.attach?.(stage);
    }
    step = 'frames';
    engine.cut();
    for (let n = 1; n < FRAMES; n++) { frame(n); await tick(); }
    // Read in the same task, and after a frame in which the mover moved.
    frame(FRAMES);
    const pixels = readCanvas(canvas);
    let black = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] + pixels[i + 1] + pixels[i + 2] === 0) black++;
    const problems: string[] = [];
    for (const feature of features) {
      if (!feature.probe) continue;
      let why = feature.probe(stage);
      for (let i = 0; why !== null && i < 60; i++) { frame(FRAMES); await nextFrame(); why = feature.probe(stage); }
      if (why !== null) problems.push(`${feature.id}: ${why}`);
    }
    if (engine.stats.lateCompiles > late) problems.push(`${engine.stats.lateCompiles - late} late compiles`);
    const gpu = await arrived();
    if (gpu.length > 0) problems.push(`${gpu.length} GPU errors: ${gpu[0]}`);
    if (glError !== 0) problems.push(`gl.getError() 0x${glError.toString(16)}`);
    const thrown = said.find((line) => line.startsWith('unhandled'));
    if (thrown) problems.push(thrown);
    return { kind: 'ok', pixels, black, problems };
  } catch (e) {
    if (e instanceof Clash) return { kind: 'clash' };
    const caught = e as Error, message = `${step}: ${caught.message}`.slice(0, 400);
    // A refusal that leaves a GPU error behind is not a clear one.
    const [first] = await arrived();
    if (first) return { kind: 'thrown', message: `${message.slice(0, 120)} (with a GPU error: ${first})` };
    return { kind: caught.name === 'EngineError' ? 'refused' : 'thrown', message };
  } finally {
    try { stage?.viewList?.release(); scene?.destroy(); } catch (e) { hear(`release: ${String(e)}`); }
  }
}

/** `features` drawn on the engine of `msaa`; a draw that does not end in time takes its engine with it. */
async function render(msaa: 1 | 4, features: readonly Feature[]): Promise<Result> {
  said = [];
  errors = [];
  let timer = 0;
  const result = await Promise.race([
    draw(await player(msaa), features),
    new Promise<Result>((resolve) => { timer = window.setTimeout(() => resolve({ kind: 'thrown', message: `hung for 20 s; ${said.join(' | ')}` }), 20000); }),
  ]);
  clearTimeout(timer);
  // What failed once may go on failing: the next draw gets a new engine.
  if (result.kind === 'thrown' || (result.kind === 'ok' && result.problems.length > 0)) discard(msaa);
  return result;
}

function differing(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) > TOLERANCE || Math.abs(a[i + 1] - b[i + 1]) > TOLERANCE || Math.abs(a[i + 2] - b[i + 2]) > TOLERANCE) n++;
  }
  return n;
}

const singles = new Map<string, Promise<Result>>();
const single = (msaa: 1 | 4, feature: Feature | null): Promise<Result> => {
  const key = `${msaa} ${feature?.id ?? ''}`;
  let made = singles.get(key);
  if (!made) singles.set(key, made = render(msaa, feature ? [feature] : []));
  return made;
};

const byId = (id: string): Feature => FEATURES.find((f) => f.id === id) ?? (() => { throw new Error(`no feature ${id}`); })();
/** The picture a feature is measured against: the empty scene, or the scene with what it needs anyway. */
const without = (msaa: 1 | 4, feature: Feature): Promise<Result> => single(msaa, feature.without ? byId(feature.without) : null);

const findings: string[] = [];
const refusals = new Map<string, string[]>();
const reported = new Set<string>();
function finding(name: string, message: string): void {
  findings.push(`${name}: ${message}`);
  check(name, false, { message });
  warn(`FINDING ${backend} | ${name} | ${message}`);
}
function refusal(name: string, message: string): void {
  const list = refusals.get(message);
  if (list) list.push(name); else refusals.set(message, [name]);
}

/** A feature alone, checked once for each engine; false when pairs with it would only say the same again. */
async function alone(msaa: 1 | 4, feature: Feature): Promise<boolean> {
  const name = `${feature.id} alone, msaa ${msaa}`;
  const result = await single(msaa, feature);
  const first = !reported.has(name);
  reported.add(name);
  if (result.kind === 'ok') {
    if (first && result.problems.length > 0) finding(name, result.problems.join('; '));
    const reference = await without(msaa, feature);
    if (first && !feature.unseen && reference.kind === 'ok') {
      const changed = differing(result.pixels, reference.pixels);
      if (changed < LEAST) finding(name, `changes ${changed} pixels`);
    }
    return true;
  }
  if (first && result.kind !== 'clash') (result.kind === 'refused' ? refusal : finding)(name, result.message);
  return false;
}

async function pair(a: Feature, b: Feature): Promise<void> {
  const need = new Set([a.msaa, b.msaa].filter((m) => m !== undefined));
  if (need.size > 1) { refusal(`${a.id}+${b.id}`, 'needs msaa 1 and msaa 4 at once'); return; }
  const msaa = [...need][0] ?? 4;
  if (!await alone(msaa, a) || !await alone(msaa, b)) return;
  const orders = a.attach && b.attach ? [[a, b], [b, a]] : [[a, b]];
  const outcomes: string[] = [];
  for (const order of orders) {
    const name = order.map((f) => f.id).join('+');
    const result = await render(msaa, order);
    outcomes.push(result.kind);
    if (result.kind === 'clash') continue;
    if (result.kind === 'refused') { refusal(name, result.message); continue; }
    const known = backend === 'webgl2' && order.every((f) => KNOWN_UNITS.includes(f.id));
    if (result.kind === 'thrown') { if (!known) finding(name, result.message); continue; }
    if (result.kind !== 'ok') continue;
    const problems = [...result.problems];
    const empty = await single(msaa, null), one = await single(msaa, a), two = await single(msaa, b);
    if (empty.kind === 'ok' && one.kind === 'ok' && two.kind === 'ok') {
      for (const [feature, own, other] of [[a, one, two], [b, two, one]] as const) {
        // A feature that is nothing but settings the other one sets too cannot be told apart.
        const implied = !feature.build && !feature.attach
          && Object.entries(feature.post ?? {}).every(([key, value]) => (feature === a ? b : a).post?.[key as keyof PostSettings] === value);
        if (feature.unseen || implied || EXPECTED[`${a.id}+${b.id}`] === feature.id) continue;
        const rest = feature === a ? b : a;
        let reference: Result = empty, beside: Result = other;
        if (feature.without) {
          if (rest.id === feature.without) continue;
          reference = await without(msaa, feature);
          beside = await render(msaa, [rest, byId(feature.without)]);
        }
        if (reference.kind !== 'ok' || beside.kind !== 'ok') continue;
        const by = differing(own.pixels, reference.pixels), with_ = differing(result.pixels, beside.pixels);
        if (by >= LEAST && with_ < by / 4) problems.push(`${feature.id} vanished: ${with_} pixels of ${by} alone`);
      }
      const black = result.black - one.black - two.black;
      if (black > 40) problems.push(`${result.black} black pixels (${one.black} and ${two.black} alone)`);
    }
    if (problems.length > 0 && !known) finding(name, problems.join('; '));
  }
  if (outcomes.includes('refused') && outcomes.includes('ok')) finding(`${a.id}+${b.id}`, `refused in one order only (${outcomes.join(', ')})`);
}

function pairs(): [Feature, Feature | null][] {
  if (only) return only.map(([a, b]) => [byId(a), b ? byId(b) : null]);
  const out: [Feature, Feature | null][] = [];
  const n = FEATURES.length;
  if (quick) {
    for (const offset of [1, 11]) for (let i = 0; i < n; i++) out.push([FEATURES[i], FEATURES[(i + offset) % n]]);
  } else {
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) out.push([FEATURES[i], FEATURES[j]]);
  }
  return out.filter((_, i) => i % parts === part - 1);
}

function table(): void {
  const made = document.createElement('table');
  for (const [message, names] of refusals) {
    const row = made.insertRow();
    row.insertCell().textContent = message;
    row.insertCell().textContent = `${names.length}: ${names.slice(0, 12).join(', ')}`;
  }
  document.body.append(made);
}

async function main(): Promise<void> {
  // The runner waits for a count that goes on rising: a draw may take longer than it allows between two pairs.
  const alive = (): void => { harness.frame++; requestAnimationFrame(alive); };
  alive();
  const started = performance.now();
  const list = pairs();
  let done = 0;
  for (const [a, b] of list) {
    if (performance.now() - started > LIMIT * 1000) break;
    if (b) await pair(a, b); else await alone(a.msaa ?? 4, a);
    done++;
  }
  table();
  harness.stats.features = FEATURES.length;
  harness.stats.done = `${done}/${list.length}`;
  harness.stats.seconds = Math.round((performance.now() - started) / 1000);
  harness.stats.findings = findings;
  harness.stats.refusals = [...refusals].map(([message, names]) => `${names.length} × ${message} [${names.slice(0, 6).join(', ')}]`);
  check('every pair of the part was drawn', done === list.length, { done, of: list.length });
  // With only= the canvases stay, showing the last picture drawn on each.
  if (!only) for (const msaa of [...players.keys()]) discard(msaa);
  console.warn = warn;
  console.error = error;
  finishChecks();
}

void main().catch((e: Error) => { console.error = error; finding('the page', e.stack ?? e.message); finishChecks(); });
