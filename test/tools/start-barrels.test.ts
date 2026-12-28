// Start barrels (tools/start-barrels.ts): what each module can count on as loaded, which imports go through a stage's
// barrel and which keep their direct form, what the start-live list allows a barrel to list, and the checks the
// package build runs on the result, each shown to fail on a plan that breaks it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { barrelProblems, ModuleGraph, planBarrels, type BarrelPlan, type LiveStarts } from '../../tools/start-barrels.ts';
import { liveStartsDiff, startFilesProblems } from '../../tools/start-live.ts';

const DIR = 'dist/barrels';

/**
 * A small package: the entry index.js reaches engine.js and the shared modules a.js and b.js; engine.js loads the
 * backend by dynamic import, the backend brings k.js and loads a feature the same way. tool.js is a second public entry
 * that also reaches b.js, and its own lazy module c.js.
 */
function pkg(): Map<string, string> {
  return new Map([
    ['dist/src/index.js', `export { create } from './engine.js';\nexport { a } from './a.js';\n`],
    ['dist/src/engine.js', `import { b } from './b.js';\nexport async function create() {\n  const m = await import('./backend.js');\n  return m.go() + b();\n}\n`],
    ['dist/src/a.js', `export function a() { return 1; }\n`],
    ['dist/src/b.js', `export function b() { return 2; }\nexport default 3;\n`],
    ['dist/src/k.js', `export const k = 4;\n`],
    ['dist/src/backend.js', `import {\n  a,\n} from './a.js';\nimport three, { b } from './b.js';\nimport { k } from './k.js';\nexport async function go() {\n  const f = await import('./feature.js');\n  return a() + b() + three + k + f.run();\n}\n`],
    ['dist/src/feature.js', `import { a as first } from './a.js';\nimport { k } from './k.js';\nimport { go } from './backend.js';\nexport function run() { return first() + k + (go ? 1 : 0); }\n`],
    ['dist/src/tool.js', `import { b } from './b.js';\nexport async function tool() { return b() + (await import('./c.js')).c(); }\n`],
    ['dist/src/c.js', `import { a } from './a.js';\nexport function c() { return a(); }\n`],
  ]);
}
const ENTRIES = ['dist/src/index.js', 'dist/src/tool.js'];
/** One reference start that loads index.js and the backend and has every one of their modules live. */
const START = ['dist/src/index.js', 'dist/src/engine.js', 'dist/src/a.js', 'dist/src/b.js', 'dist/src/k.js', 'dist/src/backend.js'];
const LIVE: LiveStarts = { starts: { scene: { loaded: START, live: START } } };

describe('loaded sets', () => {
  test('an entry counts on nothing; a dynamic import counts on the whole graph that made it', () => {
    const { loaded } = new ModuleGraph(pkg()).analyse(ENTRIES);
    assert.deepEqual([...loaded.get('dist/src/index.js')!], []);
    // engine.js is reached statically from an entry: nothing is loaded before it.
    assert.deepEqual([...loaded.get('dist/src/engine.js')!], []);
    // The backend loads after the graph of index.js: a.js, b.js and engine.js, but not tool.js's modules.
    assert.deepEqual([...loaded.get('dist/src/backend.js')!].sort(), ['dist/src/a.js', 'dist/src/b.js', 'dist/src/engine.js', 'dist/src/index.js']);
    assert.ok(loaded.get('dist/src/feature.js')!.has('dist/src/k.js'));
    // c.js loads after tool.js's graph, which holds b.js but not a.js.
    assert.deepEqual([...loaded.get('dist/src/c.js')!].sort(), ['dist/src/b.js', 'dist/src/tool.js']);
  });

  test('a module two entries reach statically counts on nothing and keeps its direct imports', () => {
    const files = pkg();
    files.set('dist/src/tool.js', `import { b } from './b.js';\nimport { go } from './backend.js';\nexport const tool = () => b() + go;\n`);
    const { loaded } = new ModuleGraph(files).analyse(ENTRIES);
    assert.deepEqual([...loaded.get('dist/src/backend.js')!], []);
    const plan = planBarrels(files, ENTRIES, DIR, LIVE);
    assert.deepEqual(plan.routed.filter(([m]) => m === 'dist/src/backend.js'), []);
    assert.deepEqual(barrelProblems(files, ENTRIES, plan), []);
  });
});

