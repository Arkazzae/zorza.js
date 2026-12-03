// The package entry of the repository (package.json "exports", ARCHITECTURE §10,
// docs/start/installing.md), which a git install gets as it is: the exports map
// on the TypeScript sources, the public names of §10 on each entry, that every
// entry imports under Node (nothing touches a browser-only global at module
// load), that every file an entry reaches is in "files", that the third-party
// notices are in "files" too and every file they list points to them, and that
// the WebGPU flag globals the sources use are declared for a game's own type check.
// Specifiers go through import.meta.resolve, so Node resolves them with the
// package's own exports map (self-reference by name). The npm package is built
// from these entries by tools/build-package.ts (test/tools/build-package.test.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findImports, ID, lex, PUNCT, STR, type Token } from '../../tools/check-architecture.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  name: string; types?: string; exports: Record<string, string>; files: string[]; sideEffects: unknown; scripts?: Record<string, string>;
  dependencies?: object; devDependencies?: object; peerDependencies?: object; optionalDependencies?: object;
};

/** Subpath → the source file it serves. */
const ENTRIES: Readonly<Record<string, string>> = {
  '.': 'src/index.ts',
  './2d': 'src/2d/index.ts',
  './anim': 'src/anim/index.ts',
  './audio': 'src/audio/index.ts',
  './input': 'src/input/index.ts',
  './physics': 'src/physics/index.ts',
  './physics2d': 'src/physics2d/index.ts',
  './asset': 'src/asset/pack-reader.ts',
  './geometry': 'src/asset/geometry.ts',
  './core': 'src/core/index.ts',
};

const specifier = (subpath: string): string => subpath === '.' ? pkg.name : pkg.name + subpath.slice(1);

/**
 * The public names of ARCHITECTURE §10 and of docs/reference/api-reference.md, per entry. Values are
 * checked on the module Node loads; types (and values) on the entry's export declarations.
 */
