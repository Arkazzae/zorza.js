import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = new URL('../../', import.meta.url);
const NUMBER = String.raw`\d+\.\d+\.\d+`;
const IDENTIFIERS = String.raw`[\w-]+(?:\.[\w-]+)*`;
const BUILD = String.raw`(?:\+${IDENTIFIERS})?`;
const VERSION = String.raw`${NUMBER}(?:-${IDENTIFIERS})?${BUILD}`;
const RELEASE_TAG = new RegExp(`^v(${VERSION})$`);
const STABLE = new RegExp(`^${NUMBER}${BUILD}$`);
const PACKAGE_REFS = [String.raw`\bzorzajs@`, String.raw`\bArkazzae\/zorza\.js#`, String.raw`["']zorzajs["']\s*:\s*["']`, '\\bzorzajs`?\\s+'];
const SELECTOR = new RegExp(`(?:${PACKAGE_REFS.join('|')})[~^<>=]*v?(${VERSION})`, 'gi');

test('numbered Zorza.js versions in install docs match a release tag or stable package', () => {
  const tags = execFileSync('git', ['tag', '--list', 'v*'], { cwd: ROOT, encoding: 'utf8' });
  const versions = new Set<string>();
  for (const tag of tags.split(/\r?\n/)) {
    const tagged = RELEASE_TAG.exec(tag)?.[1];
    if (tagged !== undefined && !/-dev(?:[.+-]|$)/i.test(tagged)) versions.add(tagged);
  }
  const { version } = JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')) as { version: string };
  if (STABLE.test(version)) versions.add(version);

  const start = readdirSync(new URL('docs/start/', ROOT), { recursive: true, withFileTypes: true });
  const pages = [new URL('README.md', ROOT), ...start
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => join(entry.parentPath, entry.name))];
  const unknown: string[] = [];
  for (const page of pages) {
    const lines = readFileSync(page, 'utf8').split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(SELECTOR)) {
        if (!versions.has(match[1])) unknown.push(`${page}:${index + 1}: ${match[0]}`);
      }
    }
  }
  assert.deepEqual(unknown, [], 'use a released version, a dist-tag, or the stable version in package.json');
});
