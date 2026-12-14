// Checks the npm package that tools/build-package.ts wrote, the way a game
// would meet it: packs it, installs the tarball into throwaway projects in a
// temporary directory and checks
//
//   contents   the tarball holds package.json, README.md, LICENSE
//              and dist/ only, every entry has the conditions types,
//              development and default in that order, every export target is
//              in it, every library .js has its .d.ts, every module of the
//              development copy (dist/dev) has its production module, and the
//              CLI is in it;
//   copies     the modules of the development copy import only one another,
//              and no other module imports one of them;
//   conditions plain Node resolves every entry to the production files and
//              `node --conditions=development` to the development copy, and a
//              known error says its code, values and link under the first and
//              its text as written under the second;
//   types      tsc --noEmit on a file that imports every entry, with a strict
//              consumer tsconfig (strict, noUncheckedIndexedAccess,
//              exactOptionalPropertyTypes, noPropertyAccessFromIndexSignature,
//              skipLibCheck false, and neither allowImportingTsExtensions nor
//              erasableSyntaxOnly), under moduleResolution bundler and
//              nodenext, and core and physics under nodenext without lib.dom,
//              with every TypeScript version asked for, using @webgpu/types
//              for browser code on TypeScript 5;
//   node       plain Node imports every entry, steps a small physics world,
//              calls the math, runs body bindings and the follow camera
//              through the update sequence and through a loop of its own,
//              and packs a GLB with zorzajs/pack and no codecs, which
//              zorzajs/asset reads, and whose refusal keeps its full text;
//   cli        the installed bin builds and inspects a GLB pack, and the matching
//              installed zorzajs/asset reads its compressed mesh; it packs a model with
//              a selected node (--node), and zorzajs/anim and zorzajs look the node up,
//              pose it through a clip and answer false for stale handles;
//   audio      the installed audio CLI generates a manifest and diagnoses missing FFmpeg;
//   vite       a Vite build of a page that imports only createEngine, of one
//              that imports only createEngine2D, of one that imports only
//              createOrbit, EngineError and vec3, and of one that imports only
//              zorzajs/pack, which must import no Node module (Vite's warnings
//              and the bundle are scanned, and a page that imports node:zlib
//              must be found), with their sizes; and two
//              builds of a page that provokes the known error, one with the
//              development condition set in resolve.conditions (it has the
//              text and no code) and one without (the code and not the text);
//   start      each backend's start in the createEngine build and in the
//              createEngine2D build: the page's entry and the backend's dynamic
//              entry with every chunk they import statically, minified and with
//              brotli per file, held under the ceiling in tools/start-ceiling.json.
//              The brotli figure it holds is taken with the content hash in
//              every chunk name zeroed, so it moves with the start's own bytes
//              and not with the hash of a chunk loaded later; the figure for
//              the files as a server sends them is printed beside it.
//              This measures the stock path of the selected backend. Auto
//              fallback can also fetch WebGPU probe code before WebGL 2 starts.
//              Vite merges chunks that esbuild keeps apart, so these figures run
//              a few percent under an esbuild metafile's and are not what
//              tools/size.ts reports.
//
//   node tools/check-package.ts [--package <dir> | --from-npm <tag-or-version>] [--out <dir>] [--typescript <versions>] [--vite 8.4.0] [--cli-node <path>] [--keep] [--write-ceiling]
//
// --out keeps the tarball it checked in that directory: the publish workflow
// uploads exactly that file and publishes it.
//
// --write-ceiling lowers the ceiling to what this build measured; it never
// raises a figure, so raising one is a hand edit that review sees. The ceiling
// holds for the pinned Vite and rolldown on the local package: with another
// --vite or with --from-npm the starts are reported, not compared.
//
// TypeScript and Vite are installed from npm into the temporary directory,
// so each consumer is tested independently of the repository toolchain.
// Exits non-zero when any check fails.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { copyCrossing, DEV_DIST, DEVELOPMENT_CONDITION, DIST, PACKAGE_DIR, ROOT_FILES } from './build-package.ts';
import { CODE_PATTERN, errorCode } from './error-codes.ts';
import { findImports, parseSource } from './typescript-source.ts';

const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** The versions CI checks with; --typescript and --vite override them. */
export const TYPESCRIPT_VERSIONS: readonly string[] = ['5.7.2', '5.9.3', '6.0.3', '7.0.2'];
const WEBGPU_TYPES = '@webgpu/types';
const WEBGPU_TYPES_VERSION = '0.1.74';
export const VITE_VERSION = '8.4.0';
/** Vite 8.4.0 takes rolldown ~1.3.2, and a patch can change the minified bytes: the start ratchet installs this one. */
export const ROLLDOWN_VERSION = '1.3.4';
/** The committed ceiling on each backend's start (brotli in the unit START_BROTLI); it only moves down (--write-ceiling). */
export const START_CEILING_FILE = 'tools/start-ceiling.json';
/** Where each backend's start begins in the Vite build of the engine page: the dynamic import createEngine makes. */
export const START_BACKENDS: Readonly<Record<string, string>> = {
  webgpu: 'zorzajs/dist/src/render/webgpu-backend.js',
  webgl2: 'zorzajs/dist/src/render/gl/renderer.js',
};
/** Where each backend's start begins in the Vite build of the 2D page: the dynamic import createEngine2D makes. */
export const START_BACKENDS_2D: Readonly<Record<string, string>> = {
  webgpu: 'zorzajs/dist/src/2d/webgpu.js',
  webgl2: 'zorzajs/dist/src/2d/webgl2.js',
};
/** The record of the ceiling file that holds a page's starts. */
export type StartField = 'starts' | 'starts2d';
/** The Vite pages whose starts the ceiling holds: their backends, their record and the name of their check. */
export const START_PAGES: Readonly<Record<string, { readonly field: StartField; readonly backends: Readonly<Record<string, string>>; readonly label: string }>> = {
  engine: { field: 'starts', backends: START_BACKENDS, label: 'start of each backend' },
  '2d': { field: 'starts2d', backends: START_BACKENDS_2D, label: '2D start of each backend' },
};
/**
 * Brotli may exceed its ceiling by this fraction, since two Node 26 releases can bundle different brotli
 * builds. Minified bytes come from the pinned Vite and rolldown alone and get no slack.
 */
export const BROTLI_SLACK = 0.002;

/** Paths a published tarball must hold besides the built files: manifest, readme and licence. */
export const REQUIRED_IN_TARBALL: readonly string[] = ['package.json', ...ROOT_FILES];

/** The conditions of every package entry, in this order: the shared declarations, the development copy, the production files. */
export const ENTRY_CONDITIONS: readonly string[] = ['types', DEVELOPMENT_CONDITION, 'default'];

const inDevelopmentCopy = (path: string): boolean => path.startsWith(`${DEV_DIST}/`);
/** The production module a module of the development copy copies: `dist/dev/src/a.js` → `dist/src/a.js`. */
const productionTwin = (path: string): string => `${DIST}/${path.slice(DEV_DIST.length + 1)}`;

/**
 * Paths a published tarball may hold: those it must hold and the built files. The development copy holds library
 * JavaScript alone: its declarations are those of the production files.
 */
export function allowedInTarball(path: string): boolean {
  if (REQUIRED_IN_TARBALL.includes(path)) return true;
  if (inDevelopmentCopy(path)) return /^(src|shaders)\/.+\.js$/.test(path.slice(DEV_DIST.length + 1));
  return path.startsWith(`${DIST}/`) && (path.endsWith('.js') || path.endsWith('.d.ts'));
}

/**
 * What is wrong with a tarball's file list (paths as `npm pack --json` gives them) for its manifest's "exports":
 * a disallowed or missing path, an entry without the conditions of ENTRY_CONDITIONS or whose development target is not
 * the development copy of its default one, an export target missing, a library .js without its .d.ts, or a module of
 * the development copy without its production module.
 */
export function tarballProblems(
  paths: readonly string[], exportsMap: Readonly<Record<string, string | Readonly<Record<string, string>>>>,
): string[] {
  const problems: string[] = [];
  for (const p of paths) if (!allowedInTarball(p)) problems.push(`unexpected ${p}`);
  for (const p of REQUIRED_IN_TARBALL) if (!paths.includes(p)) problems.push(`missing ${p}`);
  for (const [subpath, target] of Object.entries(exportsMap)) {
    const targets = typeof target === 'string' ? [target] : Object.values(target);
    for (const t of targets) if (!paths.includes(t.slice(2))) problems.push(`exports["${subpath}"] names ${t}, which the tarball lacks`);
    if (subpath === './package.json') continue;
    const conditions = typeof target === 'string' ? [] : Object.keys(target);
    if (typeof target === 'string' || conditions.join() !== ENTRY_CONDITIONS.join()) {
      problems.push(`exports["${subpath}"] has ${conditions.length ? `the conditions ${conditions.join(', ')}` : 'no conditions'}, not ${ENTRY_CONDITIONS.join(', ')}`);
      continue;
    }
    const development = target[DEVELOPMENT_CONDITION]!, production = target.default!;
    if (!inDevelopmentCopy(development.slice(2)) || productionTwin(development.slice(2)) !== production.slice(2)) {
      problems.push(`exports["${subpath}"] "${DEVELOPMENT_CONDITION}" names ${development}, not the development copy of ${production}`);
    }
  }
  for (const p of paths) {
    if (!p.endsWith('.js') || p.startsWith(`${DIST}/tools/`)) continue;
    if (inDevelopmentCopy(p)) {
      if (!paths.includes(productionTwin(p))) problems.push(`${p} copies no production module (${productionTwin(p)})`);
    } else if (!paths.includes(`${p.slice(0, -3)}.d.ts`)) {
      problems.push(`${p} has no .d.ts`);
    }
  }
  return problems;
}