describe('planBarrels', () => {
  const files = pkg();
  const plan = planBarrels(files, ENTRIES, DIR, LIVE);

  test('routes imports of loaded, live modules through the barrel of the stage that brought them', () => {
    const routed = plan.routed.map(([m, t, b]) => `${m} -> ${t} via ${b}`).sort();
    assert.deepEqual(routed, [
      'dist/src/backend.js -> dist/src/a.js via dist/barrels/src-index.js',
      'dist/src/backend.js -> dist/src/b.js via dist/barrels/src-index.js',
      'dist/src/feature.js -> dist/src/a.js via dist/barrels/src-index.js',
      'dist/src/feature.js -> dist/src/k.js via dist/barrels/src-backend.js',
    ]);
    // feature.js imports the backend's root itself directly: a barrel never lists its root.
    assert.match(plan.rewritten.get('dist/src/feature.js')!, /import \{ go \} from '\.\/backend\.js';/);
    // c.js keeps its direct import: a.js is not loaded when tool.js's lazy module loads.
    assert.equal(plan.rewritten.has('dist/src/c.js'), false);
    assert.deepEqual(barrelProblems(files, ENTRIES, plan), []);
  });

  test('the barrel lists what its users take, a default import under a name of its own', () => {
    const barrel = plan.barrels.find(b => b.path === 'dist/barrels/src-index.js')!;
    assert.match(barrel.code, /export \{ a \} from '\.\.\/src\/a\.js';/);
    assert.match(barrel.code, /export \{ b, default as default\$1 \} from '\.\.\/src\/b\.js';/);
    assert.match(plan.rewritten.get('dist/src/backend.js')!, /import \{ default\$1 as three, b \} from '\.\.\/barrels\/src-index\.js';/);
  });

  test('a rewritten import keeps its lines, and each stage root pulls its barrel in on its last import line', () => {
    for (const [path, code] of plan.rewritten) assert.equal(code.split('\n').length, files.get(path)!.split('\n').length, path);
    const backend = plan.rewritten.get('dist/src/backend.js')!.split('\n');
    assert.match(backend[0]!, /^import \{ a \} from '\.\.\/barrels\/src-index\.js';$/);
    assert.equal(backend[1], '');
    assert.equal(backend[2], '');
    assert.match(backend[4]!, /^import \{ k \} from '\.\/k\.js'; export \{\} from '\.\.\/barrels\/src-backend\.js';$/);
    assert.match(plan.rewritten.get('dist/src/index.js')!.split('\n')[1]!, /from '\.\/a\.js'; export \{\} from '\.\.\/barrels\/src-index\.js';$/);
    // The plan names the lines it changed: the routed imports, the multi-line one whole, and the line of the pull.
    assert.deepEqual([...plan.lines.get('dist/src/backend.js')!].sort(), [0, 1, 2, 3, 4]);
    assert.deepEqual([...plan.lines.get('dist/src/index.js')!], [1]);
    assert.equal(plan.rewritten.has('dist/src/engine.js'), false);
  });

  test('a module that a start loading the root does not have live stays direct', () => {
    const notLive = planBarrels(files, ENTRIES, DIR, { starts: { scene: { loaded: START, live: START.filter(m => m !== 'dist/src/k.js') } } });
    assert.deepEqual(notLive.routed.filter(([, t]) => t === 'dist/src/k.js'), []);
    assert.equal(notLive.barrels.some(b => b.path === 'dist/barrels/src-backend.js'), false);
  });

  test('a module live in one start that loads the root and not in another stays direct', () => {
    const other = START.filter(m => m !== 'dist/src/b.js');
    const two = planBarrels(files, ENTRIES, DIR, { starts: { scene: { loaded: START, live: START }, other: { loaded: START, live: other } } });
    assert.deepEqual(two.routed.filter(([, t]) => t === 'dist/src/b.js'), []);
    assert.ok(two.routed.some(([, t]) => t === 'dist/src/a.js'));
  });

  test('no barrel for a stage that no reference start loads', () => {
    const none = planBarrels(files, ENTRIES, DIR, { starts: {} });
    assert.deepEqual([none.barrels.length, none.rewritten.size], [0, 0]);
  });

  test('refuses a graph with a top-level await', () => {
    const awaiting = pkg();
    awaiting.set('dist/src/a.js', `export const a = await Promise.resolve(() => 1);\n`);
    assert.throws(() => planBarrels(awaiting, ENTRIES, DIR, LIVE), /dist\/src\/a\.js await at the top level/);
  });
});

