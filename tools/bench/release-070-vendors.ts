import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const comparators = ['three', '@babylonjs/core', '@babylonjs/loaders', '@babylonjs/ktx2decoder',
  'babylonjs-ktx2decoder', 'playcanvas', 'pixi.js', 'pixi-filters', 'esbuild'];

export function verifyReleaseVendors(vendor: string): void {
  const versions = JSON.parse(readFileSync(join(vendor, 'versions.json'), 'utf8')) as Record<string, unknown>;
  const lock = JSON.parse(readFileSync(join(vendor, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, { dependencies?: Record<string, string>; version?: string }>;
  };
  const declared = lock.packages?.['']?.dependencies;
  for (const name of comparators) {
    const installed = JSON.parse(readFileSync(join(vendor, 'node_modules', name, 'package.json'), 'utf8')) as { version?: string };
    const locked = lock.packages?.[`node_modules/${name}`]?.version;
    if (!locked || locked !== declared?.[name] || locked !== versions[name] || locked !== installed.version) {
      throw new Error(`Qualification vendor ${name} differs from its pinned install. Run sh bench/fetch-vendors.sh.`);
    }
  }
}