/**
 * Relative imports that cross between the development copy and the rest of the package, or name no module of it, in
 * `files` (path in the package → JavaScript). Either crossing would let one app load both copies: two EngineError
 * classes and two of every module's state.
 */
export function copyImportProblems(files: Readonly<Record<string, string>>): string[] {
  const problems: string[] = [];
  for (const [file, code] of Object.entries(files)) {
    for (const { specifier } of findImports(parseSource(code))) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const target = posix.join(posix.dirname(file), specifier);
      const crossing = copyCrossing(file, target);
      if (!Object.hasOwn(files, target)) problems.push(`${file}: '${specifier}' names no module of the package`);
      else if (crossing !== null) problems.push(`${file}: '${specifier}' ${crossing}`);
    }
  }
  return problems;
}

/**
 * The error the condition checks provoke, in an entry that needs no GPU: `sphere(Number.NaN)` of zorzajs/geometry
 * (src/asset/primitives.ts). The development copy throws its text as written; the production files throw its code,
 * its values and a link to docs/reference/errors.md.
 */
export const KNOWN_ERROR = {
  entry: 'zorzajs/geometry',
  call: 'sphere(Number.NaN)',
  template: '{0}: {1} is {2}, not a finite number',
  values: ['sphere', 'radius', 'NaN'],
  text: 'sphere: radius is NaN, not a finite number',
  /** The longest text of the template, which a bundle of the development copy holds and one of the production files does not. */
  fragment: ', not a finite number',
} as const;

const knownCode = (): string => errorCode(KNOWN_ERROR.template);
/** The production message of KNOWN_ERROR: its code, its values separated by `|`, and the link to its row. */
export function knownProductionMessage(): RegExp {
  const code = knownCode();
  return new RegExp(`^${code} ${KNOWN_ERROR.values.join('\\|')} https://github\\.com/\\S+/docs/reference/errors\\.md#${code.toLowerCase()}$`);
}

/** What one Node run of the script conditionsCheck writes reports. `resolved` maps each entry to the path in the package it loads. */
export interface ConditionRun {
  resolved: Record<string, string>;
  sameClass: boolean;
  error: { message: string; engineError: boolean } | null;
}

/** What is wrong with a Node run with the development condition (`development`) or without it. */
export function conditionProblems(run: ConditionRun, development: boolean): string[] {
  const problems: string[] = [];
  const entries = Object.entries(run.resolved);
  if (entries.length === 0) problems.push('no entry was resolved');
  for (const [specifier, path] of entries) {
    const ok = development ? inDevelopmentCopy(path) : path.startsWith(`${DIST}/`) && !inDevelopmentCopy(path);
    if (!ok) problems.push(`${specifier} loads ${path}, not ${development ? 'the development copy' : 'the production files'}`);
  }
  if (!run.sameClass) problems.push('zorzajs and zorzajs/core export different EngineError classes');
  if (run.error === null) problems.push(`${KNOWN_ERROR.call} did not throw`);
  else {
    if (!run.error.engineError) problems.push(`${KNOWN_ERROR.call} threw something other than the EngineError of zorzajs and zorzajs/core`);
    if (development && run.error.message !== KNOWN_ERROR.text) problems.push(`${KNOWN_ERROR.call} says "${run.error.message}", not "${KNOWN_ERROR.text}"`);
    if (!development && !knownProductionMessage().test(run.error.message)) {
      problems.push(`${KNOWN_ERROR.call} says "${run.error.message}", not ${knownCode()} with ${KNOWN_ERROR.values.join('|')} and the link`);
    }
  }
  return problems;
}

/** What is wrong with the JavaScript of a bundle of the known error's page, built with the development condition or without it. */
export function bundleProblems(js: string, development: boolean): string[] {
  const problems: string[] = [];
  const codes = [...new Set(js.match(CODE_PATTERN) ?? [])];
  const hasText = js.includes(KNOWN_ERROR.fragment);
  if (development) {
    if (!hasText) problems.push(`the text "${KNOWN_ERROR.fragment}" is missing`);
    if (codes.length > 0) problems.push(`it holds error codes (${codes.slice(0, 5).join(', ')}), so production modules are in it`);
    if (js.includes('errors.md#')) problems.push('it holds the link of the production EngineError');
  } else {
    if (hasText) problems.push(`it holds the text "${KNOWN_ERROR.fragment}"`);
    if (!codes.includes(knownCode())) problems.push(`the code ${knownCode()} is missing`);
  }
  return problems;
}

/** The strict settings a consumer may use; none of them may report an error inside the package. */
export const STRICT_CONSUMER: Readonly<Record<string, unknown>> = {
  target: 'ES2023',
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noPropertyAccessFromIndexSignature: true,
  noImplicitOverride: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noUncheckedSideEffectImports: true,
  verbatimModuleSyntax: true,
  isolatedModules: true,
  forceConsistentCasingInFileNames: true,
  skipLibCheck: false,
  noEmit: true,
  types: [],
};

/** Consumer compiler options and source file for each module resolution mode. */
export const CONSUMER_CONFIGS: Readonly<Record<string, { options: Record<string, unknown>; file: string; what: string; browser: boolean }>> = {
  bundler: {
    options: { module: 'preserve', moduleResolution: 'bundler', lib: ['ES2023', 'DOM', 'DOM.Iterable'] },
    file: 'consumer.ts', what: 'every entry, lib.dom', browser: true,
  },
  nodenext: {
    options: { module: 'nodenext', moduleResolution: 'nodenext', lib: ['ES2023', 'DOM', 'DOM.Iterable'] },
    file: 'consumer.ts', what: 'every entry, lib.dom', browser: true,
  },
  'nodenext, no DOM': {
    options: { module: 'nodenext', moduleResolution: 'nodenext', lib: ['ES2023'] },
    file: 'consumer-node.ts', what: 'core and both physics entries, no lib.dom', browser: false,
  },
};