const PUBLIC: Readonly<Record<string, { values: readonly string[]; types: readonly string[] }>> = {
  '.': {
    values: [
      'createEngine', 'lookAt', 'updateCamera', 'createPostSettings', 'generateLut', 'lutFromStrip', 'lutFromImage', 'neutralLut',
      'neutralStrip', 'sceneColorForDisplay', 'ANCHOR_FIELDS', 'A_X', 'A_Y', 'A_DEPTH', 'A_VISIBLE', 'anchorOffset', 'isAnchorAlive', 'createAnchorElements',
      'bindAnchorElement', 'rebindAnchorElement', 'applyAnchorElements', 'DEFAULT_MAX_INSTANCES', 'MAX_ATTACH_DEPTH', 'EngineError',
      'fetchPackStream', 'openPack', 'openPackStream', 'placeModel', 'Pack', 'PackError', 'createOrbit', 'applyOrbit', 'attachOrbit',
      'updateOrbit', 'focusOrbit', 'stopOrbit', 'checkSupport', 'isWebGPUAvailable',
      'normalMapFromHeight',
      'buildMesh', 'buildMeshes', 'createModel', 'geometry',
    ],
    types: [
      'Engine', 'EngineOptions', 'Scene', 'SceneOptions', 'SceneContent', 'SpawnOptions', 'AttachOptions', 'Attachments', 'JointSource',
      'Camera', 'Stats', 'CpuSplit', 'Tier', 'QualityKnobs', 'PostSettings', 'ToneMapper', 'ColorLut', 'LightDesc', 'LightKind',
      'ShadowDesc', 'LightCulling', 'Fog', 'FogDesc', 'StaticInstanceDesc', 'MeshDesc', 'MorphDesc', 'TextureDesc', 'MaterialDesc', 'MaterialSampler',
      'MaterialSpecular', 'LightmapSetDesc', 'Anchors', 'AnchorElement', 'AnchorElements', 'PackContent', 'OpenPackOptions',
      'StreamPackOptions', 'SkeletonData', 'ClipData', 'Orbit', 'OrbitOptions', 'WebGPUSupport', 'WebGPUStatus',
      'TextureImage', 'TexturePixels', 'HeightSource', 'HeightPixels', 'NormalMapOptions', 'MeshInput', 'SubmeshInput',
      'Geometry', 'GeometryInput', 'Model', 'PartOptions', 'BuildOptions', 'Transform',
    ],
  },
  './2d': {
    values: ['createEngine2D', 'Camera2D'],
    types: ['Engine2D', 'EngineOptions2D', 'Stats2D', 'Scene2D', 'SpriteOptions2D', 'LineOptions2D', 'Texture2D', 'Point2D'],
  },
  './anim': {
    values: ['createSkeleton', 'createClip', 'clipMask', 'compileGraph', 'createAnimWorld', 'createTwoBoneIK', 'createLookAt', 'createSpringChain', 'createMask', 'pushAnimEvent'],
    types: ['AnimWorld', 'AnimInstance', 'JointSink', 'Skeleton', 'Pose'],
  },
  './audio': {
    values: ['createAudio', 'ZorzaAudio', 'scanLibrary', 'generateImpulse', 'dbToGain', 'gainToDb'],
    types: ['CreateAudioOptions', 'AutomationCurve', 'AudioDocumentLike'],
  },
  './input': {
    values: ['createInput', 'createActionMap', 'createLook', 'createTouchControls', 'createGestures', 'createPickList', 'Key',
      'pushInputEvent', 'PICK_SHAPE_BOX', 'PICK_SHAPE_OBB', 'PICK_SHAPE_PLANE', 'PICK_SHAPE_SPHERE'],
    types: ['Input', 'ActionMap', 'Look', 'InputEventQueue', 'InputDocumentLike'],
  },
  './physics': {
    values: [
      'World', 'sphereShape', 'boxShape', 'capsuleShape', 'cylinderShape', 'convexHull', 'compound', 'halfSpace', 'triangleMesh', 'heightfield', 'QueryFilter', 'RayHit',
      'ShapeHit', 'PointHit', 'CharacterController', 'axisAngle', 'debugDraw', 'EVENT_CONTACT_BEGIN', 'EVENT_CONTACT_END',
      'EVENT_WATER_ENTER', 'EVENT_WATER_EXIT',
    ],
    types: ['BodyDef', 'ColliderDef', 'WorldOptions', 'JointDef', 'Shape', 'WorldStats', 'WaterDef', 'GerstnerWave'],
  },
  './physics2d': {
    values: ['World2D', 'RayHit2D', 'circleShape2D', 'boxShape2D', 'convexShape2D', 'CONTACT_BEGIN_2D', 'CONTACT_END_2D', 'SENSOR_ENTER_2D', 'SENSOR_EXIT_2D'],
    types: ['BodyDef2D', 'ColliderDef2D', 'WorldOptions2D', 'Shape2D', 'WorldStats2D', 'QueryFilter2D', 'Events2D'],
  },
  './asset': { values: ['fetchPackStream', 'openPack', 'openPackStream', 'placeModel', 'Pack', 'PackError'], types: ['PackContent'] },
  './geometry': {
    values: [
      'box', 'sphere', 'cylinder', 'cone', 'plane', 'circle', 'ring', 'torus', 'torusKnot', 'capsule', 'lathe', 'tube', 'polyhedron',
      'tetrahedron', 'octahedron', 'icosahedron', 'dodecahedron', 'catmullRomCurve', 'quadraticBezierCurve', 'cubicBezierCurve',
      'createModel', 'buildMesh', 'buildMeshes',
    ],
    types: [
      'Geometry', 'GeometryGroup', 'Curve', 'CatmullRomCurve', 'CurveType', 'Model', 'GeometryInput', 'PartOptions', 'BuildOptions', 'Transform',
      'ColorLike', 'EulerOrder', 'MeshInput', 'SubmeshInput', 'MeshDesc',
    ],
  },
  './core': {
    values: ['vec2', 'vec3', 'vec4', 'quat', 'mat4', 'mat34', 'aabb', 'ray', 'color', 'scalar', 'EngineError'],
    types: ['Clock'],
  },
};

const isId = (t: Token | undefined, v: string): boolean => t !== undefined && t.type === ID && t.value === v;
const isPunct = (t: Token | undefined, v: string): boolean => t !== undefined && t.type === PUNCT && t.value === v;
const rel = (abs: string): string => relative(ROOT, abs).split(sep).join('/');

