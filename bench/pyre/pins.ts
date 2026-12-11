import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

export function siteDigest(site: string): string {
  const hash = createHash('sha256');
  const files = readdirSync(site, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  for (const file of files) {
    hash.update(relative(site, file)).update('\0').update(createHash('sha256').update(readFileSync(file)).digest());
  }
  return hash.digest('hex');
}