// A game's code: each entry imported by name, values and types used, so the
// declarations are read the way a game reads them.
const CONSUMER_TS = `import {
  applyOrbit, checkBackendSupport, createEngine, createModel, createOrbit, EngineError, fetchPackStream, geometry, placeModel,
  type AlphaMode, type Backend, type BackendSupport, type Camera, type Caps, type Engine, type LightDesc, type MeshDesc,
  type PackContent, type Scene, type SceneContent, type TextureRegion, type ViewDesc,
} from 'zorzajs';
import { createAnimWorld, type AnimWorld } from 'zorzajs/anim';
import { checkBackendSupport as check2DBackendSupport, createEngine2D, type Camera2D, type Engine2D, type Palette2D } from 'zorzajs/2d';
import { createAudio, dbToGain, type CreateAudioOptions } from 'zorzajs/audio';
import { createActionMap, createInput, Key, type Input } from 'zorzajs/input';
import { boxShape, sphereShape, World, type BodyDef } from 'zorzajs/physics';
import { openPack, type PackContent as AssetContent, type PackToc } from 'zorzajs/asset';
import { mat4, quat, scalar, vec3, type Clock } from 'zorzajs/core';
import { catmullRomCurve, cylinder, tube, type BuildOptions, type Geometry, type Model } from 'zorzajs/geometry';
import { buildPack, GlbError, type PackBuildOptions, type PackCodecs, type PackInput, type PackResult } from 'zorzajs/pack';

export async function inspectBackend(): Promise<Backend | null> {
  const check: typeof check2DBackendSupport = checkBackendSupport;
  const support: BackendSupport = await check();
  return support.auto;
}

export type ContentTypes = [AlphaMode, Caps, Palette2D, PackToc, TextureRegion, ViewDesc];
export type Internal2DCamera = Extract<keyof Camera2D, 'setScreenOrigin' | 'snapPhaseX' | 'snapPhaseY'>;
// The installed declaration must exclude the renderer's pixel-snap helpers.
export function checkCameraVisibility(property: Internal2DCamera): never { return property; }

export interface Game { engine: Engine; scene: Scene; camera: Camera; input: Input; anim: AnimWorld; world: World }

export async function start2D(canvas: HTMLCanvasElement): Promise<Engine2D> {
  const engine = await createEngine2D(canvas);
  const scene = engine.createScene();
  const texture = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
  scene.addSprite({ texture });
  engine.render(scene, engine.createCamera({ x: 0.5, y: 0.5 }));
  return engine;
}

export async function start(canvas: HTMLCanvasElement, url: string): Promise<Game> {
  const engine: Engine = await createEngine(canvas);
  const pack = await fetchPackStream(url);
  const content: PackContent = await pack.content();
  const asset: AssetContent = content;
  const sceneContent: SceneContent = {
    meshes: asset.meshes, textures: asset.textures, materials: asset.materials, statics: placeModel(content, 'level', [0, 0, 0]), lights: [],
  };
  const scene: Scene = await engine.createScene(sceneContent);
  const camera = engine.createCamera();
  const orbit = createOrbit();
  applyOrbit(orbit, camera);
  const light: LightDesc | undefined = undefined;
  if (light) scene.setLight(0, light);
  const input = createInput();
  createActionMap(input);
  const anim = createAnimWorld();
  const world = new World();
  const def: BodyDef = { shape: sphereShape(0.5), mass: 1, position: [0, 2, 0] };
  world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  world.createBody(def);
  return { engine, scene, camera, input, anim, world };
}

export function audio(options: CreateAudioOptions): number {
  createAudio(options);
  return dbToGain(-6);
}

export function math(clock: Clock | null): number {
  const up = vec3.cross(vec3.create(), vec3.create(1, 0, 0), vec3.create(0, 1, 0));
  const m = mat4.create();
  const q = quat.create();
  const first: number | undefined = up[0];
  return (first ?? 0) + m[0]! + q[3]! + scalar.clamp(2, 0, 1) + (clock === null ? 0 : 1) + Key.Space;
}

export function fail(message: string): never {
  throw new EngineError(message);
}

export const reader: typeof openPack = openPack;

export function contentContract(scene: Scene): void {
  scene.setLight(0, { kind: 'point', position: [1, 2, 3], range: 5 });
  const misplaced = { kind: 'directional' as const, direction: [0, -1, 0], position: [0, 1, 0] };
  // @ts-expect-error Directional lights reject position even through a variable.
  scene.setLight(0, misplaced);
  // @ts-expect-error Spot lights need both cone half-angles.
  scene.setLight(0, { kind: 'spot', position: [0, 1, 0], range: 5, direction: [0, -1, 0], outerAngle: 0.7 });
}

export function packInPage(file: string, bytes: Uint8Array, codecs?: PackCodecs): PackResult | string {
  const input: PackInput = { file, bytes };
  const options: PackBuildOptions = codecs === undefined ? { compress: ['bc'] } : { compress: ['bc'], codecs };
  try {
    return buildPack([input], options);
  } catch (e) {
    if (e instanceof GlbError) return e.message;
    throw e;
  }
}

export function model(): MeshDesc {
  const options: BuildOptions = { flat: true };
  const body: Geometry = geometry.box(1, 2, 1);
  const m: Model = createModel().add(body, { material: 0, color: 0xff8800 }).add(cylinder(0.2, 0.2, 1, 8), { rotation: [Math.PI / 2, 0, 0] });
  m.group({ position: [0, 1, 0], scale: [1, -1, 1] }).add(tube(catmullRomCurve([[0, 0, 0], [1, 1, 0], [2, 0, 1]]), 8, 0.1, 4), { material: 1 });
  return m.build('thing', options);
}
`;

const CONSUMER_NODE_TS = `import { quat, vec3 } from 'zorzajs/core';
import { boxShape, RayHit, sphereShape, World } from 'zorzajs/physics';
import { boxShape2D, circleShape2D, World2D, type BodyDef2D } from 'zorzajs/physics2d';

export function run(): number {
  const world = new World();
  world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  const ball = world.createBody({ shape: sphereShape(0.5), mass: 1, position: [0, 2, 0] });
  for (let i = 0; i < 60; i++) world.step(1 / 60);
  const p = new Float64Array(3);
  world.getPosition(ball, p);
  const hit = new RayHit();
  world.rayCast(0, 10, 0, 0, -1, 0, 20, hit);
  const q = quat.create();
  const xy = new World2D();
  xy.createCollider(xy.createBody({ type: 'static', position: [0, -0.5] }), { shape: boxShape2D(8, 1) });
  const body: BodyDef2D = { position: [0, 2] };
  xy.createCollider(xy.createBody(body), { shape: circleShape2D(0.5) });
  xy.stepFixed();
  return vec3.length(vec3.create(p[0], p[1], p[2])) + q[3]! + hit.distance + xy.stepCount;
}
`;

// Plain Node: every entry at module load, then the math and a physics step.
const NODE_CHECK = `import * as root from 'zorzajs';
import { createEngine2D } from 'zorzajs/2d';
import * as anim from 'zorzajs/anim';
import * as audio from 'zorzajs/audio';
import * as input from 'zorzajs/input';
import * as asset from 'zorzajs/asset';
import * as geometry from 'zorzajs/geometry';
import { vec3 } from 'zorzajs/core';
import { World, boxShape, cameraObstruction, sphereShape } from 'zorzajs/physics';
import { World2D, boxShape2D, circleShape2D } from 'zorzajs/physics2d';
import * as packer from 'zorzajs/pack';
import { readFileSync } from 'node:fs';

const cross = vec3.cross(vec3.create(), vec3.create(1, 0, 0), vec3.create(0, 1, 0));
const world = new World();
world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
const ball = world.createBody({ shape: sphereShape(0.5), mass: 1, position: [0, 2, 0] });
for (let i = 0; i < 120; i++) world.step(1 / 60);
const p = new Float64Array(3);
world.getPosition(ball, p);
const mesh = geometry.createModel().add(geometry.box(1, 2, 1), { material: 1 }).add(geometry.sphere(0.5, 8, 4), { position: [0, 1.5, 0] }).build('m');
const xy = new World2D();
xy.createCollider(xy.createBody({ type: 'static', position: [0, -0.5] }), { shape: boxShape2D(8, 1) });
const circle = xy.createBody({ position: [0, 2] });
xy.createCollider(circle, { shape: circleShape2D(0.5) });
for (let i = 0; i < 120; i++) xy.stepFixed();
const y2d = xy.writePose(circle, new Float64Array(3))[1];
// Body bindings and the follow camera, through the update sequence and through a loop of the consumer's own: a
// scene is anything with syncBody, a camera anything with position and target. A wall stands behind the player.
const simulate = useHelper => {
  const sim = new World();
  sim.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  sim.createBody({ type: 'static', shape: boxShape(4, 4, 0.2), position: [0, 2, 3] });
  const player = sim.createBody({ shape: boxShape(1, 1, 1), position: [0, 0.5, 0] });
  const copy = new Float64Array(7);
  let synced = 0;
  const scene = { syncBody: (instance, w, body, interpolate) => w.writePose(body, copy, interpolate) && ++synced > 0 };
  const bindings = root.createBodyBindings();
  bindings.bind(1, player);
  const camera = { position: new Float32Array(3), target: new Float32Array(3) };
  const rig = root.createFollowCamera();
  const obstruction = cameraObstruction(sim, { filter: { excludeBody: player } });
  const pose = new Float64Array(7);
  const frame = useHelper
    ? root.createSimulationUpdate({ scene, world: sim, bindings, follow: { rig, camera, target: player, obstruction } })
    : dt => { sim.step(dt); bindings.sync(scene, sim); if (sim.writePose(player, pose, true)) root.updateFollowCamera(rig, camera, pose, dt, obstruction); };
  for (let i = 0; i < 60; i++) frame(1 / 60, i / 60);
  return { hash: sim.hash(), synced, arm: rig.distance, camera: Array.from(camera.position) };
};
const helper = simulate(true), own = simulate(false);
// The packer with no codecs: its own deflate compresses the quad's vertices, and zorzajs/asset reads them back.
const packed = packer.buildPack([{ file: 'level.glb', bytes: new Uint8Array(readFileSync('level.glb')) }]);
const opened = await asset.openPack(packed.bytes, { verify: true });
let refusal = '';
try { packer.buildPack([{ file: 'x.glb', bytes: new Uint8Array(4) }]); } catch (e) { refusal = e instanceof packer.GlbError && e instanceof asset.PackError ? e.message : String(e); }
process.stdout.write(JSON.stringify({
  pack: { codecs: packed.toc.sections.map(s => s.codec), indices: (await opened.mesh(0)).submeshes[0].indexCount, refusal },
  cross: Array.from(cross), y: p[1], y2d, steps: world.stepCount, vertices: mesh.vertexCount, submeshes: mesh.submeshes.length,
  simulation: { same: JSON.stringify(helper) === JSON.stringify(own), synced: helper.synced, arm: helper.arm },
  functions: [root.createEngine, root.createModel, root.geometry.box, createEngine2D, anim.createAnimWorld, audio.createAudio, input.createInput, asset.openPack].map(f => typeof f),
}));
`;

const page = (script: string): string =>
  `<!doctype html>\n<html><head><meta charset="utf-8"><title>check</title></head>\n<body><canvas></canvas><script type="module" src="./${script}"></script></body></html>\n`;