describe('barrelProblems', () => {
  const files = pkg();
  const good = planBarrels(files, ENTRIES, DIR, LIVE);
  const tamper = (change: (p: { rewritten: Map<string, string>; routed: (readonly [string, string, string])[] }) => void): BarrelPlan => {
    const p = { rewritten: new Map(good.rewritten), routed: [...good.routed] };
    change(p);
    return { ...good, ...p };
  };

  test('a rewrite that changes a line count', () => {
    const plan = tamper(p => p.rewritten.set('dist/src/backend.js', `${p.rewritten.get('dist/src/backend.js')!}\n`));
    assert.deepEqual(barrelProblems(files, ENTRIES, plan), ['dist/src/backend.js: the rewrite changed its line count']);
  });

  test('an entry used alone that can load more', () => {
    // tool.js pulls in the backend's barrel, which leads to k.js: tool.js alone never loads it.
    const plan = tamper(p => p.rewritten.set('dist/src/tool.js', files.get('dist/src/tool.js')!.replace(`from './b.js';`, `from './b.js'; export {} from '../barrels/src-backend.js';`)));
    const problems = barrelProblems(files, ENTRIES, plan);
    assert.ok(problems.includes('dist/src/tool.js used alone can load 5 modules, not the 4 it loaded before'), problems.join('\n'));
  });

  test('a module that joins a start', () => {
    // engine.js is in the start of index.js; pulling in the backend's barrel loads k.js statically.
    const plan = tamper(p => p.rewritten.set('dist/src/engine.js', files.get('dist/src/engine.js')!.replace(`from './b.js';`, `from './b.js'; export {} from '../barrels/src-backend.js';`)));
    const problems = barrelProblems(files, ENTRIES, plan);
    assert.ok(problems.includes('dist/src/engine.js now loads dist/src/k.js statically, which was not loaded before it'), problems.join('\n'));
  });

  test('a routed import whose target is not loaded first, and a barrel that leads back to its importer', () => {
    const plan = tamper(p => {
      p.routed.push(['dist/src/c.js', 'dist/src/a.js', 'dist/barrels/src-index.js']);
      p.routed.push(['dist/src/a.js', 'dist/src/a.js', 'dist/barrels/src-index.js']);
    });
    assert.deepEqual(barrelProblems(files, ENTRIES, plan), [
      'dist/src/c.js imports dist/src/a.js through dist/barrels/src-index.js, but it is not loaded before dist/src/c.js',
      'dist/src/a.js imports dist/src/a.js through dist/barrels/src-index.js, but it is not loaded before dist/src/a.js',
      'dist/barrels/src-index.js leads back to dist/src/a.js, which imports through it',
    ]);
  });
});

describe('liveStartsDiff', () => {
  test('names each module that differs, and a missing list', () => {
    const was: LiveStarts = { starts: { scene: { loaded: ['dist/src/a.js', 'dist/src/b.js'], live: ['dist/src/a.js'] } } };
    const now: LiveStarts = { starts: { scene: { loaded: ['dist/src/a.js', 'dist/src/b.js'], live: ['dist/src/b.js'] } } };
    assert.deepEqual(liveStartsDiff(was, now), ['scene: dist/src/b.js is now live', 'scene: dist/src/a.js is no longer live']);
    assert.deepEqual(liveStartsDiff(was, was), []);
    assert.deepEqual(liveStartsDiff(null, now), ['tools/start-live.json is missing']);
  });
});