/** The declaration behind each export, including types and aliases. */
function exportedBindings(file: string, cache = new Map<string, Map<string, string>>()): Map<string, string> {
  const cached = cache.get(file);
  if (cached !== undefined) return cached;
  const bindings = new Map<string, string>();
  const explicit = new Map<string, string>();
  cache.set(file, bindings);
  const namespace = (source: string): string => `${source}#*`;
  const t = lex(readFileSync(file, 'utf8'));
  for (let i = 0; i < t.length; i++) {
    if (!isId(t[i], 'export') || isPunct(t[i - 1], '.')) continue;
    let j = i + 1;
    if (isId(t[j], 'type') && (isPunct(t[j + 1], '{') || isPunct(t[j + 1], '*'))) j++;
    if (isPunct(t[j], '*')) {
      if (isId(t[j + 1], 'as')) {
        const source = resolve(dirname(file), t[j + 4].value);
        explicit.set(t[j + 2].value, namespace(source));
      } else {
        const source = resolve(dirname(file), t[j + 2].value);
        for (const [name, binding] of exportedBindings(source, cache)) if (name !== 'default') bindings.set(name, binding);
      }
      continue;
    }
    if (isPunct(t[j], '{')) {
      const start = ++j;
      while (!isPunct(t[j], '}')) j++;
      const source = isId(t[j + 1], 'from') ? resolve(dirname(file), t[j + 2].value) : file;
      const target = source === file ? undefined : exportedBindings(source, cache);
      for (let k = start; k < j;) {
        if (isId(t[k], 'type') && t[k + 1].type === ID && !isId(t[k + 1], 'as')) k++;
        const local = t[k++].value;
        const aliased = isId(t[k], 'as');
        const name = aliased ? t[k + 1].value : local;
        if (aliased) k += 2;
        if (isPunct(t[k], ',')) k++;
        explicit.set(name, target?.get(local) ?? `${source}#${local}`);
      }
      continue;
    }
    const defaultExport = isId(t[j], 'default');
    if (defaultExport) explicit.set('default', `${file}#default`);
    while (['declare', 'default', 'async', 'abstract'].includes(t[j]?.value ?? '') && t[j].type === ID) j++;
    if (['function', 'class', 'interface', 'type', 'const', 'let', 'var'].includes(t[j]?.value ?? '')) {
      let k = j + 1;
      if (isPunct(t[k], '*')) k++;
      if (!defaultExport && t[k]?.type === ID) explicit.set(t[k].value, `${file}#${t[k].value}`);
    }
  }
  for (const [name, binding] of explicit) bindings.set(name, binding);
  return bindings;
}

/** Every file a program that imports `entry` loads: relative imports of every form (type-only too) and `/// <reference path>`. */
function reach(entry: string): Set<string> {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    const code = readFileSync(file, 'utf8');
    const specs = findImports(lex(code)).map(r => r.specifier);
    for (const m of code.matchAll(/^\/\/\/\s*<reference\s+path="([^"]+)"\s*\/>/gm)) specs.push(m[1]);
    for (const s of specs) {
      if (!s.startsWith('./') && !s.startsWith('../')) continue;
      const target = resolve(dirname(file), s);
      assert.ok(existsSync(target), `${rel(file)}: '${s}' names no file`);
      if (!seen.has(target)) { seen.add(target); queue.push(target); }
    }
  }
  return seen;
}

test('package.json: the exports map on the sources, nothing run at install, no dependencies', () => {
  // TypeScript reads the exports map; "types" names the main entry for tools that read only that field.
  assert.equal(pkg.types, pkg.exports['.']);
  assert.deepEqual(pkg.exports, {
    ...Object.fromEntries(Object.entries(ENTRIES).map(([k, v]) => [k, `./${v}`])),
    './package.json': './package.json',
  });
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    assert.equal(pkg[field], undefined, `${field}: the engine has none (ARCHITECTURE §1)`);
  }
  // A git install must work without running anything: pnpm 10 refuses to install a git dependency
  // that has one of these unless the game allowlists it, and npm 12 reports them as blocked unless
  // the game approves them.
  for (const script of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack']) {
    assert.equal(pkg.scripts?.[script], undefined, `scripts.${script}`);
  }
  assert.equal(pkg.sideEffects, false);
  assert.deepEqual([...pkg.files].sort(), ['THIRD_PARTY_NOTICES.md', 'shaders', 'src']);
});