const VITE_PAGES: Readonly<Record<string, { what: string; main: string; noNode?: boolean }>> = {
  '2d': {
    what: 'createEngine2D only',
    main: `import { createEngine2D } from 'zorzajs/2d';\nconst canvas = document.querySelector('canvas');\ncreateEngine2D(canvas).then(engine => console.log(engine.stats));\n`,
  },
  engine: {
    what: 'createEngine only',
    main: `import { createEngine } from 'zorzajs';\nconst canvas = document.querySelector('canvas');\ncreateEngine(canvas).then(engine => console.log(engine.caps));\n`,
  },
  small: {
    what: 'createOrbit, EngineError and vec3',
    main: `import { createOrbit, EngineError } from 'zorzajs';\nimport { vec3 } from 'zorzajs/core';\nconsole.log(createOrbit(), new EngineError('x'), vec3.create(1, 2, 3));\n`,
  },
  pack: {
    what: 'zorzajs/pack only',
    main: `import { buildPack } from 'zorzajs/pack';\nconst canvas = document.querySelector('canvas');\n`
      + `canvas.addEventListener('drop', async (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; `
      + `console.log(buildPack([{ file: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }]).bytes.length); });\n`,
    noNode: true,
  },
};

interface Outcome { name: string; ok: boolean; detail: string }

/** The `node:` modules a bundle's JavaScript names in quotes (an import, an export or a dynamic import). */
export function nodeSpecifiers(js: string): string[] {
  return [...js.matchAll(/["'`](node:[A-Za-z0-9_/]+)["'`]/g)].map(m => m[1]!);
}

/**
 * The modules a Vite build for the browser replaced with an empty stub, from its log: Vite 8 bundles no trace of a
 * Node builtin a page imports (`node:zlib` becomes `{}`) and only warns that it "has been externalized for browser
 * compatibility".
 */
export function externalizedModules(log: string): string[] {
  return [...log.matchAll(/Module "([^"]+)" has been externalized for browser compatibility/g)].map(m => m[1]!);
}

/** A page whose build must report `node:zlib`: the control of the check that the zorzajs/pack page imports no Node module. */
const NODE_CONTROL_PAGE = `import { deflateSync } from 'node:zlib';\nconst canvas = document.querySelector('canvas');\ncanvas.addEventListener('drop', () => console.log(deflateSync(new Uint8Array(4))));\n`;

function run(command: string, args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  // npm is npm.cmd on Windows, which only a shell runs.
  return spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 1 << 28, shell: process.platform === 'win32' && command === 'npm' });
}

function npm(args: readonly string[], cwd: string): string {
  const r = run('npm', [...args, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], cwd);
  if (r.status !== 0) throw new Error(`npm ${args.join(' ')} failed (exit ${r.status}):\n${r.stderr || r.stdout || r.error?.message}`);
  return r.stdout;
}

const kB = (n: number): string => `${(n / 1000).toFixed(1)} kB`;
const errorCount = (output: string): number => (output.match(/error TS\d+/g) ?? []).length;

function listFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(path, out); else out.push(path);
  }
  return out;
}

type PackInfo = { filename: string; size: number; unpackedSize: number; entryCount: number; files: { path: string }[] };

function pack(source: string, packDir: string): PackInfo {
  const out = npm(['pack', source, '--pack-destination', packDir, '--json'], packDir);
  // npm 11 prints an array of results, npm 12 an object keyed by package name.
  const parsed = JSON.parse(out) as PackInfo[] | Record<string, PackInfo>;
  const info = (Array.isArray(parsed) ? parsed : Object.values(parsed))[0];
  if (!info) throw new Error(`npm pack printed no result:\n${out}`);
  return info;
}

function checkContents(info: PackInfo, packageDir: string): Outcome {
  const paths = info.files.map(f => f.path);
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
    exports: Record<string, string | Record<string, string>>;
    bin?: Record<string, string>;
  };
  const problems = tarballProblems(paths, manifest.exports);
  const bin = manifest.bin?.['zorzajs'];
  if (!bin || !paths.includes(bin.replace(/^\.\//, ''))) problems.push('missing zorzajs executable');
  return {
    name: 'contents', ok: problems.length === 0,
    detail: `${info.filename}: ${info.entryCount} files, ${kB(info.size)} packed, ${kB(info.unpackedSize)} unpacked`
      + (problems.length ? `\n  ${problems.slice(0, 20).join('\n  ')}${problems.length > 20 ? `\n  … ${problems.length - 20} more` : ''}` : `; only ${REQUIRED_IN_TARBALL.join(', ')} and dist/`),
  };
}

function checkTypes(consumer: string, temp: string, versions: readonly string[]): Outcome[] {
  const installedPackage = join(consumer, 'node_modules', 'zorzajs');
  const readme = readFileSync(join(installedPackage, 'README.md'), 'utf8');
  const example = /<!-- first-mesh -->\r?\n\r?\n```ts\r?\n([\s\S]*?)\r?\n```/.exec(readme)?.[1];
  if (example === undefined || example.split(/\r?\n/).length >= 20) {
    throw new Error('the installed README needs a first-mesh TypeScript example under 20 lines');
  }
  const manifest: { name: string; exports: Record<string, unknown> } = JSON.parse(readFileSync(join(installedPackage, 'package.json'), 'utf8'));
  const exports = Object.keys(manifest.exports).filter(path => path !== './package.json')
    .map(path => `export * from ${JSON.stringify(manifest.name + path.slice(1))};`).join('\n');
  writeFileSync(join(consumer, 'readme.ts'), example);
  writeFileSync(join(consumer, 'all-exports.ts'), exports);
  writeFileSync(join(consumer, 'consumer.ts'), CONSUMER_TS);
  writeFileSync(join(consumer, 'consumer-node.ts'), CONSUMER_NODE_TS);
  const outcomes: Outcome[] = [];
  for (const version of versions) {
    const prefix = join(temp, `typescript-${version}`);
    const nodeModules = join(prefix, 'node_modules');
    const compiler = join(nodeModules, 'typescript');
    mkdirSync(prefix, { recursive: true });
    let needsWebGpuTypes: boolean;
    let installed: string;
    try {
      // Pin the compiler so adding the WebGPU declarations cannot update TypeScript.
      npm(['install', '--save-exact', '--prefix', prefix, `typescript@${version}`], temp);
      ({ version: installed } = JSON.parse(readFileSync(join(compiler, 'package.json'), 'utf8')) as { version: string });
      needsWebGpuTypes = Number.parseInt(installed, 10) < 6;
      if (needsWebGpuTypes) npm(['install', '--save-exact', '--prefix', prefix, `${WEBGPU_TYPES}@${WEBGPU_TYPES_VERSION}`], temp);
    } catch (error) {
      outcomes.push({ name: `TypeScript ${version}`, ok: false, detail: (error as Error).message });
      continue;
    }
    const tsc = join(compiler, 'bin', 'tsc');
    for (const [name, { options, file, what, browser }] of Object.entries(CONSUMER_CONFIGS)) {
      const withWebGpuTypes = browser && needsWebGpuTypes;
      const webGpuTypes = withWebGpuTypes ? { types: [WEBGPU_TYPES], typeRoots: [nodeModules] } : {};
      const config = join(consumer, `tsconfig.${name.toLowerCase().replace(/[^a-z]+/g, '-')}.json`);
      const files = browser ? [file, 'readme.ts', 'all-exports.ts'] : [file];
      writeFileSync(config, JSON.stringify({ compilerOptions: { ...STRICT_CONSUMER, ...options, ...webGpuTypes }, files }, null, 2));
      const r = run(process.execPath, [tsc, '-p', config, '--pretty', 'false'], consumer);
      const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
      const errors = errorCount(output);
      const coverage = browser ? `${what}, README first mesh and shared export names` : what;
      outcomes.push({
        name: `TypeScript ${installed}, ${name}`, ok: r.status === 0 && errors === 0,
        detail: `${coverage}${withWebGpuTypes ? `, ${WEBGPU_TYPES}@${WEBGPU_TYPES_VERSION}` : ''}: ${errors} error${errors === 1 ? '' : 's'}${r.status !== 0 && output ? `\n${output.split('\n').slice(0, 30).join('\n')}` : ''}`,
      });
    }
  }
  return outcomes;
}

/** The refusal the Node check provokes from zorzajs/pack: the packer's messages keep their full text in production. */
export const PACK_REFUSAL = 'x.glb: not a GLB (only 4 bytes)';

function checkNode(consumer: string): Outcome {
  writeCliFixture(join(consumer, 'level.glb'));
  writeFileSync(join(consumer, 'node-check.js'), NODE_CHECK);
  const r = run(process.execPath, ['node-check.js'], consumer);
  if (r.status !== 0) return { name: 'Node', ok: false, detail: `node-check.js failed:\n${r.stderr || r.stdout}` };
  const out = JSON.parse(r.stdout) as {
    cross: number[]; y: number; y2d: number; steps: number; vertices: number; submeshes: number; functions: string[];
    simulation: { same: boolean; synced: number; arm: number };
    pack: { codecs: string[]; indices: number; refusal: string };
  };
  const sim = out.simulation;
  const packed = out.pack.codecs.includes('deflate-raw') && out.pack.indices === 6 && out.pack.refusal === PACK_REFUSAL;
  const ok = out.cross.join() === '0,0,1' && out.steps === 120 && out.y > 0.45 && out.y < 0.55 && out.functions.every(f => f === 'function') &&
    Math.abs(out.y2d - 0.5) < 0.005 && out.vertices === 24 + 9 * 5 && out.submeshes === 2 && sim.same && sim.synced === 60 && sim.arm < 3 && packed;
  return {
    name: 'Node', ok,
    detail: `Node ${process.versions.node}: 11 entries imported. Cross [${out.cross.join(', ')}], resting heights after ${out.steps} steps: 3D ${out.y.toFixed(3)}, 2D ${out.y2d.toFixed(3)}. ` +
      `a model of a box and a sphere built into ${out.vertices} vertices in ${out.submeshes} submeshes. ` +
      `Body bindings and the follow camera ${sim.same ? 'agree' : 'disagree'} between the update sequence and a loop of its own ` +
      `(${sim.synced} poses copied, the arm ${sim.arm.toFixed(2)} m at a wall). ` +
      `zorzajs/pack packed a quad without codecs into sections ${out.pack.codecs.join(', ')}, read back as ${out.pack.indices} indices; ` +
      `its refusal says "${out.pack.refusal}"`,
  };
}

/** Every relative import of the installed JavaScript stays on its side of the development copy (copyImportProblems). */
function checkCopies(installed: string): Outcome {
  const files: Record<string, string> = {};
  for (const path of listFiles(installed)) {
    const file = relative(installed, path).split(sep).join('/');
    if (file.endsWith('.js')) files[file] = readFileSync(path, 'utf8');
  }
  const development = Object.keys(files).filter(inDevelopmentCopy).length;
  const problems = copyImportProblems(files);
  return {
    name: 'development copy', ok: problems.length === 0 && development > 0,
    detail: problems.length > 0
      ? problems.slice(0, 20).join('\n  ') + (problems.length > 20 ? `\n  … ${problems.length - 20} more` : '')
      : `${development} modules under ${DEV_DIST}/ import only one another; the other ${Object.keys(files).length - development} import none of them`,
  };
}

// Run twice in the consumer, with and without --conditions=development: where each entry resolves, whether the two
// entries that export EngineError export one class, and what the known error says.
const conditionsCheck = (entries: readonly string[]): string => `import { EngineError } from 'zorzajs';
import { EngineError as CoreError } from 'zorzajs/core';
import { ${KNOWN_ERROR.call.split('(')[0]} } from '${KNOWN_ERROR.entry}';
const entries = ${JSON.stringify(entries)};
const resolved = Object.fromEntries(entries.map(s => [s, decodeURIComponent(new URL(import.meta.resolve(s)).pathname).split('/node_modules/zorzajs/').pop()]));
let error = null;
try { ${KNOWN_ERROR.call}; } catch (e) { error = { message: String(e?.message), engineError: e instanceof EngineError && e instanceof CoreError }; }
process.stdout.write(JSON.stringify({ resolved, sameClass: EngineError === CoreError, error }));
`;

function checkConditions(consumer: string): Outcome {
  const manifest = JSON.parse(readFileSync(join(consumer, 'node_modules', 'zorzajs', 'package.json'), 'utf8')) as { name: string; exports: Record<string, unknown> };
  const entries = Object.keys(manifest.exports).filter(p => p !== './package.json').map(p => manifest.name + p.slice(1));
  writeFileSync(join(consumer, 'conditions-check.js'), conditionsCheck(entries));
  const details: string[] = [];
  const problems: string[] = [];
  for (const development of [false, true]) {
    const how = development ? `node --conditions=${DEVELOPMENT_CONDITION}` : 'node';
    const r = run(process.execPath, [...development ? [`--conditions=${DEVELOPMENT_CONDITION}`] : [], 'conditions-check.js'], consumer);
    if (r.status !== 0) { problems.push(`${how}: conditions-check.js failed:\n${r.stderr || r.stdout}`); continue; }
    const out = JSON.parse(r.stdout) as ConditionRun;
    problems.push(...conditionProblems(out, development).map(p => `${how}: ${p}`));
    details.push(`${how}: ${entries.length} entries on ${development ? `${DEV_DIST}/` : `${DIST}/`}, ${KNOWN_ERROR.call} says "${out.error?.message}"`);
  }
  return { name: 'conditions', ok: problems.length === 0, detail: problems.length > 0 ? problems.join('\n  ') : details.join('; ') };
}

/** A quad, large enough for the packer to compress its vertex data. */
function writeCliFixture(path: string): void {
  const coordinates = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0];
  const binBytes = coordinates.length * 4;
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: binBytes }],
    bufferViews: [{ buffer: 0, byteLength: binBytes }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 6, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
  }));
  const jsonBytes = (json.length + 3) & ~3;
  const binHeader = 20 + jsonBytes;
  const binStart = binHeader + 8;
  const glb = Buffer.alloc(binStart + binBytes);
  glb.write('glTF'); glb.writeUInt32LE(2, 4); glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(jsonBytes, 12); glb.write('JSON', 16);
  glb.fill(0x20, 20, binHeader); json.copy(glb, 20);
  glb.writeUInt32LE(binBytes, binHeader); glb.write('BIN\0', binHeader + 4);
  coordinates.forEach((value, i) => glb.writeFloatLE(value, binStart + 4 * i));
  writeFileSync(path, glb);
}

