import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

export function siteDigest(site: string): string {
  if (!lstatSync(site).isDirectory()) throw new Error('Expected a regular Pyre site directory');
  const hash = createHash('sha256');
  const entries = readdirSync(site, { withFileTypes: true, recursive: true });
  if (entries.some(entry => !entry.isDirectory() && !entry.isFile())) {
    throw new Error('Pyre site must contain regular files and directories only');
  }
  const files = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  for (const file of files) {
    hash.update(relative(site, file)).update('\0').update(createHash('sha256').update(readFileSync(file)).digest());
  }
  return hash.digest('hex');
}
