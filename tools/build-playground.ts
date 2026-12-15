// Optional static site. Run after tools/build.ts. Nothing here is an entry of the npm package.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { entriesOf, type RepoManifest } from './build-package.ts';
import { templates, starterFiles } from './init/templates.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file: string): string => readFileSync(join(root, file), 'utf8');
const repo: RepoManifest = JSON.parse(read('package.json'));

export function javascript(source: string): string | undefined {
  const result = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
    reportDiagnostics: true,
  });
  const js = result.outputText.replace(/^"use strict";\s*/, '').trim();
  if (result.diagnostics?.length || !js || js === 'export {};') return undefined;
  return js + '\n';
}

// Keep source line links for overloads, repeated section names, and fragments that need surrounding code.
export function reference() {
  const sections: { title: string; path: string; terms: string }[] = [];
  const snippets: { title: string; path: string; ts: string; js: string }[] = [];
  const pages: Record<string, string> = {};
  for (const dir of ['start', 'guides', 'reference/api', 'reference']) {
    for (const file of readdirSync(join(root, 'docs', dir)).sort()) {
      if (!file.endsWith('.md')) continue;
      if (dir === 'reference' && !['api-reference.md', 'api-digest.md', 'runtime-exports.md'].includes(file)) continue;
      const path = `docs/${dir}/${file}`;
      const source = read(path);
      pages[path] = source;
      const lines = source.split('\n');
      const firstSection = sections.length;
      let page = '', section = '';
      for (const m of source.matchAll(/^(#{1,4}) (.+)$|^```([^\n]*)\n([\s\S]*?)^``` *$/gm)) {
        const line = source.slice(0, m.index).split('\n').length;
        if (m[1]) {
          section = m[2].replaceAll('`', '');
          if (!page) page = section;
          sections.push({ title: page === section ? page : `${section} — ${page}`, path: `${path}#L${line}`, terms: '' });
        } else if (['ts', 'js', 'typescript', 'javascript'].includes(m[3].trim())) {
          const code = m[4];
          const js = m[3].startsWith('j') ? code : javascript(code);
          if (js) snippets.push({ title: section || page, path: `${path}#L${line}`, ts: code, js });
        }
      }
      for (const item of sections.slice(firstSection)) {
        const start = Number(item.path.split('#L')[1]);
        let end = start;
        while (end < lines.length && !/^#{1,4} /.test(lines[end])) end++;
        const text = lines.slice(start, end).join(' ');
        item.terms = [...new Set(text.match(/[\w$.]{3,}/g))].join(' ');
      }
    }
  }
  const exportsPath = 'docs/reference/runtime-exports.md';
  let name = '';
  for (const [i, line] of pages[exportsPath].split('\n').entries()) {
    if (line.startsWith('## ')) name = line.slice(3).replaceAll('`', '');
    if (!name || !line.startsWith('- ')) continue;
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      sections.push({ title: match[1], terms: name, path: exportsPath + '#L' + (i + 1) });
    }
  }
  return { sections, snippets, pages };
}

export function examples() {
  const sculpture = read('tools/playground/stack.txt');
  const js = javascript(sculpture);
  if (!js) throw new Error('Invalid playground example');
  const names = { '3d': 'Minimal 3D', '2d': 'Minimal 2D', physics: 'Physics playground',
    'first-person': 'First-person', 'third-person': 'Third-person', empty: 'Empty scene' };
  return [
    { title: 'Twisting tower', js, ts: sculpture, hint: '' },
    ...templates.map(template => {
      const files = starterFiles('demo', template, 'js', repo.version);
      return { title: names[template], js: files['main.js'],
        ts: starterFiles('demo', template, 'ts', repo.version)['main.ts'],
        hint: /<output>(.*?)<\/output>/.exec(files['index.html'])?.[1] ?? '' };
    }),
  ];
}

// Check both the public specifiers in examples and esbuild's split imports before deploying.
export function checkImports(programs: readonly string[], chunks: Record<string, string>): void {
  for (const code of [...programs, ...Object.values(chunks)]) {
    // ES modules only. CommonJS detection also matches the audio API's .require('reverb').
    for (const { fileName } of ts.preProcessFile(code, true, false).importedFiles) {
      if (!Object.hasOwn(chunks, fileName)) throw new Error(`Missing playground module: ${fileName}`);
    }
  }
}

// Bare chunk names let a fresh sandbox create its own import map of Blob URLs.
// Even file:// previews work, without CORS exceptions or a CDN.
function modules(esbuild: string) {
  const pin = JSON.parse(read('bench/vendor-package.json')).dependencies.esbuild;
  if (execFileSync(esbuild, ['--version'], { encoding: 'utf8' }).trim() !== pin) throw new Error(`Expected esbuild ${pin}`);
  const dir = mkdtempSync(join(tmpdir(), 'zorza-preview-'));
  try {
    const entries = Object.entries(entriesOf(repo)).filter(([key]) => key !== './gi/worker');
    const paths = entries.map(([, file], i) => `entry${i}=${file}`);
    execFileSync(esbuild, [...paths, '--bundle', '--splitting', '--format=esm', '--platform=browser', '--target=es2022',
      '--minify', '--public-path=engine/', '--outdir=' + dir, '--log-level=warning'], { cwd: root });
    const chunks: Record<string, string> = {};
    for (const file of readdirSync(dir)) {
      const index = /^entry(\d+)\.js$/.exec(file);
      const key = index ? repo.name + entries[Number(index[1])][0].slice(1) : 'engine/' + file;
      chunks[key] = readFileSync(join(dir, file), 'utf8');
    }
    return chunks;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    esbuild: { type: 'string', default: join(root, 'bench/.vendor/node_modules/.bin/esbuild') },
    tag: { type: 'string' },
  } });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (values.tag && (values.tag !== 'v' + repo.version || git('rev-parse', '--verify', 'refs/tags/' + values.tag + '^{commit}') !== git('rev-parse', 'HEAD'))) {
    throw new Error('The tag, checkout and package version must agree');
  }
  const tags = git('tag', '--list', 'v*', '--sort=-version:refname').split('\n').filter(t => /^v\d+\.\d+\.\d+$/.test(t));
  const { pages, ...index } = reference();
  const data = { ref: values.tag ?? 'dev', tags, ...index, examples: examples(), chunks: modules(resolve(values.esbuild)) };
  checkImports(data.examples.flatMap(example => [example.js, example.ts]), data.chunks);
  const out = join(root, 'dist/playground');
  mkdirSync(out, { recursive: true });
  for (const file of ['index.html', 'style.css', 'playground.js']) copyFileSync(join(root, 'tools/playground', file), join(out, file));
  for (const file of ['logo-dark.svg', 'icon.svg']) copyFileSync(join(root, 'docs/assets/brand', file), join(out, file));
  for (const file of ['lib/typescript.js', 'LICENSE.txt', 'ThirdPartyNoticeText.txt']) {
    copyFileSync(join(root, 'node_modules/typescript', file), join(out, file.split('/').pop()!));
  }
  copyFileSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
  writeFileSync(join(out, 'pages.js'), `window.guidePages = ${JSON.stringify(pages)};\n`);
  writeFileSync(join(out, 'data.js'), `const playground = ${JSON.stringify(data)};\n`);
  console.log(`Playground: ${data.examples.length} examples, ${data.snippets.length} snippets, ${data.sections.length} search entries`);
}
