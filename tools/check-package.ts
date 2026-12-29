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
//              zorzajs/asset reads; the packer's refusal of a broken file is
//              its codes with the file name and byte count and a link, and
//              under --conditions=development its sentence (PACK_REFUSAL);
//   cli        the installed bin builds and inspects a GLB pack, and the matching
//              installed zorzajs/asset reads its compressed mesh; it packs a model with
//              a selected node (--node), and zorzajs/anim and zorzajs look the node up,
//              pose it through a clip and answer false for stale handles; it refuses
//              a broken file with the packer's sentence (the bin runs the development copy);
//   init       the installed local CLI generates a JavaScript project pinned to its own version;
//   audio      the installed audio CLI generates a manifest and diagnoses missing FFmpeg;
//   vite       a Vite build of a page that imports only createEngine, of one
//              that imports only createEngine2D, of one that imports only
//              createOrbit, EngineError and vec3, and of one that imports only
//              zorzajs/pack, which must import no Node module (Vite's warnings
//              and the bundle are scanned, and a page that imports node:zlib
//              must be found), with their sizes; the GI module worker's message
//              handler surviving bundling; and two
//              builds of a page that provokes the known error, one with the
//              development condition set in resolve.conditions (it has the
//              text and no code) and one without (the code and not the text);
//   start      each backend's start in the createEngine build and in the
//              createEngine2D build: the page's entry and the backend's dynamic
//              entry with every chunk they import statically, minified and with
//              brotli per file, held under the ceiling in tools/start-ceiling.json.
//              Both figures it holds are taken with the content hash in every
//              chunk name and the version in the errors link zeroed, brotli at
//              quality 9, so they move with the start's own bytes and not with
//              the hash of a chunk loaded later or the package version; brotli
//              at quality 11 of the files as a server sends them is printed
//              beside it and not compared.
//              This measures the stock path of the selected backend. Auto
//              fallback can also fetch WebGPU probe code before WebGL 2 starts.
//              Vite merges chunks that esbuild keeps apart, so these figures run
//              a few percent under an esbuild metafile's and are not what
//              tools/size.ts reports.
//   first frame
//              what each kind of content in FIRST_FRAME_KINDS downloads before
//              its first frame, on each backend: a Vite page of that content
//              built against the same package (pages that import the same
//              names share a build, and the builds run at once through
//              tools/first-frame-build.ts), its entry and every chunk of the
//              dynamic imports its kind lists (the backend, the scene, the
//              texture upload, ...), each with its static imports, as minified
//              bytes, brotli bytes in the unit of the start and sequential
//              loading rounds, held under tools/first-frame-ceiling.json; and
//              no chunk a kind fetches may hold a name of a feature in
//              FIRST_FRAME_FEATURES that its content does not use. Code that
//              leaves the start for a later chunk is counted here.
//              test/tools/first-frame-loading.test.ts proves each list.
//   entries alone
//              each public entry imported alone in a fresh Node process;
//   esbuild files
//              the reference starts of tools/start-live.ts bundled by its
//              pinned esbuild against the installed package: the files of each
//              held under tools/esbuild-start-ceiling.json (--write-ceiling
//              lowers it too), and each start's files evaluated in Node in the
//              order the page loads them.
//
//   node tools/check-package.ts [--package <dir> | --from-npm <tag-or-version>] [--out <dir>] [--typescript <versions>] [--vite 8.4.0] [--cli-node <path>] [--keep] [--write-ceiling] [--write-first-frame-ceiling]
//
// --out keeps the tarball it checked in that directory: the publish workflow
// uploads exactly that file and publishes it.
//
// --write-ceiling lowers the ceiling to what this build measured; it never
// raises a figure, so raising one is a hand edit that review sees. The ceiling
// holds for the pinned Vite and rolldown on the local package: with another
// --vite or with --from-npm the starts are reported, not compared.
// --write-first-frame-ceiling does the same for tools/first-frame-ceiling.json;
// until that file exists, the first frames are reported and pass. A package
// from npm is not measured there: the kinds list this tree's dynamic imports.
//
// TypeScript and Vite are installed from npm into the temporary directory,
// so each consumer is tested independently of the repository toolchain.
// Exits non-zero when any check fails.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runInNewContext } from 'node:vm';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { BARRELS, copyCrossing, DEV_DIST, DEVELOPMENT_CONDITION, DIST, PACKAGE_DIR, reachedFiles, ROOT_FILES } from './build-package.ts';
import { START_LIVE_ESBUILD } from './start-barrels.ts';
import { CODE_PATTERN, errorCode, ERRORS_DOC, errorsUrl } from './error-codes.ts';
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

/** Paths a published tarball must hold besides the built files: manifest, readme and licence. */
export const REQUIRED_IN_TARBALL: readonly string[] = ['package.json', ...ROOT_FILES];

/** The conditions of every package entry, in this order: the shared declarations, the development copy, the production files. */
export const ENTRY_CONDITIONS: readonly string[] = ['types', DEVELOPMENT_CONDITION, 'default'];

const inDevelopmentCopy = (path: string): boolean => path.startsWith(`${DEV_DIST}/`);
/** The production module a module of the development copy copies: `dist/dev/src/a.js` → `dist/src/a.js`. */
const productionTwin = (path: string): string => `${DIST}/${path.slice(DEV_DIST.length + 1)}`;

/**
 * Paths a published tarball may hold: those it must hold and the built files. The development copy holds JavaScript
 * alone, the library's and the CLI's (tools/): its declarations are those of the production files.
 */
export function allowedInTarball(path: string): boolean {
  if (REQUIRED_IN_TARBALL.includes(path)) return true;
  if (inDevelopmentCopy(path)) return /^(src|shaders|tools)\/.+\.js$/.test(path.slice(DEV_DIST.length + 1));
  return path.startsWith(`${DIST}/`) && (path.endsWith('.js') || path.endsWith('.d.ts'));
}

/**
 * What is wrong with a tarball's file list (paths as `npm pack --json` gives them) for its manifest's "exports":
 * a disallowed or missing path, an entry without the conditions of ENTRY_CONDITIONS or whose development target is not
 * the development copy of its default one, an export target missing, a library .js without its .d.ts (the start
 * barrels under BARRELS have none: no entry exports them), or a module of
 * the development copy without its production module. The CLI's modules have none: those under dist/dev/tools/, and
 * `command`, the library modules of the copy that the CLI alone loads (commandOnly).
 */
export function tarballProblems(
  paths: readonly string[], exportsMap: Readonly<Record<string, string | Readonly<Record<string, string>>>>, command: readonly string[] = [],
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
    if (!p.endsWith('.js') || p.startsWith(`${DEV_DIST}/tools/`) || p.startsWith(`${BARRELS}/`) || command.includes(p)) continue;
    if (inDevelopmentCopy(p)) {
      if (!paths.includes(productionTwin(p))) problems.push(`${p} copies no production module (${productionTwin(p)})`);
    } else if (!paths.includes(`${p.slice(0, -3)}.d.ts`)) {
      problems.push(`${p} has no .d.ts`);
    }
  }
  return problems;
}

/**
 * The modules of a built package (`dir`) that its CLI (`bin`, a path in the package) loads and no development entry of
 * `exportsMap` does, outside dist/dev/tools/: the library modules only the CLI uses, which have no production form.
 */