/** A body with an empty child, 'hinge', 1 m above it, which the clip 'open' turns 90° about z. */
export function writeNodeFixture(path: string): void {
  const floats = [
    0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, // quad positions
    0, 1, // key times
    0, 0, 0, 1, 0, 0, Math.SQRT1_2, Math.SQRT1_2, // hinge rotations
  ];
  writeGlb(path, {
    asset: { version: '2.0' },
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'body', mesh: 0, children: [1] }, { name: 'hinge', translation: [0, 1, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    animations: [{ name: 'open', samplers: [{ input: 1, output: 2 }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }] }],
    buffers: [{ byteLength: floats.length * 4 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 72 }, { buffer: 0, byteOffset: 72, byteLength: 8 }, { buffer: 0, byteOffset: 80, byteLength: 32 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 6, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
      { bufferView: 2, componentType: 5126, count: 2, type: 'VEC4' },
    ],
  }, floats);
}

/** A GLB of `json` with `floats` as its BIN chunk. */
function writeGlb(path: string, json: unknown, floats: readonly number[]): void {
  const text = Buffer.from(JSON.stringify(json));
  const jsonBytes = (text.length + 3) & ~3, binBytes = floats.length * 4;
  const binHeader = 20 + jsonBytes, binStart = binHeader + 8;
  const glb = Buffer.alloc(binStart + binBytes);
  glb.write('glTF'); glb.writeUInt32LE(2, 4); glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(jsonBytes, 12); glb.write('JSON', 16);
  glb.fill(0x20, 20, binHeader); text.copy(glb, 20);
  glb.writeUInt32LE(binBytes, binHeader); glb.write('BIN\0', binHeader + 4);
  floats.forEach((value, i) => glb.writeFloatLE(value, binStart + 4 * i));
  writeFileSync(path, glb);
}

/**
 * What a game does with a selected node, run in the consumer project against the installed package: the TOC lists it,
 * nodeJoint finds it by name and by id, the clip turns it, and nodeWorldPose places it, answering false for a stale
 * scene handle and a removed animated instance.
 */
export const SELECTED_NODE_CHECK = `import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openPack } from 'zorzajs/asset';
import { loadModelAnimations, nodeJoint, createAnimWorld, createClip, createCursors, sampleClip } from 'zorzajs/anim';
import { nodeWorldPose } from 'zorzajs';
const pack = await openPack(await readFile('public/door.bin'), { verify: true });
assert.deepEqual(pack.toc.models[0].nodes.map((n) => n.name), ['hinge']);
const { skeleton, nodes } = await loadModelAnimations(pack, 'door');
const hinge = nodeJoint(nodes, 'hinge');
assert.equal(nodeJoint(nodes, 0), hinge);
assert.throws(() => nodeJoint(nodes, 'lid'), /lid/);
const world = createAnimWorld({ timings: false });
const inst = world.add(skeleton);
world.update(0);
// The placement: scene slot 0, 2 m along x.
const scene = { slotOf: (h) => (h === 7 ? 0 : -1), transforms: new Float32Array([2, 0, 0, 1, 0, 0, 0, 1]) };
const out = new Float32Array(8);
assert.equal(nodeWorldPose(scene, 7, inst, hinge, out), true);
assert.ok(Math.abs(out[0] - 2) < 1e-5 && Math.abs(out[1] - 1) < 1e-5 && Math.abs(out[2]) < 1e-5, 'the hinge at rest: ' + out);
const clip = createClip(skeleton, await pack.clip(pack.toc.models[0].clips[0]));
sampleClip(clip, createCursors(clip), 1, inst.input, null);
inst.dirty = true;
world.update(1 / 60);
assert.equal(nodeWorldPose(scene, 7, inst, hinge, out), true);
assert.ok(Math.abs(Math.abs(out[6]) - Math.SQRT1_2) < 1e-4 && Math.abs(Math.abs(out[7]) - Math.SQRT1_2) < 1e-4, 'turned by the clip: ' + out);
assert.equal(nodeWorldPose(scene, 8, inst, hinge, out), false, 'a stale scene handle');
world.remove(inst);
assert.equal(nodeWorldPose(scene, 7, inst, hinge, out), false, 'a removed animated instance');
console.log(JSON.stringify({ joint: hinge, joints: skeleton.jointCount }));
`;

type InstalledCli = (args: string[], env?: NodeJS.ProcessEnv) => SpawnSyncReturns<string>;

function checkCli(consumer: string, cliNode?: string): Outcome[] {
  const node = cliNode ? resolve(cliNode) : process.execPath;
  const version = run(node, ['--version'], consumer);
  const name = `CLI (Node ${version.stdout?.trim() || node})`;
  if (version.status !== 0) return [{ name, ok: false, detail: version.error?.message ?? version.stderr }];
  const installed = join(consumer, 'node_modules', 'zorzajs');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as { bin?: Record<string, string> };
  const bin = manifest.bin?.['zorzajs'];
  if (!bin) return [{ name, ok: false, detail: 'the installed package has no zorzajs bin' }];
  const cli: InstalledCli = (args, env) => cliNode
    ? run(node, [join(installed, bin), ...args], consumer, env)
    : run('npm', ['exec', '--offline', '--', 'zorzajs', ...args], consumer, env);
  return [checkPackCli(consumer, node, cli, name), checkNodePackCli(consumer, node, cli, `${name} selected nodes`), checkAudioCli(consumer, cli, `${name} audio`)];
}

function checkNodePackCli(consumer: string, node: string, cli: InstalledCli, name: string): Outcome {
  writeNodeFixture(join(consumer, 'door.glb'));
  const built = cli(['pack', 'door.glb', '--node', 'hinge', '--out', 'public/door.bin']);
  if (built.status !== 0) return { name, ok: false, detail: `pack --node failed:\n${built.stderr || built.stdout || built.error?.message}` };
  writeFileSync(join(consumer, 'node-pack-check.js'), SELECTED_NODE_CHECK);
  const read = run(node, ['node-pack-check.js'], consumer);
  return read.status === 0
    ? { name, ok: true, detail: 'packed a model with --node, then looked the node up, posed it through its clip and saw stale handles answer false, with the installed zorzajs/asset, zorzajs/anim and zorzajs' }
    : { name, ok: false, detail: read.stderr || read.stdout || read.error?.message || 'selected node check failed' };
}

function checkPackCli(consumer: string, node: string, cli: InstalledCli, name: string): Outcome {
  writeCliFixture(join(consumer, 'level.glb'));
  const built = cli(['pack', 'level.glb', '--out', 'public/level.bin']);
  if (built.status !== 0) return { name, ok: false, detail: `pack failed:\n${built.stderr || built.stdout || built.error?.message}` };
  const inspected = cli(['inspect', 'public/level.bin']);
  if (inspected.status !== 0 || !inspected.stdout.includes('deflate-raw')) {
    return { name, ok: false, detail: `inspect did not verify a compressed pack:\n${inspected.stderr || inspected.stdout || inspected.error?.message}` };
  }
  writeFileSync(join(consumer, 'cli-check.js'), `import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openPack } from 'zorzajs/asset';
const pack = await openPack(await readFile('public/level.bin'), { verify: true });
assert.equal(pack.toc.models.length, 1);
assert.equal((await pack.mesh(0)).submeshes[0].indexCount, 6);
`);
  const read = run(node, ['cli-check.js'], consumer);
  return read.status === 0
    ? { name, ok: true, detail: 'built a GLB pack, inspected the compressed data and loaded its mesh with zorzajs/asset' }
    : { name, ok: false, detail: read.stderr || read.stdout || read.error?.message || 'pack reader failed' };
}

function checkAudioCli(consumer: string, cli: InstalledCli, name: string): Outcome {
  const env = { ...process.env, FFMPEG: join(consumer, 'missing-ffmpeg') };
  const commands = ['sprite', 'manifest', 'envelope', 'loudness'];
  const help = cli(['audio', '--help'], env);
  if (help.status !== 0 || !commands.every(command => help.stdout.includes(`zorzajs audio ${command} `))) {
    return { name, ok: false, detail: `audio help did not list all four commands:\n${help.stderr || help.stdout || help.error?.message}` };
  }
  mkdirSync(join(consumer, 'audio'));
  // The manifest reads filenames alone. The codec tools reach the executable before they read the fixture.
  writeFileSync(join(consumer, 'audio', 'click.wav'), '');
  const manifest = cli(['audio', 'manifest', 'audio', '--out', 'public/library.json', '--prefix', 'audio/'], env);
  if (manifest.status !== 0) {
    return { name, ok: false, detail: `audio manifest failed:\n${manifest.stderr || manifest.stdout || manifest.error?.message}` };
  }
  const library = JSON.parse(readFileSync(join(consumer, 'public', 'library.json'), 'utf8')) as { files?: string[] };
  if (library.files?.length !== 1 || library.files[0] !== 'audio/click.wav') {
    return { name, ok: false, detail: 'audio manifest did not include audio/click.wav' };
  }
  const codecCommands = [
    ['sprite', 'audio', '--out', 'public/sprite'],
    ['envelope', 'audio', '--out', 'public/envelopes.json'],
    ['loudness', 'audio'],
  ];
  for (const args of codecCommands) {
    const result = cli(['audio', ...args], env);
    if (result.status !== 1 || !/Install FFmpeg and add ffmpeg to PATH/.test(result.stderr)) {
      return { name, ok: false, detail: `audio ${args[0]} did not diagnose missing FFmpeg:\n${result.stderr || result.stdout || result.error?.message}` };
    }
  }
  return { name, ok: true, detail: 'listed all four commands, generated a manifest and diagnosed missing FFmpeg for all codec commands' };
}

export interface ViteChunk { file: string; isEntry?: boolean; isDynamicEntry?: boolean; imports?: readonly string[] }
export type ViteManifest = Readonly<Record<string, ViteChunk>>;
/** A start's bytes: minified, and brotli with the content hash of every chunk name zeroed (hashlessChunks). */
export interface StartSize { minified: number; brotli: number }
/** A measured start: the two figures the ceiling holds, and brotli of the files as a server sends them. */
export interface MeasuredStart extends StartSize { served: number }
/** What a ceiling's brotli figures measure: the start files with the content hash of every chunk name zeroed (hashlessChunks). */
export const START_BROTLI = 'chunk hashes zeroed';
/**
 * The ceiling file: the toolchain it was measured with, what its brotli figures measure (START_BROTLI; a file without
 * it holds them as served, hashes included), and each page's starts by backend (START_PAGES).
 */
export interface StartCeiling { vite: string; rolldown: string; brotli?: string; starts: Record<string, StartSize>; starts2d: Record<string, StartSize> }

/**
 * The files a start of each backend loads, from a Vite build manifest: the page's entry and the
 * backend's dynamic entry, each with every chunk it imports statically. Throws when the manifest
 * lacks the entry or a backend, so a moved backend cannot pass by measuring as nothing.
 */
export function startFiles(manifest: ViteManifest, backends: Readonly<Record<string, string>> = START_BACKENDS): Record<string, string[]> {
  const entries = Object.keys(manifest).filter(key => manifest[key]?.isEntry === true);
  const [entry] = entries;
  if (entry === undefined || entries.length !== 1) throw new Error(`the Vite manifest has ${entries.length} entries, not one`);
  const files: Record<string, string[]> = {};
  for (const [backend, path] of Object.entries(backends)) {
    const dynamic = Object.keys(manifest).find(key => key === `node_modules/${path}` || key.endsWith(`/node_modules/${path}`));
    if (dynamic === undefined || manifest[dynamic]?.isDynamicEntry !== true) throw new Error(`the Vite manifest has no dynamic entry for ${path}`);
    const seen = new Set<string>();
    const todo = [entry, dynamic];
    for (let key = todo.pop(); key !== undefined; key = todo.pop()) {
      if (seen.has(key)) continue;
      const chunk = manifest[key];
      if (chunk === undefined) throw new Error(`the Vite manifest imports ${key} but does not list it`);
      seen.add(key);
      todo.push(...chunk.imports ?? []);
    }
    files[backend] = [...new Set([...seen].map(key => manifest[key]!.file))].sort();
  }
  return files;
}

/** The content hash Vite puts in a script's name: `name-hash.js`, eight characters of the URL-safe base64 alphabet. */
const CHUNK_HASH = /^(.*-)[A-Za-z0-9_-]{8}(\.js)$/;

/**
 * Rewrites a start file so that every script name of the build has its content hash zeroed. A start file names the
 * chunks it imports, the ones loaded later included, and a name carries the hash of that chunk's content: a change
 * to a chunk loaded later leaves every byte of the start in place but for those eight characters, and brotli then
 * moves by tens of bytes either way. With the hashes zeroed the compressed size depends on the start's own bytes
 * and on which chunks it names. The length is unchanged. Throws when a script of the build has no hash in its name,
 * so a build that names chunks another way cannot pass as measured.
 */
export function hashlessChunks(manifest: ViteManifest): (code: Buffer) => Buffer {
  const plain = new Map<string, string>();
  for (const { file } of Object.values(manifest)) {
    if (!file.endsWith('.js')) continue;
    const name = file.slice(file.lastIndexOf('/') + 1);
    if (!CHUNK_HASH.test(name)) throw new Error(`the Vite build names the script ${file} without a content hash`);
    plain.set(name, name.replace(CHUNK_HASH, '$100000000$2'));
  }
  // Longest first: a name that ends another must not be taken out of it.
  const names = [...plain.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  if (names.length === 0) return code => code;
  const any = new RegExp(names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  // latin1 keeps every byte as one character, and the names are ASCII.
  return code => Buffer.from(code.toString('latin1').replace(any, name => plain.get(name)!), 'latin1');
}

/**
 * Minified bytes and brotli bytes at quality 11, each file compressed on its own: with the chunk hashes zeroed
 * (`brotli`, what the ceiling holds) and as a server sends the file (`served`).
 */
export function startSize(dir: string, files: readonly string[], hashless: (code: Buffer) => Buffer): MeasuredStart {
  const compressed = (code: Buffer): number => brotliCompressSync(code, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length;
  let minified = 0, brotli = 0, served = 0;
  for (const file of files) {
    const code = readFileSync(join(dir, file));
    minified += code.length;
    served += compressed(code);
    brotli += compressed(hashless(code));
  }
  return { minified, brotli, served };
}

/** Whether one backend's start fits its ceiling, and what to do when it does not or when the ceiling could come down. */
export function compareStart(backend: string, measured: StartSize & { served?: number }, ceiling: StartSize | undefined): { ok: boolean; detail: string } {
  const bytes = (n: number): string => `${n.toLocaleString('en-US')} B`;
  const served = measured.served === undefined ? '' : `, ${bytes(measured.served)} brotli as served`;
  if (ceiling === undefined) {
    return { ok: false, detail: `${bytes(measured.minified)} minified, ${bytes(measured.brotli)} brotli${served}; ${START_CEILING_FILE} has no ceiling for ${backend}: add it with --write-ceiling` };
  }
  const sizes = `${bytes(measured.minified)} minified (ceiling ${bytes(ceiling.minified)}), ${bytes(measured.brotli)} brotli (ceiling ${bytes(ceiling.brotli)})${served}`;
  const over = [
    measured.minified > ceiling.minified ? `${bytes(measured.minified - ceiling.minified)} minified` : null,
    measured.brotli > Math.floor(ceiling.brotli * (1 + BROTLI_SLACK)) ? `${bytes(measured.brotli - ceiling.brotli)} brotli` : null,
  ].filter(s => s !== null);
  if (over.length > 0) return { ok: false, detail: `${sizes}: the start grew by ${over.join(' and ')}; trim it, the ceiling only moves down` };
  const lower = measured.minified < ceiling.minified || measured.brotli < ceiling.brotli;
  return { ok: true, detail: lower ? `${sizes}; lower the ceiling with node tools/check-package.ts --write-ceiling` : sizes };
}

/**
 * The ceiling --write-ceiling writes: each figure lowered to what was measured, never raised unless the toolchain
 * changed. A page or backend the previous ceiling lacks (a ceiling older than the 2D page) takes the measurement.
 * Brotli figures held in another unit (a ceiling written as served, before START_BROTLI) cannot be compared with the
 * measured ones, so each takes the measurement, while its minified figure is still only lowered.
 */
export function lowerCeiling(previous: StartCeiling | null, measured: StartCeiling): StartCeiling {
  if (previous === null || previous.vite !== measured.vite || previous.rolldown !== measured.rolldown) return measured;
  const sameUnit = previous.brotli === measured.brotli;
  const lower = (field: StartField): Record<string, StartSize> => {
    const starts: Record<string, StartSize> = {};
    for (const [backend, size] of Object.entries(measured[field])) {
      const old = previous[field]?.[backend];
      starts[backend] = old === undefined ? size
        : { minified: Math.min(old.minified, size.minified), brotli: sameUnit ? Math.min(old.brotli, size.brotli) : size.brotli };
    }
    return starts;
  };
  return { ...measured, starts: lower('starts'), starts2d: lower('starts2d') };
}

/** How checkVite treats each backend's start: compare it with the committed ceiling, write a lowered ceiling, or only report it. */
export type StartRatchet = 'compare' | 'write' | 'report';

function readCeiling(): StartCeiling | null {
  const path = join(ENGINE_ROOT, START_CEILING_FILE);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as StartCeiling : null;
}

/** Each backend's start in a page's Vite build, from its manifest. */
function measureStarts(outDir: string, backends: Readonly<Record<string, string>>): Record<string, MeasuredStart> {
  const manifest = JSON.parse(readFileSync(join(outDir, '.vite', 'manifest.json'), 'utf8')) as ViteManifest;
  const files = startFiles(manifest, backends), hashless = hashlessChunks(manifest);
  return Object.fromEntries(Object.entries(files).map(([b, f]) => [b, startSize(outDir, f, hashless)]));
}

/** Holds the measured starts of every page in START_PAGES under the ceiling, after writing it when asked. */
function checkStarts(project: string, version: string, starts: Partial<Record<StartField, Record<string, MeasuredStart>>>, ratchet: StartRatchet): Outcome[] {
  const name = `Vite ${version}, starts`;
  let rolldown: string;
  try {
    rolldown = (JSON.parse(readFileSync(join(project, 'node_modules', 'rolldown', 'package.json'), 'utf8')) as { version: string }).version;
  } catch (error) {
    return [{ name, ok: false, detail: (error as Error).message }];
  }
  if (ratchet !== 'report' && rolldown !== ROLLDOWN_VERSION) {
    return [{ name, ok: false, detail: `Vite ${version} built with rolldown ${rolldown}, not the pinned ${ROLLDOWN_VERSION}` }];
  }
  const previous = readCeiling();
  if (ratchet === 'write') {
    // A page that was not measured would lose its ceiling: lowerCeiling keeps only what it is given.
    if (starts.starts === undefined || starts.starts2d === undefined) {
      return [{ name, ok: false, detail: `--write-ceiling needs the start of every page; ${START_CEILING_FILE} is unchanged` }];
    }
    // The ceiling holds the two figures that are compared, not the as-served one.
    const held = (page: Record<string, MeasuredStart>): Record<string, StartSize> =>
      Object.fromEntries(Object.entries(page).map(([backend, { minified, brotli }]) => [backend, { minified, brotli }]));
    const next = lowerCeiling(previous, { vite: version, rolldown, brotli: START_BROTLI, starts: held(starts.starts), starts2d: held(starts.starts2d) });
    writeFileSync(join(ENGINE_ROOT, START_CEILING_FILE), `${JSON.stringify(next, null, 2)}\n`);
    console.log(`check-package: wrote ${START_CEILING_FILE}`);
  }
  const ceiling = ratchet === 'write' ? readCeiling() : previous;
  const toolchain = ceiling !== null && ceiling.vite === version && ceiling.rolldown === rolldown;
  return Object.values(START_PAGES).flatMap(({ field, label }) => Object.entries(starts[field] ?? {}).map(([backend, size]) => {
    const what = `Vite ${version}, ${label}, ${backend}`;
    if (ratchet === 'report') return { name: what, ok: true, detail: `${size.minified} B minified, ${size.brotli} B brotli, ${size.served} B brotli as served (not compared with ${START_CEILING_FILE})` };
    if (!toolchain) {
      const why = ceiling === null ? 'is missing' : `was measured with Vite ${ceiling.vite} and rolldown ${ceiling.rolldown}`;
      return { name: what, ok: false, detail: `${START_CEILING_FILE} ${why}: measure it with --write-ceiling` };
    }
    if (ceiling.brotli !== START_BROTLI) {
      // Comparing would give the start the hashes' bytes as room it does not have.
      return { name: what, ok: false, detail: `${START_CEILING_FILE} holds brotli ${ceiling.brotli === undefined ? 'as served' : `as "${ceiling.brotli}"`}, not with ${START_BROTLI}: measure it with --write-ceiling` };
    }
    const where = field === 'starts' ? backend : `${field}.${backend}`;
    return { name: what, ...compareStart(where, size, ceiling[field]?.[backend]) };
  }));
}

// Vite selects the development copy when NODE_ENV is anything but production, so every build states it; the build with
// the development condition gets it from its configuration alone.
const VITE_ENV: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
const CONDITIONS_PAGE = `import { EngineError } from 'zorzajs';
import { ${KNOWN_ERROR.call.split('(')[0]} } from '${KNOWN_ERROR.entry}';
try { ${KNOWN_ERROR.call}; } catch (e) { console.log(e instanceof EngineError, e.message); }
`;
/** Vite's default client conditions with "development" in place of "development|production". */
const DEVELOPMENT_VITE_CONFIG = `export default { resolve: { conditions: ['module', 'browser', '${DEVELOPMENT_CONDITION}'] } };\n`;

/** Two Vite builds of the known error's page: with the development condition in resolve.conditions, and as Vite builds it. */
function checkViteConditions(project: string, vite: string, version: string): Outcome[] {
  const root = join(project, 'conditions');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'index.html'), page('main.js'));
  writeFileSync(join(root, 'main.js'), CONDITIONS_PAGE);
  writeFileSync(join(project, 'development.config.js'), DEVELOPMENT_VITE_CONFIG);
  return [false, true].map((development): Outcome => {
    const name = `Vite ${version}, ${development ? `resolve.conditions ${DEVELOPMENT_CONDITION}` : 'default conditions'}`;
    const outDir = join(project, 'out', development ? 'conditions-development' : 'conditions-default');
    const config = development ? ['--config', join(project, 'development.config.js')] : [];
    const r = run(process.execPath, [vite, 'build', root, ...config, '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'], project, VITE_ENV);
    if (r.status !== 0) return { name, ok: false, detail: `vite build failed:\n${r.stderr || r.stdout}` };
    const scripts = existsSync(join(outDir, 'assets')) ? listFiles(join(outDir, 'assets')).filter(f => f.endsWith('.js')) : [];
    const problems = scripts.length === 0 ? ['no script was built'] : bundleProblems(scripts.map(f => readFileSync(f, 'utf8')).join('\n'), development);
    return {
      name, ok: problems.length === 0,
      detail: problems.length > 0 ? `${KNOWN_ERROR.call}: ${problems.join('; ')}` : development
        ? `${KNOWN_ERROR.call}: the text "${KNOWN_ERROR.fragment}" and no error code`
        : `${KNOWN_ERROR.call}: the code ${knownCode()} and not the text`,
    };
  });
}

function checkVite(tarball: string, temp: string, version: string, ratchet: StartRatchet): Outcome[] {
  const project = join(temp, 'vite');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'zorza-package-check-vite', version: '0.0.0', private: true, type: 'module' }));
  try {
    npm(['install', tarball, `vite@${version}`, ...ratchet === 'report' ? [] : [`rolldown@${ROLLDOWN_VERSION}`]], project);
  } catch (error) {
    return [{ name: `Vite ${version}`, ok: false, detail: (error as Error).message }];
  }
  const vite = join(project, 'node_modules', 'vite', 'bin', 'vite.js');
  const outcomes: Outcome[] = [];
  const starts: Partial<Record<StartField, Record<string, MeasuredStart>>> = {};
  for (const [name, { what, main, noNode }] of Object.entries(VITE_PAGES)) {
    const root = join(project, name);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'index.html'), page('main.js'));
    writeFileSync(join(root, 'main.js'), main);
    const outDir = join(project, 'out', name);
    const r = run(process.execPath, [vite, 'build', root, '--outDir', outDir, '--emptyOutDir', '--manifest', '--logLevel', 'warn'], project, VITE_ENV);
    if (r.status !== 0) { outcomes.push({ name: `Vite ${version}, ${name}`, ok: false, detail: `${what}: vite build failed:\n${r.stderr || r.stdout}` }); continue; }
    const scripts = existsSync(join(outDir, 'assets')) ? listFiles(join(outDir, 'assets')).filter(f => f.endsWith('.js')) : [];
    let bytes = 0, gzip = 0;
    const nodeImports = noNode ? externalizedModules(`${r.stdout ?? ''}${r.stderr ?? ''}`) : [];
    for (const f of scripts) {
      const code = readFileSync(f);
      bytes += statSync(f).size;
      gzip += gzipSync(code).length;
      if (noNode) nodeImports.push(...nodeSpecifiers(code.toString('utf8')));
    }
    outcomes.push({
      name: `Vite ${version}, ${name}`, ok: scripts.length > 0 && nodeImports.length === 0,
      detail: `${what}: ${scripts.length} script${scripts.length === 1 ? '' : 's'}, ${kB(bytes)} minified, ${kB(gzip)} with gzip`
        + (noNode ? (nodeImports.length === 0 ? ', no Node module imported' : `, imports ${[...new Set(nodeImports)].join(', ')}`) : ''),
    });
    const startPage = START_PAGES[name];
    if (startPage === undefined) continue;
    try {
      starts[startPage.field] = measureStarts(outDir, startPage.backends);
    } catch (error) {
      outcomes.push({ name: `Vite ${version}, ${startPage.label}`, ok: false, detail: (error as Error).message });
    }
  }
  outcomes.push(checkNodeControl(project, vite, version));
  outcomes.push(...checkViteConditions(project, vite, version));
  outcomes.push(...checkStarts(project, version, starts, ratchet));
  return outcomes;
}