describe('startFilesProblems', () => {
  test('holds each start under its ceiling, lowers it only on request, and fails a start whose files do not evaluate', () => {
    const ceiling = { scene: 30, sprites: 10 };
    assert.deepEqual(startFilesProblems(ceiling, { scene: { files: 30, evaluation: null }, sprites: { files: 10, evaluation: null } }), { problems: [], lower: null });
    assert.deepEqual(startFilesProblems(ceiling, { scene: { files: 28, evaluation: null }, sprites: { files: 10, evaluation: null } }).lower, { scene: 28, sprites: 10 });
    assert.deepEqual(startFilesProblems(ceiling, { scene: { files: 31, evaluation: null }, sprites: { files: 10, evaluation: null } }).problems,
      ['scene: 31 files under esbuild 0.28.2, above the ceiling of 30']);
    const fault = startFilesProblems(ceiling, { scene: { files: 30, evaluation: 'ReferenceError: Cannot access \'a\' before initialization' }, sprites: { files: 10, evaluation: null } });
    assert.equal(fault.problems.length, 1);
    assert.match(fault.problems[0]!, /scene: its files do not evaluate in the order the page loads them:\n {4}ReferenceError/);
    assert.deepEqual(startFilesProblems(null, { scene: { files: 1, evaluation: null } }).problems, ['scene: tools/esbuild-start-ceiling.json has no ceiling for it']);
  });
});

describe('the outline passes, which only run once a scene exists', () => {
  /** The package above with a public entry that asks for an outline pass, which imports modules of the engine. */
  const withPass = (): Map<string, string> => {
    const files = pkg();
    files.set('dist/src/scene/editing.js', `export const outline = () => import('../render/outline-pass.js');\n`);
    files.set('dist/src/render/outline-pass.js', `import { a } from '../a.js';\nimport { k } from '../k.js';\nexport const pass = a() + k;\n`);
    return files;
  };
  const entries = [...ENTRIES, 'dist/src/scene/editing.js'];

  test('it takes nothing out of the barrels and keeps its own imports', () => {
    const files = withPass();
    const plan = planBarrels(files, entries, DIR, LIVE);
    const without = planBarrels(pkg(), ENTRIES, DIR, LIVE);
    assert.deepEqual(plan.routed, without.routed);
    assert.equal(plan.rewritten.has('dist/src/render/outline-pass.js'), false);
    assert.deepEqual(barrelProblems(files, entries, plan), []);
  });
});

describe('the upscaler, which only runs once a scene exists', () => {
  test('its entry takes nothing out of the barrels and its half keeps its own imports', () => {
    const files = pkg();
    files.set('dist/src/render/upscale.js', `export const upscaler = () => import('./upscale-webgpu.js');\n`);
    files.set('dist/src/render/upscale-webgpu.js', `import { a } from '../a.js';\nimport { k } from '../k.js';\nexport const up = a() + k;\n`);
    const entries = [...ENTRIES, 'dist/src/render/upscale.js'];
    const plan = planBarrels(files, entries, DIR, LIVE);
    assert.deepEqual(plan.routed, planBarrels(pkg(), ENTRIES, DIR, LIVE).routed);
    assert.equal(plan.rewritten.has('dist/src/render/upscale-webgpu.js'), false);
    assert.deepEqual(barrelProblems(files, entries, plan), []);
  });
});

describe('the volume entry, which asks for a pass the renderer loads too', () => {
  test('its lazy import leaves the pass in the barrels', () => {
    const plain = planBarrels(pkg(), ENTRIES, DIR, LIVE);
    // The same import from another entry takes the pass out of them: nothing of the engine is loaded before it.
    for (const [name, routed] of [['add-volume', true], ['other', false]] as const) {
      const files = pkg(), entries = [...ENTRIES, `dist/src/scene/${name}.js`];
      files.set(`dist/src/scene/${name}.js`, `export const add = () => import('../feature.js');\n`);
      const plan = planBarrels(files, entries, DIR, LIVE);
      assert.equal(plan.rewritten.has('dist/src/feature.js'), routed, name);
      if (routed) assert.deepEqual(plan.routed, plain.routed);
      assert.deepEqual(barrelProblems(files, entries, plan), []);
    }
  });
});
