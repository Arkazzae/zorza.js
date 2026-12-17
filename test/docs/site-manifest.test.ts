// docs/site.json tells the website where each documentation page goes and which modules the
// package has. The site reads it at a release tag and publishes exactly the pages it lists, so
// it has to stay complete: every page under docs/start/, docs/guides/ and docs/reference/ is
// placed once in a module's Guides or API (the page's own place); other modules may show it again
// as an alias. A page split into parts (`splits`) is placed part by part, and its h2 headings are
// the parts in order. Every package entry except ./package.json, the worker entries and the raw
// entries is one module's `import`, and each module's `importLine` imports names that entry
// exports. A raw entry (zorzajs/input/raw) is documented on the pages of its parent module. A module
// without an entry (in development) has no pages and is described by its `source` document.
// A page whose first line is `<!-- moved -->` only points to where its content went and stays out
// of site.json, because the website redirects its address instead.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DOCS = join(ROOT, 'docs');

type PageSpec = string | { doc: string; alias?: boolean };
interface Group { label?: string; pages: PageSpec[] }
interface Module {
  id: string; name: string; import?: string; importLine?: string; status?: string;
  summary: string; source: string; guides?: Group[]; api?: Group[];
}
interface Manifest { format: number; modules: Module[]; splits: Record<string, { key: string; heading: string }[]> }

const manifest = JSON.parse(readFileSync(join(DOCS, 'site.json'), 'utf8')) as Manifest;
const MOVED = '<!-- moved -->';
const isMoved = (file: string): boolean => readFileSync(file, 'utf8').split(/\r?\n/, 1)[0] === MOVED;
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name: string; exports: Record<string, string> };

