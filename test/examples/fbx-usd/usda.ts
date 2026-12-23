// A parser of the usda text format, from the "USD text file format" grammar of the AOUSD Core Specification and the
// openusd.org documentation: prims, their metadata, attributes with connections and time samples, relationships.

import { fail } from '../../../src/core/assert.ts';

/** A number, a string or token, an asset or path reference, or a tuple or list of these. */
export type UsdValue = number | string | { readonly asset: string } | { readonly path: string } | null | UsdValue[];

export interface UsdAttribute {
  type: string;
  value?: UsdValue;
  connect?: string;
  /** The first time sample, where there are any. */
  sample?: UsdValue;
  readonly meta: Map<string, UsdValue>;
}

export interface UsdPrim {
  readonly specifier: string;
  readonly type: string;
  readonly name: string;
  readonly path: string;
  readonly meta: Map<string, UsdValue>;
  readonly attributes: Map<string, UsdAttribute>;
  readonly children: UsdPrim[];
}

export interface UsdLayer {
  readonly meta: Map<string, UsdValue>;
  readonly prims: UsdPrim[];
}

const MAX_DEPTH = 64;
const QUALIFIERS = new Set(['custom', 'uniform', 'varying', 'prepend', 'append', 'add', 'delete']);
const TOKEN = /[ \t\r\n;]+|#[^\n]*|"""([\s\S]*?)"""|'''([\s\S]*?)'''|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|@@@([\s\S]*?)@@@|@([^@\n]*)@|<([^<>\n]*)>|([()[\]{}=,:])|([A-Za-z_!][^\s;#"'@<>()[\]{}=,:]*(?::[A-Za-z_][^\s;#"'@<>()[\]{}=,:]*)*|[^\s;#"'@<>()[\]{}=,:]+)/y;