export function commandOnly(dir: string, bin: string, exportsMap: Readonly<Record<string, string | Readonly<Record<string, string>>>>): string[] {
  const entries = Object.values(exportsMap).flatMap((t) => (typeof t === 'string' ? [] : [t[DEVELOPMENT_CONDITION]!.slice(2)]));
  const library = new Set(reachedFiles(dir, entries));
  return reachedFiles(dir, [bin.replace(/^\.\//, '')]).filter((f) => !library.has(f) && !f.startsWith(`${DEV_DIST}/tools/`));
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
  addMany, checkBackendSupport, createEngine, createModel, createOrbit, EngineError, fetchPackStream, geometry, loadModel, placeModel,
  type AlphaMode, type Backend, type BackendSupport, type Camera, type Caps, type ClipPlayOptions, type Engine, type LightDesc, type MeshDesc,
  type PackContent, type Scene, type SceneContent, type TextureRegion, type ViewDesc,
} from 'zorzajs';
import { createAnimWorld, type AnimWorld } from 'zorzajs/anim';
import { addMany2D, checkBackendSupport as check2DBackendSupport, createEngine2D, type Camera2D, type Engine2D, type Palette2D } from 'zorzajs/2d';
import { createAudio, createMusic, dbToGain, type AudioOptions, type Sound } from 'zorzajs/audio';
import { EV_ENDED } from 'zorzajs/audio/raw';
import { createActionMap, createInput, type Input } from 'zorzajs/input';
import { Key } from 'zorzajs/input/raw';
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
  const row = addMany2D(scene, texture, 8, { anchor: 0.5 });
  row.poses[3] = 24;
  row.changed(1, 1);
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
  const orbit = createOrbit(camera, canvas, { distance: 8, damping: 0.08 });
  orbit.update(1 / 60);
  const light: LightDesc | undefined = undefined;
  if (light) scene.addLight(light);
  const input = createInput();
  createActionMap(input);
  const anim = createAnimWorld();
  const world = new World();
  const def: BodyDef = { shape: sphereShape(0.5), mass: 1, position: [0, 2, 0] };
  world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  world.createBody(def);
  return { engine, scene, camera, input, anim, world };
}

export function audio(options: AudioOptions, door: Sound): number {
  const music = createMusic(createAudio(options));
  door.volume = 0.5;
  return dbToGain(-6) + music.playing.length + (door.playing ? EV_ENDED : 0);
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

export async function animatedModel(engine: Engine, url: string): Promise<void> {
  const hero = await loadModel(url);
  hero.events.push({ clip: 'walk', time: 0.3, name: 'step' });
  const scene = await engine.createScene({ models: { hero } });
  const actor = scene.add('hero');
  const options: ClipPlayOptions = { fade: 0.3 };
  actor.play('walk', options);
  actor.on('step', event => event.object.stop({ fade: 0.2 }));
}

export function contentContract(scene: Scene): void {
  const grass = addMany(scene, 'grass', 8);
  grass.transforms[8] = 2;
  grass.changed(1, 1);
  scene.addLight({ kind: 'point', position: [1, 2, 3], range: 5 });
  const misplaced = { kind: 'directional' as const, direction: [0, -1, 0], position: [0, 1, 0] };
  // @ts-expect-error Directional lights reject position even through a variable.
  scene.addLight(misplaced);
  // @ts-expect-error Spot lights need both cone half-angles.
  scene.addLight({ kind: 'spot', position: [0, 1, 0], range: 5, direction: [0, -1, 0], outerAngle: 0.7 });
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
  const p = ball.position;
  const hit = new RayHit();
  world.rayCast(0, 10, 0, 0, -1, 0, 20, hit);
  const q = quat.create();
  const xy = new World2D();
  xy.createBody({ type: 'static', y: -0.5, shape: boxShape2D(8, 1) });
  const body: BodyDef2D = { y: 2, shape: circleShape2D(0.5) };
  const disc = xy.createBody(body);
  xy.stepFixed();
  return vec3.length(vec3.create(p.x, p.y, p.z)) + q[3]! + hit.distance + xy.stepCount + disc.y;
}
`;

const CONSUMER_NODE_GI_TS = `
import { createWorkerDynamicDiffuseGi, type DiffuseGiWorkerPort, type DynamicDiffuseGiOptions } from 'zorzajs/gi';
import { serveDiffuseGi, type DiffuseGiWorkerScope } from 'zorzajs/gi/worker';

export function pool(options: DynamicDiffuseGiOptions, port: DiffuseGiWorkerPort) {
  return createWorkerDynamicDiffuseGi(options, [port]);
}

export function startWorker(scope: DiffuseGiWorkerScope): void {
  serveDiffuseGi(scope);
}
`;

// Plain Node: import the runtime dependencies of the math and physics checks.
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
const p = ball.position.toArray([0, 0, 0]);
const mesh = geometry.createModel().add(geometry.box(1, 2, 1), { material: 1 }).add(geometry.sphere(0.5, 8, 4), { position: [0, 1.5, 0] }).build('m');
const xy = new World2D();
xy.createBody({ type: 'static', y: -0.5, shape: boxShape2D(8, 1) });
const circle = xy.createBody({ y: 2, shape: circleShape2D(0.5) });
for (let i = 0; i < 120; i++) xy.stepFixed();
const y2d = circle.y;
// The installed package runs headlessly. Check rejection of old instance handles, then compare the
// post-step poses and follow camera through the helper and a consumer's loop. A wall stands behind the player.
const simulate = useHelper => {
  const sim = new World();
  sim.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  sim.createBody({ type: 'static', shape: boxShape(4, 4, 0.2), position: [0, 2, 3] });
  const player = sim.createBody({ shape: boxShape(1, 1, 1), position: [0, 0.5, 0] });
  const copy = new Float64Array(7);
  let synced = 0;
  const scene = { transforms: new Float32Array(0) };
  const bindings = root.createBodyBindings();
  let refused = false;
  try { bindings.bind(1, player); } catch (e) { if (!(e instanceof root.EngineError)) throw e; refused = true; }
  if (!refused || bindings.count !== 0) throw new Error('bind accepted an old instance handle');
  const afterStep = () => { if (sim.writePose(player.id, copy, true)) synced++; };
  const camera = { position: new Float32Array(3), target: new Float32Array(3) };
  const rig = root.createFollowCamera();
  const obstruction = cameraObstruction(sim, { filter: { excludeBody: player } });
  const pose = new Float64Array(7);
  const frame = useHelper
    ? root.createSimulationUpdate({ scene, world: sim, bindings, afterStep, follow: { rig, camera, target: player.id, obstruction } })
    : dt => { sim.step(dt); bindings.sync(scene, sim); afterStep(); if (sim.writePose(player.id, pose, true)) root.updateFollowCamera(rig, camera, pose, dt, obstruction); };
  for (let i = 0; i < 60; i++) frame(1 / 60, i / 60);
  return { hash: sim.hash(), synced, copy: Array.from(copy), arm: rig.distance, camera: Array.from(camera.position) };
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
    main: `import { createOrbit, EngineError } from 'zorzajs';\nimport { vec3 } from 'zorzajs/core';\n`
      + `const camera = { position: new Float32Array(3), target: new Float32Array(3), projection: 'perspective', fovY: 1, near: 0.1, far: 100, proj: new Float32Array(16) };\n`
      + `console.log(createOrbit(camera, document.querySelector('canvas')), new EngineError('x'), vec3.create(1, 2, 3));\n`,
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

/** A check with the seconds it took after its detail. */
function timed(check: () => Outcome): Outcome {
  const start = performance.now();
  const o = check();
  return { ...o, detail: `${o.detail} (${((performance.now() - start) / 1000).toFixed(1)} s)` };
}

/** Installs the esbuild that tools/start-live.ts pins into a project of its own and returns its lib/main.js. */
function installStartLiveEsbuild(temp: string): string {
  const project = join(temp, 'start-live');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'zorza-start-live', version: '0.0.0', private: true }));
  try {
    npm(['install', `esbuild@${START_LIVE_ESBUILD}`], project);
  } catch (error) {
    const said = (error as Error).message.split('\n').find(l => /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network/i.test(l));
    throw new Error(`could not install esbuild ${START_LIVE_ESBUILD} from npm${said === undefined ? '' : ` (no network? npm said: ${said.trim()})`}, so the esbuild files of the reference starts were not measured`);
  }
  return join(project, 'node_modules', 'esbuild', 'lib', 'main.js');
}

/** What tools/start-live.ts said, without Node's notices. */
const startLiveSaid = (r: SpawnSyncReturns<string>): string =>
  `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').filter(l => l && !l.includes('ExperimentalWarning') && !l.includes('--trace-warnings')).join('\n');

/**
 * The installed package's reference starts bundled by the pinned esbuild: the files of each under the ceiling in
 * tools/esbuild-start-ceiling.json (only moves down), and each start's files evaluated in Node in the order the page loads them.
 */
function checkStartFiles(esbuild: string, installed: string, write: boolean): Outcome {
  const name = `esbuild ${START_LIVE_ESBUILD}, files of each reference start`;
  const r = run(process.execPath, [join(ENGINE_ROOT, 'tools', 'start-live.ts'), '--files', installed, '--esbuild', esbuild, ...(write ? ['--write-ceiling'] : [])], ENGINE_ROOT);
  return { name, ok: r.status === 0, detail: startLiveSaid(r).replace(/^start-live: /, '') };
}

/** Each public entry of the installed package imported alone, in a fresh Node process: no entry depends on another having loaded first. */
function checkEntriesAlone(consumer: string): Outcome {
  const exports = (JSON.parse(readFileSync(join(consumer, 'node_modules', 'zorzajs', 'package.json'), 'utf8')) as { exports: Record<string, unknown> }).exports;
  const entries = Object.keys(exports).filter(k => k !== './package.json').map(k => `zorzajs${k.slice(1)}`);
  const failed: string[] = [];
  for (const entry of entries) {
    const r = run(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(entry)});`], consumer);
    if (r.status !== 0) failed.push(`${entry}: ${(r.stderr || r.stdout).trim().split('\n').slice(0, 4).join('\n    ')}`);
  }
  return failed.length === 0
    ? { name: 'entries alone', ok: true, detail: `each of the ${entries.length} public entries imported alone in a fresh Node process` }
    : { name: 'entries alone', ok: false, detail: failed.join('\n  ') };
}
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
  const bin = manifest.bin?.['zorzajs'];
  const problems = tarballProblems(paths, manifest.exports, bin ? commandOnly(packageDir, bin, manifest.exports) : []);
  if (!bin || !paths.includes(bin.replace(/^\.\//, ''))) problems.push('missing zorzajs executable');
  else if (!inDevelopmentCopy(bin.replace(/^\.\//, ''))) problems.push(`the zorzajs executable ${bin} is not in the development copy`);
  return {
    name: 'contents', ok: problems.length === 0,
    detail: `${info.filename}: ${info.entryCount} files, ${kB(info.size)} packed, ${kB(info.unpackedSize)} unpacked`
      + (problems.length ? `\n  ${problems.slice(0, 20).join('\n  ')}${problems.length > 20 ? `\n  … ${problems.length - 20} more` : ''}` : `; only ${REQUIRED_IN_TARBALL.join(', ')} and dist/`),
  };
}

/** The README's examples that must run as plain JavaScript too. */
const README_EXAMPLES: readonly string[] = ['first-sprite', 'first-model'];

// Compile the examples readers copy against the installed declarations. Published versions have their own guides.
function guideExamples(consumer: string, readme: string): string[] {
  const sources = guideSources(readme);
  for (const [name, code] of sources) {
    writeFileSync(join(consumer, name + '.ts'), code);
    if (!README_EXAMPLES.includes(name)) continue;
    writeFileSync(join(consumer, name + '.mjs'), code);
    const syntax = run(process.execPath, ['--check', name + '.mjs'], consumer);
    if (syntax.status !== 0) throw new Error(name + ' must run as JavaScript\n' + syntax.stderr);
  }
  return sources.map(([name]) => name + '.ts');
}

/** The examples of the README and the guides by name, each with the declarations it needs; throws when a page's changed. */
export function guideSources(readme: string): [name: string, code: string][] {
  const sources: [string, string][] = [];
  const add = (name: string, code: string): void => { sources.push([name, code]); };
  for (const id of README_EXAMPLES) {
    const section = readme.split('<!-- ' + id + ' -->')[1] ?? '';
    const code = /^\s*```js\r?\n([\s\S]*?)\r?\n```/.exec(section)?.[1];
    if (!code) throw new Error('Missing README example ' + id);
    add(id, code);
  }
  const blocks = (page: string, language = 'ts'): string[] => Array.from(
    readFileSync(join(ENGINE_ROOT, 'docs', page + '.md'), 'utf8').matchAll(/^```(ts|js)\r?\n([\s\S]*?)\r?\n```/gm),
  ).filter(block => block[1] === language).map(block => block[2]!);
  const engine = "declare const engine: import('zorzajs').Engine;\n";
  const quick = blocks('start/quick-start'), game = blocks('start/first-game');
  if (quick.length !== 3 || game.length !== 6) throw new Error('Review the quick start and first game examples');
  add('quick-start', quick[0]!);
  add('moved-camera', "declare const camera: ReturnType<import('zorzajs').Engine['createCamera']>;\n" + quick[1]);
  add('packed-level', engine + "import { loadModel } from 'zorzajs';\n" + quick[2]);
  add('first-game', game.slice(0, 5).join('\n'));
  add('sprite', blocks('reference/api/2d')[0]!);
  // Qualify the exact guide snippets, including the public entry points used outside the main bundle.
  function example(page: string, marker: string, language = 'ts'): string {
    const matches = blocks(page, language).filter(code => code.includes(marker));
    if (matches.length !== 1) throw new Error('Review the ' + marker + ' example in ' + page);
    return matches[0]!;
  }
  const canvas = 'declare const canvas: HTMLCanvasElement;\n';
  add('transparent-target', canvas + "import { createEngine2D } from 'zorzajs/2d';\n"
    + example('reference/api/2d', 'const engine = await createEngine2D(canvas, { transparent: true'));
  add('scrolling-atlas', canvas + example('guides/2d', 'const sky = addTiledSprite(', 'js'));
  const materials = "declare const materials: NonNullable<import('zorzajs').SceneContent['materials']>;\n";
  add('cluster-mesh', engine + materials
    + 'declare const positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint32Array;\n'
    + example('reference/api/cluster-lod', 'const relief = buildClusterMesh('));
  add('cluster-pages', engine + materials
    + "declare const manifest: import('zorzajs/cluster-lod').ClusterManifest;\n"
    + example('reference/api/cluster-lod', 'await ClusterStream.open('));
  add('baked-lighting', engine
    + "declare const content: { meshes: import('zorzajs').MeshDesc[]; statics: { mesh: number }[] };\n"
    + "declare const lights: import('zorzajs/gi').DiffuseGiLight[], bounds: import('zorzajs/gi').DiffuseGiGrid['bounds'];\n"
    + example('reference/api/gi', 'const result = await bakeLightmaps(') + '\nvoid scene;');
  add('from-three', engine + 'declare const file: File;\n' + blocks('guides/coming-from-three')[0]);
  add('pack-reader', engine + blocks('reference/api/pack-reader')[0] + '\nvoid scene;');
  add('load-glb', engine + blocks('guides/packing-in-the-browser')[0]);
  add('instances', engine + blocks('guides/scenes-and-instances')[0]);
  return sources;
}

function checkTypes(consumer: string, temp: string, versions: readonly string[], local: boolean): Outcome[] {
  const installedPackage = join(consumer, 'node_modules', 'zorzajs');
  const readme = readFileSync(join(installedPackage, 'README.md'), 'utf8');
  // Older releases checked with --from-npm used a TypeScript-only example.
  const block = /<!-- first-mesh -->\r?\n\r?\n```(js|ts)\r?\n([\s\S]*?)\r?\n```/.exec(readme);
  if (!block || block[2].split(/\r?\n/).length >= 20) {
    throw new Error('the installed README needs a first-mesh example under 20 lines');
  }
  const [, language, example] = block;
  if (language === 'js') {
    writeFileSync(join(consumer, 'readme.mjs'), example);
    const syntax = run(process.execPath, ['--check', 'readme.mjs'], consumer);
    if (syntax.status !== 0) throw new Error(`the README example must run as JavaScript\n${syntax.stderr || syntax.error?.message}`);
  }
  const manifest: { name: string; exports: Record<string, unknown> } = JSON.parse(readFileSync(join(installedPackage, 'package.json'), 'utf8'));
  const exports = Object.keys(manifest.exports).filter(path => path !== './package.json')
    .map(path => `export * from ${JSON.stringify(manifest.name + path.slice(1))};`).join('\n');
  const guides = local ? guideExamples(consumer, readme) : [];
  writeFileSync(join(consumer, 'readme.ts'), example);
  writeFileSync(join(consumer, 'all-exports.ts'), exports);
  writeFileSync(join(consumer, 'consumer.ts'), CONSUMER_TS);
  const nodeGi = manifest.exports['./gi/worker'] === undefined ? '' : CONSUMER_NODE_GI_TS;
  writeFileSync(join(consumer, 'consumer-node.ts'), CONSUMER_NODE_TS + nodeGi);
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
      const files = browser ? [file, 'readme.ts', 'all-exports.ts', ...guides] : [file];
      writeFileSync(config, JSON.stringify({ compilerOptions: { ...STRICT_CONSUMER, ...options, ...webGpuTypes }, files }, null, 2));
      const r = run(process.execPath, [tsc, '-p', config, '--pretty', 'false'], consumer);
      const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
      const errors = errorCount(output);
      const coverage = browser ? `${what}, README first mesh and shared export names`
        : nodeGi ? `${what}, GI pool and worker port` : what;
      outcomes.push({
        name: `TypeScript ${installed}, ${name}`, ok: r.status === 0 && errors === 0,
        detail: `${coverage}${withWebGpuTypes ? `, ${WEBGPU_TYPES}@${WEBGPU_TYPES_VERSION}` : ''}: ${errors} error${errors === 1 ? '' : 's'}${r.status !== 0 && output ? `\n${output.split('\n').slice(0, 30).join('\n')}` : ''}`,
      });
    }
  }
  return outcomes;
}

/**
 * The refusal the Node check provokes from zorzajs/pack, buildPack of a 4-byte x.glb, and that the CLI gives for such a
 * file: under the development condition (and from the CLI, which runs the development copy) its sentence; from the
 * production files the code of the file prefix with the file name, the code of the refusal with the byte count, and
 * the link to the first.
 */
export const PACK_REFUSAL = {
  file: 'x.glb',
  bytes: 4,
  text: 'x.glb: not a GLB (only 4 bytes)',
  templates: ['{0}: {1}', 'not a GLB (only {0} bytes)'],
} as const;

/** The production message of PACK_REFUSAL. */
export function packProductionRefusal(): RegExp {
  const [prefix, refusal] = PACK_REFUSAL.templates.map((t) => errorCode(t));
  return new RegExp(`^${prefix} ${PACK_REFUSAL.file.replace('.', '\\.')}\\|${refusal} ${PACK_REFUSAL.bytes} https://github\\.com/\\S+/docs/reference/errors\\.md#${prefix.toLowerCase()}$`);
}

/** What is wrong with the packer's refusal, as a Node run with the development condition (`development`) or without it reported it. */
export function packRefusalProblems(refusal: string, development: boolean): string[] {
  if (development) return refusal === PACK_REFUSAL.text ? [] : [`zorzajs/pack refuses with "${refusal}", not "${PACK_REFUSAL.text}"`];
  return packProductionRefusal().test(refusal) ? [] : [`zorzajs/pack refuses with "${refusal}", not its codes with ${PACK_REFUSAL.file} and ${PACK_REFUSAL.bytes} and the link`];
}

// The packer's refusal alone, which checkNode runs with the development condition.
const PACK_REFUSAL_CHECK = `import { buildPack, GlbError } from 'zorzajs/pack';
import { PackError } from 'zorzajs/asset';
let refusal = '';
try { buildPack([{ file: '${PACK_REFUSAL.file}', bytes: new Uint8Array(${PACK_REFUSAL.bytes}) }]); } catch (e) { refusal = e instanceof GlbError && e instanceof PackError ? e.message : String(e); }
process.stdout.write(JSON.stringify({ refusal }));
`;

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
  writeFileSync(join(consumer, 'pack-refusal-check.js'), PACK_REFUSAL_CHECK);
  const dev = run(process.execPath, [`--conditions=${DEVELOPMENT_CONDITION}`, 'pack-refusal-check.js'], consumer);
  if (dev.status !== 0) return { name: 'Node', ok: false, detail: `pack-refusal-check.js failed under --conditions=${DEVELOPMENT_CONDITION}:\n${dev.stderr || dev.stdout}` };
  const developmentRefusal = (JSON.parse(dev.stdout) as { refusal: string }).refusal;
  const refusalProblems = [...packRefusalProblems(out.pack.refusal, false), ...packRefusalProblems(developmentRefusal, true)];
  const packed = out.pack.codecs.includes('deflate-raw') && out.pack.indices === 6 && refusalProblems.length === 0;
  const ok = out.cross.join() === '0,0,1' && out.steps === 120 && out.y > 0.45 && out.y < 0.55 && out.functions.every(f => f === 'function') &&
    Math.abs(out.y2d - 0.5) < 0.005 && out.vertices === 24 + 9 * 5 && out.submeshes === 2 && sim.same && sim.synced === 60 && sim.arm < 3 && packed;
  return {
    name: 'Node', ok,
    detail: `Node ${process.versions.node}: 11 entries imported. Cross [${out.cross.join(', ')}], resting heights after ${out.steps} steps: 3D ${out.y.toFixed(3)}, 2D ${out.y2d.toFixed(3)}. ` +
      `a model of a box and a sphere built into ${out.vertices} vertices in ${out.submeshes} submeshes. ` +
      `Body bindings and the follow camera ${sim.same ? 'agree' : 'disagree'} between the update sequence and a loop of its own ` +
      `(${sim.synced} poses copied, the arm ${sim.arm.toFixed(2)} m at a wall). ` +
      `zorzajs/pack packed a quad without codecs into sections ${out.pack.codecs.join(', ')}, read back as ${out.pack.indices} indices; ` +
      `its refusal says "${out.pack.refusal}", and under --conditions=${DEVELOPMENT_CONDITION} "${developmentRefusal}"`
      + (refusalProblems.length > 0 ? `\n  ${refusalProblems.join('\n  ')}` : ''),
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
const object = { alive: true, slot: 0 };
const scene = { transforms: new Float32Array([2, 0, 0, 1, 0, 0, 0, 1]) };
const out = new Float32Array(8);
assert.equal(nodeWorldPose(scene, object, inst, hinge, out), true);
assert.ok(Math.abs(out[0] - 2) < 1e-5 && Math.abs(out[1] - 1) < 1e-5 && Math.abs(out[2]) < 1e-5, 'the hinge at rest: ' + out);
const clip = createClip(skeleton, await pack.clip(pack.toc.models[0].clips[0]));
sampleClip(clip, createCursors(clip), 1, inst.input, null);
inst.dirty = true;
world.update(1 / 60);
assert.equal(nodeWorldPose(scene, object, inst, hinge, out), true);
assert.ok(Math.abs(Math.abs(out[6]) - Math.SQRT1_2) < 1e-4 && Math.abs(Math.abs(out[7]) - Math.SQRT1_2) < 1e-4, 'turned by the clip: ' + out);
assert.equal(nodeWorldPose(scene, { alive: false, slot: 0 }, inst, hinge, out), false, 'a removed object');
world.remove(inst);
assert.equal(nodeWorldPose(scene, object, inst, hinge, out), false, 'a removed animated instance');
console.log(JSON.stringify({ joint: hinge, joints: skeleton.jointCount }));
`;

type InstalledCli = (args: string[], env?: NodeJS.ProcessEnv) => SpawnSyncReturns<string>;

function checkCli(consumer: string, localBuild: boolean, cliNode?: string): Outcome[] {
  const node = cliNode ? resolve(cliNode) : process.execPath;
  const version = run(node, ['--version'], consumer);
  const name = `CLI (Node ${version.stdout?.trim() || node})`;
  if (version.status !== 0) return [{ name, ok: false, detail: version.error?.message ?? version.stderr }];
  const installed = join(consumer, 'node_modules', 'zorzajs');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as { version: string; bin?: Record<string, string> };
  const bin = manifest.bin?.['zorzajs'];
  if (!bin) return [{ name, ok: false, detail: 'the installed package has no zorzajs bin' }];
  const cli: InstalledCli = (args, env) => cliNode
    ? run(node, [join(installed, bin), ...args], consumer, env)
    : run('npm', ['exec', '--offline', '--', 'zorzajs', ...args], consumer, env);
  const checks = [checkPackCli(consumer, node, cli, name), checkNodePackCli(consumer, node, cli, `${name} selected nodes`), checkAudioCli(consumer, cli, `${name} audio`)];
  // --from-npm also tests versions published before init and fbx existed.
  if (localBuild) checks.push(checkInitCli(consumer, cli, `${name} init`, manifest.version), checkFbxCli(consumer, cli, `${name} fbx`));
  return checks;
}

function checkInitCli(consumer: string, cli: InstalledCli, name: string, version: string): Outcome {
  const args = ['init', 'my-game', '--yes'];
  const init = cli(args);
  if (init.status !== 0) return { name, ok: false, detail: init.stderr || init.stdout || init.error?.message || 'init failed' };
  const project = join(consumer, 'my-game');
  const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
  const main = join(project, 'main.js');
  if (pkg.dependencies?.zorzajs !== version || !readFileSync(main, 'utf8').includes('createEngine')) {
    return { name, ok: false, detail: 'expected the default JavaScript scene and the installed CLI version' };
  }
  writeFileSync(main, '// local edit\n');
  const again = cli(args);
  if (again.status === 0 || !again.stderr.includes('already exists') || readFileSync(main, 'utf8') !== '// local edit\n') {
    return { name, ok: false, detail: 'init should refuse an existing project and preserve local edits' };
  }
  return { name, ok: true, detail: `created a JavaScript project pinned to ${version} and preserved edits on retry` };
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
  // The CLI is a developer's tool: it runs the development copy, so it refuses a broken file with the sentence.
  writeFileSync(join(consumer, PACK_REFUSAL.file), new Uint8Array(PACK_REFUSAL.bytes));
  const refused = cli(['pack', PACK_REFUSAL.file, '--out', 'public/broken.bin']);
  // npm exec may add lines of its own to stderr: the CLI's line is one of them, and no line holds a code.
  if (refused.status === 0 || !refused.stderr.split(/\r?\n/).includes(`error: ${PACK_REFUSAL.text}`) || new RegExp(CODE_PATTERN.source).test(refused.stderr)) {
    return { name, ok: false, detail: `pack of a broken file did not fail with the line "error: ${PACK_REFUSAL.text}" and no code:\n${refused.stderr || refused.stdout || refused.error?.message}` };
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
    ? { name, ok: true, detail: `built a GLB pack, inspected the compressed data and loaded its mesh with zorzajs/asset; refused a broken file with "${PACK_REFUSAL.text}"` }
    : { name, ok: false, detail: read.stderr || read.stdout || read.error?.message || 'pack reader failed' };
}

/** A quad in an ASCII FBX written here, with a camera, which the converter must say it leaves out. */
const FBX_FIXTURE = `; FBX 7.4.0 project file
FBXHeaderExtension:  {
  FBXVersion: 7400
}
Objects:  {
  Geometry: 1, "Geometry::quad", "Mesh" {
    Vertices: *12 { a: 0,0,0,100,0,0,100,100,0,0,100,0 }
    PolygonVertexIndex: *4 { a: 0,1,2,-4 }
  }
  Model: 2, "Model::quad", "Mesh" {
  }
  Model: 3, "Model::view", "Camera" {
  }
}
Connections:  {
  C: "OO",2,0
  C: "OO",1,2
  C: "OO",3,0
}
`;

function checkFbxCli(consumer: string, cli: InstalledCli, name: string): Outcome {
  writeFileSync(join(consumer, 'quad.fbx'), FBX_FIXTURE);
  const converted = cli(['fbx', 'quad.fbx', '--out', 'public/quad.glb']);
  if (converted.status !== 0 || !converted.stdout.includes('STATIC MODEL ONLY') || !converted.stdout.includes('2 triangles')) {
    return { name, ok: false, detail: `fbx failed:\n${converted.stderr || converted.stdout || converted.error?.message}` };
  }
  const packed = cli(['pack', 'public/quad.glb', '--out', 'public/quad.bin']);
  return packed.status === 0
    ? { name, ok: true, detail: 'converted an FBX quad, named the camera it left out and packed the GLB' }
    : { name, ok: false, detail: `pack of the converted GLB failed:\n${packed.stderr || packed.stdout || packed.error?.message}` };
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
/** A start's bytes: minified and brotli, both of the files with the chunk hashes and the version zeroed (START_BROTLI). */
export interface StartSize { minified: number; brotli: number }
/**
 * A measured start: the two figures the ceiling holds, brotli at quality 11 of the files as a server sends them, and
 * how many errors links (versionlessErrorsLink) its files hold.
 */
export interface MeasuredStart extends StartSize { served: number; links: number }
/**
 * The quality of the brotli figure a ceiling holds. At quality 11 one changed byte moves a file's compressed size by
 * tens of bytes either way, so an exact ceiling would pass or fail an edit by chance; at quality 9 a changed digit
 * moves it by a byte or so.
 */
export const GATED_BROTLI_QUALITY = 9;
/** The quality a server compresses the files with, which the check reports beside the gated figure. */
export const SERVED_BROTLI_QUALITY = 11;
/**
 * What a ceiling's brotli figures measure: each file at GATED_BROTLI_QUALITY with the content hash of every chunk name
 * zeroed (hashlessChunks) and the digits of the version in the errors link zeroed (versionlessErrorsLink).
 */
export const START_BROTLI = 'quality 9, chunk hashes and the version in the errors link zeroed';
/**
 * The ceiling file: the toolchain it was measured with, what its brotli figures measure (START_BROTLI; an older file
 * holds them in another unit, or without the field as served), and each page's starts by backend (START_PAGES).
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

/** What the version in the errors link reads as in a measured file (versionlessErrorsLink). */
export const MEASURED_ERRORS_REF = 'v0.0.0';

/**
 * Rewrites a measured file so that the version in the errors link reads as MEASURED_ERRORS_REF. The production build
 * writes the link to the errors page of its version (errorsUrl: `v` and the version, or `main` for a development
 * version) into the coded-error class, so a release that changes nothing but the version would otherwise move the
 * size of every file that holds one, and a longer version its length too. Only the version in that exact link
 * changes. A file that names the errors page in any other shape is refused, so a change to the link cannot leave
 * the version in the measured bytes unseen.
 */
export function versionlessErrorsLink(version: string): (code: Buffer) => Buffer {
  const link = errorsUrl(version), ref = `/blob/${version.includes('-dev') ? 'main' : `v${version}`}/`;
  if (link.split(ref).length !== 2) throw new Error(`the errors link ${link} does not name the version ${version} as ${ref}`);
  const zeroed = link.replace(ref, `/blob/${MEASURED_ERRORS_REF}/`);
  return code => {
    // latin1 keeps every byte as one character, and the link is ASCII.
    const text = code.toString('latin1');
    let out = '', from = 0;
    for (let at = text.indexOf(ERRORS_DOC); at !== -1; at = text.indexOf(ERRORS_DOC, at + ERRORS_DOC.length)) {
      const end = at + ERRORS_DOC.length, start = end - link.length;
      if (start < 0 || text.slice(start, end) !== link) {
        throw new Error(`a measured file names ${ERRORS_DOC} as "${text.slice(Math.max(0, end - link.length - 20), end)}", not in the link ${link} whose version the measure zeroes`);
      }
      out += text.slice(from, start) + zeroed;
      from = end;
    }
    return from === 0 ? code : Buffer.from(out + text.slice(from), 'latin1');
  };
}

/**
 * How many times a file names the errors page; versionlessErrorsLink holds each to the one shape. Both error classes
 * read the link from src/core/errors-link.ts, so a chunk holds it at most once.
 */
export function errorsLinks(code: Buffer): number {
  let n = 0;
  for (let at = code.indexOf(ERRORS_DOC); at !== -1; at = code.indexOf(ERRORS_DOC, at + ERRORS_DOC.length)) n++;
  return n;
}

/** What a ceiling's figures are taken of: a file of the build with its chunk hashes and its version zeroed. */
export function measuredBytes(manifest: ViteManifest, version: string): (code: Buffer) => Buffer {
  const hashless = hashlessChunks(manifest), versionless = versionlessErrorsLink(version);
  return code => versionless(hashless(code));
}

/**
 * The bytes of the files as `normalize` gives them (measuredBytes): minified, and brotli at GATED_BROTLI_QUALITY with
 * each file compressed on its own, the two figures a ceiling holds; brotli at SERVED_BROTLI_QUALITY of the files as a
 * server sends them (`served`); and the errors links the files hold.
 */
export function startSize(dir: string, files: readonly string[], normalize: (code: Buffer) => Buffer): MeasuredStart {
  const compressed = (code: Buffer, quality: number): number => brotliCompressSync(code, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality } }).length;
  let minified = 0, brotli = 0, served = 0, links = 0;
  for (const file of files) {
    const code = readFileSync(join(dir, file)), measured = normalize(code);
    minified += measured.length;
    served += compressed(code, SERVED_BROTLI_QUALITY);
    brotli += compressed(measured, GATED_BROTLI_QUALITY);
    links += errorsLinks(code);
  }
  return { minified, brotli, served, links };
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
    measured.brotli > ceiling.brotli ? `${bytes(measured.brotli - ceiling.brotli)} brotli` : null,
  ].filter(s => s !== null);
  if (over.length > 0) return { ok: false, detail: `${sizes}: the start grew by ${over.join(' and ')}; trim it, the ceiling only moves down` };
  const lower = measured.minified < ceiling.minified || measured.brotli < ceiling.brotli;
  return { ok: true, detail: lower ? `${sizes}; lower the ceiling with node tools/check-package.ts --write-ceiling` : sizes };
}

/**
 * Why a ceiling file's brotli figures cannot be compared with the measured ones, or null when they are in its unit.
 * Figures in another unit are neither a ceiling nor a figure to lower: a new unit is measured once at a release
 * revision and written in full, with the minified figures and rounds as they were.
 */
export function brotliUnitProblem(file: string, held: string | undefined, measured: string | undefined): string | null {
  if (held === measured) return null;
  const unit = (u: string | undefined): string => u === undefined ? 'as served' : `in the unit "${u}"`;
  return `${file} holds brotli ${unit(held)}, and this check measures it ${unit(measured)}: `
    + 'the figures cannot be compared. A ceiling in a new unit is measured once at a release revision and its brotli figures written by hand; '
    + '--write-ceiling only lowers figures of its own unit';
}

/**
 * The ceiling --write-ceiling writes: each figure lowered to what was measured, never raised unless the toolchain
 * changed. A page or backend the previous ceiling lacks (a ceiling older than the 2D page) takes the measurement.
 * Throws when the previous ceiling holds brotli in another unit (brotliUnitProblem).
 */
export function lowerCeiling(previous: StartCeiling | null, measured: StartCeiling): StartCeiling {
  if (previous === null || previous.vite !== measured.vite || previous.rolldown !== measured.rolldown) return measured;
  const unit = brotliUnitProblem(START_CEILING_FILE, previous.brotli, measured.brotli);
  if (unit !== null) throw new Error(unit);
  const lower = (field: StartField): Record<string, StartSize> => {
    const starts: Record<string, StartSize> = {};
    for (const [backend, size] of Object.entries(measured[field])) {
      const old = previous[field]?.[backend];
      starts[backend] = old === undefined ? size : { minified: Math.min(old.minified, size.minified), brotli: Math.min(old.brotli, size.brotli) };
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

/**
 * Each backend's start in a page's Vite build of the package at `version`, from its manifest. Throws when a start holds
 * no errors link: every start holds the coded-error class, so the version would be measured without being zeroed.
 */
function measureStarts(outDir: string, backends: Readonly<Record<string, string>>, version: string): Record<string, MeasuredStart> {
  const manifest = JSON.parse(readFileSync(join(outDir, '.vite', 'manifest.json'), 'utf8')) as ViteManifest;
  const files = startFiles(manifest, backends), normalize = measuredBytes(manifest, version);
  return Object.fromEntries(Object.entries(files).map(([b, f]) => {
    const size = startSize(outDir, f, normalize);
    if (size.links === 0) throw new Error(`the start of ${b} holds no link to ${ERRORS_DOC}, so the version in it is not zeroed`);
    for (const file of f) {
      const links = errorsLinks(readFileSync(join(outDir, file)));
      if (links > 1) throw new Error(`${file} of the start of ${b} holds the link to ${ERRORS_DOC} ${links} times: a chunk holds it once`);
    }
    return [b, size];
  }));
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
    let next: StartCeiling;
    try {
      next = lowerCeiling(previous, { vite: version, rolldown, brotli: START_BROTLI, starts: held(starts.starts), starts2d: held(starts.starts2d) });
    } catch (error) {
      return [{ name, ok: false, detail: `${(error as Error).message}; ${START_CEILING_FILE} is unchanged` }];
    }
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
    const unit = brotliUnitProblem(START_CEILING_FILE, ceiling.brotli, START_BROTLI);
    if (unit !== null) return { name: what, ok: false, detail: `${size.minified} B minified, ${size.brotli} B brotli, ${size.served} B brotli as served; ${unit}` };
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

function checkVite(tarball: string, temp: string, version: string, ratchet: StartRatchet, requireWorkers: boolean): Outcome[] {
  const project = join(temp, 'vite');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'zorza-package-check-vite', version: '0.0.0', private: true, type: 'module' }));
  try {
    npm(['install', tarball, `vite@${version}`, ...ratchet === 'report' ? [] : [`rolldown@${ROLLDOWN_VERSION}`]], project);
  } catch (error) {
    return [{ name: `Vite ${version}`, ok: false, detail: (error as Error).message }];
  }
  const vite = join(project, 'node_modules', 'vite', 'bin', 'vite.js');
  const installed = JSON.parse(readFileSync(join(project, 'node_modules', 'zorzajs', 'package.json'), 'utf8')) as {
    version: string; exports: Record<string, unknown>;
  };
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
      starts[startPage.field] = measureStarts(outDir, startPage.backends, installed.version);
    } catch (error) {
      outcomes.push({ name: `Vite ${version}, ${startPage.label}`, ok: false, detail: (error as Error).message });
    }
  }
  outcomes.push(checkNodeControl(project, vite, version));
  for (const [label, stem, subpath] of WORKER_ENTRIES) {
    if (requireWorkers || installed.exports[subpath] !== undefined) outcomes.push(checkWorkerEntry(project, vite, version, label, stem, subpath));
  }
  outcomes.push(...checkViteConditions(project, vite, version));
  outcomes.push(...checkStarts(project, version, starts, ratchet));
  return outcomes;
}

/** The worker entries: the check's label, the name of its worker module, the package subpath it imports. */
const WORKER_ENTRIES: readonly (readonly [string, string, string])[] = [
  ['GI worker', 'gi-worker', './gi/worker'],
  ['pack worker', 'pack-worker', './pack/worker'],
  ['fetch-pack worker', 'fetch-pack-worker', './fetch-pack/worker'],
];

/** A worker whose only import has a side effect must still register a handler after Vite tree shaking. */
function checkWorkerEntry(project: string, vite: string, version: string, label: string, stem: string, subpath: string): Outcome {
  const name = `Vite ${version}, ${label}`, root = join(project, stem), outDir = join(project, 'out', stem);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'index.html'), page('main.js'));
  writeFileSync(join(root, 'main.js'), `new Worker(new URL('./${stem}.js', import.meta.url), { type: 'module' });\n`);
  writeFileSync(join(root, `${stem}.js`), `import 'zorzajs${subpath.slice(1)}';\n`);
  const r = run(process.execPath, [vite, 'build', root, '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'], project, VITE_ENV);
  if (r.status !== 0) return { name, ok: false, detail: `vite build failed:\n${r.stderr || r.stdout}` };
  const assets = join(outDir, 'assets');
  const scripts = existsSync(assets) ? listFiles(assets).filter(f => basename(f).startsWith(`${stem}-`) && f.endsWith('.js')) : [];
  if (scripts.length !== 1) return { name, ok: false, detail: `expected one worker script, found ${scripts.length}` };
  let handlers = 0;
  try {
    runInNewContext(readFileSync(scripts[0]!, 'utf8'), {
      DedicatedWorkerGlobalScope: class {
        static [Symbol.hasInstance](): boolean { return true; }
      },
      addEventListener(type: string, listener: unknown) {
        if (type === 'message' && typeof listener === 'function') handlers++;
      },
    }, { timeout: 1_000 });
  } catch (error) {
    return { name, ok: false, detail: `worker bundle failed to start: ${error}` };
  }
  return { name, ok: handlers === 1, detail: `the application module worker registered ${handlers} message handlers` };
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

// ---------------------------------------------------------------------------
// First frame: what each kind of content downloads before its first frame.

/** The committed ceiling on each kind's first frame (FIRST_FRAME_KINDS); it only moves down (--write-first-frame-ceiling). */
export const FIRST_FRAME_CEILING_FILE = 'tools/first-frame-ceiling.json';
/** What the first-frame ceiling's brotli figures measure: those of the start (START_BROTLI). */
export const FIRST_FRAME_BROTLI = START_BROTLI;

/**
 * Features whose code a kind of content may only download when it uses them, each with names its code holds that no
 * other code of the engine does: a chunk that a kind fetches and holds one of them carries that feature to content
 * that has no use for it. A feature adds its names here and the kinds that use it name it in `uses`.
 *
 * Block-compressed textures are two. Their code (the format table of src/gpu/block-formats.ts with the checks and
 * the uploads that use it) is found by full format names that only the table spells out. Any naming of their
 * formats is found by the prefixes of the names: the block code has them, and so does a pack reader, which tells the
 * variants of a pack's textures apart by their format names. Content with neither a block-compressed texture nor a
 * pack may fetch neither; a pack without variants may name the formats but not fetch their code.
 */
export const FIRST_FRAME_FEATURES = {
  blocks: { what: 'the block-compressed texture code', names: ['bc7-rgba-unorm-srgb', 'etc2-rgb8unorm', 'etc2-rgba8unorm'] },
  blockNames: { what: 'block-compressed format names', names: ['bc7-rgba-unorm', 'bc5-rg-unorm', 'astc-', 'etc2-', 'eac-rg11unorm'] },
} as const satisfies Readonly<Record<string, { readonly what: string; readonly names: readonly string[] }>>;
export type FirstFrameFeature = keyof typeof FIRST_FRAME_FEATURES;

/** A kind of content whose first frame the check measures: a page, and what it loads on each backend. */
export interface FirstFrameKind {
  /** Who the kind stands for. */
  readonly user: string;
  /** Its backends and where each one's start begins (START_BACKENDS or START_BACKENDS_2D). */
  readonly backends: Readonly<Record<string, string>>;
  /**
   * The page's script, an async main() it calls last: Vite builds it here, and test/tools/first-frame-loading.test.ts
   * runs it in Node on fakes. Kinds whose pages import the same names share one Vite build, each page an entry of it.
   */
  readonly main: string;
  /** The features of FIRST_FRAME_FEATURES its content uses; the names of every other one are forbidden in what it fetches. */
  readonly uses: readonly FirstFrameFeature[];
  /**
   * For each backend, the engine modules the page imports dynamically up to its first frame, by round: a round is the
   * imports made together, after every import of the round before arrived. An import of a module the page already
   * has is not listed. test/tools/first-frame-loading.test.ts holds each list equal to what the page imports.
   */
  readonly imports: Readonly<Record<string, readonly (readonly string[])[]>>;
}

/**
 * A page's script: its imports, then `body` in an async main() that the script calls last. Nothing waits at the top
 * level, as in the start's pages: Rolldown lets no later chunk import from an entry that awaits at its top level, so
 * such an entry splits the start into many chunks (the scene page's WebGPU start: 64 files and 13,501 B more).
 */
const pageScript = (imports: string, body: string): string => `${imports}\nasync function main() {\n${body.replace(/^/gm, '  ')}\n}\nmain();\n`;
/**
 * A createEngine page that draws the first frame of one scene of a quad, made with buildMesh as an application makes
 * geometry in code: `body` declares `content` and `options`.
 */
const scenePage = (body: string, imports = `import { buildMesh, createEngine } from 'zorzajs';`): string => pageScript(imports, `const canvas = document.querySelector('canvas');
const engine = await createEngine(canvas);
const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
${body}
const scene = await engine.createScene(content, options);
engine.frame(scene, engine.createCamera(), performance.now());`);
/** A page that opens the pack `file` (fetched beside it) and draws the first frame of a scene of its first model. */
const packPage = (file: string): string => pageScript(`import { createEngine, fetchPackStream, placeModel } from 'zorzajs';`, `const canvas = document.querySelector('canvas');
const engine = await createEngine(canvas);
const pack = await fetchPackStream(new URL('${file}', document.baseURI).href);
const content = await pack.content(undefined, { compression: engine.caps });
const statics = placeModel(content, pack.toc.models[0].name, [0, 0, 0]);
const scene = await engine.createScene({ meshes: content.meshes, textures: content.textures, materials: content.materials, statics });
pack.release();
engine.frame(scene, engine.createCamera(), performance.now());`);
const GPU_START = ['src/gpu/gpu.ts', 'src/render/webgpu-backend.ts'], GL_START = ['src/render/gl/renderer.ts'];
const GPU_SCENE = ['src/engine-scene.ts'], GL_SCENE = ['src/engine-scene.ts', 'src/render/gl/scene.ts'];

/** The kinds of content whose first frame the check measures, and the ceiling file names. */
export const FIRST_FRAME_KINDS: Readonly<Record<string, FirstFrameKind>> = {
  scene: {
    user: 'a scene whose materials are colours alone: a prototype, a product or CAD viewer, flat-shaded art',
    backends: START_BACKENDS, uses: [],
    main: scenePage(`const content = { meshes: [quad], textures: [], materials: [{ name: 'paint', color: [0.8, 0.5, 0.2] }], statics: [{ mesh: 0 }] };
const options = {};`),
    imports: { webgpu: [GPU_START, GPU_SCENE], webgl2: [GL_START, GL_SCENE] },
  },
  png: {
    user: 'a scene with image textures, given as PNG or JPEG bytes: most web 3D that loads its own images',
    backends: START_BACKENDS, uses: [],
    main: scenePage(`const bytes = new Uint8Array(await (await fetch(new URL('albedo.png', document.baseURI))).arrayBuffer());
const content = { meshes: [quad], textures: [{ name: 'albedo', usage: 'color', bytes, mime: 'image/png' }], materials: [{ name: 'painted', colorTexture: 0 }], statics: [{ mesh: 0 }] };
const options = {};`),
    imports: { webgpu: [GPU_START, [...GPU_SCENE, 'src/render/texture-upload.ts']], webgl2: [GL_START, GL_SCENE, ['src/render/gl/texture-upload.ts']] },
  },
  blocks: {
    user: 'an application with a texture pipeline of its own that gives block-compressed levels (CompressedLevels), as read from KTX2 files',
    backends: START_BACKENDS, uses: ['blocks', 'blockNames'],
    main: scenePage(`const family = engine.caps.bc ? 'bc' : engine.caps.astc ? 'astc' : 'etc2';
const format = { bc: 'bc7-rgba-unorm-srgb', astc: 'astc-4x4-unorm-srgb', etc2: 'etc2-rgba8unorm-srgb' }[family];
const level = new Uint8Array(await (await fetch(new URL(\`bark-\${family}.bin\`, document.baseURI))).arrayBuffer());
const content = { meshes: [quad], textures: [{ name: 'bark', usage: 'color', compressed: { format, width: 4, height: 4, levels: [level] } }], materials: [{ name: 'bark', colorTexture: 0 }], statics: [{ mesh: 0 }] };
const options = {};`),
    imports: {
      webgpu: [GPU_START, [...GPU_SCENE, 'src/render/texture-blocks.ts', 'src/render/texture-upload.ts']],
      webgl2: [GL_START, GL_SCENE, ['src/render/gl/texture-upload.ts', 'src/render/texture-blocks.ts']],
    },
  },
  pack: {
    user: 'a game that packs its glTF with zorzajs pack, without texture variants, and opens the pack with the reader',
    backends: START_BACKENDS, uses: ['blockNames'], main: packPage('level.bin'),
    imports: { webgpu: [GPU_START, [...GPU_SCENE, 'src/render/texture-upload.ts']], webgl2: [GL_START, GL_SCENE, ['src/render/gl/texture-upload.ts']] },
  },
  'pack-variants': {
    user: 'a game that packs its glTF with block-compressed variants (zorzajs pack --compress) for devices that sample them',
    backends: START_BACKENDS, uses: ['blocks', 'blockNames'], main: packPage('level-bc.bin'),
    imports: {
      webgpu: [GPU_START, [...GPU_SCENE, 'src/render/texture-blocks.ts', 'src/render/texture-upload.ts']],
      webgl2: [GL_START, GL_SCENE, ['src/render/gl/texture-upload.ts', 'src/render/texture-blocks.ts']],
    },
  },
  taa: {
    user: 'a scene drawn with temporal antialiasing (engine.post.taa) from its first frame',
    backends: START_BACKENDS, uses: [],
    main: scenePage(`engine.post.taa = true;
const content = { meshes: [quad], textures: [], materials: [{ name: 'paint' }], statics: [{ mesh: 0 }] };
const options = {};`),
    imports: {
      webgpu: [GPU_START, ['src/engine-scene.ts', 'src/render/taa-frame.ts']],
      webgl2: [GL_START, [...GL_SCENE, 'src/render/gl/taa.ts']],
    },
  },
  'screen-depth': {
    user: 'a scene with a screen hook that reads depth (ScreenHookDesc.depth): distance fog, outlines, water',
    backends: START_BACKENDS, uses: [],
    main: scenePage(`const fog = { name: 'distanceFog', depth: true, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { let world = sceneWorldAt(c.uv, sceneDepthAt(c.uv)); return mix(hdr, vec3f(0.6, 0.7, 0.8), clamp(length(world) * 0.05, 0.0, 1.0)); }' };
const content = { meshes: [quad], textures: [], materials: [{ name: 'paint' }], statics: [{ mesh: 0 }] };
const options = { screen: fog };`),
    imports: {
      webgpu: [GPU_START, ['src/engine-scene.ts', 'src/scene/screen-object.ts', 'src/render/screen-hooks.ts'], ['src/render/screen-output.ts'], ['src/render/screen-depth-pass.ts']],
      webgl2: [GL_START, [...GL_SCENE, 'src/scene/screen-object.ts'], ['src/render/gl/screen-hooks.ts'], ['src/render/gl/screen-depth-pass.ts']],
    },
  },
  gi: {
    user: 'a scene lit by an irradiance grid baked ahead of time and fetched as data (SceneOptions.irradianceGrid)',
    backends: START_BACKENDS, uses: [],
    main: scenePage(`const irradiance = new Float32Array(await (await fetch(new URL('irradiance.bin', document.baseURI))).arrayBuffer());
const content = { meshes: [quad], textures: [], materials: [{ name: 'wall' }], statics: [{ mesh: 0 }] };
const options = { irradianceGrid: { bounds: { min: [-2, -2, -2], max: [2, 2, 2] }, size: [2, 2, 2], irradiance } };`),
    imports: {
      webgpu: [GPU_START, ['src/engine-scene.ts', 'src/render/irradiance-grid-webgpu.ts']],
      webgl2: [GL_START, GL_SCENE, ['src/render/gl/irradiance-grid.ts']],
    },
  },
  'gi-bake': {
    user: 'a scene lit by an irradiance grid that zorzajs/gi bakes in the page from the scene it draws',
    backends: START_BACKENDS, uses: [],
    main: scenePage(`const gi = createDiffuseGi({
  bounds: { min: [-2, -2, -2], max: [2, 2, 2] }, size: [2, 2, 2], maxRayDistance: 4,
  meshes: [{ positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], albedo: [0.8, 0.8, 0.8] }],
  lights: [{ kind: 'point', position: [0, 0, 1.5], intensity: 10 }],
});
const content = { meshes: [quad], textures: [], materials: [{ name: 'wall' }], statics: [{ mesh: 0 }] };
const options = { irradianceGrid: gi.bake() };`, `import { buildMesh, createEngine } from 'zorzajs';\nimport { createDiffuseGi } from 'zorzajs/gi';`),
    imports: {
      webgpu: [GPU_START, ['src/engine-scene.ts', 'src/render/irradiance-grid-webgpu.ts']],
      webgl2: [GL_START, GL_SCENE, ['src/render/gl/irradiance-grid.ts']],
    },
  },
  'sprite-2d': {
    user: 'a 2D game that draws sprites from images it decodes itself',
    backends: START_BACKENDS_2D, uses: [],
    main: pageScript(`import { createEngine2D } from 'zorzajs/2d';`, `const canvas = document.querySelector('canvas');
const engine = await createEngine2D(canvas);
const image = await createImageBitmap(await (await fetch(new URL('sprite.png', document.baseURI))).blob());
const reader = new OffscreenCanvas(image.width, image.height).getContext('2d');
reader.drawImage(image, 0, 0);
const texture = engine.createTexture({ width: image.width, height: image.height, data: reader.getImageData(0, 0, image.width, image.height).data });
const scene = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
scene.addSprite({ texture, x: 0, y: 0, width: image.width, height: image.height });
await scene.ready;
engine.render(scene, engine.createCamera());`),
    imports: { webgpu: [['src/gpu/gpu.ts'], ['src/2d/webgpu.ts']], webgl2: [['src/2d/webgl2.ts']] },
  },
};

/** A kind's figures: minified bytes, brotli bytes in the unit FIRST_FRAME_BROTLI, and loading rounds, the entry's the first. */
export interface FirstFrameSize { minified: number; brotli: number; rounds: number }
/** A measured kind: the figures the ceiling holds, brotli as served, and the files. */
export interface MeasuredFirstFrame extends FirstFrameSize { served: number; files: string[] }
/** The first-frame ceiling file: the toolchain, the unit of its brotli figures (FIRST_FRAME_BROTLI), each kind by backend. */
export interface FirstFrameCeiling { vite: string; rolldown: string; brotli: string; kinds: Record<string, Record<string, FirstFrameSize>> }
/** The modules of each chunk of a Vite build, by file name, as the plugin of firstFrameConfig writes them. */
export type ChunkModules = Readonly<Record<string, readonly string[]>>;

/**
 * The Vite configuration of a build of first-frame pages: Vite's defaults with each page an entry (`pages`, by name,
 * HTML paths), and a plugin that writes the modules of every chunk next to the manifest (.vite/modules.json), since
 * the manifest does not say which chunk a module that is not an entry went into. The plugin reads the bundle after it
 * is written and changes nothing in it: the stock createEngine page builds to the same bytes with it.
 */
const firstFrameConfig = (pages: Readonly<Record<string, string>>): string => `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export default {
  build: { rolldownOptions: { input: ${JSON.stringify(pages)} } },
  plugins: [{
    name: 'zorza-chunk-modules',
    writeBundle(options, bundle) {
      const modules = {};
      for (const [file, chunk] of Object.entries(bundle)) if (chunk.type === 'chunk') modules[file] = chunk.moduleIds;
      mkdirSync(join(options.dir, '.vite'), { recursive: true });
      writeFileSync(join(options.dir, '.vite', 'modules.json'), JSON.stringify(modules));
    },
  }],
};
`;

/** The module of the package that `source` (a path of the repository, `src/a/b.ts`) builds: `zorzajs/dist/src/a/b.js`. */
const packageModule = (source: string): string => `zorzajs/${DIST}/${source.replace(/\.ts$/, '.js')}`;

/**
 * The files a kind loads up to its first frame on one backend, from a Vite build of its page: the page's entry
 * (`entry`, its key in the manifest) with every chunk it imports statically, then the chunk of each module of
 * `imports` with its static imports, round by round. Rounds counts the entry's and every round of `imports` that
 * fetches a file not loaded before. Throws when the manifest has no such entry or a module of `imports` is in no
 * chunk, so a moved module cannot pass as nothing.
 */
export function firstFrameFiles(manifest: ViteManifest, modules: ChunkModules, entry: string, imports: readonly (readonly string[])[]): { files: string[]; rounds: number } {
  if (manifest[entry]?.isEntry !== true) throw new Error(`the Vite manifest has no entry ${entry}`);
  const entries = [entry];
  const keyOf = new Map(Object.entries(manifest).map(([key, chunk]) => [chunk.file, key]));
  const chunkOf = (source: string): string => {
    const id = `/node_modules/${packageModule(source)}`;
    const file = Object.keys(modules).find(f => modules[f]!.some(m => m.replaceAll('\\', '/').endsWith(id)));
    const key = file === undefined ? undefined : keyOf.get(file);
    if (key === undefined) throw new Error(`the Vite build has no chunk with ${packageModule(source)}`);
    return key;
  };
  const loaded = new Set<string>();
  const load = (keys: readonly string[]): boolean => {
    const before = loaded.size;
    const todo = [...keys];
    for (let key = todo.pop(); key !== undefined; key = todo.pop()) {
      if (loaded.has(key)) continue;
      const chunk = manifest[key];
      if (chunk === undefined) throw new Error(`the Vite manifest imports ${key} but does not list it`);
      loaded.add(key);
      todo.push(...chunk.imports ?? []);
    }
    return loaded.size > before;
  };
  let rounds = load(entries) ? 1 : 0;
  for (const round of imports) if (load(round.map(chunkOf))) rounds++;
  return { files: [...new Set([...loaded].map(key => manifest[key]!.file))].sort(), rounds };
}

const firstFrameBytes = (n: number): string => `${n.toLocaleString('en-US')} B`;

/** A name of a feature (FIRST_FRAME_FEATURES) that a file holds, with the file's bytes. */
export interface FeatureName { file: string; bytes: number; name: string; feature: FirstFrameFeature }

/** Every name of every feature in FIRST_FRAME_FEATURES that the files hold. */
export function featureNames(dir: string, files: readonly string[]): FeatureName[] {
  const found: FeatureName[] = [];
  for (const file of files) {
    const code = readFileSync(join(dir, file), 'latin1');
    for (const [feature, { names }] of Object.entries(FIRST_FRAME_FEATURES)) {
      for (const name of names) if (code.includes(name)) found.push({ file, bytes: code.length, name, feature: feature as FirstFrameFeature });
    }
  }
  return found;
}

/** Implementations kept behind the import of texture-blocks. The pack reader knows format names on its own. */
const BLOCK_IMPLEMENTATION = [
  'src/gpu/block-formats.ts', 'src/gpu/block-textures-gl.ts', 'src/gpu/block-textures-webgpu.ts',
  'src/render/texture-blocks.ts', 'src/asset/texture-variant-formats.ts',
] as const;

/**
 * Check the module IDs of the chunks actually fetched. This catches a shared chunk that statically imports a block
 * upload even if no format survives minification. Compressed pages must fetch the format table, so a change to the
 * plugin's module IDs cannot silently disable this check.
 */
export function blockModuleProblems(kind: string, files: readonly string[], modules: ChunkModules, uses: readonly FirstFrameFeature[]): string[] {
  const found = new Set<string>(), problems: string[] = [];
  for (const file of files) {
    const ids = modules[file];
    if (!ids) { problems.push(`no module list for ${file}`); continue; }
    for (const id of ids) {
      const path = id.replaceAll('\\', '/');
      const source = BLOCK_IMPLEMENTATION.find(s => path.endsWith(`/node_modules/${packageModule(s)}`));
      if (!source) continue;
      found.add(source);
      if (!uses.includes('blocks')) problems.push(`${file} loads ${source}, which ${kind} does not use`);
    }
  }
  if (uses.includes('blocks') && !found.has('src/gpu/block-formats.ts')) {
    problems.push(`${kind} uses block textures but its chunks do not include src/gpu/block-formats.ts`);
  }
  return problems;
}

/** Each name of a feature a kind does not use that a file it fetches holds: the file, its bytes, the name and the feature. */
export function featureProblems(kind: string, found: readonly FeatureName[], uses: readonly FirstFrameFeature[]): string[] {
  return found.filter(f => !uses.includes(f.feature)).map(f =>
    `${f.file} (${firstFrameBytes(f.bytes)}) holds '${f.name}', a name of ${FIRST_FRAME_FEATURES[f.feature].what}, which ${kind} does not use`);
}

/**
 * The scan's control: on each backend, each feature some kind uses must have one of its names in what one of those
 * kinds fetches. Names that no longer find their feature's code would let every other kind pass whatever it fetches.
 * Returns where that fails, and else the kinds that hold each feature's names.
 */
export function featureControl(scanned: readonly { kind: string; backend: string; uses: readonly FirstFrameFeature[]; found: readonly FeatureName[] }[]): { ok: boolean; detail: string } {
  const problems: string[] = [], seen: string[] = [];
  for (const [feature, { what, names }] of Object.entries(FIRST_FRAME_FEATURES) as [FirstFrameFeature, (typeof FIRST_FRAME_FEATURES)[FirstFrameFeature]][]) {
    for (const backend of [...new Set(scanned.map(s => s.backend))]) {
      const users = scanned.filter(s => s.backend === backend && s.uses.includes(feature));
      if (users.length === 0) continue;
      const holders = users.filter(s => s.found.some(f => f.feature === feature)).map(s => s.kind);
      if (holders.length > 0) seen.push(`${feature} on ${backend} in ${holders.join(', ')}`);
      else problems.push(`on ${backend}, none of ${users.map(s => s.kind).join(', ')} fetches a name of ${what} (${names.map(n => `'${n}'`).join(', ')}): the names no longer find that code, so the scan proves nothing`);
    }
  }
  return problems.length > 0 ? { ok: false, detail: problems.join('; ') } : { ok: true, detail: `names found: ${seen.join('; ')}` };
}

/**
 * Whether one kind's first frame on one backend fits its ceiling: no figure may exceed it, by a byte or a round, and
 * what to do when it does not or when the ceiling could come down.
 */
export function compareFirstFrame(where: string, measured: FirstFrameSize & { served?: number }, ceiling: FirstFrameSize | undefined): { ok: boolean; detail: string } {
  const served = measured.served === undefined ? '' : `, ${firstFrameBytes(measured.served)} brotli as served`;
  const rounds = (n: number): string => `${n} round${n === 1 ? '' : 's'}`;
  if (ceiling === undefined) {
    return { ok: false, detail: `${firstFrameBytes(measured.minified)} minified, ${firstFrameBytes(measured.brotli)} brotli${served}, ${rounds(measured.rounds)}; ${FIRST_FRAME_CEILING_FILE} has no ceiling for ${where}: add it with --write-first-frame-ceiling` };
  }
  const sizes = `${firstFrameBytes(measured.minified)} minified (ceiling ${firstFrameBytes(ceiling.minified)}), ${firstFrameBytes(measured.brotli)} brotli (ceiling ${firstFrameBytes(ceiling.brotli)})${served}, ${rounds(measured.rounds)} (ceiling ${ceiling.rounds})`;
  const over = [
    measured.minified > ceiling.minified ? `${firstFrameBytes(measured.minified - ceiling.minified)} minified` : null,
    measured.brotli > ceiling.brotli ? `${firstFrameBytes(measured.brotli - ceiling.brotli)} brotli` : null,
    measured.rounds > ceiling.rounds ? rounds(measured.rounds - ceiling.rounds) : null,
  ].filter(s => s !== null);
  if (over.length > 0) return { ok: false, detail: `${sizes}: the first frame grew by ${over.join(' and ')}; trim it, the ceiling only moves down` };
  const lower = measured.minified < ceiling.minified || measured.brotli < ceiling.brotli || measured.rounds < ceiling.rounds;
  return { ok: true, detail: lower ? `${sizes}; lower the ceiling with node tools/check-package.ts --write-first-frame-ceiling` : sizes };
}

/**
 * The ceiling --write-first-frame-ceiling writes: each figure lowered to what was measured, never raised unless the
 * toolchain changed; a kind or backend the previous ceiling lacks takes the measurement, and one no longer measured
 * leaves the file. Throws when the previous ceiling holds brotli in another unit (brotliUnitProblem).
 */
export function lowerFirstFrameCeiling(previous: FirstFrameCeiling | null, measured: FirstFrameCeiling): FirstFrameCeiling {
  if (previous === null || previous.vite !== measured.vite || previous.rolldown !== measured.rolldown) return measured;
  const unit = brotliUnitProblem(FIRST_FRAME_CEILING_FILE, previous.brotli, measured.brotli);
  if (unit !== null) throw new Error(unit);
  const kinds: Record<string, Record<string, FirstFrameSize>> = {};
  for (const [kind, backends] of Object.entries(measured.kinds)) {
    kinds[kind] = {};
    for (const [backend, size] of Object.entries(backends)) {
      const old = previous.kinds?.[kind]?.[backend];
      kinds[kind][backend] = old === undefined ? size
        : { minified: Math.min(old.minified, size.minified), brotli: Math.min(old.brotli, size.brotli), rounds: Math.min(old.rounds, size.rounds) };
    }
  }
  return { ...measured, kinds };
}

/** A package from npm is not measured: the kinds list the dynamic imports of this tree's engine, not of that version's. */
const FIRST_FRAME_FROM_NPM: Outcome = {
  name: 'first frame', ok: true, detail: `not measured for a package from npm: FIRST_FRAME_KINDS lists the dynamic imports of this tree's engine`,
};

function readFirstFrameCeiling(): FirstFrameCeiling | null {
  const path = join(ENGINE_ROOT, FIRST_FRAME_CEILING_FILE);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as FirstFrameCeiling : null;
}

/**
 * The kinds that share a Vite build: those whose pages import the same names have the same chunks but for the page's
 * own entry, so each build holds the pages of one group as its entries. Kinds that import other names build apart,
 * so adding a kind never moves another's figures. Groups are named after their first kind.
 */
export function firstFrameGroups(kinds: Readonly<Record<string, Pick<FirstFrameKind, 'main'>>>): Record<string, string[]> {
  const byImports = new Map<string, string[]>();
  for (const [kind, { main }] of Object.entries(kinds)) {
    const imports = main.split('\n').filter(line => line.startsWith('import ')).join('\n');
    byImports.set(imports, [...byImports.get(imports) ?? [], kind]);
  }
  return Object.fromEntries([...byImports.values()].map(group => [group[0]!, group]));
}

/** What tools/first-frame-build.ts reports of each build, in order. */
interface FirstFrameBuild { outDir: string; status: number | null; output: string; ms: number }

/**
 * Builds the pages of every kind in FIRST_FRAME_KINDS with the Vite project checkVite installed, one build per group
 * (firstFrameGroups), the builds at the same time (tools/first-frame-build.ts); measures what each backend loads up
 * to each kind's first frame, fails a kind that fetches a name of a feature it does not use, and holds the figures
 * under the ceiling, after writing it when asked. Without a ceiling file it reports the figures and passes.
 */
function checkFirstFrame(temp: string, version: string, ratchet: StartRatchet): Outcome[] {
  const name = `Vite ${version}, first frame`, project = join(temp, 'vite');
  const vite = join(project, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(vite)) return [{ name, ok: false, detail: `no Vite project at ${project}: the Vite checks did not install it` }];
  let rolldown: string;
  try {
    rolldown = (JSON.parse(readFileSync(join(project, 'node_modules', 'rolldown', 'package.json'), 'utf8')) as { version: string }).version;
  } catch (error) {
    return [{ name, ok: false, detail: (error as Error).message }];
  }
  if (ratchet !== 'report' && rolldown !== ROLLDOWN_VERSION) {
    return [{ name, ok: false, detail: `Vite ${version} built with rolldown ${rolldown}, not the pinned ${ROLLDOWN_VERSION}` }];
  }
  let packageVersion: string;
  try {
    packageVersion = (JSON.parse(readFileSync(join(project, 'node_modules', 'zorzajs', 'package.json'), 'utf8')) as { version: string }).version;
  } catch (error) {
    return [{ name, ok: false, detail: (error as Error).message }];
  }
  const started = performance.now();
  const outcomes: Outcome[] = [];
  const measured: Record<string, Record<string, MeasuredFirstFrame>> = {};
  const scans: Record<string, Record<string, string[]>> = {};
  const scanned: { kind: string; backend: string; uses: readonly FirstFrameFeature[]; found: FeatureName[] }[] = [];
  const groups = Object.entries(firstFrameGroups(FIRST_FRAME_KINDS));
  const builds = groups.map(([group, kinds]) => {
    const root = join(project, 'first-frame', group), outDir = join(project, 'out', 'first-frame', group), config = join(root, 'first-frame.config.js');
    mkdirSync(root, { recursive: true });
    for (const kind of kinds) {
      writeFileSync(join(root, `${kind}.html`), page(`${kind}.js`));
      writeFileSync(join(root, `${kind}.js`), FIRST_FRAME_KINDS[kind]!.main);
    }
    writeFileSync(config, firstFrameConfig(Object.fromEntries(kinds.map(kind => [kind, join(root, `${kind}.html`)]))));
    return { root, config, outDir };
  });
  const list = join(project, 'first-frame', 'builds.json');
  writeFileSync(list, JSON.stringify({ vite, cwd: project, builds }));
  const r = run(process.execPath, [join(ENGINE_ROOT, 'tools', 'first-frame-build.ts'), list], project, VITE_ENV);
  let done: FirstFrameBuild[];
  try {
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || r.error?.message);
    done = JSON.parse(r.stdout) as FirstFrameBuild[];
  } catch (error) {
    return [{ name, ok: false, detail: `the first-frame builds did not run: ${(error as Error).message}` }];
  }
  for (const [index, [group, kinds]] of groups.entries()) {
    const { outDir, status, output } = done[index]!;
    if (status !== 0) { outcomes.push({ name: `${name} of ${kinds.join(', ')}`, ok: false, detail: `vite build failed:\n${output}` }); continue; }
    let manifest: ViteManifest, modules: ChunkModules;
    try {
      manifest = JSON.parse(readFileSync(join(outDir, '.vite', 'manifest.json'), 'utf8')) as ViteManifest;
      modules = JSON.parse(readFileSync(join(outDir, '.vite', 'modules.json'), 'utf8')) as ChunkModules;
    } catch (error) {
      outcomes.push({ name: `${name} of ${kinds.join(', ')}`, ok: false, detail: `the build of ${group} wrote no manifest: ${(error as Error).message}` });
      continue;
    }
    // The kinds of a build fetch mostly the same chunks: each file is measured once (startSize) and its figures summed.
    let sizeOf: (file: string) => MeasuredStart;
    try {
      const normalize = measuredBytes(manifest, packageVersion), sizes = new Map<string, MeasuredStart>();
      sizeOf = (file) => sizes.get(file) ?? sizes.set(file, startSize(outDir, [file], normalize)).get(file)!;
    } catch (error) {
      outcomes.push({ name: `${name} of ${kinds.join(', ')}`, ok: false, detail: (error as Error).message });
      continue;
    }
    for (const kind of kinds) {
      const { backends, imports, uses } = FIRST_FRAME_KINDS[kind]!;
      try {
        measured[kind] = {};
        scans[kind] = {};
        for (const [backend, start] of Object.entries(backends)) {
          const listed = imports[backend] ?? [];
          // The start is part of the first frame: its backend's module is one of the imports.
          if (!listed.flat().map(packageModule).includes(start)) throw new Error(`the imports of ${backend} do not list ${start}, where its start begins`);
          const { files, rounds } = firstFrameFiles(manifest, modules, `${kind}.html`, listed);
          const size = { minified: 0, brotli: 0, served: 0, links: 0 };
          for (const file of files) {
            const one = sizeOf(file);
            if (one.links > 1) throw new Error(`${file} holds the link to ${ERRORS_DOC} ${one.links} times: a chunk holds it once`);
            size.minified += one.minified; size.brotli += one.brotli; size.served += one.served; size.links += one.links;
          }
          // Every first frame holds the coded-error class: without its link the version would be measured unzeroed.
          if (size.links === 0) throw new Error(`the first frame of ${backend} holds no link to ${ERRORS_DOC}, so the version in it is not zeroed`);
          measured[kind][backend] = { minified: size.minified, brotli: size.brotli, served: size.served, rounds, files };
          const found = featureNames(outDir, files);
          scans[kind][backend] = [...featureProblems(kind, found, uses), ...blockModuleProblems(kind, files, modules, uses)];
          scanned.push({ kind, backend, uses, found });
        }
      } catch (error) {
        delete measured[kind];
        outcomes.push({ name: `${name} of ${kind}`, ok: false, detail: (error as Error).message });
      }
    }
  }
  const previous = readFirstFrameCeiling();
  if (ratchet === 'write') {
    // A kind that was not measured would lose its ceiling: lowerFirstFrameCeiling keeps only what it is given.
    if (Object.keys(measured).length !== Object.keys(FIRST_FRAME_KINDS).length) {
      return [...outcomes, { name, ok: false, detail: `--write-first-frame-ceiling needs every kind measured; ${FIRST_FRAME_CEILING_FILE} is unchanged` }];
    }
    const held = Object.fromEntries(Object.entries(measured).map(([kind, backends]) => [kind,
      Object.fromEntries(Object.entries(backends).map(([backend, { minified, brotli, rounds }]) => [backend, { minified, brotli, rounds }]))]));
    let next: FirstFrameCeiling;
    try {
      next = lowerFirstFrameCeiling(previous, { vite: version, rolldown, brotli: FIRST_FRAME_BROTLI, kinds: held });
    } catch (error) {
      return [...outcomes, { name, ok: false, detail: `${(error as Error).message}; ${FIRST_FRAME_CEILING_FILE} is unchanged` }];
    }
    writeFileSync(join(ENGINE_ROOT, FIRST_FRAME_CEILING_FILE), `${JSON.stringify(next, null, 2)}\n`);
    console.log(`check-package: wrote ${FIRST_FRAME_CEILING_FILE}`);
  }
  const ceiling = ratchet === 'write' ? readFirstFrameCeiling() : previous;
  for (const [kind, backends] of Object.entries(measured)) {
    for (const [backend, size] of Object.entries(backends)) {
      const what = `${name} of ${kind}, ${backend}`, problems = scans[kind]![backend]!;
      const figures = `${firstFrameBytes(size.minified)} minified, ${firstFrameBytes(size.brotli)} brotli, ${firstFrameBytes(size.served)} brotli as served, ${size.rounds} rounds, ${size.files.length} files`;
      let held: { ok: boolean; detail: string };
      if (ratchet === 'report') held = { ok: true, detail: `${figures} (not compared with ${FIRST_FRAME_CEILING_FILE})` };
      else if (ceiling === null) held = { ok: true, detail: `${figures} (no ceiling yet)` };
      else if (ceiling.vite !== version || ceiling.rolldown !== rolldown) {
        held = { ok: false, detail: `${figures}; ${FIRST_FRAME_CEILING_FILE} was measured with Vite ${ceiling.vite} and rolldown ${ceiling.rolldown}: measure it with --write-first-frame-ceiling` };
      } else if (brotliUnitProblem(FIRST_FRAME_CEILING_FILE, ceiling.brotli, FIRST_FRAME_BROTLI) !== null) {
        held = { ok: false, detail: `${figures}; ${brotliUnitProblem(FIRST_FRAME_CEILING_FILE, ceiling.brotli, FIRST_FRAME_BROTLI)}` };
      } else held = compareFirstFrame(`${kind}.${backend}`, size, ceiling.kinds?.[kind]?.[backend]);
      outcomes.push({ name: what, ok: held.ok && problems.length === 0, detail: [held.detail, ...problems].join('; ') });
    }
  }
  outcomes.push({ name: `${name}, scan control`, ...featureControl(scanned) });
  const none = ratchet === 'compare' && ceiling === null
    ? `; ${FIRST_FRAME_CEILING_FILE} does not exist yet, so no kind is held to a ceiling: write it with node tools/check-package.ts --write-first-frame-ceiling` : '';
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
  const longest = Math.max(...done.map(b => b.ms));
  outcomes.push({
    name, ok: true,
    detail: `${Object.keys(measured).length} of ${Object.keys(FIRST_FRAME_KINDS).length} kinds measured in ${seconds(performance.now() - started)}, from ${done.length} Vite builds run together (the longest ${seconds(longest)})${none}`,
  });
  return outcomes;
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
      'write-first-frame-ceiling': { type: 'boolean', default: false },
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
  if (values['write-first-frame-ceiling'] && !compared) {
    console.error(`check-package: --write-first-frame-ceiling measures the local package with Vite ${VITE_VERSION}, so it cannot be combined with --from-npm or --vite`);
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
    for (const o of checkCli(consumer, registryVersion === undefined, values['cli-node'])) report(o);
    for (const o of checkTypes(consumer, temp, values.typescript.split(',').map(v => v.trim()).filter(Boolean), registryVersion === undefined && values.package === undefined)) report(o);
    for (const o of checkVite(tarball, temp, values.vite, ratchet, registryVersion === undefined)) report(o);
    const firstFrame: StartRatchet = !compared ? 'report' : values['write-first-frame-ceiling'] ? 'write' : 'compare';
    for (const o of registryVersion === undefined ? checkFirstFrame(temp, values.vite, firstFrame) : [FIRST_FRAME_FROM_NPM]) report(o);
    report(timed(() => checkEntriesAlone(consumer)));
    if (registryVersion === undefined) {
      let esbuild: string | null = null;
      const installing = performance.now();
      try { esbuild = installStartLiveEsbuild(temp); console.log(`check-package: installed esbuild ${START_LIVE_ESBUILD} in ${((performance.now() - installing) / 1000).toFixed(1)} s`); } catch (error) { report({ name: `esbuild ${START_LIVE_ESBUILD}, files of each reference start`, ok: false, detail: (error as Error).message }); }
      if (esbuild !== null) {
        report(timed(() => checkStartFiles(esbuild, join(consumer, 'node_modules', 'zorzajs'), ratchet === 'write')));
      }
    }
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