/** docs/guides/fog.md -> guides/fog, for every page under docs/start, docs/guides and docs/reference. */
function allPages(): string[] {
  const out: string[] = [];
  for (const area of ['start', 'guides', 'reference']) {
    const recursive = area === 'reference';
    for (const entry of readdirSync(join(DOCS, area), { recursive, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      out.push(relative(DOCS, join(entry.parentPath, entry.name)).split(sep).join('/').replace(/\.md$/, ''));
    }
  }
  return out.sort();
}

/** The pages the site publishes: all pages but the moved ones. */
const publishedPages = (): string[] => allPages().filter((page) => !isMoved(join(DOCS, `${page}.md`)));

/** h2 headings outside fenced code, as written after "## ". */
function h2Headings(markdown: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    const h2 = /^ {0,3}##[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (h2) out.push(h2[1]!);
  }
  return out;
}

const sections = (m: Module): [string, Group[]][] =>
  (['guides', 'api'] as const).filter((s) => m[s]?.length).map((s) => [s, m[s]!]);
const docOf = (spec: PageSpec): { doc: string; alias: boolean } =>
  typeof spec === 'string' ? { doc: spec, alias: false } : { doc: spec.doc, alias: spec.alias === true };
const specifierOf = (subpath: string): string => (subpath === '.' ? pkg.name : pkg.name + subpath.slice(1));

test('site.json describes each module once, with an existing source document', () => {
  assert.equal(manifest.format, 1);
  const ids = new Set<string>();
  for (const m of manifest.modules) {
    assert.match(m.id, /^[a-z0-9][a-z0-9-]*$/, `module id "${m.id}"`);
    assert.ok(!ids.has(m.id), `module id "${m.id}" is used twice`);
    ids.add(m.id);
    assert.ok(m.name.trim() && m.summary.trim(), `${m.id}: name and summary are required`);
    assert.ok(existsSync(join(ROOT, m.source)), `${m.id}: source ${m.source} does not exist`);
    assert.ok(m.status === undefined || m.status === 'experimental' || m.status === 'in-development', `${m.id}: unknown status "${m.status}"`);
    const released = m.status !== 'in-development';
    assert.equal(Boolean(m.import && m.importLine), released, `${m.id}: a released module has an import and an import line; one in development has neither`);
    assert.equal(sections(m).length > 0, released, `${m.id}: a released module has pages; one in development has none`);
    for (const [section, groups] of sections(m)) {
      if (groups.length > 1) for (const g of groups) assert.ok(g.label, `${m.id}/${section}: a section with several groups labels each`);
      const slugs = new Set<string>();
      for (const g of groups) {
        assert.ok(g.pages.length, `${m.id}/${section}: empty group`);
        for (const spec of g.pages) {
          const slug = docOf(spec).doc.split('/').at(-1)!;
          assert.ok(!slugs.has(slug), `${m.id}/${section}: two pages share the slug "${slug}"`);
          slugs.add(slug);
        }
      }
    }
  }
});

test('site.json places every published page once, and lists nothing else', () => {
  const expected = new Set<string>();
  for (const page of publishedPages()) {
    const parts = manifest.splits[page];
    if (parts) for (const p of parts) expected.add(`${page}/${p.key}`);
    else expected.add(page);
  }
  const primary = new Map<string, string>();
  const aliases: [string, string][] = [];
  for (const m of manifest.modules) {
    for (const [section, groups] of sections(m)) {
      for (const g of groups) {
        for (const spec of g.pages) {
          const { doc, alias } = docOf(spec);
          const where = `${m.id}/${section}`;
          assert.ok(expected.has(doc), `${where}: "${doc}" is not a page under docs/start, docs/guides or docs/reference, or a part of a split page`);
          if (alias) aliases.push([doc, where]);
          else {
            assert.ok(!primary.has(doc), `"${doc}" is placed in ${primary.get(doc)} and ${where}; mark one of them as an alias`);
            primary.set(doc, where);
          }
        }
      }
    }
  }
  for (const [doc, where] of aliases) assert.ok(primary.has(doc), `${where}: the alias "${doc}" has no place of its own`);
  const missing = [...expected].filter((doc) => !primary.has(doc));
  assert.deepEqual(missing, [], 'add these pages to docs/site.json');
});

test('a split page has one h2 per part, in order', () => {
  for (const [page, parts] of Object.entries(manifest.splits)) {
    const file = join(DOCS, `${page}.md`);
    assert.ok(existsSync(file), `split page docs/${page}.md does not exist`);
    assert.equal(new Set(parts.map((p) => p.key)).size, parts.length, `${page}: part keys repeat`);
    for (const p of parts) assert.match(p.key, /^[a-z0-9][a-z0-9-]*$/, `${page}: part key "${p.key}"`);
    assert.deepEqual(h2Headings(readFileSync(file, 'utf8')), parts.map((p) => p.heading), `docs/${page}.md: its h2 headings are not the parts of site.json`);
  }
});

test('every package entry but the workers and the raw entries is one module, and its import line resolves', async () => {
  const entries = Object.keys(pkg.exports).filter((key) => key !== './package.json' && !key.endsWith('/worker') && !key.endsWith('/raw'));
  const imports = manifest.modules.flatMap((m) => (m.import ? [m.import] : []));
  assert.deepEqual([...imports].sort(), entries.map(specifierOf).sort(), 'each package entry (except ./package.json, workers and raw entries) is the import of one module');
  for (const m of manifest.modules) {
    if (!m.importLine) continue;
    const line = /^import \{ ([\w$]+(?:, [\w$]+)*) \} from '([^']+)';$/.exec(m.importLine);
    assert.ok(line, `${m.id}: import line "${m.importLine}" is not a single named import`);
    assert.equal(line[2], m.import, `${m.id}: the import line imports from ${line[2]}, not ${m.import}`);
    const entry = (await import(import.meta.resolve(m.import!))) as Record<string, unknown>;
    for (const name of line[1]!.split(', ')) assert.ok(name in entry, `${m.id}: ${m.import} does not export ${name}`);
  }
});

test('a moved page is short, is not in site.json, and links only to pages that exist and have not moved', () => {
  const listed = new Set(manifest.modules.flatMap((m) => sections(m).flatMap(([, groups]) => groups.flatMap((g) => g.pages.map((spec) => docOf(spec).doc)))));
  const moved = allPages().filter((page) => isMoved(join(DOCS, `${page}.md`)));
  for (const page of moved) {
    const file = join(DOCS, `${page}.md`);
    const markdown = readFileSync(file, 'utf8');
    assert.ok(!listed.has(page) && !manifest.splits[page], `docs/${page}.md is moved; remove it from docs/site.json`);
    assert.ok(markdown.trimEnd().split(/\r?\n/).length <= 20, `docs/${page}.md is moved and has more than 20 lines`);
    const links = [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((href) => !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('#'));
    assert.ok(links.length, `docs/${page}.md is moved and links nowhere`);
    for (const href of links) {
      const target = join(dirname(file), href.split('#')[0]!);
      assert.ok(existsSync(target), `docs/${page}.md links to ${href}, which does not exist`);
      assert.ok(!target.endsWith('.md') || !isMoved(target), `docs/${page}.md links to ${href}, which is moved too`);
    }
  }
});
