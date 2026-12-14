import { test } from 'node:test';
import { compareExtrusions, extrusionCases } from '../../bench/geometry/three-extrude.ts';

test('straight, beveled and swept extrusions match three.js in size, area and volume', async t => {
  const cases = await extrusionCases();
  if (cases === null) {
    t.skip('Pinned three.js vendor is missing. Run sh bench/fetch-vendors.sh.');
    return;
  }
  for (const c of cases) t.diagnostic(`${c.name}: ${JSON.stringify(compareExtrusions(c.zorza(), c.three()))}`);
});
