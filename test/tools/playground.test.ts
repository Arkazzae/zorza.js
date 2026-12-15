import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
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

// Exercise the actual editor. The fake frame records the handoff but never evaluates user code.
function editor(js: string) {
  type Program = { source: string; canvas: string };
  const sent: Program[] = [];
  class Element {
    value = '';
    textContent = '';
    firstChild?: Element;
    contentWindow = { postMessage: (data: Program) => sent.push(data) };
    onclick() {}
    oninput() {}
    setAttribute() {}
    add() {}
    append(child: Element) { this.firstChild = child; }
    replaceChildren() { this.firstChild = undefined; }
  }
  const elements: Record<string, Element> = {};
  const get = (id: string) => elements[id] ??= new Element();
  const current = () => get('viewport').firstChild!.contentWindow;
  let message!: (e: { source: Element['contentWindow']; origin: string; data: { state: string } }) => void;
  runInNewContext(readFileSync(new URL('../../tools/playground/playground.js', import.meta.url), 'utf8'), {
    playground: { examples: [{ js }], tags: [], chunks: {}, ref: 'dev' },
    document: {
      getElementById: get, querySelector: get, addEventListener() {},
      createElement: () => new Element(), createDocumentFragment: () => new Element(),
    },
    Option: class {}, crypto,
    addEventListener(type: string, handler: typeof message) { if (type === 'message') message = handler; },
  });
  const ready = (source = current(), origin = 'null') => message({ source, origin, data: { state: 'Ready' } });
  return { sent, ready, get, current };
}

test('the preview supplies the canvas used by the first game, quick start and simple examples', () => {
  const { snippets } = reference();
  const preview = (js: string) => {
    const page = editor(js);
    page.ready();
    return page.sent[0].canvas;
  };
  for (const guide of ['first-game', 'quick-start']) {
    const sample = snippets.find(s => s.path.startsWith('docs/start/' + guide + '.md#'));
    assert.ok(sample);
    assert.equal(preview(sample.js), 'view', guide);
  }
  assert.equal(preview(examples()[0].js), 'canvas');
  assert.equal(preview("document.getElementById('canvas')"), 'canvas');
});

test('each preview receives one program, even across repeated Ready, Stop and Reset', () => {
  const { get, current, ready, sent } = editor('original');
  const first = current();
  ready(first, 'https://example.invalid');
  assert.equal(sent.length, 0);
  ready();
  ready();
  assert.equal(sent.length, 1);
  get('code').value = 'edit';
  get('code').oninput();
  get('run').onclick();
  const second = current();
  ready(first);
  assert.equal(sent.length, 1);
  get('stop').onclick();
  ready(second);
  assert.equal(get('state').textContent, 'Stopped');
  get('reset').onclick();
  ready(second);
  ready();
  assert.deepEqual(sent.map(p => p.source), ['original', 'original']);
});
