// The coat's forward texts, pinned: every module word with MODULE_CLEARCOAT (each geometry, fog and display colour,
// material family the coat goes with, placement and UV set) composes to the text whose digest is below. The reviewed
// UV1 fix turns the tangent frame after reconstruction. Reversing that move restores the previous digest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as forward from '../../shaders/forward.wgsl.ts';
import { undoShadowStrength } from './shadow-strength-lines.ts';
import { undoMorphWindow } from './morph-window-lines.ts';
import { undoRatioStride } from './ratio-stride-lines.ts';
import { undoViewClip } from './view-lines.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();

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

test('every coated forward text matches its reviewed composition', async () => {
  // As a scene with a coated material loads it (renderer.ts).
  await forward.loadCoatText();
  const digest = createHash('sha256');
  let variants = 0, refused = 0;
  coatedTexts((name, text) => {
    digest.update(name).update('\0').update(undoShadowStrength(undoRatioStride(undoViewClip(undoMorphWindow(text, name)), name), name)).update('\0');
    variants++;
    if (text.startsWith('refused: ')) refused++;
  });
  assert.equal(variants, 1440);
  assert.equal(refused, 0);
  assert.equal(digest.digest('hex'), 'b1c1b4af84aa56bb500ee1a5aa86cccdcda36e6d8956e701d25cd0a6679f260d');
});