/** A page that imports node:zlib must be found by the same scan, or the check of the zorzajs/pack page proves nothing. */
function checkNodeControl(project: string, vite: string, version: string): Outcome {
  const name = `Vite ${version}, node: control`, root = join(project, 'node-control'), outDir = join(project, 'out', 'node-control');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'index.html'), page('main.js'));
  writeFileSync(join(root, 'main.js'), NODE_CONTROL_PAGE);
  const r = run(process.execPath, [vite, 'build', root, '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'], project, VITE_ENV);
  if (r.status !== 0) return { name, ok: false, detail: `vite build failed:\n${r.stderr || r.stdout}` };
  const scripts = existsSync(join(outDir, 'assets')) ? listFiles(join(outDir, 'assets')).filter(f => f.endsWith('.js')) : [];
  const found = [...externalizedModules(`${r.stdout ?? ''}${r.stderr ?? ''}`), ...scripts.flatMap(f => nodeSpecifiers(readFileSync(f, 'utf8')))];
  return found.includes('node:zlib')
    ? { name, ok: true, detail: 'a page that imports node:zlib is found by the scan the zorzajs/pack page passes' }
    : { name, ok: false, detail: `a page that imports node:zlib was not found (found ${found.join(', ') || 'nothing'}): the scan of the zorzajs/pack page proves nothing` };
}