test('a git install has the third-party notices, and every file they list exists and points to them', () => {
  // The MIT and Apache 2.0 licences of the ported code ask for their notices in every copy (THIRD_PARTY_NOTICES.md).
  assert.ok(pkg.files.includes('THIRD_PARTY_NOTICES.md'));
  const notices = readFileSync(join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const listed = new Set([...notices.matchAll(/^ {2}- `((?:src|shaders|bench|tools)\/[^`]+\.ts)`/gm)].map(m => m[1]));
  assert.ok(listed.has('src/asset/primitives.ts') && listed.has('src/asset/curves.ts'), 'the three.js ports are listed');
  for (const file of listed) {
    assert.ok(existsSync(join(ROOT, file)), `${file} is listed but does not exist`);
    assert.ok(readFileSync(join(ROOT, file), 'utf8').includes('THIRD_PARTY_NOTICES.md'), `${file} does not point to THIRD_PARTY_NOTICES.md`);
  }
});

test('every subpath resolves through the exports map, and deep paths do not', () => {
  for (const [subpath, file] of Object.entries(ENTRIES)) {
    assert.equal(import.meta.resolve(specifier(subpath)), pathToFileURL(join(ROOT, file)).href, specifier(subpath));
  }
  assert.equal(import.meta.resolve(`${pkg.name}/package.json`), pathToFileURL(join(ROOT, 'package.json')).href);
  assert.throws(() => import.meta.resolve(`${pkg.name}/src/engine.ts`), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});

test('every entry imports under Node: no browser-only global is read at module load', async () => {
  for (const subpath of Object.keys(ENTRIES)) {
    const url = import.meta.resolve(specifier(subpath));
    const module = await import(url) as Record<string, unknown>;
    assert.ok(Object.keys(module).length > 0, specifier(subpath));
  }
});

test('each entry exports the public names of ARCHITECTURE §10', async () => {
  for (const [subpath, { values, types }] of Object.entries(PUBLIC)) {
    const name = specifier(subpath);
    const module = await import(import.meta.resolve(name)) as Record<string, unknown>;
    // An `export *` name that two sources both export is dropped silently: the runtime check catches it.
    for (const v of values) assert.ok(v in module, `${name} does not export ${v}`);
    const declared = exportedBindings(join(ROOT, ENTRIES[subpath]));
    for (const n of [...values, ...types]) assert.ok(declared.has(n), `${name} does not declare ${n}`);
  }
});

test('package entries share names only when they export the same binding', async () => {
  const cache = new Map<string, Map<string, string>>();
  const seen = new Map<string, Map<string, string>>();
  const urls = Object.keys(ENTRIES).map(subpath => import.meta.resolve(specifier(subpath)));
  const aggregate = urls.map(url => `export * from ${JSON.stringify(url)};`).join('\n');
  // Node's aggregate namespace drops ambiguous names even when two distinct constants have the same value.
  const combined = await import(`data:text/javascript,${encodeURIComponent(aggregate)}`) as Record<string, unknown>;

  for (const [subpath, file] of Object.entries(ENTRIES)) {
    const entry = specifier(subpath);
    const bindings = new Map(exportedBindings(join(ROOT, file), cache));
    const runtime = await import(import.meta.resolve(entry)) as Record<string, unknown>;
    for (const name of Object.keys(runtime)) if (name !== 'default' && !Object.hasOwn(combined, name)) bindings.set(name, entry);
    for (const [name, binding] of bindings) {
      if (name === 'default') continue;
      let entries = seen.get(name);
      if (entries === undefined) { entries = new Map(); seen.set(name, entries); }
      entries.set(entry, binding);
    }
  }
  const collisions = [...seen]
    .filter(([, entries]) => new Set(entries.values()).size > 1)
    .map(([name, entries]) => `${name}: ${[...entries.keys()].sort().join(', ')}`)
    .sort();

  assert.deepEqual(collisions, []);
});

test('physics shape factories use full dimensions and replace the old exports', async () => {
  const url = import.meta.resolve(specifier('./physics'));
  const physics = await import(url) as typeof import('../../src/physics/index.ts');
  for (const name of ['box', 'capsule', 'cylinder', 'plane', 'sphere']) assert.ok(!(name in physics), name);
  assert.deepEqual([...physics.boxShape(2, 4, 6, 0.25).localAabb], [-1, -2, -3, 1, 2, 3]);
  assert.deepEqual([...physics.capsuleShape(0.5, 3).localAabb], [-0.5, -2, -0.5, 0.5, 2, 0.5]);
  assert.deepEqual([...physics.capsuleShape(0.5, 0).localAabb], [...physics.sphereShape(0.5).localAabb]);
  assert.deepEqual([...physics.cylinderShape(1, 4, 0.25).localAabb], [-1, -2, -1, 1, 2, 1]);
  assert.deepEqual([...physics.halfSpace(0, 2, 0, 3).plane], [0, 1, 0, 3]);
  assert.throws(() => physics.boxShape(0, 4, 6), /box width/);
  assert.throws(() => physics.capsuleShape(0.5, -1), /capsule straight height/);
  assert.throws(() => physics.cylinderShape(1, Number.MIN_VALUE), /cylinder height/);
});

test('the entries this package adds only re-export, so a bundler drops what a game does not import', () => {
  for (const file of ['src/index.ts', 'src/2d/index.ts', 'src/core/index.ts', 'src/asset/geometry.ts']) {
    const t = lex(readFileSync(join(ROOT, file), 'utf8'));
    for (let i = 0; i < t.length;) {
      assert.ok(isId(t[i], 'export'), `${file}:${t[i].line}: only \`export … from\` statements belong in an entry`);
      let depth = 0, from = false;
      for (; i < t.length; i++) {
        if (isPunct(t[i], '{')) depth++;
        else if (isPunct(t[i], '}')) depth--;
        else if (depth === 0 && isId(t[i], 'from') && t[i + 1]?.type === STR) from = true;
        else if (depth === 0 && isPunct(t[i], ';')) { i++; break; }
      }
      assert.ok(from, `${file}: an export without \`from\``);
    }
  }
});

