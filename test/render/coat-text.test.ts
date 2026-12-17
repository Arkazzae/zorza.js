// The coat's forward texts, pinned: every module word with MODULE_CLEARCOAT (each geometry, fog and display colour,
// material family the coat goes with, placement and UV set) composes to the text whose digest is below. The digest was
// taken where the coat edits still lived in shaders/forward.wgsl.ts, so moving them keeps every coated text byte for byte.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as forward from '../../shaders/forward.wgsl.ts';

const {
  MODULE_PLACED, MODULE_EXTENDED, MODULE_MORPH, MODULE_SPECULAR, MODULE_FOG, MODULE_STRETCH, MODULE_ADDITIVE, MODULE_BASE_UV,
  MODULE_DISPLAY_COLOR, MODULE_GLASS, MODULE_GLASS_FALLBACK, MODULE_SECONDARY_UV, MODULE_DISPERSION, MODULE_CLEARCOAT,
} = forward;

/** Every coated module word: its name, then its text or the message it is refused with. */
function coatedTexts(each: (name: string, text: string) => void): void {
  for (const geometry of [0, MODULE_EXTENDED, MODULE_MORPH, MODULE_STRETCH, MODULE_MORPH | MODULE_STRETCH]) {
    for (const fog of [0, MODULE_FOG, MODULE_FOG | MODULE_DISPLAY_COLOR, MODULE_DISPLAY_COLOR]) {
      for (const material of [
        0, MODULE_SPECULAR, MODULE_ADDITIVE, MODULE_SPECULAR | MODULE_ADDITIVE, MODULE_GLASS, MODULE_GLASS | MODULE_SPECULAR,
        MODULE_GLASS | MODULE_GLASS_FALLBACK, MODULE_GLASS | MODULE_DISPERSION, MODULE_GLASS | MODULE_SPECULAR | MODULE_DISPERSION,
      ]) {
        for (const placement of [0, MODULE_PLACED, MODULE_BASE_UV, MODULE_PLACED | MODULE_BASE_UV]) {
          for (const uv of [0, MODULE_SECONDARY_UV]) {
            const features = MODULE_CLEARCOAT | geometry | fog | material | placement | uv;
            let text: string;
            try { text = forward.forwardModuleWgsl(features); } catch (e) { text = `refused: ${(e as Error).message}`; }
            each(forward.forwardModuleName(features), text);
          }
        }
      }
    }
  }
}

test('until a scene with a coat loads its text, a coated word is refused by name and the others compose', () => {
  assert.throws(() => forward.forwardModuleWgsl(MODULE_CLEARCOAT | MODULE_FOG), /the coat text is not loaded/);
  assert.ok(forward.forwardModuleWgsl(MODULE_SPECULAR | MODULE_GLASS | MODULE_FOG).includes('fn fs_opaque('));
});

test('every coated forward text is the one pinned before the coat text moved', async () => {
  // As a scene with a coated material loads it (renderer.ts).
  await forward.loadCoatText();
  const digest = createHash('sha256');
  let variants = 0, refused = 0;
  coatedTexts((name, text) => {
    digest.update(name).update('\0').update(text).update('\0');
    variants++;
    if (text.startsWith('refused: ')) refused++;
  });
  assert.equal(variants, 1440);
  assert.equal(refused, 0);
  assert.equal(digest.digest('hex'), '8359b987430e4792ef656085fdb7784ee55d0ad050148adefc1914a04f1c635d');
});
