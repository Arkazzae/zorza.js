// Compares the off-proof scene's GPU call log (off-proof-scene.ts) between two checkouts of the engine, for a scene
// without SceneOptions.editable: an edit slice that changes how scenes are built must leave it unchanged (RFC 22 §
// Proof). Run with the two checkouts' roots; exits 1 and prints the first differing calls when the logs differ.
//
//   node test/render/off-proof-diff.ts <before checkout> <after checkout>
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [before, after] = process.argv.slice(2).map((p) => resolve(p));
if (!before || !after) {
  console.error('usage: node test/render/off-proof-diff.ts <before checkout> <after checkout>');
  process.exit(2);
}
const load = async (root: string): Promise<string[]> => {
  const m = await import(pathToFileURL(join(root, 'test/render/off-proof-scene.ts')).href) as { recordOffProof(editable: boolean): Promise<string[]> };
  return m.recordOffProof(false);
};
const a = await load(before), b = await load(after);
const differing = a.flatMap((line, i) => (line === b[i] ? [] : [i]));
if (a.length === b.length && differing.length === 0) {
  console.log(`off-proof: ${a.length} calls, the same`);
} else {
  console.log(`off-proof: ${a.length} calls before, ${b.length} after, ${differing.length} differing`);
  for (const i of differing.slice(0, 10)) console.log(`${i}\n  - ${a[i]}\n  + ${b[i]}`);
  process.exit(1);
}
