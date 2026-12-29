// UI text in several languages (the `zorzajs/ui` entry): the application supplies a catalogue per locale, and a
// lookup returns the string for a key. Plural forms are chosen by the platform's Intl.PluralRules, whose categories
// are the Unicode CLDR plural rules. It touches no DOM and no renderer.

import { fail } from '../core/assert.ts';

/** One entry's forms by CLDR plural category. `other` is required and covers any category that is not listed. */
export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };
/** Keys of one locale: a string, or plural forms chosen by the `count` value. */
export type Catalogue = Readonly<Record<string, string | PluralForms>>;
/** Values for `{name}` placeholders. `count` selects the plural form. */
export type TextValues = Readonly<Record<string, string | number>>;

export interface LocaleOptions {
  /** Catalogues by BCP 47 tag, such as `pl` or `en-GB`. */
  catalogues: Readonly<Record<string, Catalogue>>;
  /** The locale to start in; it must have a catalogue. */
  locale: string;
  /** The catalogue read for a key the current one lacks. @default none */
  fallback?: string;
  /** Called once for each key found in neither catalogue. @default console.warn */
  onMissing?: (key: string, locale: string) => void;
}

export interface Locale {
  /** The current locale tag. */
  readonly locale: string;
  /** The tags that have a catalogue. */
  readonly locales: readonly string[];
  /**
   * The text of `key` in the current locale, else in the fallback, else the key itself. `{name}` is replaced by
   * `values.name`; a placeholder without a value stays as written.
   */
  t(key: string, values?: TextValues): string;
  /** Switches the locale and calls the subscribers. The same locale again does nothing. */
  set(locale: string): void;
  /** Calls `fn` after every change. Returns the function that removes it. */
  subscribe(fn: (locale: string) => void): () => void;
}

const CATEGORIES: ReadonlySet<string> = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);

interface Entry { readonly catalogue: Map<string, string | PluralForms>; readonly rules: Intl.PluralRules }

function read(tag: string, catalogue: Catalogue): Entry {
  let rules: Intl.PluralRules;
  try {
    rules = new Intl.PluralRules(tag);
  } catch {
    fail(`locale '${tag}': not a BCP 47 language tag`);
  }
  if (typeof catalogue !== 'object' || catalogue === null) fail(`locale '${tag}': the catalogue must be an object`);
  const out = new Map<string, string | PluralForms>();
  for (const [key, value] of Object.entries(catalogue)) {
    if (typeof value === 'string') out.set(key, value);
    else {
      if (typeof value !== 'object' || value === null || typeof value.other !== 'string') {
        fail(`locale '${tag}', key '${key}': expected a string or plural forms with 'other'`);
      }
      for (const [category, form] of Object.entries(value)) {
        if (!CATEGORIES.has(category) || typeof form !== 'string') {
          fail(`locale '${tag}', key '${key}': '${category}' is not a plural category with a string`);
        }
      }
      out.set(key, { ...value });
    }
  }
  return { catalogue: out, rules };
}

/** Text lookup over application catalogues. The catalogues are copied and checked here. */
export function createLocale(options: LocaleOptions): Locale {
  const entries = new Map<string, Entry>();
  for (const [tag, catalogue] of Object.entries(options.catalogues)) entries.set(tag, read(tag, catalogue));
  const check = (tag: string): string => {
    if (!entries.has(tag)) fail(`locale '${tag}': no catalogue (${[...entries.keys()].join(', ')})`);
    return tag;
  };
  let current = check(options.locale);
  const fallback = options.fallback === undefined ? undefined : check(options.fallback);
  const onMissing = options.onMissing ??
    ((key: string, locale: string) => console.warn(`locale '${locale}': no text for '${key}'`));
  const reported = new Set<string>();
  const subscribers = new Set<(locale: string) => void>();

  return {
    get locale() { return current; },
    locales: Object.freeze([...entries.keys()]),

    t(key, values) {
      let entry = entries.get(current)!, value = entry.catalogue.get(key);
      if (value === undefined && fallback !== undefined) {
        entry = entries.get(fallback)!;
        value = entry.catalogue.get(key);
      }
      if (value === undefined) {
        if (!reported.has(key)) {
          reported.add(key);
          onMissing(key, current);
        }
        return key;
      }
      let text: string;
      if (typeof value === 'string') text = value;
      else {
        const count = values?.count;
        if (typeof count !== 'number') fail(`locale '${current}', key '${key}': plural forms need a numeric count`);
        // The rules of the catalogue the forms came from, so fallback English does not take Polish categories.
        text = value[entry.rules.select(count)] ?? value.other;
      }
      if (values === undefined) return text;
      return text.replace(/\{([^{}]+)\}/g, (whole, name: string) => Object.hasOwn(values, name) ? String(values[name]) : whole);
    },

    set(locale) {
      if (check(locale) === current) return;
      current = locale;
      for (const fn of [...subscribers]) fn(locale);
    },

    subscribe(fn) {
      subscribers.add(fn);
      return () => { subscribers.delete(fn); };
    },
  };
}
