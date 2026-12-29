// Localisation (src/ui/locale.ts). The expected Polish forms follow the CLDR plural rules for `pl`: one for 1; few for
// 2-4 but not 12-14; many for the other integers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocale, type Catalogue } from '../../src/ui/locale.ts';

const pl: Catalogue = { play: 'Graj', keys: { one: '{count} klucz', few: '{count} klucze', many: '{count} kluczy', other: '{count} klucza' } };
const en: Catalogue = { play: 'Play', keys: { one: '{count} key', other: '{count} keys' }, quit: 'Quit {name}' };

test('locale: Graj and Play, Polish plural forms, live change and subscribers', () => {
  const locale = createLocale({ catalogues: { pl, en }, locale: 'pl' });
  assert.equal(locale.t('play'), 'Graj');
  const counts = [1, 2, 5, 12, 22].map(count => locale.t('keys', { count }));
  assert.deepEqual(counts, ['1 klucz', '2 klucze', '5 kluczy', '12 kluczy', '22 klucze']);
  assert.equal(locale.t('keys', { count: 1.5 }), '1.5 klucza');
  const seen: string[] = [];
  const off = locale.subscribe(tag => seen.push(`${tag}:${locale.t('play')}`));
  locale.set('en');
  locale.set('en');
  assert.deepEqual(seen, ['en:Play']);
  assert.equal(locale.locale, 'en');
  assert.deepEqual([1, 2].map(count => locale.t('keys', { count })), ['1 key', '2 keys']);
  off();
  locale.set('pl');
  assert.deepEqual(seen, ['en:Play']);
  assert.deepEqual(locale.locales, ['pl', 'en']);
});

test('locale: the fallback uses its own plural rules; a missing key is visible and reported once', () => {
  const missing: string[] = [];
  const locale = createLocale({
    catalogues: { pl: { play: 'Graj' }, en }, locale: 'pl', fallback: 'en', onMissing: (key, tag) => missing.push(`${tag}/${key}`),
  });
  // Polish would pick "many" for 5, which English lacks; English rules pick "other".
  assert.equal(locale.t('keys', { count: 5 }), '5 keys');
  assert.equal(locale.t('quit', { name: 'Zorza' }), 'Quit Zorza');
  assert.equal(locale.t('quit', {}), 'Quit {name}');
  assert.equal(locale.t('options.sound'), 'options.sound');
  assert.equal(locale.t('options.sound'), 'options.sound');
  locale.set('en');
  assert.equal(locale.t('options.sound'), 'options.sound');
  assert.equal(locale.t('options.video'), 'options.video');
  assert.deepEqual(missing, ['pl/options.sound', 'en/options.video']);
});

test('locale: bad input is refused when the locale is made or set', () => {
  assert.throws(() => createLocale({ catalogues: { pl }, locale: 'de' }), /'de': no catalogue/);
  assert.throws(() => createLocale({ catalogues: { pl }, locale: 'pl', fallback: 'en' }), /'en': no catalogue/);
  assert.throws(() => createLocale({ catalogues: { 'not a tag!': {} }, locale: 'not a tag!' }), /BCP 47/);
  assert.throws(() => createLocale({ catalogues: { en: { k: { one: 'x' } as never } }, locale: 'en' }), /with 'other'/);
  assert.throws(() => createLocale({ catalogues: { en: { k: { other: 'x', several: 'y' } as never } }, locale: 'en' }), /'several'/);
  assert.throws(() => createLocale({ catalogues: { en: { k: 3 as never } }, locale: 'en' }), /key 'k'/);
  const locale = createLocale({ catalogues: { en }, locale: 'en' });
  assert.throws(() => locale.set('fr'), /no catalogue/);
  assert.throws(() => locale.t('keys'), /numeric count/);
});

test('a placeholder is all that stands between braces, in any letters', () => {
  const locale = createLocale({ locale: 'pl', catalogues: { pl: { line: '{ilość} × {first-name} {{x}} {none}' } } });
  assert.equal(locale.t('line', { 'ilość': 3, 'first-name': 'Ola', x: 1 }), '3 × Ola {1} {none}');
});