function main(): number {
  const { values } = parseArgs({
    options: {
      package: { type: 'string' },
      'from-npm': { type: 'string' },
      typescript: { type: 'string', default: TYPESCRIPT_VERSIONS.join(',') },
      vite: { type: 'string', default: VITE_VERSION },
      'cli-node': { type: 'string' },
      keep: { type: 'boolean', default: false },
      out: { type: 'string' },
      'write-ceiling': { type: 'boolean', default: false },
    },
  });
  const registryVersion = values['from-npm'];
  if (registryVersion !== undefined && (values.package !== undefined || !/^[a-zA-Z0-9][a-zA-Z0-9.+-]*$/.test(registryVersion))) {
    console.error('check-package: --from-npm takes a registry tag or version and cannot be combined with --package');
    return 1;
  }
  const compared = registryVersion === undefined && values.vite === VITE_VERSION;
  if (values['write-ceiling'] && !compared) {
    console.error(`check-package: --write-ceiling measures the local package with Vite ${VITE_VERSION}, so it cannot be combined with --from-npm or --vite`);
    return 1;
  }
  const ratchet: StartRatchet = !compared ? 'report' : values['write-ceiling'] ? 'write' : 'compare';
  const packageDir = resolve(values.package ?? join(ENGINE_ROOT, PACKAGE_DIR));
  if (registryVersion === undefined && !existsSync(join(packageDir, 'package.json'))) {
    console.error(`check-package: no package at ${packageDir}; build it first with node tools/build-package.ts`);
    return 1;
  }
  const temp = mkdtempSync(join(tmpdir(), 'zorza-check-package-'));
  const outcomes: Outcome[] = [];
  const report = (o: Outcome): void => {
    outcomes.push(o);
    console.log(`check-package: ${o.ok ? 'ok  ' : 'FAIL'} ${o.name}: ${o.detail}`);
  };
  try {
    const packDir = values.out ? resolve(values.out) : temp;
    mkdirSync(packDir, { recursive: true });
    const info = pack(registryVersion === undefined ? packageDir : `zorzajs@${registryVersion}`, packDir);
    const tarball = join(packDir, info.filename);
    if (values.out) console.log(`check-package: tarball ${tarball}`);
    const consumer = join(temp, 'consumer');
    mkdirSync(consumer, { recursive: true });
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'zorza-package-check', version: '0.0.0', private: true, type: 'module' }));
    npm(['install', tarball], consumer);
    report(checkContents(info, join(consumer, 'node_modules', 'zorzajs')));
    report(checkCopies(join(consumer, 'node_modules', 'zorzajs')));
    report(checkNode(consumer));
    report(checkConditions(consumer));
    for (const o of checkCli(consumer, values['cli-node'])) report(o);
    for (const o of checkTypes(consumer, temp, values.typescript.split(',').map(v => v.trim()).filter(Boolean))) report(o);
    for (const o of checkVite(tarball, temp, values.vite, ratchet)) report(o);
  } catch (error) {
    report({ name: 'run', ok: false, detail: (error as Error).message });
  } finally {
    if (values.keep) console.log(`check-package: kept ${temp}`);
    else rmSync(temp, { recursive: true, force: true });
  }
  const failed = outcomes.filter(o => !o.ok).length;
  console.log(failed === 0 ? `check-package: passed (${outcomes.length} checks)` : `check-package: FAILED (${failed} of ${outcomes.length} checks)`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
