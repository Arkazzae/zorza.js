import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkModuleSyntax } from '../../tools/build.ts';
import { checkImports, examples, javascript, reference } from '../../tools/build-playground.ts';
import { starterFiles, templates } from '../../tools/init/templates.ts';

test('the playground refuses a missing entry or lazy backend before publication', () => {
  const game = ["import { createApp } from 'zorzajs/simple';"];
  const entry = { 'zorzajs/simple': "import('engine/renderer.js')" };
  assert.throws(() => checkImports(game, {}), /Missing playground module: zorzajs\/simple/);
  assert.throws(() => checkImports(game, entry), /Missing playground module: engine\/renderer.js/);
  checkImports(game, { ...entry, 'engine/renderer.js': "audio.require('reverb'); export {}" });
});

test('the playground starts with a typed simple scene and shares its six projects with init', () => {
  const [tower, ...projects] = examples();
  assert.match(tower.ts, /dt: number/);
  assert.doesNotMatch(tower.js, /dt: number/);
  assert.match(tower.js, /from 'zorzajs\/simple'/);
  assert.equal(templates.length, projects.length);
  for (const [i, template] of templates.entries()) {
    for (const lang of ['js', 'ts'] as const) {
      const files = starterFiles('demo', template, lang, '0.0.0');
      assert.equal(projects[i][lang], files['main.' + lang]);
    }
  }
});

test('guide snippets are real JS modules and point to the source of each TS or JS block', () => {
  const { snippets, sections, pages } = reference();
  assert.ok(sections.some(item => item.title === 'createApp' && item.terms === 'zorzajs/simple'));
  for (const page of ['guides/init', 'reference/api/simple', 'start/playground']) assert.ok(pages['docs/' + page + '.md']);
  const quick = snippets.find(s => s.path.startsWith('docs/start/quick-start.md#'));
  assert.ok(quick);
  assert.match(quick.js, /createEngine/);
  assert.doesNotMatch(quick.js, /<HTMLCanvasElement>/);
  for (const item of snippets) {
    const [page, line] = item.path.split('#L');
    assert.ok(pages[page].split('\n').slice(Number(line)).join('\n').startsWith(item.ts), item.path);
  }
  const modules = [...snippets, ...examples()].map((item, i) => ({ file: 'sample-' + i + '.js', code: item.js }));
  modules.push({ file: 'playground.js', code: readFileSync(new URL('../../tools/playground/playground.js', import.meta.url), 'utf8') });
  assert.deepEqual(checkModuleSyntax(modules), []);
  assert.equal(javascript('type Position = [number, number];'), undefined);
  assert.equal(javascript('const n: = 3;'), undefined);
});