/** `most` caps the values and properties parsed: each takes many times its text in memory. */
export function parseUsda(text: string, most: number): UsdLayer {
  let parsed = 0;
  const count = (): void => { if (++parsed > most) bad(`more than ${most} values (limits.bytes / 8)`); };
  const bad = (what: string): never => fail(`importUsd: line ${text.slice(0, TOKEN.lastIndex).split('\n').length}: ${
    kind === '' && TOKEN.lastIndex >= text.length ? 'the file is truncated' : what}`);
  if (!/^\uFEFF?#usda 1\.0/.test(text)) fail('importUsd: this is not a usda file: no `#usda 1.0` first line');
  TOKEN.lastIndex = text.indexOf('\n') + 1 || text.length;
  /** 's' string, '@' asset, '<' path, 'w' word, the punctuation itself, or '' at the end. */
  let kind = '', value = '';
  const next = (): string => {
    for (;;) {
      if (TOKEN.lastIndex >= text.length) return kind = '';
      const m = TOKEN.exec(text) ?? bad('unreadable text or an unclosed string');
      const string = m[1] ?? m[2] ?? m[3] ?? m[4], asset = m[5] ?? m[6];
      if (string !== undefined) { value = string.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c)); return kind = 's'; }
      if (asset !== undefined) { value = asset; return kind = '@'; }
      if (m[7] !== undefined) { value = m[7]; return kind = '<'; }
      if (m[8] !== undefined) return kind = value = m[8];
      if (m[9] !== undefined) { value = m[9]; return kind = 'w'; }
    }
  };
  const is = (k: string): boolean => kind === k;
  const expect = (k: string): void => {
    if (!is(k)) bad(`expected '${k}', found '${value.slice(0, 40)}'`);
    next();
  };
  /** Steps over a balanced group that is not read. */
  const skip = (): void => {
    let depth = 0;
    do {
      if (is('')) bad('the group is not closed');
      if (is('{') || is('(') || is('[')) depth++;
      else if (is('}') || is(')') || is(']')) depth--;
      next();
    } while (depth > 0);
  };

  const readValue = (depth: number): UsdValue => {
    if (depth > MAX_DEPTH) bad(`values nest deeper than ${MAX_DEPTH}`);
    count();
    if (is('(') || is('[')) {
      const close = is('(') ? ')' : ']';
      const out: UsdValue[] = [];
      next();
      while (!is(close)) {
        out.push(readValue(depth + 1));
        if (is(',')) next(); else if (!is(close)) bad(`expected ',' or '${close}'`);
      }
      next();
      return out;
    }
    if (is('{')) { skip(); return null; }
    const k = kind, v = value;
    if (k !== 's' && k !== '@' && k !== '<' && k !== 'w') bad(`expected a value, found '${v}'`);
    next();
    if (k === 's') return v;
    if (k === '<') return { path: v };
    if (k === '@') {
      if (is('<')) next();
      return { asset: v };
    }
    if (v === 'None') return null;
    const n = Number(v === 'inf' ? Infinity : v === '-inf' ? -Infinity : v);
    return Number.isNaN(n) ? v : n;
  };

  const metadata = (into: Map<string, UsdValue>): void => {
    expect('(');
    while (!is(')')) {
      if (is('s')) { next(); continue; }
      let key = '';
      while (is('w')) { key += `${key ? ' ' : ''}${value}`; next(); }
      if (!key) bad(`expected a metadata name`);
      expect('=');
      into.set(key, readValue(0));
      if (is('(')) skip();
    }
    next();
  };

  const body = (prim: UsdPrim, depth: number): void => {
    expect('{');
    while (!is('}')) {
      if (!is('w')) bad(`expected a property or prim, found '${value.slice(0, 40)}'`);
      if (value === 'def' || value === 'over' || value === 'class') prim.children.push(readPrim(prim.path, depth + 1));
      else if (value === 'variantSet') {
        prim.meta.set('variantSet', value);
        next(); next(); expect('='); skip();
      } else if (value === 'reorder') {
        next(); next(); expect('='); readValue(0);
      } else property(prim);
    }
    next();
  };

  const property = (prim: UsdPrim): void => {
    count();
    // Qualifiers, then the type (or `rel`), then the name: a property may end without a value.
    while (is('w') && QUALIFIERS.has(value)) next();
    if (!is('w')) bad('expected a property type');
    let type = value;
    next();
    if (is('[')) { next(); expect(']'); type += '[]'; }
    if (!is('w')) bad('expected a property name');
    let name = value;
    next();
    let suffix = '';
    for (const s of ['.connect', '.timeSamples']) if (name.endsWith(s)) { suffix = s; name = name.slice(0, -s.length); }
    let attribute = prim.attributes.get(name);
    if (!attribute) prim.attributes.set(name, attribute = { type, meta: new Map() });
    if (is('=')) {
      next();
      if (suffix === '.timeSamples') {
        expect('{');
        let first = true;
        while (!is('}')) {
          readValue(0);
          expect(':');
          const v = readValue(0);
          if (first) attribute.sample = v;
          first = false;
          if (is(',')) next();
        }
        next();
      } else {
        let v = readValue(0);
        if (suffix === '.connect' || type === 'rel') {
          if (Array.isArray(v)) v = v[0] ?? null;
          if (v !== null && typeof v === 'object' && !Array.isArray(v) && 'path' in v) attribute.connect = v.path;
        } else attribute.value = v;
      }
    }
    if (is('(')) metadata(attribute.meta);
  };

  const readPrim = (parent: string, depth: number): UsdPrim => {
    if (depth > MAX_DEPTH) bad(`prims nest deeper than ${MAX_DEPTH}`);
    const specifier = value;
    next();
    let type = '';
    if (is('w')) { type = value; next(); }
    if (!is('s')) bad('a prim without a name');
    const prim: UsdPrim = {
      specifier, type, name: value, path: `${parent}/${value}`, meta: new Map(), attributes: new Map(), children: [],
    };
    next();
    if (is('(')) metadata(prim.meta);
    body(prim, depth);
    return prim;
  };

  const layer: UsdLayer = { meta: new Map(), prims: [] };
  next();
  if (is('(')) metadata(layer.meta);
  while (!is('')) {
    if (!is('w') || !(value === 'def' || value === 'over' || value === 'class')) bad(`expected a prim, found '${value.slice(0, 40)}'`);
    layer.prims.push(readPrim('', 0));
  }
  return layer;
}
