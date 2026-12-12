// Sound library from file names.
//
// The engine never lists directories; the game passes the paths of its
// clips (tools/audio/manifest.ts writes such a list). Names follow these
// conventions:
//   open_01.mp3, open_02.mp3            variants 1 and 2 of 'open'
//   talk_r1a.mp3, talk_r1a-pl.mp3       one line in the default language and in Polish
//   B1_01.mp3, B1-pl_01.mp3             language before the variant index
//   taunt_01-pl.mp3                     variant index before the language
//   open_01.ogg + open_01.mp3           the same take in two formats (alternatives)
// A '-xx' suffix only counts as a language when xx is listed in `languages`,
// so 'N10-talk_01' stays the name 'N10-talk'.

import { FORMATS, formatFromUrl, type Format } from './formats.ts';
import type { Alternatives, SoundDef } from './types.ts';

export interface LibraryEntry {
  /** Path without extension, variant index and language, relative to root: 'sfx/door/open'. */
  id: string;
  /** Language ('' = unsuffixed) → variants (ordered by index) → alternatives (ordered by format preference). */
  languages: Record<string, string[][]>;
}

export interface ScanOptions {
  /** Prefix removed from ids (URLs keep it). */
  root?: string;
  /** Suffix codes recognised as languages, e.g. ['pl', 'de']. */
  languages?: string[];
  /** Format preference for alternatives of one take. */
  formatOrder?: readonly Format[];
}

export interface ParsedClipName { name: string; lang: string; index: number }

export function parseClipName(base: string, languages: readonly string[]): ParsedClipName {
  const langs = languages.length ? languages.map(escapeRe).join('|') : '(?!)';
  let m = new RegExp(`^(.*)-(${langs})_(\\d+)$`).exec(base);
  if (m) return { name: m[1], lang: m[2], index: Number(m[3]) };
  m = new RegExp(`^(.*)_(\\d+)-(${langs})$`).exec(base);
  if (m) return { name: m[1], lang: m[3], index: Number(m[2]) };
  m = new RegExp(`^(.*)-(${langs})$`).exec(base);
  if (m) return { name: m[1], lang: m[2], index: 0 };
  m = /^(.*)_(\d+)$/.exec(base);
  if (m) return { name: m[1], lang: '', index: Number(m[2]) };
  return { name: base, lang: '', index: 0 };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Groups clip paths into library entries. Load-time helper; allocates freely. */
export function scanLibrary(paths: readonly string[], options: ScanOptions = {}): LibraryEntry[] {
  const root = options.root ?? '';
  const languages = options.languages ?? [];
  const order = options.formatOrder ?? FORMATS;
  // id → lang → index → list of urls
  const map = new Map<string, Map<string, Map<number, string[]>>>();
  for (const path of paths) {
    const rel = root && path.startsWith(root) ? path.slice(root.length) : path;
    const slash = rel.lastIndexOf('/');
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
    const file = rel.slice(slash + 1);
    const dot = file.lastIndexOf('.');
    if (dot <= 0) continue;
    if (formatFromUrl(file) === null) continue;
    const p = parseClipName(file.slice(0, dot), languages);
    const id = dir + p.name;
    let byLang = map.get(id);
    if (!byLang) map.set(id, byLang = new Map());
    let byIndex = byLang.get(p.lang);
    if (!byIndex) byLang.set(p.lang, byIndex = new Map());
    let alts = byIndex.get(p.index);
    if (!alts) byIndex.set(p.index, alts = []);
    alts.push(path);
  }
  const rank = (url: string): number => { const f = formatFromUrl(url); const i = f ? order.indexOf(f) : -1; return i < 0 ? 999 : i; };
  const out: LibraryEntry[] = [];
  for (const [id, byLang] of map) {
    const languagesOut: Record<string, string[][]> = {};
    for (const [lang, byIndex] of byLang) {
      const indices = [...byIndex.keys()].sort((a, b) => a - b);
      languagesOut[lang] = indices.map(i => byIndex.get(i)!.slice().sort((a, b) => rank(a) - rank(b)));
    }
    out.push({ id, languages: languagesOut });
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

export interface LibraryRule {
  /** Id prefix or pattern. */
  match: string | RegExp;
  def: Partial<SoundDef>;
}

/**
 * Turns an entry into a SoundDef. Unsuffixed clips become `defaultLanguage`
 * when the entry has other languages too; rules are merged in order.
 */
export function entryToDef(entry: LibraryEntry, defaultLanguage: string, rules: readonly LibraryRule[] = []): SoundDef {
  const def: SoundDef = {};
  for (const r of rules) {
    const hit = typeof r.match === 'string' ? entry.id.startsWith(r.match) : r.match.test(entry.id);
    if (hit) Object.assign(def, r.def);
  }
  const langs = Object.keys(entry.languages);
  const toAlts = (v: string[][]): Alternatives[] => v.map(a => (a.length === 1 ? a[0] : a));
  if (langs.length === 1 && langs[0] === '') {
    const v = toAlts(entry.languages['']);
    if (v.length === 1) def.src = v[0]; else def.variants = v;
  } else {
    const languages: Record<string, Alternatives[]> = {};
    for (const l of langs) languages[l === '' ? defaultLanguage : l] = toAlts(entry.languages[l]);
    def.languages = languages;
  }
  return def;
}