test('every file an entry reaches is in "files", so a git install has it', () => {
  for (const file of Object.values(ENTRIES)) {
    for (const reached of reach(join(ROOT, file))) {
      const path = rel(reached);
      assert.ok(pkg.files.some(dir => path.startsWith(`${dir}/`)), `${file} reaches ${path}, which "files" leaves out`);
    }
  }
});

test('the 2D and 3D package entry graphs stay independent', () => {
  const two = [...reach(join(ROOT, ENTRIES['./2d']))].map(rel);
  const three = [...reach(join(ROOT, ENTRIES['.']))].map(rel);
  assert.ok(two.every(file => !file.startsWith('src/render/') && file !== 'src/engine.ts'));
  assert.ok(three.every(file => !file.startsWith('src/2d/')));
  const solver = [...reach(join(ROOT, ENTRIES['./physics2d']))].map(rel);
  assert.ok(solver.every(file => file.startsWith('src/physics2d/') || file.startsWith('src/core/')));
});

test('the WebGPU flag globals the sources use are declared, on every path that uses them', () => {
  const declarations = readFileSync(join(ROOT, 'src/gpu/webgpu-constants.d.ts'), 'utf8');
  const declared = new Set<string>();
  for (const m of declarations.matchAll(/interface (GPU\w+) \{([^}]*)\}/g)) {
    assert.match(declarations, new RegExp(`declare var ${m[1]}: ${m[1]};`));
    for (const member of m[2].matchAll(/readonly (\w+): number;/g)) declared.add(`${m[1]}.${member[1]}`);
  }
  const flags = /\b(GPU(?:BufferUsage|TextureUsage|ShaderStage|MapMode|ColorWrite))\.([A-Z_]+)\b/g;
  const users = new Set<string>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) {
        const code = lex(readFileSync(path, 'utf8')).filter(t => t.type !== STR).map(t => t.value).join(' ').replace(/ \. /g, '.');
        for (const m of code.matchAll(flags)) {
          users.add(path);
          assert.ok(declared.has(`${m[1]}.${m[2]}`), `${rel(path)} uses ${m[1]}.${m[2]}, which src/gpu/webgpu-constants.d.ts does not declare`);
        }
      }
    }
  };
  walk(join(ROOT, 'src'));
  walk(join(ROOT, 'shaders'));
  assert.ok(users.size > 0);
  // A game's compiler sees the declarations only through a `/// <reference path>` (src/gpu/gpu.ts holds it).
  const constants = join(ROOT, 'src/gpu/webgpu-constants.d.ts');
  for (const file of Object.values(ENTRIES)) {
    const reached = reach(join(ROOT, file));
    const using = [...reached].filter(f => users.has(f));
    if (using.length > 0) assert.ok(reached.has(constants), `${file} reaches ${rel(using[0])}, but no reference brings in src/gpu/webgpu-constants.d.ts`);
  }
});
