import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { editText } from '../../shaders/edit-text.ts';
import * as forward from '../../shaders/forward.wgsl.ts';

test('shader edits check literal and regex counts before replacing, including captures', () => {
  assert.equal(editText('a1 a2 a3', [[/(a)(\d)/, '$2$1', 3]], 'probe'), '1a 2a 3a');
  assert.equal(editText('a b a', [['a', '$1', [1, 2]]], 'probe'), '$1 b $1');
  assert.throws(() => editText('a1 a2', [[/a\d/g, 'b', 1]], 'probe'), /expects 1 of .* the text has 2/);
  assert.throws(() => editText('a b', [['c', 'd', 1]], 'probe'), /expects 1 of .* the text has 0/);
});

test('forward shader composition preserves every stock module family and its combinations', async () => {
  await forward.loadImpostorText();
  const {
    MODULE_PLACED, MODULE_EXTENDED, MODULE_MORPH, MODULE_SPECULAR, MODULE_FOG, MODULE_STRETCH,
    MODULE_ADDITIVE, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_GLASS, MODULE_GLASS_FALLBACK,
    MODULE_SECONDARY_UV, MODULE_DISPERSION, MODULE_CLEARCOAT, MODULE_IMPOSTOR,
  } = forward;
  const digest = createHash('sha256');
  let variants = 0;
  // Engine words pick one geometry, one colour space and one material family. Other feature bits compose.
  for (const geometry of [0, MODULE_EXTENDED, MODULE_MORPH, MODULE_STRETCH, MODULE_MORPH | MODULE_STRETCH]) {
    for (const fog of [0, MODULE_FOG, MODULE_FOG | MODULE_DISPLAY_COLOR, MODULE_DISPLAY_COLOR]) {
      for (const material of [
        0, MODULE_SPECULAR, MODULE_CLEARCOAT, MODULE_CLEARCOAT | MODULE_SPECULAR, MODULE_ADDITIVE,
        MODULE_GLASS, MODULE_GLASS | MODULE_GLASS_FALLBACK, MODULE_GLASS | MODULE_DISPERSION,
      ]) {
        for (const placement of [0, MODULE_PLACED, MODULE_BASE_UV, MODULE_PLACED | MODULE_BASE_UV]) {
          for (const uv of [0, MODULE_SECONDARY_UV]) {
            const features = geometry | fog | material | placement | uv;
            digest.update(forward.forwardModuleName(features)).update('\0').update(forward.forwardModuleWgsl(features)).update('\0');
            variants++;
          }
        }
      }
    }
  }
  for (const fog of [0, MODULE_FOG, MODULE_DISPLAY_COLOR, MODULE_FOG | MODULE_DISPLAY_COLOR]) {
    digest.update(forward.forwardModuleWgsl(MODULE_IMPOSTOR | fog)).update('\0');
    variants++;
  }
  assert.equal(variants, 1284);
  assert.equal(digest.digest('hex'), 'eba1be8b28a6d0e82ef87c1403acf61a7f619486d57aef2729ecf5625780736f');
});
